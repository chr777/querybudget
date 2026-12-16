import pg from 'pg';

/** Integration tests run against docker compose (port 54329) or $DATABASE_URL (CI). */
export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/querybudget';

export function newPool(max = 10): pg.Pool {
  return new pg.Pool({ connectionString: DATABASE_URL, max });
}

export const AUTHORS = 10;
export const BOOKS_PER_AUTHOR = 3;
