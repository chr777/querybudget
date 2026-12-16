import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyze,
  buildBaseline,
  stableStringify,
  tracesFromCapture,
  writeFileAtomic,
} from '@querybudget/core';
import { CliError, EXIT, println, resolvePath, type CliContext } from '../context.js';
import { captureSet, optionalInput, projectConfig, readPlans } from '../inputs.js';

export interface BaselineOptions {
  readonly config?: string;
  readonly out?: string;
  readonly plans?: string | false;
  /** Exit 1 instead of writing when the committed baseline is out of date. */
  readonly check?: boolean;
}

export async function baselineCommand(
  ctx: CliContext,
  path: string | undefined,
  options: BaselineOptions,
): Promise<number> {
  const { config } = await projectConfig(ctx, options.config);
  const { captures } = captureSet(ctx, config, path);
  const plans = optionalInput(
    ctx,
    options.plans,
    join(config.capture.directory, 'plans.json'),
    readPlans,
  );
  const report = analyze({ captures, config, plans });
  const baseline = buildBaseline(captures.flatMap(tracesFromCapture), plans, report.findings);
  const content = stableStringify(baseline);
  const target = resolvePath(ctx, options.out ?? config.compare.baseline);
  const current = existsSync(target) ? readFileSync(target, 'utf8') : null;
  const summary = `${baseline.scopes.length} scopes, ${baseline.plans.length} plans, ${baseline.findings.length} known findings`;

  if (options.check === true) {
    if (current === content) {
      println(ctx.stdout, `Baseline is up to date (${summary}): ${target}`);
      return EXIT.ok;
    }
    println(
      ctx.stdout,
      current === null ? `Baseline missing: ${target}` : `Baseline is out of date: ${target}`,
    );
    println(ctx.stdout, 'Run `querybudget baseline` and commit the result.');
    return EXIT.failed;
  }
  if (baseline.scopes.length === 0)
    throw new CliError(
      'The captures contain no test or request scopes; refusing to write an empty baseline.',
    );
  writeFileAtomic(target, content);
  println(
    ctx.stdout,
    `${current === content ? 'Baseline unchanged' : 'Baseline written'} (${summary}): ${target}`,
  );
  return EXIT.ok;
}
