import {
  formatGithubAnnotations,
  formatReportMarkdown,
  formatReportText,
  stableStringify,
  type Report,
} from '@querybudget/core';
import { CliError, type Output } from './context.js';

export const REPORT_FORMATS = ['text', 'json', 'markdown', 'github'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export function parseFormat(value: string): ReportFormat {
  if ((REPORT_FORMATS as readonly string[]).includes(value)) return value as ReportFormat;
  throw new CliError(`Unknown format "${value}". Use one of: ${REPORT_FORMATS.join(', ')}.`);
}

export interface RenderOptions {
  readonly format: ReportFormat;
  readonly color: boolean;
  readonly verbose: boolean;
}

/**
 * Render a report. `github` prints the text report (for the log) followed by
 * workflow commands that GitHub turns into file annotations.
 */
export function renderReport(report: Report, options: RenderOptions): string {
  switch (options.format) {
    case 'json':
      return stableStringify(report);
    case 'markdown':
      return `${formatReportMarkdown(report)}\n`;
    case 'github': {
      const annotations = formatGithubAnnotations(report);
      const text = formatReportText(report, { color: false, verbose: options.verbose });
      return `${text}\n${annotations === '' ? '' : `${annotations}\n`}`;
    }
    case 'text':
      return `${formatReportText(report, { color: options.color, verbose: options.verbose })}\n`;
  }
}

/** --color/--no-color, then NO_COLOR / FORCE_COLOR (https://no-color.org), then whether stdout is a terminal. */
export function useColor(
  out: Output,
  flag: boolean | undefined,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (flag !== undefined) return flag;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') return true;
  return out.isTTY === true;
}
