import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { analyze, type Config } from '@querybudget/core';
import { EXIT, println, resolvePath, type CliContext } from '../context.js';
import { captureSet, optionalInput, projectConfig, readBaseline, readPlans } from '../inputs.js';
import { renderReport, useColor, type ReportFormat } from '../render.js';

export interface AnalyzeOptions {
  readonly config?: string;
  readonly format: ReportFormat;
  readonly baseline?: string | false;
  readonly plans?: string | false;
  readonly failOn?: Config['failOn'];
  readonly out?: string;
  readonly json?: string;
  readonly verbose?: boolean;
  readonly color?: boolean;
}

export function writeOutput(ctx: CliContext, path: string, content: string): string {
  const target = resolvePath(ctx, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

export async function analyzeCommand(
  ctx: CliContext,
  path: string | undefined,
  options: AnalyzeOptions,
): Promise<number> {
  const loaded = await projectConfig(ctx, options.config);
  const config: Config =
    options.failOn === undefined ? loaded.config : { ...loaded.config, failOn: options.failOn };
  const { files, captures } = captureSet(ctx, config, path);
  const baseline = optionalInput(ctx, options.baseline, config.compare.baseline, readBaseline);
  const plans = optionalInput(
    ctx,
    options.plans,
    join(config.capture.directory, 'plans.json'),
    readPlans,
  );

  const report = analyze({ captures, config, baseline, plans });
  const rendered = renderReport(report, {
    format: options.format,
    color: options.out === undefined && useColor(ctx.stdout, options.color, ctx.env),
    verbose: options.verbose === true,
  });

  if (options.json !== undefined)
    writeOutput(
      ctx,
      options.json,
      renderReport(report, { format: 'json', color: false, verbose: false }),
    );
  if (options.out === undefined) {
    ctx.stdout.write(rendered);
  } else {
    const target = writeOutput(ctx, options.out, rendered);
    println(ctx.stderr, `Report written to ${target}`);
  }
  if (options.format === 'text' && options.out === undefined) {
    const inputs = [`${files.length} capture file${files.length === 1 ? '' : 's'}`];
    if (baseline !== null) inputs.push('baseline');
    if (plans !== null) inputs.push(`${plans.plans.length} plans`);
    println(
      ctx.stderr,
      `Analyzed ${inputs.join(', ')}${loaded.path === null ? ' (default configuration)' : ''}.`,
    );
  }
  return report.status === 'failed' ? EXIT.failed : EXIT.ok;
}
