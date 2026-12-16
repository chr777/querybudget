import { EXIT, type CliContext } from '../context.js';
import { readReport } from '../inputs.js';
import { renderReport, useColor, type ReportFormat } from '../render.js';
import { writeOutput } from './analyze.js';

export interface ReportOptions {
  readonly format: ReportFormat;
  readonly out?: string;
  readonly verbose?: boolean;
  readonly color?: boolean;
}

/** Re-render a JSON report (from `analyze --json`) in another format. */
export function reportCommand(ctx: CliContext, path: string, options: ReportOptions): number {
  const report = readReport(ctx, path);
  const rendered = renderReport(report, {
    format: options.format,
    color: options.out === undefined && useColor(ctx.stdout, options.color, ctx.env),
    verbose: options.verbose === true,
  });
  if (options.out === undefined) ctx.stdout.write(rendered);
  else writeOutput(ctx, options.out, rendered);
  return report.status === 'failed' ? EXIT.failed : EXIT.ok;
}
