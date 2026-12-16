import { afterAll, describe, expect, it } from 'vitest';
import { renderAuthorsPage } from '../src/authors.js';
import { createPool } from '../src/db.js';

// An ordinary test with no QueryBudget assertions: `querybudget capture` records its
// queries and `querybudget analyze` checks them (N+1 detection + the budget rules in
// querybudget.config.json, which give "authors page*" tests a 2-query budget).
const pool = createPool();
afterAll(() => pool.end());

describe('authors page', () => {
  it('lists every author with their books', async () => {
    const authors = await renderAuthorsPage(pool);
    expect(authors).toHaveLength(8);
    expect(authors.every((a) => a.books.length === 5)).toBe(true);
  });
});
