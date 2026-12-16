/**
 * The few GitHub Actions runtime features this action needs, implemented on
 * the documented file and workflow-command protocols (no @actions/* deps).
 * https://docs.github.com/actions/reference/workflow-commands-for-github-actions
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

export type Env = Readonly<Record<string, string | undefined>>;

export interface Io {
  readonly env: Env;
  write(line: string): void;
}

/** Input `name` as GitHub passes it: INPUT_<NAME> with spaces as underscores, upper-cased. */
export function getInput(io: Io, name: string): string {
  return (io.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
}

export function getBooleanInput(io: Io, name: string, fallback: boolean): boolean {
  const value = getInput(io, name).toLowerCase();
  if (value === '') return fallback;
  if (['true', 'yes', '1', 'on'].includes(value)) return true;
  if (['false', 'no', '0', 'off'].includes(value)) return false;
  throw new Error(`Input "${name}" must be true or false, got "${value}".`);
}

function escapeData(s: string): string {
  return s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/** Never print the value again in the log. */
export function mask(io: Io, secret: string): void {
  if (secret !== '') io.write(`::add-mask::${escapeData(secret)}`);
}

function appendKeyValue(path: string, name: string, value: string): void {
  const delimiter = `ghadelimiter_${randomUUID()}`;
  appendFileSync(path, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

export function setOutput(io: Io, name: string, value: string | number): void {
  const path = io.env.GITHUB_OUTPUT;
  if (path === undefined || path === '') {
    io.write(`::set-output name=${name}::${escapeData(String(value))}`);
    return;
  }
  appendKeyValue(path, name, String(value));
}

export function appendSummary(io: Io, markdown: string): boolean {
  const path = io.env.GITHUB_STEP_SUMMARY;
  if (path === undefined || path === '') return false;
  appendFileSync(path, `${markdown}\n`);
  return true;
}

export const log = {
  info: (io: Io, message: string) => io.write(message),
  warning: (io: Io, message: string) => io.write(`::warning::${escapeData(message)}`),
  error: (io: Io, message: string) => io.write(`::error::${escapeData(message)}`),
  group: (io: Io, title: string) => io.write(`::group::${escapeData(title)}`),
  endGroup: (io: Io) => io.write('::endgroup::'),
};
