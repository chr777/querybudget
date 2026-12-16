import type { Finding, Severity } from '../model/findings.js';
import type { Report } from '../model/report.js';
import { getColors, type Colors } from './colors.js';

export interface TextOptions {
  readonly color?: boolean;
  /** Include info-level findings (default false). */
  readonly verbose?: boolean;
  /** Maximum findings to print (default 50). */
  readonly limit?: number;
}

function label(severity: Severity, c: Colors): string {
  switch (severity) {
    case 'critical':
      return c.inverseRed(' CRITICAL ');
    case 'error':
      return c.red(c.bold('ERROR'));
    case 'warning':
      return c.yellow(c.bold('WARNING'));
    case 'info':
      return c.cyan('INFO');
  }
}

/**
 * Make text from capture files safe to print on one line. Captures can come
 * from untrusted code (a fork's pull request): a newline in a test name or a
 * quoted identifier could otherwise start a line with `::` and inject a
 * GitHub Actions workflow command, and ESC/CSI could rewrite the terminal.
 */
export function printable(text: string): string {
  return text.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ').replace(
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function scopeLabel(f: Finding): string {
  if (f.scope === null) return '';
  return f.scope.file === null ? f.scope.name : `${f.scope.file} > ${f.scope.name}`;
}

/** The finding with every free-text field made printable. */
function printableFinding(f: Finding): Finding {
  const p = printable;
  return {
    ...f,
    title: p(f.title),
    message: p(f.message),
    remediation: f.remediation === null ? null : p(f.remediation),
    sql: f.sql === null ? null : p(f.sql),
    fingerprint: f.fingerprint === null ? null : p(f.fingerprint),
    scope:
      f.scope === null
        ? null
        : {
            ...f.scope,
            name: p(f.scope.name),
            file: f.scope.file === null ? null : p(f.scope.file),
          },
    source: f.source === null ? null : { ...f.source, file: p(f.source.file) },
  };
}

export function formatFinding(finding: Finding, c: Colors = getColors(false)): string {
  const f = printableFinding(finding);
  const lines: string[] = [];
  const scope = scopeLabel(f);
  const known =
    (f.data.known === true ? c.dim(' (already in baseline)') : '') +
    (f.data.expected === true ? c.dim(' (expected by the test)') : '');
  lines.push(
    `${label(f.severity, c)}  ${c.bold(f.title)}${known}${scope === '' ? '' : c.dim(`  ${scope}`)}`,
  );
  lines.push(`  ${f.message}`);
  if (f.source !== null)
    lines.push(
      c.dim(
        `  at ${f.source.file}:${f.source.line}${f.source.column === null ? '' : `:${f.source.column}`}`,
      ),
    );
  if (f.sql !== null && !f.message.includes(f.sql)) lines.push(c.dim(`  SQL: ${f.sql}`));
  if (f.remediation !== null) lines.push(`  ${c.green('Fix:')} ${f.remediation}`);
  const facts: string[] = [];
  if (f.fingerprint !== null) facts.push(`fingerprint ${f.fingerprint}`);
  if (f.executions !== null) facts.push(`${f.executions} executions`);
  if (
    f.impact?.avoidableQueries !== null &&
    f.impact?.avoidableQueries !== undefined &&
    f.impact.avoidableQueries > 0
  ) {
    facts.push(`${f.impact.avoidableQueries} avoidable`);
  }
  if (f.impact?.totalDurationMs !== null && f.impact?.totalDurationMs !== undefined)
    facts.push(`${f.impact.totalDurationMs} ms`);
  if (typeof f.data.confidence === 'string') facts.push(`confidence ${f.data.confidence}`);
  if (facts.length > 0) lines.push(c.dim(`  ${facts.join(' · ')}`));
  return lines.join('\n');
}

function row(name: string, value: string): string {
  return `  ${name.padEnd(22)}${value}`;
}

/** Human-readable report for terminals and CI logs. */
export function formatReportText(report: Report, options: TextOptions = {}): string {
  const c = getColors(options.color ?? false);
  const s = report.summary;
  const out: string[] = [c.bold('QueryBudget Analysis'), ''];
  out.push(row('Scopes analysed', String(s.scopes)));
  out.push(
    row('Queries', `${s.queries} (${s.fingerprints} distinct statements, ${s.totalDurationMs} ms)`),
  );
  out.push(row('N+1 issues', String(s.nPlusOne)));
  out.push(row('Repeated queries', String(s.repeatedQueries)));
  out.push(row('Budget violations', String(s.budgetViolations)));
  out.push(row('Query count increases', String(s.queryCountRegressions)));
  out.push(
    row(
      'Plan regressions',
      `${s.planRegressions}${s.plansCompared > 0 ? ` (${s.plansCompared} plans compared)` : ''}`,
    ),
  );

  const visible = report.findings.filter((f) => options.verbose === true || f.severity !== 'info');
  const limit = options.limit ?? 50;
  if (visible.length > 0) out.push('');
  for (const f of visible.slice(0, limit)) out.push(formatFinding(f, c), '');
  if (visible.length > limit)
    out.push(c.dim(`… ${visible.length - limit} more findings (use --format json for all)`), '');
  if (visible.length === 0) out.push('');

  const counts = s.bySeverity;
  const tally = `${counts.critical} critical, ${counts.error} errors, ${counts.warning} warnings${counts.info > 0 ? `, ${counts.info} info` : ''}`;
  out.push(
    report.status === 'failed'
      ? `${c.bold('Result:')} ${c.red(c.bold('FAILED'))} (${tally}; failing on ${report.failOn} and above)`
      : `${c.bold('Result:')} ${c.green(c.bold('PASSED'))} (${tally})`,
  );
  return out.join('\n');
}
