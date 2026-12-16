import type { Finding } from '../model/findings.js';
import type { Report } from '../model/report.js';

function escapeData(s: string): string {
  return s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeProperty(s: string): string {
  return escapeData(s).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

function command(f: Finding): string {
  const level =
    f.severity === 'critical' || f.severity === 'error'
      ? 'error'
      : f.severity === 'warning'
        ? 'warning'
        : 'notice';
  const props: string[] = [];
  const file = f.source?.file ?? f.scope?.file ?? null;
  if (file !== null) props.push(`file=${escapeProperty(file)}`);
  if (f.source !== null) props.push(`line=${f.source.line}`);
  props.push(`title=${escapeProperty(`QueryBudget: ${f.title}`)}`);
  const body = [f.message, f.remediation === null ? '' : `Fix: ${f.remediation}`]
    .filter((x) => x !== '')
    .join('\n');
  return `::${level} ${props.join(',')}::${escapeData(body)}`;
}

/** GitHub Actions workflow commands (`::error file=…::…`) for findings, warnings and above. */
export function formatGithubAnnotations(report: Report, limit = 50): string {
  return report.findings
    .filter((f) => f.severity !== 'info')
    .slice(0, limit)
    .map(command)
    .join('\n');
}
