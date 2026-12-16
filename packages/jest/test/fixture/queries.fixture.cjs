// Queries are simulated with recordQuery() so this needs no database.
const { recordQuery } = require('@querybudget/core');

const fakeQuery = (sql, params = []) =>
  Promise.resolve().then(() => recordQuery(sql, { integration: 'fake', params, rows: 1 }));

async function loadBooksOneByOne(authorIds) {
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
  await expect(
    expect(() => loadBooksOneByOne([1, 2])).toRespectQueryBudget({ maxQueries: 2 }),
  ).rejects.toThrow(/maxQueries/);
});

test('toHaveNoNPlusOne detects the loop', async () => {
  await expect(() => fakeQuery('SELECT * FROM authors')).toHaveNoNPlusOne();
  await expect(() => loadBooksOneByOne([1, 2, 3, 4, 5, 6])).not.toHaveNoNPlusOne();
});

test('the matcher rejects non-functions', async () => {
  await expect(expect(42).toRespectQueryBudget({ maxQueries: 1 })).rejects.toThrow(
    /expects a function/,
  );
});
