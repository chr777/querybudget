import { assertNoNPlusOne, queryBudget, trackQueries } from '@querybudget/core';
import { instrumentPg } from '@querybudget/pg';
import pg from 'pg';
import { DataSource, EntitySchema } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTHORS, DATABASE_URL } from './db.js';

instrumentPg(pg);

interface Author {
  id: number;
  name: string;
  books?: Book[];
}
interface Book {
  id: number;
  title: string;
  author?: Author;
}

const AuthorEntity = new EntitySchema<Author>({
  name: 'Author',
  tableName: 'authors',
  columns: { id: { type: Number, primary: true }, name: { type: String } },
  relations: { books: { type: 'one-to-many', target: 'Book', inverseSide: 'author' } },
});
const BookEntity = new EntitySchema<Book>({
  name: 'Book',
  tableName: 'books',
  columns: { id: { type: Number, primary: true }, title: { type: String } },
  relations: {
    author: { type: 'many-to-one', target: 'Author', joinColumn: { name: 'author_id' } },
  },
});

// Passing the instrumented module as `driver` guarantees TypeORM uses that copy of pg.
const dataSource = new DataSource({
  type: 'postgres',
  url: DATABASE_URL,
  driver: pg,
  entities: [AuthorEntity, BookEntity],
});

beforeAll(async () => {
  await dataSource.initialize();
});
afterAll(async () => {
  await dataSource.destroy();
});

describe('TypeORM (pg driver)', () => {
  it('captures repository queries', async () => {
    const { scope } = await trackQueries(() =>
      dataSource.getRepository(AuthorEntity).findOneBy({ id: 1 }),
    );
    expect(scope.queries.some((q) => q.analysis.tables.includes('authors'))).toBe(true);
  });

  it('flags per-row lookups and passes `relations` eager loading', async () => {
    const authors = dataSource.getRepository(AuthorEntity);
    const books = dataSource.getRepository(BookEntity);
    await expect(
      assertNoNPlusOne(async () => {
        for (const a of await authors.find()) await books.find({ where: { author: { id: a.id } } });
      }),
    ).rejects.toThrow(/N\+1 query on books/);

    const loaded = await queryBudget({ maxQueries: 1, maxNPlusOne: 0 }, () =>
      authors.find({ relations: { books: true } }),
    );
    expect(loaded).toHaveLength(AUTHORS);
    expect(loaded[0]?.books).toHaveLength(3);
  });
});
