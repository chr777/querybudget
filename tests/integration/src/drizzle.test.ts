import { assertNoNPlusOne, queryBudget, trackQueries } from '@querybudget/core';
import { instrumentPg } from '@querybudget/pg';
import { eq, relations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { AUTHORS, newPool } from './db.js';

instrumentPg(pg);

const authors = pgTable('authors', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
});
const books = pgTable('books', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
  authorId: integer('author_id').notNull(),
});
const authorsRelations = relations(authors, ({ many }) => ({ books: many(books) }));
const booksRelations = relations(books, ({ one }) => ({
  author: one(authors, { fields: [books.authorId], references: [authors.id] }),
}));

const pool = newPool();
const db = drizzle(pool, { schema: { authors, books, authorsRelations, booksRelations } });

afterAll(async () => {
  await pool.end();
});

describe('Drizzle ORM (node-postgres driver)', () => {
  it('captures Drizzle queries through the pg driver', async () => {
    const { scope } = await trackQueries(() => db.select().from(authors).where(eq(authors.id, 1)));
    expect(scope.queries[0]?.analysis.normalized).toBe(
      'select "id", "name" from "authors" where "authors"."id" = $1',
    );
  });

  it('flags a lazy loop and passes relational eager loading', async () => {
    await expect(
      assertNoNPlusOne(async () => {
        const all = await db.select().from(authors);
        for (const a of all) await db.select().from(books).where(eq(books.authorId, a.id));
      }),
    ).rejects.toThrow(/N\+1 query on books/);

    const loaded = await queryBudget({ maxQueries: 1, maxNPlusOne: 0 }, () =>
      db.query.authors.findMany({ with: { books: true } }),
    );
    expect(loaded).toHaveLength(AUTHORS);
  });
});
