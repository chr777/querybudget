import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILES, stableStringify } from '@querybudget/core';
import { CliError, EXIT, println, type CliContext } from '../context.js';
import { detectProject, type Detection } from '../detect.js';

export const CONFIG_SCHEMA_URL =
  'https://raw.githubusercontent.com/chr777/querybudget/main/packages/core/schemas/config.schema.json';

const GITIGNORE_ENTRIES = [
  '.querybudget/captures/',
  '.querybudget/plans.json',
  '.querybudget/report.*',
];

export interface InitOptions {
  readonly force?: boolean;
  readonly gitignore?: boolean;
  readonly dryRun?: boolean;
}

export function initialConfig(): Record<string, unknown> {
  return {
    $schema: CONFIG_SCHEMA_URL,
    nPlusOne: { threshold: 5 },
    budgets: {
      // Applies to every test and request scope; tighten per area with rules.
      default: { maxQueriesPerFingerprint: { warn: 10 } },
      rules: [],
    },
    compare: { baseline: '.querybudget/baseline.json', newFindingsOnly: false },
    failOn: 'error',
  };
}

function nextSteps(d: Detection): string[] {
  const steps: string[] = [];
  const node = d.integrations.filter((i) => i.ecosystem === 'node');
  const python = d.integrations.filter((i) => i.ecosystem === 'python');
  if (d.node !== null && node.some((i) => i.support !== 'unsupported')) {
    const runner = d.node.testRunners[0];
    steps.push(
      `Node.js: install the packages (see the README: they are not on npm yet), then call instrumentPg(pg) once before creating pools.`,
    );
    if (runner === 'vitest')
      steps.push(`Vitest: add '@querybudget/vitest/setup' to test.setupFiles.`);
    if (runner === 'jest') steps.push(`Jest: add '@querybudget/jest/setup' to setupFilesAfterEnv.`);
  }
  if (d.python !== null && python.some((i) => i.support !== 'unsupported')) {
    steps.push(
      `Python: install the querybudget package; the pytest plugin activates with --querybudget or QUERYBUDGET_CAPTURE=1.`,
    );
    if (python.some((i) => i.name === 'Django'))
      steps.push(`Django: add 'querybudget.django' to INSTALLED_APPS.`);
    if (python.some((i) => i.name === 'SQLAlchemy'))
      steps.push(`SQLAlchemy: call querybudget.sqlalchemy.instrument(engine).`);
    if (python.some((i) => i.name === 'psycopg 3'))
      steps.push(`psycopg: call querybudget.psycopg.instrument(conn) (or instrument_class()).`);
  }
  steps.push(
    'Run your tests through `querybudget capture -- <test command>`, then `querybudget analyze`.',
  );
  steps.push(
    'Commit a baseline with `querybudget baseline` to catch regressions in pull requests.',
  );
  return steps;
}

export function initCommand(ctx: CliContext, options: InitOptions): number {
  const existing = CONFIG_FILES.map((f) => join(ctx.cwd, f)).find((f) => existsSync(f));
  const target = join(ctx.cwd, 'querybudget.config.json');
  if (existing !== undefined && options.force !== true) {
    throw new CliError(`A configuration file already exists: ${existing}`, [
      'Use --force to overwrite querybudget.config.json.',
    ]);
  }
  const detection = detectProject(ctx.cwd);
  const out = ctx.stdout;

  println(out, 'Detected:');
  if (detection.node === null && detection.python === null)
    println(out, '  no package.json or Python project manifest');
  if (detection.node !== null) {
    const runners = detection.node.testRunners.join(', ') || 'no Vitest/Jest';
    println(out, `  Node.js project (${detection.node.packageManager}, ${runners})`);
  }
  if (detection.python !== null) {
    println(
      out,
      `  Python project (${detection.python.manifest}${detection.python.testRunners.length > 0 ? ', pytest' : ''})`,
    );
  }
  const marks = { supported: '✓', partial: '~', unsupported: '✗' } as const;
  for (const i of detection.integrations)
    println(out, `  ${marks[i.support]} ${i.name}: ${i.note}`);
  if (detection.integrations.length === 0)
    println(out, '  no supported PostgreSQL driver or ORM found in the dependencies');
  println(out);

  const content = stableStringify(initialConfig());
  if (options.dryRun === true) {
    println(out, `Would write ${target}:`);
    out.write(content);
  } else {
    writeFileSync(target, content);
    println(out, `Wrote ${target}`);
    if (options.gitignore !== false) {
      const ignorePath = join(ctx.cwd, '.gitignore');
      const current = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : '';
      const missing = GITIGNORE_ENTRIES.filter((e) => !current.split(/\r?\n/).includes(e));
      if (missing.length > 0) {
        const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
        appendFileSync(
          ignorePath,
          `${prefix}\n# QueryBudget (the baseline is meant to be committed)\n${missing.join('\n')}\n`,
        );
        println(out, `Added ${missing.length} entries to .gitignore`);
      }
    }
  }
  println(out);
  println(out, 'Next steps:');
  for (const [n, step] of nextSteps(detection).entries()) println(out, `  ${n + 1}. ${step}`);
  return EXIT.ok;
}
