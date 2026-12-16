import { describe, expect, it } from 'vitest';
import {
  diffPlans,
  lintPlan,
  normalizePlan,
  planSignature,
  PlansConfigSchema,
} from '../src/index.js';

const config = PlansConfigSchema.parse({});

const indexPlan = [
  {
    Plan: {
      'Node Type': 'Limit',
      'Startup Cost': 0.28,
      'Total Cost': 4.27,
      'Plan Rows': 1,
      Plans: [
        {
          'Node Type': 'Index Scan',
          'Relation Name': 'orders',
          Alias: 'o',
          'Index Name': 'orders_customer_idx',
          'Startup Cost': 0.28,
          'Total Cost': 40.13,
          'Plan Rows': 10,
          'Index Cond': '(customer_id = $1)',
        },
      ],
    },
  },
];

function seqPlan(rows: number, cost: number) {
  return [
    {
      Plan: {
        'Node Type': 'Limit',
        'Total Cost': cost,
        'Plan Rows': 1,
        Plans: [
          {
            'Node Type': 'Gather',
            'Total Cost': cost,
            'Plan Rows': rows,
            Plans: [
              {
                'Node Type': 'Seq Scan',
                'Parallel Aware': true,
                'Relation Name': 'orders',
                Alias: 'orders',
                'Total Cost': cost,
                'Plan Rows': rows,
                Filter: '(customer_id = $1)',
              },
            ],
          },
        ],
      },
    },
  ];
}

const join = (type: string, outerRows = 10) => ({
  'Node Type': type,
  'Join Type': 'Inner',
  'Total Cost': 100,
  'Plan Rows': 10,
  Plans: [
    { 'Node Type': 'Seq Scan', 'Relation Name': 'users', 'Total Cost': 10, 'Plan Rows': outerRows },
    {
      'Node Type': 'Index Scan',
      'Relation Name': 'posts',
      'Index Name': 'posts_user_idx',
      'Total Cost': 5,
      'Plan Rows': 1,
    },
  ],
});

describe('normalizePlan / planSignature', () => {
  it('keeps structure and drops aliases, conditions and timing', () => {
    const plan = normalizePlan(indexPlan);
    expect(plan.children[0]).toMatchObject({
      type: 'Index Scan',
      relation: 'orders',
      index: 'orders_customer_idx',
      estRows: 10,
    });
    expect(JSON.stringify(plan)).not.toMatch(/Index Cond|\$1|"o"/);
    expect(planSignature(plan)).toBe('Limit(Index Scan[orders|orders_customer_idx])');
  });

  it('ignores parallelism in the signature', () => {
    expect(planSignature(normalizePlan(seqPlan(100, 50)))).toBe('Limit(Seq Scan[orders])');
  });

  it('rejects non-plan input', () => {
    expect(() => normalizePlan({ nope: true })).toThrow(TypeError);
  });

  it('accepts plans with actual rows (EXPLAIN ANALYZE output)', () => {
    const plan = normalizePlan({
      Plan: {
        'Node Type': 'Seq Scan',
        'Relation Name': 't',
        'Plan Rows': 5,
        'Actual Rows': 4.5,
        'Actual Loops': 1,
      },
    });
    expect(plan).toMatchObject({ actualRows: 4.5, loops: 1 });
  });
});

describe('diffPlans', () => {
  it('reports an index scan replaced by a sequential scan, by size', () => {
    const small = diffPlans(normalizePlan(indexPlan), normalizePlan(seqPlan(50, 30)), config);
    expect(small.map((c) => [c.code, c.severity])).toContainEqual([
      'seq-scan-introduced',
      'warning',
    ]);
    const large = diffPlans(normalizePlan(indexPlan), normalizePlan(seqPlan(50_000, 30)), config);
    expect(large.map((c) => [c.code, c.severity])).toContainEqual(['seq-scan-introduced', 'error']);
  });

  it('ignores insignificant cost noise', () => {
    const a = normalizePlan(indexPlan);
    const b = normalizePlan(JSON.parse(JSON.stringify(indexPlan).replace('4.27', '4.9')));
    expect(diffPlans(a, b, config)).toEqual([]);
  });

  it('reports large cost increases', () => {
    const a = normalizePlan({
      Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 't', 'Total Cost': 100, 'Plan Rows': 10 },
    });
    const b = normalizePlan({
      Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 't', 'Total Cost': 450, 'Plan Rows': 10 },
    });
    expect(diffPlans(a, b, config).map((c) => [c.code, c.severity])).toEqual([
      ['cost-increase', 'warning'],
    ]);
  });

  it('reports join strategy changes and risky nested loops', () => {
    const changes = diffPlans(
      normalizePlan({ Plan: join('Hash Join') }),
      normalizePlan({ Plan: join('Nested Loop', 5000) }),
      config,
    );
    expect(changes[0]).toMatchObject({ code: 'join-strategy-changed', severity: 'error' });
  });

  it('reports new sort steps', () => {
    const base = normalizePlan(indexPlan);
    const withSort = normalizePlan({
      Plan: {
        'Node Type': 'Sort',
        'Total Cost': 5,
        'Plan Rows': 10,
        Plans: [indexPlan[0]?.Plan.Plans[0]],
      },
    });
    expect(diffPlans(base, withSort, config).map((c) => c.code)).toContain('sort-introduced');
  });

  it('reports pure shape changes as info', () => {
    const a = normalizePlan({
      Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'a', 'Total Cost': 1 },
    });
    const b = normalizePlan({
      Plan: {
        'Node Type': 'Materialize',
        'Total Cost': 1,
        Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'a', 'Total Cost': 1 }],
      },
    });
    expect(diffPlans(a, b, config)).toMatchObject([
      { code: 'structure-changed', severity: 'info' },
    ]);
  });
});

describe('lintPlan', () => {
  it('flags expensive filtered sequential scans only above the threshold', () => {
    expect(lintPlan(normalizePlan(seqPlan(10, 50)), config)).toEqual([]);
    expect(lintPlan(normalizePlan(seqPlan(10, 25_000)), config)[0]).toMatchObject({
      code: 'seq-scan-introduced',
      severity: 'warning',
    });
  });
});
