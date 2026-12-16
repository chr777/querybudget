import { CliError, type CliContext } from './context.js';

/** Environment variables tried, in order, when no --database-url-env is given. */
export const DEFAULT_URL_VARIABLES = ['QUERYBUDGET_DATABASE_URL', 'DATABASE_URL'] as const;

/**
 * The connection string is only ever read from the environment: command-line
 * arguments are visible to other users in process listings and end up in
 * shell history and CI logs.
 */
export function databaseUrl(
  ctx: CliContext,
  variable: string | undefined,
): { url: string; variable: string } {
  const candidates = variable === undefined ? DEFAULT_URL_VARIABLES : [variable];
  for (const name of candidates) {
    const value = ctx.env[name];
    if (value !== undefined && value.trim() !== '') return { url: value, variable: name };
  }
  throw new CliError(
    `No database connection string: set ${candidates.join(' or ')} in the environment.`,
    [
      'The URL is read from the environment only, never from command-line arguments.',
      'Use a least-privilege role: plan collection needs SELECT on the captured tables, nothing else.',
    ],
  );
}

/** Remove anything resembling a connection string or password from an error message. */
export function sanitizeDatabaseError(error: unknown, url: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (url !== '') message = message.split(url).join('<database url>');
  try {
    const parsed = new URL(url);
    if (parsed.password !== '')
      message = message.split(decodeURIComponent(parsed.password)).join('***');
    if (parsed.username !== '')
      message = message.replaceAll(`"${decodeURIComponent(parsed.username)}"`, '"<user>"');
  } catch {
    // Not a URL (e.g. a libpq keyword string): rely on the generic patterns below.
  }
  message = message
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<database url>')
    .replace(/password=\S+/gi, 'password=***');
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)
    ? `${message} (SQLSTATE ${code})`
    : message;
}
