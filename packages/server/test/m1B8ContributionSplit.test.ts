/**
 * docs/90 · B-8：多路径合并**可拆回**，并经接口透出（验收 ④）。
 *
 * 缺陷现状：`plan_source` 与 `explosion_path` 两张表都在，运算把同一物料在多条路径下的
 * 贡献量合并成一行（PRD 5.6.3 / 7.2「同一物料在多条路径出现时按物料合并」），
 * 但合并后**拆不回去** —— 界面只看到「毛需求 388,400」，看不到它由
 * 「大灯驱动板 252,000 + 尾灯控制板 136,400」组成，10.2 的验收口径
 * 「抽查任一子件计划行 → 能查到父件计划、用量与贡献量，**多路径合并可拆**」无法达成。
 *
 * 拆回算法是领域层纯函数（`packages/core/src/domain/plan/explosionPaths.ts`，
 * 单测见 `packages/core/test/m1BomAndPaths.test.ts`）；本文件验的是**接口透出**这一环：
 *  `GET /api/v1/plans/{planId}/contributions` 真的把 7.2 算例二拆得回来，
 *  且数据不完整时**如实报出**（不静默丢弃、不伪装成拆干净了）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRouter, type ServerDeps } from '../src/routes/index';

const ROUTES_SRC = readFileSync(join(resolve(import.meta.dirname, '../../..'), 'packages/server/src/routes/index.ts'), 'utf8');

interface PlanRow {
  planId: string;
  runId: string;
  materialId: string;
  materialCode: string;
  materialName: string;
  grossRequirement: number;
  status: string;
  version: number;
}

function plan(planId: string, materialId: string, materialCode: string, grossRequirement: number): PlanRow {
  return {
    planId,
    runId: 'RUN-1',
    materialId,
    materialCode,
    materialName: materialCode,
    grossRequirement,
    status: 'suggested',
    version: 1,
  };
}

function harness(options: {
  orders: readonly PlanRow[];
  sources: readonly Record<string, unknown>[];
  paths: readonly Record<string, unknown>[];
}) {
  const deps = {
    planRepo: {
      /** 批30 · A-03：确认数量持久化——本文件用例不经 approve，落 no-op */
      saveConfirmedQty: async () => {},
      findOrder: async (planId: string) => options.orders.find((o) => o.planId === planId) ?? null,
      listSources: async () => options.sources,
      listPaths: async () => options.paths,
      listOrders: async () => options.orders,
    },
    clock: { now: () => new Date('2026-12-14T00:00:00.000Z') },
  } as unknown as ServerDeps;
  const router = buildRouter(deps);
  return (planId: string) => {
    const matched = router.match('GET', `/api/v1/plans/${planId}/contributions`);
    if (!matched) throw new Error(`未注册 GET /api/v1/plans/{planId}/contributions（实得 ${planId}）`);
    return matched.handler({
      method: 'GET',
      path: `/api/v1/plans/${planId}/contributions`,
      query: new URLSearchParams(),
      params: matched.params,
      headers: {},
      body: undefined,
      orgId: 'ORG-A',
      operator: 'planner',
      user: { account: 'planner', role: 'planner' },
      idempotencyKey: null,
    } as never) as Promise<Record<string, unknown>>;
  };
}

/** 7.2 算例二的父件与两条展开路径（贡献量 252,000 / 136,400） */
const EXAMPLE_PLANS: readonly PlanRow[] = [
  plan('PLAN-CHILD', 'RM-1', 'C-子件', 388400),
  plan('PLAN-A', 'P-A', '大灯驱动板', 126000),
  plan('PLAN-B', 'P-B', '尾灯控制板', 136400),
];

const EXAMPLE_PATHS = [
  {
    pathId: 'PATH-1',
    runId: 'RUN-1',
    parentPlanId: 'PLAN-A',
    childPlanId: 'PLAN-CHILD',
    level: 2,
    usage: 2,
    scrapRate: 0.02,
    contribution: 252000,
    bomVersionNo: 'V1',
  },
  {
    pathId: 'PATH-2',
    runId: 'RUN-1',
    parentPlanId: 'PLAN-B',
    childPlanId: 'PLAN-CHILD',
    level: 2,
    usage: 1,
    scrapRate: 0,
    contribution: 136400,
    bomVersionNo: 'V1',
  },
];

type SplitBody = {
  mergedGrossRequirement: number;
  independentDemand: number;
  upstreamContribution: number;
  total: number;
  balanced: boolean;
  residual: number;
  materialCode: string;
  materialName: string;
  warnings: string[];
  unmatchedPaths: { pathId: string }[];
  sources: {
    sourceId: string;
    sourceType: string;
    sourceDocNo: string | null;
    parentPlanId: string | null;
    parentMaterialCode: string | null;
    usage: number | null;
    scrapRate: number | null;
    contribution: number;
    bomVersionNo: string | null;
    level: number | null;
    pathId: string | null;
  }[];
};

describe('docs/90 · B-8 ①：7.2 算例二 —— 合并后的毛需求拆得回逐路径', () => {
  it('252,000 + 136,400 = 388,400：合计与合并后毛需求一致（balanced）', async () => {
    // 来源行按运算落库的真实形态注入（接口层自己造不出贡献量）
    const sources = [
      {
        sourceId: 'SRC-1',
        planId: 'PLAN-CHILD',
        sourceType: 'upstream-explosion',
        sourceDocNo: 'MO-2026-0002',
        parentPlanId: 'PLAN-A',
        usage: 2,
        contribution: 252000,
      },
      {
        sourceId: 'SRC-2',
        planId: 'PLAN-CHILD',
        sourceType: 'upstream-explosion',
        sourceDocNo: 'MO-2026-0003',
        parentPlanId: 'PLAN-B',
        usage: 1,
        contribution: 136400,
      },
    ];
    const body = (await harness({ orders: EXAMPLE_PLANS, sources, paths: EXAMPLE_PATHS })('PLAN-CHILD')) as SplitBody;

    expect(body.mergedGrossRequirement).toBe(388400);
    expect(body.upstreamContribution).toBe(388400);
    expect(body.independentDemand).toBe(0);
    expect(body.total).toBe(388400);
    expect(body.balanced).toBe(true);
    expect(body.residual).toBe(0);
    expect(body.unmatchedPaths).toEqual([]);
    expect(body.warnings).toEqual([]);
    expect(body.materialCode).toBe('C-子件');
  });

  it('逐路径清单带上父件物料、用量、损耗率、BOM 版本与层级（10.2「能查到父件计划、用量与贡献量」）', async () => {
    const sources = [
      {
        sourceId: 'SRC-1',
        planId: 'PLAN-CHILD',
        sourceType: 'upstream-explosion',
        sourceDocNo: 'MO-2026-0002',
        parentPlanId: 'PLAN-A',
        usage: 2,
        contribution: 252000,
      },
      {
        sourceId: 'SRC-2',
        planId: 'PLAN-CHILD',
        sourceType: 'upstream-explosion',
        sourceDocNo: 'MO-2026-0003',
        parentPlanId: 'PLAN-B',
        usage: 1,
        contribution: 136400,
      },
    ];
    const body = (await harness({ orders: EXAMPLE_PLANS, sources, paths: EXAMPLE_PATHS })('PLAN-CHILD')) as SplitBody;

    const byDoc = new Map(body.sources.map((s) => [s.sourceDocNo, s]));
    expect(byDoc.get('MO-2026-0002')).toMatchObject({
      parentPlanId: 'PLAN-A',
      parentMaterialCode: '大灯驱动板',
      usage: 2,
      scrapRate: 0.02,
      contribution: 252000,
      bomVersionNo: 'V1',
      level: 2,
      pathId: 'PATH-1',
    });
    expect(byDoc.get('MO-2026-0003')).toMatchObject({
      parentMaterialCode: '尾灯控制板',
      usage: 1,
      contribution: 136400,
      pathId: 'PATH-2',
    });
  });

  it('独立需求与上游展开两类来源**分列**，合计各自可辨（10.3 ④ 口径不混装）', async () => {
    const sources = [
      {
        sourceId: 'SRC-1',
        planId: 'PLAN-CHILD',
        sourceType: 'independent-demand',
        sourceDocNo: 'SO-2026-0001',
        parentPlanId: null,
        usage: null,
        contribution: 1000,
      },
      {
        sourceId: 'SRC-2',
        planId: 'PLAN-CHILD',
        sourceType: 'upstream-explosion',
        sourceDocNo: 'MO-2026-0002',
        parentPlanId: 'PLAN-A',
        usage: 2,
        contribution: 252000,
      },
    ];
    const orders = [plan('PLAN-CHILD', 'RM-1', 'C-子件', 253000), ...EXAMPLE_PLANS.slice(1)];
    const body = (await harness({ orders, sources, paths: EXAMPLE_PATHS })('PLAN-CHILD')) as SplitBody;

    expect(body.independentDemand).toBe(1000);
    expect(body.upstreamContribution).toBe(252000);
    expect(body.total).toBe(253000);
    expect(body.balanced).toBe(true);
    // 独立需求行在前，且不带父件 / 用量 / 路径
    const independent = body.sources.find((s) => s.sourceType === 'independent-demand');
    expect(independent).toMatchObject({ sourceDocNo: 'SO-2026-0001', parentPlanId: null, usage: null, pathId: null, bomVersionNo: null });
    expect(body.sources[0]?.sourceType).toBe('independent-demand');
  });
});

describe('docs/90 · B-8 ②：数据不完整时如实报出（不静默丢弃、不伪装成拆干净）', () => {
  it('配不到来源行的展开路径进 unmatchedPaths，并给出告警', async () => {
    const sources = [
      {
        sourceId: 'SRC-1',
        planId: 'PLAN-CHILD',
        sourceType: 'upstream-explosion',
        sourceDocNo: 'MO-2026-0002',
        parentPlanId: 'PLAN-A',
        usage: 2,
        contribution: 252000,
      },
    ];
    const orders = [plan('PLAN-CHILD', 'RM-1', 'C-子件', 252000), ...EXAMPLE_PLANS.slice(1)];
    const body = (await harness({ orders, sources, paths: EXAMPLE_PATHS })('PLAN-CHILD')) as SplitBody;

    expect(body.balanced).toBe(true); // 合计对得上（只有一条来源）
    expect(body.unmatchedPaths.map((p) => p.pathId)).toEqual(['PATH-2']);
    expect(body.warnings.some((w) => w.includes('配不到来源行'))).toBe(true);
  });

  it('合计 ≠ 合并后毛需求 → balanced=false 且差额进告警（5.7.4 口径）', async () => {
    const sources = [
      {
        sourceId: 'SRC-1',
        planId: 'PLAN-CHILD',
        sourceType: 'independent-demand',
        sourceDocNo: 'SO-2026-0001',
        parentPlanId: null,
        usage: null,
        contribution: 1000,
      },
    ];
    // 计划行上的合并后毛需求仍是 388,400 → 差额如实报出
    const orders = [plan('PLAN-CHILD', 'RM-1', 'C-子件', 388400), ...EXAMPLE_PLANS.slice(1)];
    const body = (await harness({ orders, sources, paths: EXAMPLE_PATHS })('PLAN-CHILD')) as SplitBody;

    expect(body.total).toBe(1000);
    expect(body.balanced).toBe(false);
    expect(body.residual).toBe(387400);
    expect(body.warnings.some((w) => w.includes('不一致'))).toBe(true);
  });

  it('计划行不存在 → NOT_FOUND（不返回空拆回结果冒充成功）', async () => {
    const call = harness({ orders: EXAMPLE_PLANS, sources: [], paths: EXAMPLE_PATHS });
    await expect(call('PLAN-NOPE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('docs/90 · B-8 ③：机检 —— 接口确实走领域层纯函数', () => {
  it('路由注册在案，且拆回交给 `splitMergedContributions`（接入层不另写一份匹配逻辑）', () => {
    expect(ROUTES_SRC).toContain("router.get('/api/v1/plans/{planId}/contributions'");
    expect(ROUTES_SRC).toContain('splitMergedContributions({');
    expect(ROUTES_SRC).not.toContain('matchKey');
  });

  it('反向探针：把拆回改成只回来源行合计（抹掉逐路径清单）→ 判红', () => {
    const corrupted = ROUTES_SRC.replace(
      'splitMergedContributions({',
      '({ ...{ sources: [],',
    ).replace(
      'planByPlanId: new Map(runOrders.map((row) => [row.planId, row])),',
      'planByPlanId: undefined,',
    );
    expect(corrupted).not.toBe(ROUTES_SRC);
    expect(corrupted).not.toContain('splitMergedContributions({');
    // 逐路径清单的入口没了 → 界面上又只剩「合计」，B-8 的缺口复活
    expect(corrupted).not.toContain('planByPlanId: new Map(runOrders.map((row) => [row.planId, row])),');
  });
});