import { createPool } from '../src/db.js';

export async function setup(): Promise<void> {
  const pool = createPool();
  try {
    await pool.query(`
      DROP TABLE IF EXISTS example_books, example_authors;
      CREATE TABLE example_authors (id int PRIMARY KEY, name text NOT NULL);
      CREATE TABLE example_books (
        id int PRIMARY KEY,
        author_id int NOT NULL REFERENCES example_authors (id),
        title text NOT NULL
      );
      CREATE INDEX ON example_books (author_id);
      INSERT INTO example_authors SELECT i, 'Author ' || i FROM generate_series(1, 8) i;
      INSERT INTO example_books SELECT i, 1 + (i % 8), 'Book ' || i FROM generate_series(1, 40) i;
    `);
  } finally {
    await pool.end();
  }
}
