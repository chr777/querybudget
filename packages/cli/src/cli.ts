import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { QueryBudgetFileError, VERSION, type Config } from '@querybudget/core';
import { analyzeCommand } from './commands/analyze.js';
import { baselineCommand } from './commands/baseline.js';
import { captureCommand } from './commands/capture.js';
import { compareCommand } from './commands/compare.js';
import { initCommand } from './commands/init.js';
import { plansCommand } from './commands/plans.js';
import { reportCommand } from './commands/report.js';
import { CliError, EXIT, println, type CliContext } from './context.js';
import { REPORT_FORMATS, type ReportFormat } from './render.js';

const FAIL_ON = ['critical', 'error', 'warning', 'never'] as const;

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0)
    throw new InvalidArgumentError('Expected a positive integer.');
  return n;
}

const formatOption = () =>
  new Option('-f, --format <format>', 'output format').choices(REPORT_FORMATS).default('text');
const failOnOption = () =>
  new Option('--fail-on <severity>', 'lowest severity that fails (overrides config)').choices(
    FAIL_ON,
  );

interface ReportFlags {
  config?: string;
  format: ReportFormat;
  failOn?: Config['failOn'];
  out?: string;
  json?: string;
  verbose?: boolean;
  color?: boolean;
}

export function createProgram(ctx: CliContext, setExit: (code: number) => void): Command {
  const program = new Command();
  program
    .name('querybudget')
    .description(
      'Catch PostgreSQL performance regressions: N+1 queries, query budgets and execution plans.',
    )
    .version(VERSION, '-v, --version')
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({
      writeOut: (s) => ctx.stdout.write(s),
      writeErr: (s) => ctx.stderr.write(s),
    })
    .showHelpAfterError('(run querybudget --help for usage)');

  program
    .command('init')
    .description(
      'detect the project (Node.js/Python, drivers, ORMs, test runners) and write querybudget.config.json',
    )
    .option('--force', 'overwrite an existing querybudget.config.json')
    .option('--no-gitignore', 'do not add capture output to .gitignore')
    .option('--dry-run', 'print the configuration instead of writing it')
    .action((opts: { force?: boolean; gitignore?: boolean; dryRun?: boolean }) =>
      setExit(initCommand(ctx, opts)),
    );

  program
    .command('capture')
    .description('run a command (your test suite) with query capture enabled')
    .argument('<command...>', 'the command to run, after --')
    .option('-c, --config <file>', 'configuration file')
    .option('-d, --dir <directory>', 'output directory (default: capture.directory, .querybudget)')
    .option('--append', 'keep captures from earlier runs')
    .passThroughOptions()
    .action(async (command: string[], opts: { config?: string; dir?: string; append?: boolean }) =>
      setExit(await captureCommand(ctx, command, opts)),
    );

  program
    .command('analyze')
    .description('analyze captures: N+1 queries, budgets, baseline regressions and plans')
    .argument('[captures]', 'capture file or directory (default: capture.directory)')
    .option('-c, --config <file>', 'configuration file')
    .addOption(formatOption())
    .option(
      '--baseline <file>',
      'baseline to compare against (default: compare.baseline when it exists)',
    )
    .option('--no-baseline', 'ignore the baseline')
    .option(
      '--plans <file>',
      'plans from `querybudget plans` (default: <dir>/plans.json when it exists)',
    )
    .option('--no-plans', 'ignore collected plans')
    .addOption(failOnOption())
    .option('-o, --out <file>', 'write the formatted report to a file')
    .option('--json <file>', 'also write the JSON report to a file')
    .option('--verbose', 'include info-level findings')
    .option('--color', 'force colors')
    .option('--no-color', 'disable colors')
    .action(
      async (
        captures: string | undefined,
        opts: ReportFlags & { baseline?: string | false; plans?: string | false },
      ) => setExit(await analyzeCommand(ctx, captures, opts)),
    );

  program
    .command('plans')
    .description(
      'collect generic execution plans (EXPLAIN without executing) for captured statements',
    )
    .argument('[captures]', 'capture file or directory (default: capture.directory)')
    .option('-c, --config <file>', 'configuration file')
    .option('-o, --out <file>', 'output file (default: <dir>/plans.json)')
    .option(
      '--database-url-env <name>',
      'environment variable holding the connection string (default: QUERYBUDGET_DATABASE_URL, then DATABASE_URL)',
    )
    .option(
      '--refresh-statistics',
      'run ANALYZE on the captured tables first (needs MAINTAIN or ownership)',
    )
    .option('--statement-timeout <ms>', 'statement_timeout per EXPLAIN', positiveInt)
    .option('--lock-timeout <ms>', 'lock_timeout per EXPLAIN', positiveInt)
    .option('--no-raw', 'do not store the raw EXPLAIN JSON')
    .action(async (captures: string | undefined, opts: Parameters<typeof plansCommand>[2]) =>
      setExit(await plansCommand(ctx, captures, opts)),
    );

  program
    .command('baseline')
    .description('write a byte-stable baseline (query counts, plans, known findings) to commit')
    .argument('[captures]', 'capture file or directory (default: capture.directory)')
    .option('-c, --config <file>', 'configuration file')
    .option('-o, --out <file>', 'baseline file (default: compare.baseline)')
    .option('--plans <file>', 'plans to include (default: <dir>/plans.json when it exists)')
    .option('--no-plans', 'do not include plans')
    .option('--check', 'exit 1 if the baseline is missing or out of date instead of writing it')
    .action(
      async (
        captures: string | undefined,
        opts: { config?: string; out?: string; plans?: string | false; check?: boolean },
      ) => setExit(await baselineCommand(ctx, captures, opts)),
    );

  program
    .command('compare')
    .description('report only what changed against a base: a baseline file or base-branch captures')
    .argument('<base>', 'baseline file, or capture file/directory from the base branch')
    .argument('[head]', 'head captures (default: capture.directory)')
    .option('-c, --config <file>', 'configuration file')
    .addOption(formatOption())
    .option('--plans <file>', 'head plans')
    .option('--base-plans <file>', 'base plans (when the base is a capture directory)')
    .addOption(failOnOption())
    .option('-o, --out <file>', 'write the formatted report to a file')
    .option('--json <file>', 'also write the JSON report to a file')
    .option('--verbose', 'include info-level findings')
    .option('--color', 'force colors')
    .option('--no-color', 'disable colors')
    .action(
      async (
        base: string,
        head: string | undefined,
        opts: ReportFlags & { plans?: string | false; basePlans?: string },
      ) => setExit(await compareCommand(ctx, base, head, opts)),
    );

  program
    .command('report')
    .description('render a JSON report (from --json) as text, markdown or GitHub annotations')
    .argument('<report>', 'JSON report file')
    .addOption(formatOption())
    .option('-o, --out <file>', 'write to a file')
    .option('--verbose', 'include info-level findings')
    .option('--color', 'force colors')
    .option('--no-color', 'disable colors')
    .action(
      (
        report: string,
        opts: { format: ReportFormat; out?: string; verbose?: boolean; color?: boolean },
      ) => setExit(reportCommand(ctx, report, opts)),
    );

  return program;
}

/** Run the CLI and return the exit code (never calls process.exit). */
export async function run(argv: readonly string[], ctx: CliContext): Promise<number> {
  let code: number = EXIT.ok;
  const program = createProgram(ctx, (c) => {
    code = c;
  });
  try {
    await program.parseAsync([...argv], { from: 'user' });
    return code;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? EXIT.ok : EXIT.error;
    if (error instanceof CliError) {
      println(ctx.stderr, `querybudget: ${error.message}`);
      for (const line of error.details) println(ctx.stderr, `  ${line}`);
      return EXIT.error;
    }
    if (error instanceof QueryBudgetFileError) {
      println(ctx.stderr, `querybudget: ${error.message}`);
      return EXIT.error;
    }
    const message = error instanceof Error ? error.message : String(error);
    println(ctx.stderr, `querybudget: unexpected error: ${message}`);
    if (ctx.env.QUERYBUDGET_DEBUG === '1' && error instanceof Error && error.stack !== undefined)
      println(ctx.stderr, error.stack);
    else
      println(
        ctx.stderr,
        '  Set QUERYBUDGET_DEBUG=1 for a stack trace, and please report it: https://github.com/chr777/querybudget/issues',
      );
    return EXIT.error;
  }
}
