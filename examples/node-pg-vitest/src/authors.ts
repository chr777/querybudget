import type { Queryable } from './db.js';

export interface Book {
  id: number;
  title: string;
}

export interface AuthorWithBooks {
  id: number;
  name: string;
  books: Book[];
}

interface AuthorRow {
  id: number;
  name: string;
}

/** The N+1: one query for the authors, then one more query per author. */
export async function listAuthorsNaive(db: Queryable): Promise<AuthorWithBooks[]> {
  const { rows: authors } = await db.query<AuthorRow>(
    'SELECT id, name FROM example_authors ORDER BY id',
  );
  const result: AuthorWithBooks[] = [];
  for (const author of authors) {
    const { rows: books } = await db.query<Book>(
      'SELECT id, title FROM example_books WHERE author_id = $1 ORDER BY id',
      [author.id],
    );
    result.push({ ...author, books });
  }
  return result;
}

/** The fix: load the books of every author on the page in one query and group them in memory. */
export async function listAuthors(db: Queryable): Promise<AuthorWithBooks[]> {
  const { rows: authors } = await db.query<AuthorRow>(
    'SELECT id, name FROM example_authors ORDER BY id',
  );
  const { rows: books } = await db.query<Book & { author_id: number }>(
    'SELECT id, title, author_id FROM example_books WHERE author_id = ANY($1::int[]) ORDER BY id',
    [authors.map((a) => a.id)],
  );
  const byAuthor = new Map<number, Book[]>(authors.map((a) => [a.id, []]));
  for (const { author_id, ...book } of books) byAuthor.get(author_id)?.push(book);
  return authors.map((a) => ({ ...a, books: byAuthor.get(a.id) ?? [] }));
}

/**
 * What the "page" uses. EXAMPLE_NAIVE=1 switches back to the N+1 so you can see
 * what `querybudget analyze` reports for a regression (see README.md).
 */
export function renderAuthorsPage(db: Queryable): Promise<AuthorWithBooks[]> {
  return process.env.EXAMPLE_NAIVE === '1' ? listAuthorsNaive(db) : listAuthors(db);
}
