import pg from 'pg';

export type Queryable = Pick<pg.Pool, 'query'>;

export function createPool(): pg.Pool {
  return new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/querybudget',
    max: 5,
  });
}
