import { createHash } from 'node:crypto';

/** Stable identifier for a finding: same problem in the same scope → same id across runs. */
export function findingId(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 12);
}
