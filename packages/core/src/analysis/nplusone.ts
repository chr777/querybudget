import type { NPlusOneConfig } from '../model/config.js';
import type { Finding, Severity } from '../model/findings.js';
import { DATA_COMMANDS, WRITE_COMMANDS } from '../sql/classify.js';
import { findingId } from './ids.js';
import { isIgnored } from './ignore.js';
import type { ScopeTrace, TraceQuery } from './trace.js';

/** Kinds that count as N+1 for `maxNPlusOne` budgets. */
export const N_PLUS_ONE_KINDS: ReadonlySet<Finding['kind']> = new Set([
  'n-plus-one',
  'repeated-write',
]);

const ORM_HINT =
  'eager loading (Prisma `include`, Drizzle `with`, TypeORM `relations`, SQLAlchemy `selectinload`, Django `select_related`/`prefetch_related`)';

interface GroupSignals {
  readonly count: number;
  /** Distinct value sets, or null when values were not captured. */
  readonly distinct: number | null;
  readonly parent: TraceQuery | null;
  readonly parentMatch: boolean;
  readonly sameSite: boolean;
  readonly concurrent: boolean;
  readonly polling: boolean;
  readonly medianGapMs: number | null;
  readonly rereadsAfterWrites: boolean;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function coefficientOfVariation(values: readonly number[]): number {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return 0;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

function endOf(q: TraceQuery): number {
  return q.startMs + (q.durationMs ?? 0);
}

function signals(
  all: readonly TraceQuery[],
  group: readonly TraceQuery[],
  config: NPlusOneConfig,
): GroupSignals {
  const first = group[0] as TraceQuery;
  const hashes = group.map((q) => q.valuesHash);
  const distinct = hashes.every((h) => h !== null) ? new Set(hashes).size : null;

  // The query that produced the rows being iterated: nearest earlier SELECT with another fingerprint.
  let parent: TraceQuery | null = null;
  for (let i = all.indexOf(first) - 1; i >= 0; i--) {
    const q = all[i] as TraceQuery;
    if (q.statement.command === 'SELECT' && q.fingerprint !== first.fingerprint) {
      parent = q;
      break;
    }
  }
  const parentRows = parent?.rows ?? null;
  const parentMatch =
    parentRows !== null &&
    parentRows > 1 &&
    (parentRows === group.length || parentRows === distinct);

  const sites = group.map((q) => q.source).filter((s) => s !== null);
  const sameSite =
    sites.length > 0 && sites.every((s) => s.file === sites[0]?.file && s.line === sites[0]?.line);

  const gaps: number[] = [];
  let overlaps = 0;
  for (let i = 1; i < group.length; i++) {
    const gap = (group[i] as TraceQuery).startMs - endOf(group[i - 1] as TraceQuery);
    gaps.push(gap);
    if (gap < 0) overlaps++;
  }
  const concurrent = gaps.length > 0 && overlaps >= gaps.length / 2;
  const medianGapMs = gaps.length > 0 ? median(gaps) : null;
  const polling =
    distinct === 1 &&
    gaps.length >= 2 &&
    Math.min(...gaps) >= config.pollingMinIntervalMs &&
    coefficientOfVariation(gaps) <= 0.5;

  // Identical reads that each follow a write to a table they read are legitimate re-reads.
  let rereadsAfterWrites = false;
  if (distinct === 1 && !WRITE_COMMANDS.has(first.statement.command)) {
    const readTables = new Set(first.statement.tables);
    let separated = 0;
    let groupIndex = 1;
    let sawWrite = false;
    for (let i = all.indexOf(first) + 1; i < all.length && groupIndex < group.length; i++) {
      const q = all[i] as TraceQuery;
      if (q === group[groupIndex]) {
        if (sawWrite) separated++;
        sawWrite = false;
        groupIndex++;
      } else if (q.statement.writeTables.some((t) => readTables.has(t))) {
        sawWrite = true;
      }
    }
    rereadsAfterWrites = separated === group.length - 1;
  }

  return {
    count: group.length,
    distinct,
    parent,
    parentMatch,
    sameSite,
    concurrent,
    polling,
    medianGapMs,
    rereadsAfterWrites,
  };
}

function downgrade(s: Severity): Severity {
  return s === 'critical' ? 'error' : s === 'error' ? 'warning' : 'info';
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function describe(
  kind: Finding['kind'],
  sig: GroupSignals,
  group: readonly TraceQuery[],
): { title: string; message: string; remediation: string } {
  const st = (group[0] as TraceQuery).statement;
  const table = st.tables[0] ?? 'related';
  const site = group.find((q) => q.source !== null)?.source;
  const where = site === undefined || site === null ? '' : ` from ${site.file}:${site.line}`;
  const values =
    sig.distinct === null
      ? ''
      : ` with ${sig.distinct} different value set${sig.distinct === 1 ? '' : 's'}`;

  switch (kind) {
    case 'polling':
      return {
        title: 'Repeated query at a regular interval (polling)',
        message: `The same statement ran ${sig.count} times with identical values, about every ${round(sig.medianGapMs ?? 0)} ms${where}. This looks like intentional polling.`,
        remediation:
          'If this is expected, add an ignore rule for this fingerprint; otherwise consider LISTEN/NOTIFY or a longer interval.',
      };
    case 'repeated-query':
      return {
        title: 'Identical query repeated',
        message: `The same statement ran ${sig.count} times with identical values${where}, with no intervening writes to the tables it reads. Every execution after the first returned data the application already had.`,
        remediation:
          'Hoist the query out of the loop, or cache/memoise the result for the duration of the request.',
      };
    case 'repeated-write':
      return {
        title: `N+1 writes on ${table}`,
        message: `A ${st.command} on ${table} ran ${sig.count} times${values}${where}${sig.parentMatch ? `, once per row returned by the preceding query (${sig.parent?.rows ?? 0} rows)` : ''}. Each row costs a separate round trip.`,
        remediation:
          st.command === 'INSERT'
            ? 'Insert all rows in one statement: a multi-row VALUES list, INSERT … SELECT FROM unnest($1::type[], …), or COPY.'
            : `Apply the change to all rows at once, e.g. ${st.command} … WHERE id = ANY($1), or ${st.command} … FROM (VALUES …).`,
      };
    default: {
      const pattern = sig.parentMatch
        ? `, once per row returned by the preceding query (it returned ${sig.parent?.rows ?? 0} rows)`
        : '';
      const fanout = sig.concurrent
        ? ' The executions overlapped (concurrent fan-out), which also multiplies connection usage.'
        : '';
      const batched = st.batch
        ? ' Each execution is already a batch, so batches themselves are being issued in a loop.'
        : '';
      return {
        title: `N+1 query on ${table}`,
        message: `\`${st.sql}\` ran ${sig.count} times${values}${pattern}${where}.${fanout}${batched} This is the N+1 pattern: one round trip per item instead of one query for the whole set.`,
        remediation: st.batch
          ? 'Merge the batches into a single query (collect all keys first), or raise the batch size.'
          : `Load the ${table} rows in one query: use ${ORM_HINT}, or batch the lookups with \`WHERE … = ANY($1)\` / a DataLoader.`,
      };
    }
  }
}

export interface DetectOptions {
  /** Fingerprints already reported for a descendant scope. */
  readonly skip?: ReadonlySet<string>;
}

/** Detect N+1 and related repeated-query patterns in one scope. Pure and deterministic. */
export function detectNPlusOne(
  trace: ScopeTrace,
  config: NPlusOneConfig,
  options: DetectOptions = {},
): Finding[] {
  if (!config.enabled) return [];
  const data = trace.queries.filter(
    (q) =>
      DATA_COMMANDS.has(q.statement.command) &&
      !q.directives.includes('ignore') &&
      !q.directives.includes('ignore:n-plus-one'),
  );
  const groups = new Map<string, TraceQuery[]>();
  for (const q of data) {
    let g = groups.get(q.fingerprint);
    if (g === undefined) groups.set(q.fingerprint, (g = []));
    g.push(q);
  }

  const findings: Finding[] = [];
  for (const [fingerprint, group] of groups) {
    if (group.length < config.threshold || options.skip?.has(fingerprint) === true) continue;
    const st = (group[0] as TraceQuery).statement;
    const isWrite = WRITE_COMMANDS.has(st.command);
    if (isWrite && !config.includeWrites) continue;
    if (config.ignore.some((r) => isIgnored(r, { fingerprint, sql: st.sql, scope: trace.ref })))
      continue;

    const sig = signals(data, group, config);
    if (sig.rereadsAfterWrites) continue;

    const identical = sig.distinct === 1;
    const kind: Finding['kind'] = sig.polling
      ? 'polling'
      : isWrite
        ? identical
          ? 'repeated-query'
          : 'repeated-write'
        : identical
          ? 'repeated-query'
          : 'n-plus-one';

    let severity: Severity;
    if (kind === 'polling') severity = 'info';
    else if (kind === 'repeated-query') severity = 'warning';
    else {
      const critical =
        sig.count >= 4 * config.threshold || (sig.parentMatch && sig.count >= 2 * config.threshold);
      severity = critical ? 'critical' : 'error';
      if (st.batch) severity = downgrade(severity);
    }
    if (trace.scope.concurrent && severity !== 'info') severity = 'warning';

    const confidence =
      sig.distinct === null ? 'low' : sig.parentMatch || sig.sameSite ? 'high' : 'medium';
    const text = describe(kind, sig, group);
    const totalDuration = group.reduce((sum, q) => sum + (q.durationMs ?? 0), 0);
    const concurrentNote = trace.scope.concurrent
      ? ' Note: this scope overlapped other tests, so its queries may include theirs.'
      : '';

    findings.push({
      id: findingId(kind, trace.ref.key, fingerprint),
      kind,
      severity,
      title: text.title,
      message: text.message + concurrentNote,
      remediation: text.remediation,
      scope: trace.ref,
      fingerprint,
      sql: st.sql,
      executions: sig.count,
      impact: { avoidableQueries: sig.count - 1, totalDurationMs: round(totalDuration) },
      source: group.find((q) => q.source !== null)?.source ?? null,
      data: {
        confidence,
        distinctValues: sig.distinct,
        parentFingerprint: sig.parent?.fingerprint ?? null,
        parentRows: sig.parent?.rows ?? null,
        parentMatch: sig.parentMatch,
        sameCallSite: sig.sameSite,
        concurrent: sig.concurrent,
        medianGapMs: sig.medianGapMs === null ? null : round(sig.medianGapMs),
        threshold: config.threshold,
      },
    });
  }
  return findings;
}
