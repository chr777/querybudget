import pg from 'pg';
import { AUTHORS, BOOKS_PER_AUTHOR, DATABASE_URL } from './db.js';

/** Create and seed the shared fixture tables once per test run. */
export default async function setup(): Promise<void> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `Integration tests need PostgreSQL at ${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}. Start it with "pnpm db:up". (${(error as Error).message})`,
      { cause: error },
    );
  }
  try {
    await client.query(`
      DROP TABLE IF EXISTS books, authors CASCADE;
      CREATE TABLE authors (id int PRIMARY KEY, name text NOT NULL);
      CREATE TABLE books (id int PRIMARY KEY, title text NOT NULL, author_id int NOT NULL REFERENCES authors(id));
      CREATE INDEX books_author_id_idx ON books (author_id);
    `);
    await client.query(
      `INSERT INTO authors (id, name) SELECT g, 'Author ' || g FROM generate_series(1, $1::int) g`,
      [AUTHORS],
    );
    await client.query(
      `INSERT INTO books (id, title, author_id)
       SELECT g, 'Book ' || g, ((g - 1) / $2::int) + 1 FROM generate_series(1, $1::int * $2::int) g`,
      [AUTHORS, BOOKS_PER_AUTHOR],
    );
    await client.query('ANALYZE authors; ANALYZE books;');
  } finally {
    await client.end();
  }
}
