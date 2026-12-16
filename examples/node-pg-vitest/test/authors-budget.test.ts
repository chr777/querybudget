import { afterAll, describe, expect, it } from 'vitest';
import { queryBudget, QueryBudgetError } from '@querybudget/vitest';
import { listAuthors, listAuthorsNaive } from '../src/authors.js';
import { createPool } from '../src/db.js';

// Explicit assertions: these fail the test run itself, with or without the CLI.
const pool = createPool();
afterAll(() => pool.end());

describe('listAuthors', () => {
  it('needs two queries however many authors there are', async () => {
    await expect(() => listAuthors(pool)).toRespectQueryBudget({ maxQueries: 2 });
    await expect(() => listAuthors(pool)).toHaveNoNPlusOne();
  });

  it('returns the same data as the naive version', async () => {
    const naive = await queryBudget({ maxQueries: 100 }, () => listAuthorsNaive(pool), {
      name: 'naive reference',
      nPlusOne: { enabled: false },
    });
    expect(await listAuthors(pool)).toEqual(naive);
  });
});

describe('listAuthorsNaive', () => {
  it('is reported as an N+1', async () => {
    const error = await queryBudget({ maxNPlusOne: 0 }, () => listAuthorsNaive(pool)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(QueryBudgetError);
    expect((error as QueryBudgetError).message).toContain('N+1');
  });
});
