import type { z } from 'zod';

/** A file failed validation. The message lists the offending paths, never file contents. */
export class QueryBudgetFileError extends Error {
  override readonly name = 'QueryBudgetFileError';
  readonly path: string;
  readonly issues: readonly string[];

  constructor(path: string, summary: string, issues: readonly string[] = []) {
    const detail =
      issues.length === 0
        ? ''
        : `\n${issues
            .slice(0, 10)
            .map((i) => `  - ${i}`)
            .join('\n')}${issues.length > 10 ? `\n  … ${issues.length - 10} more` : ''}`;
    super(`${summary}: ${path}${detail}`);
    this.path = path;
    this.issues = issues;
  }
}

export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map(
    (i) => `${i.path.length === 0 ? '(root)' : i.path.join('.')}: ${i.message}`,
  );
}
