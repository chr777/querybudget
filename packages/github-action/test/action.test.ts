import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCapture,
  COMMENT_MARKER,
  recordQuery,
  resetRuntime,
  ReportSchema,
  serializeCapture,
  trackQueries,
  writeFileAtomic,
} from '@querybudget/core';
import { afterEach, describe, expect, it } from 'vitest';
import { runAction, type FetchLike } from '../src/index.js';

const exec = (sql: string, params: unknown[] = [], rows = 1) =>
  recordQuery(sql, { integration: 'test', params, rows });
const nPlusOne = () => {
  exec('SELECT * FROM posts LIMIT $1', [10], 10);
  for (let i = 0; i < 10; i++) exec('SELECT * FROM users WHERE id = $1', [i]);
};
const batched = () => {
  exec('SELECT * FROM posts LIMIT $1', [10], 10);
  exec('SELECT * FROM users WHERE id = ANY($1)', [[1, 2]], 2);
};

async function writeCapture(dir: string, body: () => void): Promise<void> {
  resetRuntime();
  const { scope } = await trackQueries(body, {
    name: 'lists posts',
    kind: 'test',
    file: 'test/posts.test.ts',
  });
  writeFileAtomic(join(dir, 'captures', 'run.json'), serializeCapture(buildCapture([scope])));
  resetRuntime();
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'qb-action-'));
  dirs.push(root);
  const files = {
    output: join(root, 'gh-output'),
    summary: join(root, 'gh-summary'),
    event: join(root, 'event.json'),
  };
  writeFileSync(files.output, '');
  writeFileSync(files.summary, '');
  return { root, files };
}

function actionEnv(
  root: string,
  files: { output: string; summary: string; event: string },
  inputs: Record<string, string>,
) {
  const env: Record<string, string> = {
    GITHUB_WORKSPACE: root,
    GITHUB_OUTPUT: files.output,
    GITHUB_STEP_SUMMARY: files.summary,
    GITHUB_REPOSITORY: 'acme/shop',
    GITHUB_API_URL: 'https://api.github.test',
    INPUT_ANNOTATIONS: 'true',
    INPUT_SUMMARY: 'true',
    INPUT_COMMENT: 'false',
    'INPUT_COLLECT-PLANS': 'false',
    'INPUT_GITHUB-TOKEN': 'ghs_test_token_value',
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  return env;
}

function outputs(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /^(.+?)<<(ghadelimiter_[0-9a-f-]+)\n([\s\S]*?)\n\2$/gm;
  for (const m of readFileSync(path, 'utf8').matchAll(re)) out[m[1]!] = m[3]!;
  return out;
}

async function act(
  env: Record<string, string>,
  fetch: FetchLike = () => Promise.reject(new Error('no network')),
) {
  const lines: string[] = [];
  const code = await runAction({ io: { env, write: (l) => lines.push(l) }, fetch });
  return { code, log: lines.join('\n') };
}

describe('GitHub Action', () => {
  it('analyzes captures, annotates, writes the summary, outputs and JSON report', async () => {
    const { root, files } = workspace();
    await writeCapture(join(root, '.querybudget'), nPlusOne);
    const { code, log } = await act(actionEnv(root, files, {}));
    expect(code).toBe(1);
    expect(log).toContain('::add-mask::ghs_test_token_value');
    expect(log).toMatch(
      /^::error file=packages\/github-action\/test\/action\.test\.ts,line=\d+,title=QueryBudget%3A N\+1 query on users::/m,
    );
    expect(log).toContain('::error::QueryBudget failed: findings at or above "error".');
    expect(readFileSync(files.summary, 'utf8')).toContain(COMMENT_MARKER);
    const out = outputs(files.output);
    expect(out).toMatchObject({
      status: 'failed',
      'n-plus-one': '1',
      findings: '1',
      regressions: '0',
      queries: '11',
    });
    expect(ReportSchema.parse(JSON.parse(readFileSync(out.report!, 'utf8'))).status).toBe('failed');
  });

  it('respects fail-on and the annotation/summary switches', async () => {
    const { root, files } = workspace();
    await writeCapture(join(root, '.querybudget'), nPlusOne);
    const { code, log } = await act(
      actionEnv(root, files, { 'fail-on': 'never', annotations: 'false', summary: 'false' }),
    );
    expect(code).toBe(0);
    expect(log).not.toMatch(/^::error file=/m);
    expect(readFileSync(files.summary, 'utf8')).toBe('');
    expect((await act(actionEnv(root, files, { 'fail-on': 'sometimes' }))).log).toContain(
      'Input "fail-on" must be one of',
    );
  });

  it('runs the test command with capture enabled and fails when it fails', async () => {
    const { root, files } = workspace();
    const seen: Record<string, string | undefined>[] = [];
    const lines: string[] = [];
    const code = await runAction({
      io: { env: actionEnv(root, files, { run: 'npm test' }), write: (l) => lines.push(l) },
      fetch: () => Promise.reject(new Error('no network')),
      runCommand: async (command, cwd, env) => {
        seen.push({ command, cwd, capture: env.QUERYBUDGET_CAPTURE, dir: env.QUERYBUDGET_DIR });
        await writeCapture(join(root, '.querybudget'), batched);
        return 2;
      },
    });
    expect(seen).toEqual([
      { command: 'npm test', cwd: root, capture: '1', dir: join(root, '.querybudget') },
    ]);
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('The command exited with code 2');
    expect(outputs(files.output).status).toBe('passed');
  });

  it('compare mode reports only changes against base-branch captures', async () => {
    const { root, files } = workspace();
    await writeCapture(join(root, 'base'), nPlusOne);
    await writeCapture(join(root, '.querybudget'), nPlusOne);
    const same = await act(actionEnv(root, files, { base: 'base' }));
    expect(same.code).toBe(0);
    expect(same.log).toContain('Result: PASSED');

    await writeCapture(join(root, 'base'), batched);
    const worse = await act(actionEnv(root, files, { base: 'base' }));
    expect(worse.code).toBe(1);
    expect(worse.log).toContain('Query count increased');
  });

  it('creates, then updates, a single pull request comment', async () => {
    const { root, files } = workspace();
    writeFileSync(files.event, JSON.stringify({ pull_request: { number: 42 } }));
    await writeCapture(join(root, '.querybudget'), nPlusOne);
    const calls: { method: string; url: string; auth: string | undefined }[] = [];
    let existing: { id: number; body: string }[] = [{ id: 1, body: 'LGTM' }];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ method: init.method, url, auth: init.headers.authorization });
      if (init.method === 'GET') return { ok: true, status: 200, json: async () => existing };
      existing = [...existing, { id: 7, body: JSON.parse(init.body ?? '{}').body as string }];
      return {
        ok: true,
        status: init.method === 'POST' ? 201 : 200,
        json: async () => ({ html_url: 'https://github.test/c/7' }),
      };
    };
    const env = { ...actionEnv(root, files, { comment: 'true' }), GITHUB_EVENT_PATH: files.event };
    expect((await act(env, fetch)).log).toContain('created the pull request comment');
    expect((await act(env, fetch)).log).toContain('updated the pull request comment');
    expect(
      calls.map(
        (c) => `${c.method} ${c.url.replace('https://api.github.test/repos/acme/shop', '')}`,
      ),
    ).toEqual([
      'GET /issues/42/comments?per_page=100&page=1',
      'POST /issues/42/comments',
      'GET /issues/42/comments?per_page=100&page=1',
      'PATCH /issues/comments/7',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer ghs_test_token_value')).toBe(true);
  });

  it('degrades to a warning when the token cannot comment (fork pull requests)', async () => {
    const { root, files } = workspace();
    writeFileSync(files.event, JSON.stringify({ pull_request: { number: 5 } }));
    await writeCapture(join(root, '.querybudget'), batched);
    const env = { ...actionEnv(root, files, { comment: 'true' }), GITHUB_EVENT_PATH: files.event };
    const { code, log } = await act(env, async () => ({
      ok: false,
      status: 403,
      json: async () => ({}),
    }));
    expect(code).toBe(0);
    expect(log).toMatch(/::warning::QueryBudget: could not comment.*pull-requests: write/);
    expect(log).not.toContain('Bearer');
  });

  it('fails clearly without captures and never prints the database URL', async () => {
    const { root, files } = workspace();
    const missing = await act(actionEnv(root, files, {}));
    expect(missing.code).toBe(1);
    expect(missing.log).toContain('::error::QueryBudget: No captures at');

    await writeCapture(join(root, '.querybudget'), batched);
    const url = 'postgres://ci:Very-Secret-9@127.0.0.1:1/app';
    const failed = await act(
      actionEnv(root, files, { 'collect-plans': 'true', 'database-url': url }),
    );
    expect(failed.code).toBe(1);
    expect(failed.log).toContain(`::add-mask::${url}`);
    expect(failed.log.replace(`::add-mask::${url}`, '')).not.toContain('Very-Secret-9');
    expect(failed.log).toContain('Plan collection failed');
  });

  it('the committed bundle runs as GitHub would run it', () => {
    const { root, files } = workspace();
    const bundle = fileURLToPath(new URL('../dist/index.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [bundle], {
      env: { ...actionEnv(root, files, {}), PATH: process.env.PATH },
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::QueryBudget: No captures at');
  });
});

describe('action.yml', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const source = readFileSync(join(root, 'packages/github-action/src/run.ts'), 'utf8');

  it('is valid YAML that declares exactly the inputs and outputs the code uses', async () => {
    const { parse } = await import('yaml');
    const action = parse(readFileSync(join(root, 'action.yml'), 'utf8'), {
      strict: true,
      uniqueKeys: true,
    }) as {
      inputs: Record<string, { description: string; default?: string }>;
      outputs: Record<string, { description: string }>;
      runs: { using: string; main: string };
    };
    const used = (fn: string) =>
      new Set(
        [...source.matchAll(new RegExp(`${fn}\\(\\s*io,\\s*'([a-z-]+)'`, 'g'))].map((m) => m[1]),
      );
    const inputs = new Set([...used('getInput'), ...used('getBooleanInput')]);
    expect(new Set(Object.keys(action.inputs))).toEqual(inputs);
    expect(new Set(Object.keys(action.outputs))).toEqual(used('setOutput'));
    for (const [name, input] of Object.entries(action.inputs)) {
      expect(typeof input.description, name).toBe('string');
      expect(typeof (input.default ?? ''), name).toBe('string');
    }
    expect(action.runs.using).toBe('node24');
    expect(readFileSync(join(root, action.runs.main), 'utf8').length).toBeGreaterThan(1000);
  });
});
