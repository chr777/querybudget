import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BaselineFileSchema,
  CaptureFileSchema,
  ConfigSchema,
  PlansFileSchema,
  ReportSchema,
  stableStringify,
} from '../src/index.js';

const BASE = 'https://raw.githubusercontent.com/chr777/querybudget/main/packages/core/schemas';

/** Published JSON Schemas; regenerate with QB_UPDATE_SCHEMAS=1 pnpm test schemas. */
const SCHEMAS = {
  // The config is written by people: describe the input form (defaults optional).
  'config.schema.json': { schema: ConfigSchema, io: 'input', title: 'QueryBudget configuration' },
  'capture.schema.json': {
    schema: CaptureFileSchema,
    io: 'output',
    title: 'QueryBudget capture file',
  },
  'baseline.schema.json': {
    schema: BaselineFileSchema,
    io: 'output',
    title: 'QueryBudget baseline',
  },
  'plans.schema.json': { schema: PlansFileSchema, io: 'output', title: 'QueryBudget plans file' },
  'report.schema.json': { schema: ReportSchema, io: 'output', title: 'QueryBudget report' },
} as const;

describe('published JSON Schemas', () => {
  for (const [file, { schema, io, title }] of Object.entries(SCHEMAS)) {
    it(`${file} is up to date`, () => {
      const json = {
        ...z.toJSONSchema(schema, { io, target: 'draft-2020-12' }),
        $id: `${BASE}/${file}`,
        title,
      };
      const content = stableStringify(json);
      const path = fileURLToPath(new URL(`../schemas/${file}`, import.meta.url));
      if (process.env.QB_UPDATE_SCHEMAS === '1' || !existsSync(path)) writeFileSync(path, content);
      expect(readFileSync(path, 'utf8')).toBe(content);
    });
  }

  it('the config schema accepts what init writes', () => {
    const config = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../schemas/config.schema.json', import.meta.url)),
        'utf8',
      ),
    ) as {
      properties: Record<string, unknown>;
      additionalProperties: unknown;
    };
    expect(Object.keys(config.properties).sort()).toEqual([
      '$schema',
      'budgets',
      'capture',
      'compare',
      'database',
      'failOn',
      'nPlusOne',
      'plans',
    ]);
    expect(config.additionalProperties).toBe(false);
  });
});
