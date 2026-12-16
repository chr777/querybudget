import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Config, ConfigSchema } from '../model/config.js';
import { formatIssues, QueryBudgetFileError } from './errors.js';

export const CONFIG_FILES = [
  'querybudget.config.ts',
  'querybudget.config.mts',
  'querybudget.config.js',
  'querybudget.config.mjs',
  'querybudget.config.cjs',
  'querybudget.config.json',
] as const;

/** Find the nearest config file, searching upwards from `cwd` until a `.git` directory or the filesystem root. */
export function findConfigFile(cwd = process.cwd()): string | null {
  let dir = resolve(cwd);
  for (;;) {
    for (const name of CONFIG_FILES) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir || existsSync(join(dir, '.git'))) return null;
    dir = parent;
  }
}

export interface LoadedConfig {
  readonly config: Config;
  /** Absolute path of the file it came from, or null when defaults are used. */
  readonly path: string | null;
}

async function readRaw(path: string): Promise<unknown> {
  if (path.endsWith('.json')) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new QueryBudgetFileError(path, 'Config file is not valid JSON');
    }
  }
  try {
    const mod = (await import(pathToFileURL(path).href)) as { default?: unknown };
    return mod.default ?? mod;
  } catch (error) {
    const hint =
      path.endsWith('.ts') || path.endsWith('.mts')
        ? ' TypeScript config files need Node.js 22.18+ (built-in type stripping); use querybudget.config.mjs or .json otherwise.'
        : '';
    throw new QueryBudgetFileError(
      path,
      `Could not load config file (${(error as Error).message}).${hint}`,
    );
  }
}

/** Load and validate configuration. Missing file → defaults. */
export async function loadConfig(
  options: { path?: string; cwd?: string } = {},
): Promise<LoadedConfig> {
  const path =
    options.path === undefined
      ? findConfigFile(options.cwd)
      : resolve(options.cwd ?? process.cwd(), options.path);
  if (path === null) return { config: ConfigSchema.parse({}), path: null };
  if (!existsSync(path)) throw new QueryBudgetFileError(path, 'Config file not found');
  const raw = await readRaw(path);
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success)
    throw new QueryBudgetFileError(
      path,
      'Invalid QueryBudget configuration',
      formatIssues(parsed.error),
    );
  return { config: parsed.data, path };
}
