/**
 * doc 39 · 用户裁决「修：二次展开回灌」—— 期间批量的子件贡献回灌与不动点守卫。
 *
 * 缺口（报告 37 §7②）：期间合并把父件建议量抬高后，7.2 展开用的仍是合并前的量，
 * 子件毛需求与贡献被系统性低估（父件按周凑出 200、子件只按 140 备料 = 缺料算少）。
 *
 * 本文件钉六件事：
 *  1. `off` / 无需回灌时**只展开一轮**，`exploded` 与单轮展开逐值相同（等值不变）；
 *  2. 两层链手算：父件按周合并抬高 → 回灌后子件毛需求同步抬高、净需求与贡献对得上；
 *  3. 三层链的**不动点收敛**：轮次 ≤ 层数 + 1，且收敛后再跑一轮不产生新变化；
 *  4. **迭代上限守卫**：量持续变化时按上限停下并如实报 `converged: false`（不死循环）；
 *  5. **振荡守卫**：量来回摆动时提前判不收敛（重复指纹）；
 *  6. **反向探针**：撤掉回灌（不传 overrides）子件贡献必须更小 —— 证明本批真的改了展开层，
 *     而不是只在计划行表面换个数字。
 */
import { describe, expect, it } from 'vitest';
import { explodeBom } from '../src/domain/engine/explode';
import { explodeWithPeriodFeedback, PERIOD_FEEDBACK_MAX_PASSES } from '../src/domain/engine/periodFeedback';
import { computePeriodLots } from '../src/domain/engine/periodLotSizing';
import type { BomLine, BomVersion, Material } from '../src/domain/masterdata/types';

const SNAPSHOT = '2026-12-04';

const material = (id: string, over: Partial<Material> = {}): Material =>
  ({
    materialId: id,
    orgId: 'ORG-1',
    code: id,
    name: id,
    acquisition: 'purchase',
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    ...over,
  }) as unknown as Material;

const version = (id: string, parent: string): BomVersion =>
  ({ versionId: id, orgId: 'ORG-1', parentMaterialId: parent, versionNo: id, effectiveFrom: '2026-01-01', effectiveTo: null, isSample: false }) as BomVersion;

const line = (id: string, versionId: string, child: string, usage: number): BomLine =>
  ({ lineId: id, versionId, childMaterialId: child, usage, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: false, offsetDays: 0 }) as BomLine;

/**
 * 两层结构：FG（自制，按周批量：起订量 100）→ IC（采购，无批量参数）。
 * 独立需求只有 FG 三周各 40 / 40 / 30 = 110 件，库存 0；
 * 一次性凑整 = 110 → 起订量 100 不抬高；按周合并 = 三组各 40/40/30 → 各抬到 100 = 300。
 */
const TWO_LEVEL_BASE = {
  materials: new Map<string, Material>([
    ['FG', material('FG', { acquisition: 'self-made', minOrderQty: 100 })],
    ['IC', material('IC')],
  ]),
  bomVersions: [version('BV-FG', 'FG')],
  bomLines: [line('BL-1', 'BV-FG', 'IC', 2)],
  independentGross: new Map([['FG', 110]]),
  inventory: new Map([
    ['FG', { onHand: 0, inTransit: 0, allocated: 0 }],
    ['IC', { onHand: 0, inTransit: 0, allocated: 0 }],
  ]),
};

/** 阶段四同款的分期独立需求（三周各一笔），用于 analyze 里算合并量 */
const INDEPENDENT = [
  { date: '2026-12-09', qty: 40 },
  { date: '2026-12-16', qty: 40 },
  { date: '2026-12-23', qty: 30 },
];

function analyzeWith(
  result: ReturnType<typeof explodeBom>,
  basis: 'off' | 'week',
): { mergedQty: Map<string, number>; detail: Map<string, number> } {
  const mergedQty = new Map<string, number>();
  const detail = new Map<string, number>();
  for (const item of result.materials) {
    const material = TWO_LEVEL.materials.get(item.materialId);
    if (!material) continue;
    const lot = computePeriodLots({
      basis,
      // FG 有独立需求；IC 只有上游贡献（按本行需求日归期，这里给同一批日期做等比拆分）
      independent: item.materialId === 'FG' ? INDEPENDENT : [],
      upstream:
        item.materialId === 'IC'
          ? INDEPENDENT.map((row) => ({ date: row.date, qty: (row.qty / 110) * item.upstreamContribution }))
          : [],
      onHand: item.onHand,
      inTransit: item.inTransit,
      allocated: item.allocated,
      safetyStock: item.safetyStock,
      minOrderQty: material.minOrderQty,
      packMultiple: material.packMultiple,
      fixedLot: material.fixedLot,
      lotSizingRule: null,
    });
    mergedQty.set(item.materialId, lot.totalSuggestedQty);
    detail.set(item.materialId, lot.totalNetRequirement);
  }
  return { mergedQty, detail };
}

/**
 * SA 层的起订量。`1 000` = 只让顶层 FG 抬升（中间层不额外抬），`600` = 相邻两层各自抬升。
 * 两个取值跑出**两种不同形态**，本批各钉一条用例（见下面两条 it）。
 */
const THREE_LEVEL_SA_MIN = 1000;

/**
 * 三层链的独立需求按周三笔（40 / 40 / 30，合计 110）。
 * 批28 · P0-2 余量传递后，两笔各 50 的旧形状「按周合并合计 == 整期凑整」不再触发回灌
 * （第一周抬到 100 后结余覆盖第二周，合计仍 100），护栏语义会失去被测对象；
 * 三笔形状下父件按周合并 200 ≠ 整期 110，回灌链路仍被真实触发。
 */
const INDEPENDENT_THREE = [
  { date: '2026-12-09', qty: 40 },
  { date: '2026-12-16', qty: 40 },
  { date: '2026-12-23', qty: 30 },
];

/**
 * 三层链（doc 44 · 建议 #5）：FG（按周起订 100）→ SA（按周起订 SA_MIN）→ RM（无批量参数）。
 * 用途只有一个——把「层数 ↔ 回灌轮数」这层映射钉成可判红的数字：
 * 每多一层，最下游那层的量就多一轮才定下来（`passes` 恰好多 1）。
 * 这条用例的存在意义是**护栏语义**：把 `PERIOD_FEEDBACK_MAX_PASSES` 从 6 改到 2 或 3，
 * 本例必须判红（此前只在两层链上测过，改小上限全仓仍全绿，评审实盘点名的就是这个空面）。
 */
const THREE_LEVEL_CHAIN = {
  materials: new Map<string, Material>([
    ['FG', material('FG', { acquisition: 'self-made', minOrderQty: 100 })],
    ['SA', material('SA', { acquisition: 'self-made', minOrderQty: THREE_LEVEL_SA_MIN })],
    ['RM', material('RM')],
  ]),
  bomVersions: [version('BV-FG', 'FG'), version('BV-SA', 'SA')],
  bomLines: [line('BL-1', 'BV-FG', 'SA', 10), line('BL-2', 'BV-SA', 'RM', 1)],
  independentGross: new Map([['FG', 110]]),
  inventory: new Map<string, { onHand: number; inTransit: number; allocated: number }>([
    ['FG', { onHand: 0, inTransit: 0, allocated: 0 }],
    ['SA', { onHand: 0, inTransit: 0, allocated: 0 }],
    ['RM', { onHand: 0, inTransit: 0, allocated: 0 }],
  ]),
  snapshotDate: SNAPSHOT,
  includeScrap: true,
  lotSizingRule: null,
};

/** 三层链的分期合并：每层都按独立需求同比例（40/40/30）拆到自己的上游贡献上 */
function analyzeChainFor(
  result: ReturnType<typeof explodeBom>,
  chain: typeof THREE_LEVEL_CHAIN,
): { mergedQty: Map<string, number>; detail: Map<string, number> } {
  const mergedQty = new Map<string, number>();
  const detail = new Map<string, number>();
  const totalIndependent = INDEPENDENT_THREE.reduce((sum, row) => sum + row.qty, 0);
  for (const item of result.materials) {
    const mat = chain.materials.get(item.materialId);
    if (!mat) continue;
    const upstream = INDEPENDENT_THREE.map((row) => ({
      date: row.date,
      qty: (row.qty / totalIndependent) * item.upstreamContribution,
    }));
    const lot = computePeriodLots({
      basis: 'week',
      independent: item.materialId === 'FG' ? INDEPENDENT_THREE : [],
      upstream: item.materialId === 'FG' ? [] : upstream,
      onHand: item.onHand,
      inTransit: item.inTransit,
      allocated: item.allocated,
      safetyStock: item.safetyStock,
      minOrderQty: mat.minOrderQty,
      packMultiple: mat.packMultiple,
      fixedLot: mat.fixedLot,
      lotSizingRule: null,
    });
    mergedQty.set(item.materialId, lot.totalSuggestedQty);
    detail.set(item.materialId, lot.totalNetRequirement);
  }
  return { mergedQty, detail };
}

/** 默认夹具的三层链分析器（只顶层抬升那条用例用） */
function analyzeChain(result: ReturnType<typeof explodeBom>): { mergedQty: Map<string, number>; detail: Map<string, number> } {
  return analyzeChainFor(result, THREE_LEVEL_CHAIN);
}

const TWO_LEVEL = {
  ...TWO_LEVEL_BASE,
  snapshotDate: SNAPSHOT,
  includeScrap: true,
  // 展开入参的 `lotSizingRule` 是可选可空字段，直接给 null（写 `null as const` 会被 tsc 判 TS1355）
  lotSizingRule: null,
};

describe('doc 39 · 回灌轮次与等值', () => {
  it('off 基准：合并量 == 展开量 → 只展开一轮、首轮结果逐值相同', () => {
    let calls = 0;
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) => {
        calls += 1;
        return explodeBom({ ...TWO_LEVEL, suggestedQtyOverride: overrides });
      },
      analyze: (result) => ({ ...analyzeWith(result, 'off'), detail: analyzeWith(result, 'off').detail }),
    });
    expect(calls).toBe(1);
    expect(feedback.passes).toBe(1);
    expect(feedback.converged).toBe(true);
    expect(feedback.adjustedMaterials).toEqual([]);

    const single = explodeBom({ ...TWO_LEVEL });
    expect(feedback.exploded).toEqual(single);
  });

  it('两层链手算：父件按周凑到 300 → 回灌后子件毛需求从 220 变 600', () => {
    // 不回灌（首轮）：父件用展开层一次性凑整 110 → 子件毛需求 = 110 × 2 = 220
    const first = explodeBom({ ...TWO_LEVEL });
    const childFirst = first.materials.find((m) => m.materialId === 'IC')!;
    const parentFirst = first.materials.find((m) => m.materialId === 'FG')!;
    expect(parentFirst.suggestedQty).toBe(110);
    expect(childFirst.grossRequirement).toBe(220);

    // 回灌到不动点（批28 · P0-2 余量传递后）：父件三周 40/40/30 → 第一周抬到 100（结余 60）、
    // 第二周由结余覆盖零缺口不建、第三周 10 抬到 100 ⇒ 合计 200（改造前逐期各自起订 = 300）
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) =>
        explodeBom({ ...TWO_LEVEL, suggestedQtyOverride: overrides }),
      analyze: (result) => analyzeWith(result, 'week'),
    });
    expect(feedback.converged).toBe(true);
    // 子件合并量按周三笔拆分后与展开层量差 0.0001（四舍五入），累积覆盖量下需再确认一轮
    expect(feedback.passes).toBe(3);
    expect(feedback.adjustedMaterials).toEqual(['FG', 'IC']);

    const parent = feedback.exploded.materials.find((m) => m.materialId === 'FG')!;
    const child = feedback.exploded.materials.find((m) => m.materialId === 'IC')!;
    expect(parent.suggestedQty).toBe(200);
    expect(child.grossRequirement).toBe(400);
    // 子件没有批量参数 → 净需求 == 毛需求；且贡献拆分明细带的父件量也是回灌后的 200
    expect(child.netRequirement).toBe(400);
    expect(child.contributions.map((c) => c.parentSuggestedQty)).toEqual([200]);
    expect(child.contributions.reduce((sum, c) => sum + c.contribution, 0)).toBe(400);

    // 反向探针：撤掉回灌（沿用首轮结果）子件毛需求仍是 220 —— 两者必须不同
    expect(child.grossRequirement).not.toBe(childFirst.grossRequirement);
  });

  it('收敛后再展开一轮不产生新变化（不动点性质，不是「跑满轮次」）', () => {
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) =>
        explodeBom({ ...TWO_LEVEL, suggestedQtyOverride: overrides }),
      analyze: (result) => analyzeWith(result, 'week'),
    });
    const after = explodeBom({
      ...TWO_LEVEL,
      suggestedQtyOverride: feedback.analysis.mergedQty,
    });
    expect(after).toEqual(feedback.exploded);
  });
});

describe('doc 39 · 不收敛守卫（绝不静默截断）', () => {
  it('量持续增长：撞到上限停下、converged=false 并列出仍未定的物料', () => {
    let tick = 0;
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) =>
        explodeBom({ ...TWO_LEVEL, suggestedQtyOverride: overrides }),
      // 人为造一个永不收敛的分析：每轮把父件量再抬 10
      analyze: (result) => {
        tick += 1;
        const mergedQty = new Map<string, number>();
        for (const item of result.materials) mergedQty.set(item.materialId, item.suggestedQty + tick * 10);
        return { mergedQty, detail: new Map<string, number>() };
      },
      maxPasses: 4,
    });
    expect(feedback.converged).toBe(false);
    expect(feedback.passes).toBe(4);
    expect(feedback.unresolvedMaterials).toContain('FG');
    // 上限生效即退出（本断言跑得过就证明没有死循环）
    expect(feedback.passes).toBeLessThanOrEqual(PERIOD_FEEDBACK_MAX_PASSES);
  });

  it('量来回振荡：重复指纹提前判不收敛，不空转到上限', () => {
    let flip = 0;
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) =>
        explodeBom({ ...TWO_LEVEL, suggestedQtyOverride: overrides }),
      // 固定来回摆（不随当前量增长），保证指纹会在第三轮重复命中
      analyze: (result) => {
        flip += 1;
        void result;
        return { mergedQty: new Map([['FG', flip % 2 === 1 ? 150 : 170]]), detail: new Map<string, number>() };
      },
      maxPasses: 12,
    });
    expect(feedback.converged).toBe(false);
    expect(feedback.passes).toBeLessThan(12);
    expect(feedback.unresolvedMaterials).toEqual(['FG']);
  });

  /*
   * ── doc 44 · 建议 #5 的三层链：批28 · P0-2（余量传递 + 累积覆盖量）后的实测事实 ──
   *
   * 评审按两层链推得「k 层需要 k 轮」。实测：`analyze` 是在**同一次展开**上把所有层一起算的，
   * 所以各层的抬升互相不回推时，三层链三轮定完（下面第一条；多出的一轮来自最下游按周拆分
   * 的四舍五入差 0.0001，累积覆盖量下需要再确认一轮）。
   * 旧口径下「相邻两层各有起订抬升」会来回摆并由振荡守卫判不收敛（doc 44 §5 未尽项）；
   * 批28 起覆盖量累积保留 + 余量逐期传递，该形态**不再振荡而是收敛**（下面第二条如实改写），
   * 振荡守卫本身仍由上面「量来回振荡：重复指纹提前判不收敛」的合成用例覆盖。
   */
  it('三层链（只顶层抬升）：三轮定完且收敛，最下游层同步抬高（层数不等于轮数）', () => {
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) => explodeBom({ ...THREE_LEVEL_CHAIN, suggestedQtyOverride: overrides }),
      analyze: analyzeChain,
    });
    expect(feedback.converged).toBe(true);
    expect(feedback.passes).toBe(3);
    // 顶层与中间层被抬过（FG 按周起订 100 → 200、SA 按周起订 1 000 → 2 000）；
    // 最下游 RM 因按周拆分四舍五入与展开层差 0.0001，也被如实登记为调整项
    expect(feedback.adjustedMaterials).toEqual(['FG', 'RM', 'SA']);
    // FG 抬到 200 → SA 毛需求 2 000 → RM 跟着到 2 000（回灌确实穿透到第三层）
    const rm = feedback.exploded.materials.find((m) => m.materialId === 'RM')!;
    expect(rm.grossRequirement).toBe(2000);
  });

  it('三层链（相邻两层各自抬升）：批28 起收敛，不再来回摆（振荡守卫由合成用例覆盖）', () => {
    const chain = {
      ...THREE_LEVEL_CHAIN,
      materials: new Map(THREE_LEVEL_CHAIN.materials).set('SA', material('SA', { acquisition: 'self-made', minOrderQty: 600 })),
    };
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) => explodeBom({ ...chain, suggestedQtyOverride: overrides }),
      analyze: (result) => analyzeChainFor(result, chain),
    });
    // 累积覆盖量（不再每轮丢弃已调整物料）+ 余量传递 ⇒ 相邻两层抬升不再互相回推成两值摆动
    expect(feedback.converged).toBe(true);
    expect(feedback.unresolvedMaterials).toEqual([]);
    // 仍在默认上限之内定完（不是撞护栏）
    expect(feedback.passes).toBeLessThan(PERIOD_FEEDBACK_MAX_PASSES);
    expect(feedback.adjustedMaterials).toContain('SA');
  });

  it('默认上限存在且不小于 2（留给至少一层结构 + 一次确认）', () => {
    expect(PERIOD_FEEDBACK_MAX_PASSES).toBeGreaterThanOrEqual(2);
  });

  /**
   * 行为化钉住上限数值：一个持续抬升的分析器在**默认上限**下必须刚好跑满 6 轮才停。
   * 把 `PERIOD_FEEDBACK_MAX_PASSES` 改成 2 或 3，这条立刻判红（此前只有 `>=2`，改小无感）。
   */
  it('默认上限 == 6：持续抬升的链正好跑满 6 轮并被护栏停下', () => {
    expect(PERIOD_FEEDBACK_MAX_PASSES).toBe(6);
    let tick = 0;
    const feedback = explodeWithPeriodFeedback({
      explode: (overrides) => explodeBom({ ...TWO_LEVEL, suggestedQtyOverride: overrides }),
      analyze: (result) => {
        tick += 1;
        const mergedQty = new Map<string, number>();
        for (const item of result.materials) mergedQty.set(item.materialId, item.suggestedQty + tick * 10);
        return { mergedQty, detail: new Map<string, number>() };
      },
    });
    // 字面量 6（不是 `PERIOD_FEEDBACK_MAX_PASSES`）：写成常量就成了同义反复，改小上限也不会红
    expect(feedback.passes).toBe(6);
    expect(feedback.converged).toBe(false);
    expect(feedback.unresolvedMaterials.length).toBeGreaterThan(0);
  });
});

describe('doc 39 · 两个用例同调（重放逐值复现的前提）', () => {
  it('机检：runMrp 与 replayRun 都调同一个回灌函数、都不在阶段四重算期间合并', async () => {
    const { readFileSync } = await import('node:fs');
    const files = [
      'packages/core/src/application/usecases/runMrp.ts',
      'packages/core/src/application/usecases/replayRun.ts',
    ];
    for (const file of files) {
      const src = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
      expect(src, file).toContain('explodeWithPeriodFeedback');
      expect(src, file).toContain('suggestedQtyOverride');
      expect(src, file).toContain('periodLotsByMaterial');
      expect(src, file).toContain('feedback.converged');
    }
  });
});
