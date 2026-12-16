import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  analyze,
  BASELINE_FORMAT,
  buildBaseline,
  loadCaptures,
  tracesFromCapture,
  type BaselineFile,
  type Config,
} from '@querybudget/core';
import { CliError, EXIT, println, resolvePath, type CliContext } from '../context.js';
import { captureSet, optionalInput, projectConfig, readBaseline, readPlans } from '../inputs.js';
import { renderReport, useColor, type ReportFormat } from '../render.js';
import { writeOutput } from './analyze.js';

export interface CompareOptions {
  readonly config?: string;
  readonly format: ReportFormat;
  readonly plans?: string | false;
  readonly basePlans?: string;
  readonly failOn?: Config['failOn'];
  readonly out?: string;
  readonly json?: string;
  readonly verbose?: boolean;
  readonly color?: boolean;
}

function isBaselineFile(path: string): boolean {
  if (!statSync(path).isFile()) return false;
  try {
    return (
      (JSON.parse(readFileSync(path, 'utf8')) as { format?: unknown }).format === BASELINE_FORMAT
    );
  } catch {
    return false;
  }
}

/** A committed baseline file, or a capture file/directory from the base branch. */
function loadBase(
  ctx: CliContext,
  config: Config,
  base: string,
  basePlans: string | undefined,
): BaselineFile {
  const resolved = resolvePath(ctx, base);
  if (!existsSync(resolved)) throw new CliError(`Base not found: ${resolved}`);
  if (isBaselineFile(resolved)) {
    if (basePlans !== undefined)
      throw new CliError('--base-plans only applies when the base is a capture directory.');
    return readBaseline(ctx, resolved);
  }
  const { captures } = loadCaptures(resolved);
  if (captures.length === 0) throw new CliError(`No capture files in ${resolved}.`);
  const plans = basePlans === undefined ? null : readPlans(ctx, basePlans);
  const report = analyze({ captures, config, plans });
  return buildBaseline(captures.flatMap(tracesFromCapture), plans, report.findings);
}

/**
 * What changed between a base (baseline file or base-branch captures) and the
 * head captures: query count increases, plan regressions and findings that
 * do not exist in the base. Pre-existing problems are left out.
 */
export async function compareCommand(
  ctx: CliContext,
  base: string,
  head: string | undefined,
  options: CompareOptions,
): Promise<number> {
  const loaded = await projectConfig(ctx, options.config);
  const config: Config =
    options.failOn === undefined ? loaded.config : { ...loaded.config, failOn: options.failOn };
  const baseline = loadBase(ctx, config, base, options.basePlans);
  const { captures } = captureSet(ctx, config, head);
  const plans = optionalInput(ctx, options.plans, null, readPlans);
  if (plans !== null && baseline.plans.length === 0) {
    println(ctx.stderr, 'Note: the base has no plans, so plans are linted instead of compared.');
  }

  const report = analyze({ captures, config, baseline, plans, omitKnown: true });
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
  if (options.out === undefined) ctx.stdout.write(rendered);
  else writeOutput(ctx, options.out, rendered);
  return report.status === 'failed' ? EXIT.failed : EXIT.ok;
}
