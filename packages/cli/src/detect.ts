import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Support = 'supported' | 'partial' | 'unsupported';

export interface DetectedIntegration {
  readonly name: string;
  readonly ecosystem: 'node' | 'python';
  readonly support: Support;
  /** One line on how QueryBudget sees this library's queries. */
  readonly note: string;
}

export interface Detection {
  readonly node: {
    readonly packageManager: 'pnpm' | 'yarn' | 'npm' | 'bun';
    readonly testRunners: readonly string[];
  } | null;
  readonly python: { readonly manifest: string; readonly testRunners: readonly string[] } | null;
  readonly integrations: readonly DetectedIntegration[];
}

interface Rule {
  readonly name: string;
  readonly support: Support | ((has: (dep: string) => boolean) => Support);
  readonly note: string | ((has: (dep: string) => boolean) => string);
}

const NODE_RULES: Readonly<Record<string, Rule>> = {
  pg: {
    name: 'node-postgres (pg)',
    support: 'supported',
    note: 'instrumentPg(pg) records every query.',
  },
  '@prisma/client': {
    name: 'Prisma',
    support: (has) => (has('@prisma/adapter-pg') ? 'supported' : 'unsupported'),
    note: (has) =>
      has('@prisma/adapter-pg')
        ? 'Uses @prisma/adapter-pg, so queries go through pg and are captured.'
        : 'Without @prisma/adapter-pg, Prisma runs queries in its own engine where QueryBudget cannot see them. Switch to the pg driver adapter.',
  },
  'drizzle-orm': {
    name: 'Drizzle ORM',
    support: (has) => (has('pg') ? 'supported' : 'unsupported'),
    note: (has) =>
      has('pg')
        ? 'drizzle-orm/node-postgres runs on pg and is captured.'
        : 'Only the node-postgres driver (pg) is instrumented; postgres.js and serverless drivers are not.',
  },
  typeorm: {
    name: 'TypeORM',
    support: 'supported',
    note: 'The postgres driver uses pg; pass `driver: pg` so the instrumented module is used.',
  },
  knex: {
    name: 'Knex',
    support: 'partial',
    note: 'Uses pg, so queries are captured; not covered by the integration test suite yet.',
  },
  kysely: {
    name: 'Kysely',
    support: 'partial',
    note: 'PostgresDialect uses a pg Pool, so queries are captured; not covered by the integration test suite yet.',
  },
  sequelize: { name: 'Sequelize', support: 'partial', note: 'Uses pg internally; untested.' },
  '@mikro-orm/postgresql': {
    name: 'MikroORM',
    support: 'partial',
    note: 'Uses pg internally; untested.',
  },
  postgres: {
    name: 'postgres.js',
    support: 'unsupported',
    note: 'postgres.js is not instrumented yet. Use pg, or record queries manually with recordQuery().',
  },
  '@neondatabase/serverless': {
    name: 'Neon serverless driver',
    support: 'unsupported',
    note: 'Not instrumented. Use pg against a CI database for capture.',
  },
};

const PYTHON_RULES: Readonly<Record<string, Rule>> = {
  psycopg: {
    name: 'psycopg 3',
    support: 'supported',
    note: 'querybudget.psycopg.instrument(connection) records every query.',
  },
  'psycopg-binary': {
    name: 'psycopg 3',
    support: 'supported',
    note: 'querybudget.psycopg.instrument(connection) records every query.',
  },
  psycopg2: {
    name: 'psycopg2',
    support: 'partial',
    note: 'Captured through the Django or SQLAlchemy integration; no direct psycopg2 hook.',
  },
  'psycopg2-binary': {
    name: 'psycopg2',
    support: 'partial',
    note: 'Captured through the Django or SQLAlchemy integration; no direct psycopg2 hook.',
  },
  sqlalchemy: {
    name: 'SQLAlchemy',
    support: 'supported',
    note: 'querybudget.sqlalchemy.instrument(engine) uses engine events.',
  },
  django: {
    name: 'Django',
    support: 'supported',
    note: "Add 'querybudget.django' to INSTALLED_APPS; queries are captured with execute wrappers.",
  },
  asyncpg: {
    name: 'asyncpg',
    support: 'unsupported',
    note: 'Not instrumented directly; use SQLAlchemy events or record queries manually.',
  },
};

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function nodeDependencies(pkg: Record<string, unknown>): Set<string> {
  const deps = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const value = pkg[field];
    if (value !== null && typeof value === 'object')
      for (const name of Object.keys(value)) deps.add(name);
  }
  return deps;
}

function packageManager(
  dir: string,
  pkg: Record<string, unknown>,
): 'pnpm' | 'yarn' | 'npm' | 'bun' {
  const declared = typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (declared === 'pnpm' || declared === 'yarn' || declared === 'npm' || declared === 'bun')
    return declared;
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb'))) return 'bun';
  return 'npm';
}

/** PEP 503 normalisation, plus dropping extras and version specifiers. */
function pythonName(spec: string): string | null {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec);
  return match === null ? null : match[1]!.toLowerCase().replace(/[-_.]+/g, '-');
}

/**
 * Best-effort dependency names from pyproject.toml (PEP 621, Poetry, uv
 * dependency groups), requirements*.txt, setup.cfg and Pipfile. This scans
 * quoted strings and `name =` keys rather than parsing TOML fully: good
 * enough to suggest integrations, never used for anything security-relevant.
 */
function pythonDependencies(dir: string): { manifest: string | null; deps: Set<string> } {
  const deps = new Set<string>();
  let manifest: string | null = null;
  const files = readdirSync(dir).filter(
    (f) =>
      f === 'pyproject.toml' ||
      f === 'setup.cfg' ||
      f === 'Pipfile' ||
      /^requirements.*\.(txt|in)$/.test(f),
  );
  for (const file of files.sort()) {
    manifest ??= file;
    const text = readFileSync(join(dir, file), 'utf8');
    if (file.endsWith('.txt') || file.endsWith('.in')) {
      for (const line of text.split('\n')) {
        if (line.trim().startsWith('#') || line.trim().startsWith('-')) continue;
        const name = pythonName(line);
        if (name !== null) deps.add(name);
      }
      continue;
    }
    for (const m of text.matchAll(
      /["']([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:[<>=!~;].*?)?["']/g,
    )) {
      const name = pythonName(m[1]!);
      if (name !== null) deps.add(name);
    }
    for (const m of text.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/gm)) {
      const name = pythonName(m[1]!);
      if (name !== null) deps.add(name);
    }
  }
  return { manifest, deps };
}

function evaluate(
  rules: Readonly<Record<string, Rule>>,
  deps: Set<string>,
  ecosystem: 'node' | 'python',
): DetectedIntegration[] {
  const has = (dep: string) => deps.has(dep);
  const seen = new Set<string>();
  const out: DetectedIntegration[] = [];
  for (const [dep, rule] of Object.entries(rules)) {
    if (!deps.has(dep) || seen.has(rule.name)) continue;
    seen.add(rule.name);
    out.push({
      name: rule.name,
      ecosystem,
      support: typeof rule.support === 'function' ? rule.support(has) : rule.support,
      note: typeof rule.note === 'function' ? rule.note(has) : rule.note,
    });
  }
  return out;
}

export function detectProject(dir: string): Detection {
  const integrations: DetectedIntegration[] = [];
  let node: Detection['node'] = null;
  let python: Detection['python'] = null;

  const pkg = readJson(join(dir, 'package.json'));
  if (pkg !== null) {
    const deps = nodeDependencies(pkg);
    node = {
      packageManager: packageManager(dir, pkg),
      testRunners: ['vitest', 'jest'].filter((r) => deps.has(r)),
    };
    integrations.push(...evaluate(NODE_RULES, deps, 'node'));
  }

  const py = pythonDependencies(dir);
  if (py.manifest !== null) {
    python = {
      manifest: py.manifest,
      testRunners: py.deps.has('pytest') || py.deps.has('pytest-django') ? ['pytest'] : [],
    };
    integrations.push(...evaluate(PYTHON_RULES, py.deps, 'python'));
  }
  return { node, python, integrations };
}
