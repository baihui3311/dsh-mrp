/**
 * 报告 33 · A-2（doc 37 §A-2）—— **期间批量**（PRD 7.4 第五条）。
 *
 * 用户裁决 C-2 的三条硬要求都在这里落地：
 *  1. **默认关闭**：`off` 时输出与改造前一次性凑整**逐值等值**（深比较含依据串）；
 *  2. **未配置即跳过、既有顺序不变**：分组后每组仍调同一个 `applyLotSizing`，
 *     起订量 → 包装倍数 → 固定批量的顺序与「参数未配置即跳过」完全沿用；
 *  3. **反向探针**：同一份数据 `off` 与 `week` 的结果必须不同——
 *     否则「参数被消费」这件事没有证据，等值断言就成了同义反复。
 *
 * 另钉两条口径：周基准**复用现有周桶函数**（与 7.1 冲销、5.7.2 需求计算表同一边界）；
 * 供应**按期滚动抵扣**时分期净需求之和 == 7.3 的整期净需求（这是等值成立的数学前提）。
 */
import { describe, expect, it } from 'vitest';
import { computePeriodLots, normalizePeriodLotBasis } from '../src/domain/engine/periodLotSizing';
import { applyLotSizing } from '../src/domain/engine/lotSizing';
import { computeNetRequirement } from '../src/domain/engine/netRequirement';
import { q4 } from '../src/shared/decimal';

/** 一批「同一物料、跨三周」的独立需求：周日 + 周一（跨桶边界）+ 同周第二笔 */
const INDEPENDENT = [
  { date: '2027-01-03', qty: 120 },
  { date: '2027-01-04', qty: 30 },
  { date: '2027-01-07', qty: 50 },
  { date: '2027-01-13', qty: 40 },
];
const SUPPLY = { onHand: 100, inTransit: 0, allocated: 0 };
const LOT_PARAMS = { safetyStock: 0, minOrderQty: 100, packMultiple: 0, fixedLot: 0, lotSizingRule: null };

const run = (basis: string, extra: Record<string, unknown> = {}) =>
  computePeriodLots({
    basis: basis as 'off' | 'day' | 'week' | 'month',
    independent: INDEPENDENT,
    upstream: [],
    ...SUPPLY,
    ...LOT_PARAMS,
    ...extra,
  });

describe('A-2 · 默认关闭 = 与改造前逐值等值', () => {
  it('off 只有一组，净需求 / 取整前值 / 建议量 / 依据串与旧路径完全相同', () => {
    const legacyNet = computeNetRequirement({
      grossRequirement: q4(INDEPENDENT.reduce((sum, row) => sum + row.qty, 0)),
      onHand: SUPPLY.onHand,
      inTransit: SUPPLY.inTransit,
      allocated: SUPPLY.allocated,
    });
    const legacyLot = applyLotSizing({
      netRequirement: legacyNet.netRequirement,
      safetyStock: LOT_PARAMS.safetyStock,
      minOrderQty: LOT_PARAMS.minOrderQty,
      packMultiple: LOT_PARAMS.packMultiple,
      fixedLot: LOT_PARAMS.fixedLot,
      lotSizingRule: LOT_PARAMS.lotSizingRule,
    });

    const off = run('off');
    expect(off.groups.length).toBe(1);
    expect(off.basisNote).toBe(legacyLot.roundingBasis);
    expect(off.totalSuggestedQty).toBe(legacyLot.suggestedQty);
    expect(off.totalNetRequirement).toBe(legacyNet.netRequirement);
    expect(off.groups[0]).toMatchObject({
      netRequirement: legacyNet.netRequirement,
      beforeRounding: legacyLot.beforeRounding,
      suggestedQty: legacyLot.suggestedQty,
      roundingBasis: legacyLot.roundingBasis,
      mergedSources: INDEPENDENT.length,
    });
  });

  it('分期净需求之和：off 仍 == 整期净需求；分期基准在余量传递下 ≤ 整期（批28 · P0-2）', () => {
    const legacyNet = computeNetRequirement({
      grossRequirement: q4(INDEPENDENT.reduce((sum, row) => sum + row.qty, 0)),
      ...SUPPLY,
    }).netRequirement;
    expect(run('off').totalNetRequirement).toBe(legacyNet);
    for (const basis of ['day', 'week', 'month']) {
      const total = run(basis).totalNetRequirement;
      // 余量逐期传递后，上期多订的量会覆盖后期缺口 ⇒ 分期净需求之和不再等于整期净需求
      expect(total, basis).toBeLessThanOrEqual(legacyNet);
      expect(total, basis).toBeGreaterThan(0);
    }
    // 实测：120 / 80 / 40 三周、初存 100、起订 100 ⇒ 20 + 0 + 40 = 60
    expect(run('week').totalNetRequirement).toBe(60);
  });
});

describe('A-2 · 反向探针与分组语义', () => {
  it('探针：off 与 week 的建议量必须不同（起订量按期间各自生效 + 余量传递）', () => {
    const off = run('off');
    const week = run('week');
    // 整期净需求 140 → 起订量 100 不抬高 = 140
    expect(off.totalSuggestedQty).toBe(140);
    // 按周（批28 · P0-2 余量传递）：第一周 120−100=20 → 抬到 100（期末结余 80）；
    // 第二周 80 由结余覆盖 → 零缺口不建；第三周 40 → 抬到 100
    expect(week.groups.map((g) => g.netRequirement)).toEqual([20, 0, 40]);
    expect(week.groups.map((g) => g.suggestedQty)).toEqual([100, 0, 100]);
    expect(week.totalSuggestedQty).toBe(200);
    expect(week.totalSuggestedQty).not.toBe(off.totalSuggestedQty);
    expect(week.basisNote).toContain('期间批量（按周）');
  });

  it('周基准复用现有周桶口径：周日与周一分属两组，同周内两笔并成一组', () => {
    const week = run('week');
    // 2027-01-03（周日）属 2026-12-28 桶；2027-01-04 / 01-07 同属 2027-01-04 桶
    expect(week.groups.map((g) => g.periodStart)).toEqual(['2026-12-28', '2027-01-04', '2027-01-11']);
    expect(week.groups.map((g) => g.mergedSources)).toEqual([1, 2, 1]);
    expect(week.groups[1]?.periodEnd).toBe('2027-01-10');
  });

  it('日基准逐日成组、月基准跨月分组', () => {
    const day = run('day');
    expect(day.groups.map((g) => g.periodStart)).toEqual(['2027-01-03', '2027-01-04', '2027-01-07', '2027-01-13']);
    const month = computePeriodLots({
      basis: 'month',
      independent: [
        { date: '2026-12-30', qty: 10 },
        { date: '2027-01-02', qty: 20 },
        { date: '2027-01-20', qty: 5 },
      ],
      ...SUPPLY,
      ...LOT_PARAMS,
    });
    expect(month.groups.map((g) => g.periodStart)).toEqual(['2026-12-01', '2027-01-01']);
    expect(month.groups[1]?.grossRequirement).toBe(25);
  });

  it('上游展开贡献按本行需求日归期，与独立需求同组参与合并', () => {
    const week = computePeriodLots({
      basis: 'week',
      independent: [{ date: '2027-01-05', qty: 30 }],
      upstream: [{ date: '2027-01-07', qty: 40 }],
      ...SUPPLY,
      ...LOT_PARAMS,
    });
    expect(week.groups.length).toBe(1);
    expect(week.groups[0]?.grossRequirement).toBe(70);
    expect(week.groups[0]?.mergedSources).toBe(2);
  });

  it('安全库存只在第一个有需求的期间整笔计提，不逐期重复', () => {
    const week = run('week', { safetyStock: 20 });
    expect(week.groups.map((g) => g.safetyStockApplied)).toEqual([20, 0, 0]);
    expect(week.groups[0]?.beforeRounding).toBe(40);
  });

  it('既有顺序仍生效且未配置即跳过：起订量 + 包装倍数同时配置时先起订量后包装倍数', () => {
    const week = run('week', { minOrderQty: 100, packMultiple: 30 });
    const basis = week.groups.map((g) => g.roundingBasis);
    // 7.4 顺序不变：先起订量抬到 100，再按包装倍数抬到 120
    expect(basis[0]).toContain('起订量 100');
    expect(basis[0]).toContain('包装倍数 30');
    expect(week.groups[0]?.suggestedQty).toBe(120);
    // 三条都未配置 → 每组都是「按需」，第七条口径不被本批改动
    const plain = computePeriodLots({
      basis: 'week',
      independent: INDEPENDENT,
      ...SUPPLY,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
      lotSizingRule: null,
    });
    expect(plain.groups.every((g) => g.roundingBasis === '按需')).toBe(true);
    expect(plain.totalSuggestedQty).toBe(plain.totalNetRequirement);
  });

  it('空需求与零量来源：不造组、不造数量', () => {
    const empty = computePeriodLots({
      basis: 'week',
      independent: [{ date: '2027-01-04', qty: 0 }],
      upstream: [],
      ...SUPPLY,
      ...LOT_PARAMS,
    });
    expect(empty.groups).toEqual([]);
    expect(empty.totalSuggestedQty).toBe(0);
    expect(empty.basisNote).toBe('按需');
  });
});

describe('A-2 · 参数取值归一（不新增功能位、不新增单据状态，只是凑整节奏）', () => {
  it('枚举码与中文原词都能归一；空值 = 关闭；认不出给 null 由参数校验判违规', () => {
    expect(normalizePeriodLotBasis('week')).toBe('week');
    expect(normalizePeriodLotBasis(' 按周 ')).toBe('week');
    expect(normalizePeriodLotBasis('月')).toBe('month');
    expect(normalizePeriodLotBasis(undefined)).toBeNull();
    expect(normalizePeriodLotBasis('')).toBe('off');
    expect(normalizePeriodLotBasis('off')).toBe('off');
    expect(normalizePeriodLotBasis('关闭')).toBe('off');
    expect(normalizePeriodLotBasis('quarter')).toBeNull();
    expect(normalizePeriodLotBasis(7)).toBeNull();
  });
});
