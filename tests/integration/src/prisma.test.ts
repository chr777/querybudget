import { assertNoNPlusOne, queryBudget, trackQueries } from '@querybudget/core';
import { instrumentPg } from '@querybudget/pg';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { AUTHORS, newPool } from './db.js';
import { PrismaClient } from './generated/prisma/client.js';

instrumentPg(pg);

// Prisma 7 sends SQL through the driver adapter, i.e. through this pg Pool.
const pool = newPool();
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

afterAll(async () => {
  await prisma.$disconnect();
  await pool.end();
});

describe('Prisma 7 (@prisma/adapter-pg)', () => {
  it('captures the SQL Prisma generates', async () => {
    const { scope } = await trackQueries(() => prisma.author.findUnique({ where: { id: 1 } }));
    const data = scope.queries.filter((q) => q.analysis.command === 'SELECT');
    expect(data).toHaveLength(1);
    expect(data[0]?.analysis.tables).toEqual(['public.authors']);
  });

  it('flags a findMany-per-row loop and passes `include`', async () => {
    await expect(
      assertNoNPlusOne(async () => {
        const authors = await prisma.author.findMany();
        for (const a of authors) await prisma.book.findMany({ where: { authorId: a.id } });
      }),
    ).rejects.toThrow(/N\+1 query on public\.books/);

    const loaded = await queryBudget({ maxQueries: 2, maxNPlusOne: 0 }, () =>
      prisma.author.findMany({ include: { books: true } }),
    );
    expect(loaded).toHaveLength(AUTHORS);
  });

  it('keeps concurrent Prisma calls in separate scopes', async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        trackQueries(async () => {
          for (let i = 0; i < n; i++) await prisma.book.findMany({ where: { authorId: i + 1 } });
        }),
      ),
    );
    expect(
      results.map(
        (r) => r.scope.allQueries().filter((q) => q.analysis.command === 'SELECT').length,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
