import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  analyze,
  BASELINE_FORMAT,
  BaselineFileSchema,
  buildBaseline,
  FINGERPRINT_VERSION,
  formatGithubAnnotations,
  formatReportMarkdown,
  formatReportText,
  loadCaptures,
  loadConfig,
  PlansFileSchema,
  readJsonFile,
  stableStringify,
  tracesFromCapture,
  writeFileAtomic,
  type BaselineFile,
  type Config,
  type PlansFile,
  type Report,
  type Statement,
} from '@querybudget/core';
import { collectPlans } from '@querybudget/pg';
import pg from 'pg';
import { CommentError, pullRequestFromEvent, upsertComment, type FetchLike } from './comment.js';
import {
  appendSummary,
  getBooleanInput,
  getInput,
  log,
  mask,
  setOutput,
  type Io,
} from './toolkit.js';

const FAIL_ON = ['critical', 'error', 'warning', 'never'] as const;

export interface ActionDeps {
  readonly io: Io;
  readonly fetch: FetchLike;
  /** Runs the `run` input through a shell; returns its exit code. */
  readonly runCommand?: (
    command: string,
    cwd: string,
    env: Record<string, string | undefined>,
  ) => Promise<number>;
}

export function runShell(
  command: string,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, { cwd, env, stdio: 'inherit', shell: true });
    child.on('error', reject);
    child.on('close', (code, signal) => resolvePromise(code ?? (signal === null ? 1 : 128)));
  });
}

function sanitize(message: string, secret: string): string {
  let out = secret === '' ? message : message.split(secret).join('***');
  out = out
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<database url>')
    .replace(/password=\S+/gi, 'password=***');
  try {
    const password = new URL(secret).password;
    if (password !== '') out = out.split(decodeURIComponent(password)).join('***');
  } catch {
    // not a URL
  }
  return out;
}

function loadBaselineOrCaptures(path: string, config: Config): BaselineFile {
  if (statSync(path).isFile()) {
    let format: unknown;
    try {
      format = (JSON.parse(readFileSync(path, 'utf8')) as { format?: unknown }).format;
    } catch {
      format = undefined;
    }
    if (format === BASELINE_FORMAT) {
      const baseline = readJsonFile(path, BaselineFileSchema, 'baseline');
      if (baseline.fingerprintVersion !== FINGERPRINT_VERSION) {
        throw new Error(
          `The baseline ${path} uses fingerprint version ${baseline.fingerprintVersion}; regenerate it with \`querybudget baseline\`.`,
        );
      }
      return baseline;
    }
  }
  const { captures } = loadCaptures(path);
  if (captures.length === 0) throw new Error(`No capture files in ${path}.`);
  const report = analyze({ captures, config });
  return buildBaseline(captures.flatMap(tracesFromCapture), null, report.findings);
}

/** Runs the action. Returns the process exit code. */
export async function runAction(deps: ActionDeps): Promise<number> {
  const { io } = deps;
  const databaseUrl = getInput(io, 'database-url');
  mask(io, databaseUrl);
  const token = getInput(io, 'github-token');
  mask(io, token);

  try {
    const workspace = io.env.GITHUB_WORKSPACE ?? process.cwd();
    const cwd = resolve(workspace, getInput(io, 'working-directory') || '.');
    const at = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
    const configInput = getInput(io, 'config');
    const loaded = await loadConfig({ cwd, ...(configInput === '' ? {} : { path: configInput }) });
    const failOnInput = getInput(io, 'fail-on');
    if (failOnInput !== '' && !(FAIL_ON as readonly string[]).includes(failOnInput)) {
      throw new Error(`Input "fail-on" must be one of ${FAIL_ON.join(', ')}.`);
    }
    const config: Config =
      failOnInput === ''
        ? loaded.config
        : { ...loaded.config, failOn: failOnInput as Config['failOn'] };
    const captureDir = at(getInput(io, 'captures') || config.capture.directory);

    // 1. Optionally run the test command with capture enabled.
    let commandExit = 0;
    const command = getInput(io, 'run');
    if (command !== '') {
      if (existsSync(join(captureDir, 'captures')))
        rmSync(join(captureDir, 'captures'), { recursive: true, force: true });
      log.group(io, `Running with query capture: ${command}`);
      const env = {
        ...io.env,
        QUERYBUDGET_CAPTURE: '1',
        QUERYBUDGET_DIR: captureDir,
        QUERYBUDGET_RUN_ID: randomUUID(),
      };
      commandExit = await (deps.runCommand ?? runShell)(command, cwd, env);
      log.endGroup(io);
      if (commandExit !== 0)
        log.error(
          io,
          `The command exited with code ${commandExit}. Analyzing the captured queries anyway.`,
        );
    }

    // 2. Captures.
    if (!existsSync(captureDir)) {
      throw new Error(
        `No captures at ${captureDir}. Set QUERYBUDGET_CAPTURE=1 on your test step (or use the "run" input) with the QueryBudget instrumentation installed.`,
      );
    }
    const { files, captures } = loadCaptures(captureDir);
    if (captures.length === 0)
      throw new Error(`No capture files in ${captureDir}. Is the instrumentation installed?`);
    log.info(
      io,
      `QueryBudget: ${files.length} capture file(s), ${captures.reduce((n, c) => n + c.queries.length, 0)} queries.`,
    );

    // 3. Plans: collect (EXPLAIN only, never ANALYZE) or read.
    let plans: PlansFile | null = null;
    const plansInput = getInput(io, 'plans');
    if (getBooleanInput(io, 'collect-plans', false)) {
      if (databaseUrl === '')
        throw new Error(
          'Input "collect-plans" needs "database-url" (pass it from a secret or the service container URL).',
        );
      const statements = new Map<string, Pick<Statement, 'sql' | 'tables'>>();
      for (const c of captures)
        for (const [fp, s] of Object.entries(c.statements)) statements.set(fp, s);
      const client = new pg.Client({
        connectionString: databaseUrl,
        application_name: 'querybudget-action',
      });
      try {
        await client.connect();
        plans = await collectPlans(client, statements, { includeRaw: false });
      } catch (error) {
        // The original error is deliberately not attached as `cause`: it may contain the connection string.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(
          `Plan collection failed: ${sanitize((error as Error).message, databaseUrl)}`,
        );
      } finally {
        await client.end().catch(() => undefined);
      }
      writeFileAtomic(at(plansInput || join(captureDir, 'plans.json')), stableStringify(plans));
      log.info(
        io,
        `QueryBudget: collected ${plans.plans.filter((p) => p.status === 'ok').length} plans from PostgreSQL ${plans.server.version}.`,
      );
    } else if (plansInput !== '') {
      plans = readJsonFile(at(plansInput), PlansFileSchema, 'plans file');
    }

    // 4. Baseline (committed file) or base (baseline file or base-branch captures).
    const baseInput = getInput(io, 'base');
    const baselineInput = getInput(io, 'baseline');
    let baseline: BaselineFile | null = null;
    const compareMode = baseInput !== '';
    if (compareMode) {
      const basePath = at(baseInput);
      if (!existsSync(basePath)) throw new Error(`Input "base" not found: ${basePath}`);
      baseline = loadBaselineOrCaptures(basePath, config);
    } else if (baselineInput !== 'false' && baselineInput !== 'none') {
      const path = at(baselineInput || config.compare.baseline);
      if (existsSync(path)) baseline = loadBaselineOrCaptures(path, config);
      else if (baselineInput !== '') throw new Error(`Input "baseline" not found: ${path}`);
    }

    // 5. Analyze and report.
    const report: Report = analyze({ captures, config, baseline, plans, omitKnown: compareMode });
    const reportPath = at(getInput(io, 'report') || join(config.capture.directory, 'report.json'));
    writeFileAtomic(reportPath, stableStringify(report));

    io.write(formatReportText(report, { color: false }));
    if (getBooleanInput(io, 'annotations', true)) {
      const annotations = formatGithubAnnotations(report);
      if (annotations !== '') io.write(annotations);
    }
    const markdown = formatReportMarkdown(report);
    if (getBooleanInput(io, 'summary', true)) appendSummary(io, markdown);

    if (getBooleanInput(io, 'comment', false)) {
      const pr = pullRequestFromEvent(io.env);
      if (pr === null) {
        log.info(io, 'QueryBudget: not a pull_request event; skipping the comment.');
      } else if (token === '') {
        log.warning(io, 'QueryBudget: "comment" is enabled but "github-token" is empty.');
      } else {
        try {
          const result = await upsertComment(pr, markdown, {
            token,
            apiUrl: io.env.GITHUB_API_URL ?? 'https://api.github.com',
            fetch: deps.fetch,
          });
          log.info(
            io,
            `QueryBudget: ${result.action} the pull request comment${result.url === null ? '' : ` ${result.url}`}.`,
          );
        } catch (error) {
          const status = error instanceof CommentError ? error.status : 0;
          const hint =
            status === 403 || status === 404
              ? ' The token needs `pull-requests: write`; pull requests from forks only get a read-only token, so the job summary is used instead.'
              : '';
          log.warning(
            io,
            `QueryBudget: could not comment on the pull request: ${(error as Error).message}.${hint}`,
          );
        }
      }
    }

    setOutput(io, 'status', report.status);
    setOutput(io, 'report', reportPath);
    setOutput(io, 'findings', report.findings.filter((f) => f.severity !== 'info').length);
    setOutput(io, 'n-plus-one', report.summary.nPlusOne);
    setOutput(io, 'budget-violations', report.summary.budgetViolations);
    setOutput(
      io,
      'regressions',
      report.summary.queryCountRegressions + report.summary.planRegressions,
    );
    setOutput(io, 'queries', report.summary.queries);

    if (report.status === 'failed')
      log.error(io, `QueryBudget failed: findings at or above "${config.failOn}".`);
    return report.status === 'failed' || commandExit !== 0 ? 1 : 0;
  } catch (error) {
    log.error(
      io,
      `QueryBudget: ${sanitize(error instanceof Error ? error.message : String(error), databaseUrl)}`,
    );
    return 1;
  }
}
