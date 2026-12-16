import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigSchema, ReportSchema, VERSION } from '@querybudget/core';
import { afterEach, describe, expect, it } from 'vitest';
import { detectProject, sanitizeDatabaseError } from '../src/index.js';
import { batched, cli, exec, nPlusOne, tempDir, writeCapture } from './helpers.js';

const dirs: string[] = [];
function project(): string {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('querybudget (general)', () => {
  it('prints the version and help', async () => {
    const dir = project();
    expect(await cli(['--version'], { cwd: dir })).toMatchObject({
      code: 0,
      stdout: `${VERSION}\n`,
    });
    const help = await cli(['--help'], { cwd: dir });
    expect(help.code).toBe(0);
    for (const command of ['init', 'capture', 'analyze', 'plans', 'baseline', 'compare', 'report'])
      expect(help.stdout).toContain(command);
  });

  it('exits 2 on usage errors', async () => {
    const dir = project();
    expect((await cli(['frobnicate'], { cwd: dir })).code).toBe(2);
    expect((await cli(['analyze', '--format', 'xml'], { cwd: dir })).code).toBe(2);
    expect((await cli(['analyze', '--fail-on', 'sometimes'], { cwd: dir })).code).toBe(2);
  });
});

describe('querybudget init', () => {
  it('detects Node.js and Python stacks and writes a valid config', async () => {
    const dir = project();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { pg: '^8', 'drizzle-orm': '^0.45', '@prisma/client': '^7' },
        devDependencies: { vitest: '^5' },
      }),
    );
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    writeFileSync(
      join(dir, 'pyproject.toml'),
      '[project]\nname = "app"\ndependencies = ["Django>=5.2", "psycopg[binary]>=3.2", "SQLAlchemy ~= 2.0"]\n[dependency-groups]\ndev = ["pytest>=8"]\n',
    );
    writeFileSync(join(dir, '.gitignore'), 'node_modules/');

    const result = await cli(['init'], { cwd: dir });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Node.js project (pnpm, vitest)');
    expect(result.stdout).toContain('Python project (pyproject.toml, pytest)');
    expect(result.stdout).toMatch(/✓ Drizzle ORM/);
    expect(result.stdout).toMatch(/✗ Prisma: Without @prisma\/adapter-pg/);
    expect(result.stdout).toMatch(/✓ Django/);
    expect(result.stdout).toMatch(/✓ psycopg 3/);
    expect(result.stdout).toContain("'@querybudget/vitest/setup'");
    expect(result.stdout).toContain("'querybudget.django' to INSTALLED_APPS");

    const config = JSON.parse(
      readFileSync(join(dir, 'querybudget.config.json'), 'utf8'),
    ) as unknown;
    expect(ConfigSchema.safeParse(config).success).toBe(true);
    const gitignore = readFileSync(join(dir, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^node_modules\/\n\n# QueryBudget/);
    expect(gitignore).toContain('.querybudget/captures/');

    const again = await cli(['init'], { cwd: dir });
    expect(again.code).toBe(2);
    expect(again.stderr).toContain('already exists');
    expect((await cli(['init', '--force'], { cwd: dir })).code).toBe(0);
    expect(
      readFileSync(join(dir, '.gitignore'), 'utf8').match(/\.querybudget\/captures\//g),
    ).toHaveLength(1);
  });

  it('supports --dry-run and empty folders', async () => {
    const dir = project();
    const result = await cli(['init', '--dry-run'], { cwd: dir });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('no package.json or Python project manifest');
    expect(result.stdout).toContain('"$schema"');
    expect(existsSync(join(dir, 'querybudget.config.json'))).toBe(false);
  });

  it('reads requirements files and recognises Prisma with the pg adapter', () => {
    const dir = project();
    writeFileSync(
      join(dir, 'requirements-dev.txt'),
      '# deps\nsqlalchemy[asyncio]==2.1.0\n-r base.txt\npsycopg2-binary\n',
    );
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        dependencies: { '@prisma/client': '7', '@prisma/adapter-pg': '7', postgres: '3' },
      }),
    );
    const d = detectProject(dir);
    expect(d.integrations.map((i) => [i.name, i.support])).toEqual([
      ['Prisma', 'supported'],
      ['postgres.js', 'unsupported'],
      ['psycopg2', 'partial'],
      ['SQLAlchemy', 'supported'],
    ]);
  });
});

describe('querybudget analyze / baseline / compare / report', () => {
  it('analyzes captures with exit codes and formats', async () => {
    const dir = project();
    await writeCapture(join(dir, '.querybudget'), 'run', {
      'lists posts': nPlusOne,
      'lists posts fast': batched,
    });

    const text = await cli(['analyze'], { cwd: dir });
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('N+1 query on users');
    expect(text.stdout).toContain('Result: FAILED');
    expect(text.stderr).toContain('Analyzed 1 capture file (default configuration).');

    const json = await cli(['analyze', '--format', 'json'], { cwd: dir });
    const report = ReportSchema.parse(JSON.parse(json.stdout));
    expect(report.summary).toMatchObject({ scopes: 2, nPlusOne: 1 });

    expect((await cli(['analyze', '--fail-on', 'never'], { cwd: dir })).code).toBe(0);

    const github = await cli(['analyze', '-f', 'github'], { cwd: dir });
    expect(github.stdout).toMatch(
      /^::error file=packages\/cli\/test\/helpers\.ts,line=\d+,title=QueryBudget%3A N\+1 query on users::/m,
    );

    const md = await cli(
      ['analyze', '-f', 'markdown', '-o', 'out/report.md', '--json', 'out/report.json'],
      { cwd: dir },
    );
    expect(md.stdout).toBe('');
    expect(readFileSync(join(dir, 'out/report.md'), 'utf8')).toContain(
      '<!-- querybudget-report -->',
    );
    const rerender = await cli(['report', 'out/report.json', '-f', 'text'], { cwd: dir });
    expect(rerender.code).toBe(1);
    expect(rerender.stdout).toContain('N+1 query on users');
  });

  it('uses the configuration file and lets flags override it', async () => {
    const dir = project();
    await writeCapture(join(dir, 'qb'), 'run', { 'lists posts fast': batched });
    writeFileSync(
      join(dir, 'querybudget.config.json'),
      JSON.stringify({
        capture: { directory: 'qb' },
        budgets: { default: { maxQueries: 1 } },
        failOn: 'error',
      }),
    );
    const result = await cli(['analyze'], { cwd: dir });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Query budget exceeded: maxQueries');
    expect((await cli(['analyze', '--fail-on', 'critical'], { cwd: dir })).code).toBe(0);
  });

  it('reports missing, invalid and hostile inputs without leaking contents (exit 2)', async () => {
    const dir = project();
    const missing = await cli(['analyze'], { cwd: dir });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('querybudget capture -- <test command>');

    mkdirSync(join(dir, 'bad', 'captures'), { recursive: true });
    writeFileSync(
      join(dir, 'bad', 'captures', 'x.json'),
      JSON.stringify({ format: 'querybudget/capture', version: 1, secret: 'hunter2-password' }),
    );
    const invalid = await cli(['analyze', 'bad'], { cwd: dir });
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('Invalid capture file');
    expect(invalid.stderr).not.toContain('hunter2');

    writeFileSync(
      join(dir, 'querybudget.config.json'),
      JSON.stringify({ nPlusOne: { threshold: 1 } }),
    );
    const config = await cli(['analyze', 'bad'], { cwd: dir });
    expect(config.code).toBe(2);
    expect(config.stderr).toContain('nPlusOne.threshold');
  });

  it('writes a stable baseline, checks it and compares against it', async () => {
    const dir = project();
    await writeCapture(join(dir, '.querybudget'), 'run', {
      'lists posts': nPlusOne,
      'lists posts fast': batched,
    });
    const write = await cli(['baseline'], { cwd: dir });
    expect(write.code).toBe(0);
    expect(write.stdout).toContain('Baseline written (2 scopes, 0 plans, 1 known findings)');
    const path = join(dir, '.querybudget', 'baseline.json');
    const first = readFileSync(path, 'utf8');
    expect(first).not.toMatch(/durationMs|createdAt|startMs/);

    expect(await cli(['baseline', '--check'], { cwd: dir })).toMatchObject({ code: 0 });
    expect((await cli(['baseline'], { cwd: dir })).stdout).toContain('Baseline unchanged');
    expect(readFileSync(path, 'utf8')).toBe(first);

    // The analyzer marks the existing N+1 as known; compare leaves it out.
    const analyzed = await cli(['analyze'], { cwd: dir });
    expect(analyzed.stdout).toContain('(already in baseline)');
    const unchanged = await cli(['compare', '.querybudget/baseline.json'], { cwd: dir });
    expect(unchanged.code).toBe(0);
    expect(unchanged.stdout).toContain('Result: PASSED');

    // A pull request makes the fast path slow and adds a new N+1.
    await writeCapture(join(dir, '.querybudget'), 'run', {
      'lists posts': nPlusOne,
      'lists posts fast': () => {
        batched();
        for (let i = 0; i < 8; i++) exec('SELECT * FROM comments WHERE post_id = $1', [i]);
      },
    });
    expect((await cli(['baseline', '--check'], { cwd: dir })).code).toBe(1);
    const regressed = await cli(['compare', '.querybudget/baseline.json'], { cwd: dir });
    expect(regressed.code).toBe(1);
    expect(regressed.stdout).toContain('N+1 query on comments');
    expect(regressed.stdout).toContain('Query count increased');
    expect(regressed.stdout).not.toContain('N+1 query on users');
  });

  it('compares two capture directories (base branch vs pull request)', async () => {
    const dir = project();
    await writeCapture(join(dir, 'base'), 'run', { 'lists posts': batched });
    await writeCapture(join(dir, 'head'), 'run', { 'lists posts': nPlusOne });
    const result = await cli(['compare', 'base', 'head', '-f', 'json'], { cwd: dir });
    expect(result.code).toBe(1);
    const report = ReportSchema.parse(JSON.parse(result.stdout));
    expect(report.findings.map((f) => f.kind).sort()).toEqual([
      'n-plus-one',
      'query-count-regression',
    ]);
  });

  it('refuses a baseline from another fingerprint version', async () => {
    const dir = project();
    await writeCapture(join(dir, '.querybudget'), 'run', { 'lists posts': batched });
    await cli(['baseline'], { cwd: dir });
    const path = join(dir, '.querybudget', 'baseline.json');
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('"fingerprintVersion": 1', '"fingerprintVersion": 99'),
    );
    const result = await cli(['analyze'], { cwd: dir });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('fingerprint version 99');
  });
});

describe('querybudget capture', () => {
  it('runs the command with capture variables and propagates its exit code', async () => {
    const dir = project();
    mkdirSync(join(dir, '.querybudget', 'captures'), { recursive: true });
    writeFileSync(join(dir, '.querybudget', 'captures', 'stale.json'), '{}');
    const script = [
      "const fs = require('node:fs');",
      "fs.writeFileSync('env.json', JSON.stringify({ capture: process.env.QUERYBUDGET_CAPTURE, dir: process.env.QUERYBUDGET_DIR, run: process.env.QUERYBUDGET_RUN_ID }));",
      'process.exit(3);',
    ].join('\n');
    const result = await cli(['capture', '--', process.execPath, '-e', script], {
      cwd: dir,
      env: { PATH: process.env.PATH },
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('no queries were captured');
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    expect(env.capture).toBe('1');
    expect(env.dir).toBe(join(dir, '.querybudget'));
    expect(env.run).toMatch(/^[0-9a-f-]{36}$/);
    expect(existsSync(join(dir, '.querybudget', 'captures', 'stale.json'))).toBe(false);
  });

  it('reports a missing command', async () => {
    const dir = project();
    const result = await cli(['capture', '--', 'definitely-not-a-command-qb'], {
      cwd: dir,
      env: { PATH: process.env.PATH },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Command not found: definitely-not-a-command-qb');
  });
});

describe('querybudget plans (no database)', () => {
  it('requires the connection string in the environment', async () => {
    const dir = project();
    await writeCapture(join(dir, '.querybudget'), 'run', { 'lists posts': batched });
    const result = await cli(['plans'], { cwd: dir, env: {} });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('set QUERYBUDGET_DATABASE_URL or DATABASE_URL');
  });

  it('never prints the connection string or password', async () => {
    const dir = project();
    await writeCapture(join(dir, '.querybudget'), 'run', { 'lists posts': batched });
    const url = 'postgres://app_user:S3cr3t-pw@127.0.0.1:1/nowhere';
    const result = await cli(['plans', '--database-url-env', 'MY_DB'], {
      cwd: dir,
      env: { MY_DB: url },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Plan collection failed (database from MY_DB)');
    expect(result.stderr).not.toContain('S3cr3t');
    expect(result.stderr).not.toContain(url);
  });

  it('sanitizes driver errors', () => {
    const url = 'postgresql://bob:p%40ss@db.internal:5432/app';
    const error = Object.assign(
      new Error(`password authentication failed for user "bob" (p@ss) at ${url}`),
      { code: '28P01' },
    );
    const message = sanitizeDatabaseError(error, url);
    expect(message).not.toContain('p@ss');
    expect(message).not.toContain('db.internal');
    expect(message).toContain('SQLSTATE 28P01');
    expect(
      sanitizeDatabaseError(new Error('bad host=x password=abc'), 'host=x password=abc'),
    ).not.toContain('abc');
  });
});
