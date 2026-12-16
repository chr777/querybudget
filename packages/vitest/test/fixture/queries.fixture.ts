// Run by ../setup.test.ts in a child Vitest process. Queries are simulated
// with recordQuery() so this needs no database.
import { recordQuery } from '@querybudget/core';
import { describe, expect, test } from 'vitest';
import '../../src/index.js';

const fakeQuery = (sql: string, params: unknown[] = []) =>
  Promise.resolve().then(() => recordQuery(sql, { integration: 'fake', params, rows: 1 }));

async function loadBooksOneByOne(authorIds: number[]): Promise<void> {
  await fakeQuery('SELECT id FROM authors');
  for (const id of authorIds) await fakeQuery('SELECT * FROM books WHERE author_id = $1', [id]);
}

describe('library', () => {
  test('loads books one by one', async () => {
    await loadBooksOneByOne([1, 2, 3, 4, 5, 6]);
  });

  test('loads books in one query', async () => {
    await fakeQuery('SELECT id FROM authors');
    await fakeQuery('SELECT * FROM books WHERE author_id = ANY($1)', [[1, 2, 3]]);
  });
});

test('toRespectQueryBudget passes within budget', async () => {
  await expect(() => fakeQuery('SELECT 1')).toRespectQueryBudget({ maxQueries: 1 });
});

test('toRespectQueryBudget fails over budget', async () => {
  await expect(() => loadBooksOneByOne([1, 2])).not.toRespectQueryBudget({ maxQueries: 2 });
  const error = await expect(() => loadBooksOneByOne([1, 2]))
    .toRespectQueryBudget({ maxQueries: 2 })
    .then(
      () => null,
      (e: unknown) => e as Error,
    );
  expect(error?.message).toMatch(/maxQueries/);
});

test('toHaveNoNPlusOne detects the loop', async () => {
  await expect(() => fakeQuery('SELECT * FROM authors')).toHaveNoNPlusOne();
  await expect(() => loadBooksOneByOne([1, 2, 3, 4, 5, 6])).not.toHaveNoNPlusOne();
});

describe.concurrent('concurrent tests are flagged', () => {
  test('two queries', async () => {
    await fakeQuery('SELECT 2');
    await new Promise((r) => setTimeout(r, 20));
    await fakeQuery('SELECT 2');
  });
  test('three queries', async () => {
    await fakeQuery('SELECT 3');
    await new Promise((r) => setTimeout(r, 10));
    await fakeQuery('SELECT 3');
    await fakeQuery('SELECT 3');
  });
});

test('a failing test is recorded as failed', async () => {
  await fakeQuery('SELECT 42');
  expect(1).toBe(2);
});
