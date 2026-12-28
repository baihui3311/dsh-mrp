/**
 * 批28 · P0 内核算法正确性三项（Codex 总单 GLM 优先问题 1–3）。
 *
 * 纪律：先写失败用例并记录失败，再最小改动。语义基线：标准版毛需求制（不读供应）、
 * 企业版净需求——两项语义并存，本文件按版本分别覆盖。
 *
 * - P0-1 预测双扣（offset.ts）：同窗内订单与预测**互不抵消**——订单是实需求全额保留，
 *   预测按订单量被消耗（补差）；跨窗相加。
 * - P0-2 安全库存目标与零缺口（netRequirement / lotSizing / periodLotSizing）：
 *   安全库存是**目标库存水平**（计入净需求），库存已达标即零缺口不建单；
 *   期间余量逐期传递（上期建议量进下期期初）。
 * - P0-3 供应时点（periodLotSizing）：带预计入库日的供应按**期间对齐**冲抵，
 *   第三周入库不得冲第一周缺口；标准版 grossOnly 不读供应（回归保护）。
 */
import { describe, expect, it } from 'vitest';
import { offsetDemand } from '../src/domain/demand/offset';
import type { ForecastLine, ForecastSource, SalesOrderLine } from '../src/domain/demand/types';
import { computeNetRequirement } from '../src/domain/engine/netRequirement';
import { applyLotSizing } from '../src/domain/engine/lotSizing';
import { computePeriodLots } from '../src/domain/engine/periodLotSizing';
import { runMrp } from '../src/application/usecases/runMrp';
import { ORG, createFixture } from './helpers/runFixture';

const NOW = '2026-03-02T00:00:00.000Z';
const M = 'M-1';
/** 2026-03-02 是周一（周桶起点） */
const WEEK1 = '2026-03-02';
const WEEK2 = '2026-03-09';
const WEEK3 = '2026-03-16';

const order = (lineId: string, deliveryDate: string, qty: number): SalesOrderLine => ({
  lineId,
  orgId: 'ORG-1',
  orderNo: `SO-${lineId}`,
  lineNo: 1,
  materialId: M,
  qty,
  deliveryDate,
  customerId: 'C-1',
  status: 'approved',
  offsetQty: 0,
  remainingQty: qty,
  isSample: false,
});

const forecast = (lineId: string, batchId: string, weekBucketStart: string, qty: number): ForecastLine => ({
  lineId,
  batchId,
  orgId: 'ORG-1',
  materialId: M,
  weekBucketStart,
  qty,
  offsetQty: 0,
  remainingQty: qty,
  isSample: false,
});

const sourceOf = (...batchIds: string[]): ReadonlyMap<string, ForecastSource> =>
  new Map(batchIds.map((id) => [id, 'erp' as const]));

/* ───────────── P0-1 · 预测双扣 ───────────── */

describe('P0-1 · 预测双扣（offset.ts）', () => {
  it('① 同桶订单 100 + 预测 100 → 毛需求 100（不双扣、不相消）', () => {
    const result = offsetDemand({
      runId: 'RUN-1',
      orders: [order('O-1', '2026-03-04', 100)],
      forecasts: [forecast('F-1', 'B-1', WEEK1, 100)],
      forecastSourceByBatch: sourceOf('B-1'),
      now: NOW,
    });
    expect(result.grossByMaterial.get(M)).toBe(100);
    // 订单是实需求：全额保留；预测被订单消耗
    expect(result.orders[0]!.remainingQty).toBe(100);
    expect(result.forecasts[0]!.remainingQty).toBe(0);
  });

  it('② 同桶订单 40 + 预测 60 → 60（订单优先、预测补差）', () => {
    const result = offsetDemand({
      runId: 'RUN-1',
      orders: [order('O-1', '2026-03-04', 40)],
      forecasts: [forecast('F-1', 'B-1', WEEK1, 60)],
      forecastSourceByBatch: sourceOf('B-1'),
      now: NOW,
    });
    expect(result.grossByMaterial.get(M)).toBe(60);
    expect(result.forecasts[0]!.remainingQty).toBe(20);
  });

  it('③ 跨窗（不同周桶）订单 40 + 预测 60 → 100（不冲销）', () => {
    const result = offsetDemand({
      runId: 'RUN-1',
      orders: [order('O-1', '2026-03-04', 40)],
      forecasts: [forecast('F-1', 'B-1', WEEK2, 60)],
      forecastSourceByBatch: sourceOf('B-1'),
      now: NOW,
    });
    expect(result.grossByMaterial.get(M)).toBe(100);
    expect(result.details).toHaveLength(0);
  });

  it('④ 重导不改匹配顺序：业务批号优先于代理主键（lineId / batchId 重导即变）', () => {
    // 业务批号 B-001 的代理主键故意取大值——按代理主键排序会先吃 B-002
    const run = (suffix: string) =>
      offsetDemand({
        runId: 'RUN-1',
        orders: [order('O-1', '2026-03-04', 40)],
        forecasts: [
          forecast(`F-ZZ${suffix}`, `BATCH-ZZ${suffix}`, WEEK1, 30),
          forecast(`F-AA${suffix}`, `BATCH-AA${suffix}`, WEEK1, 30),
        ],
        forecastSourceByBatch: sourceOf(`BATCH-ZZ${suffix}`, `BATCH-AA${suffix}`),
        forecastBatchNoByBatch: new Map([
          [`BATCH-ZZ${suffix}`, 'B-001'],
          [`BATCH-AA${suffix}`, 'B-002'],
        ]),
        now: NOW,
      });

    const first = run('');
    // 先被消耗的是业务批号 B-001（代理主键 F-ZZ 更大）
    expect(first.details[0]!.forecastLineId).toBe('F-ZZ');
    expect(first.forecasts.find((f) => f.lineId === 'F-ZZ')!.remainingQty).toBe(0);
    expect(first.forecasts.find((f) => f.lineId === 'F-AA')!.remainingQty).toBe(20);

    // 重导：代理主键全换（新 lineId / batchId），业务批号不变 → 匹配顺序不变
    const reimported = run('-R2');
    expect(reimported.details[0]!.forecastLineId).toBe('F-ZZ-R2');
    expect(reimported.forecasts.find((f) => f.lineId === 'F-ZZ-R2')!.remainingQty).toBe(0);
    expect(reimported.forecasts.find((f) => f.lineId === 'F-AA-R2')!.remainingQty).toBe(20);
  });
});

/* ───────────── P0-2 · 安全库存目标与零缺口 ───────────── */

describe('P0-2 · 安全库存目标与零缺口', () => {
  it('① 库存 200 / 毛需 100 / 目标 20 / 起订 50 → 建议 0（零缺口不建）', () => {
    const net = computeNetRequirement({
      grossRequirement: 100,
      onHand: 200,
      inTransit: 0,
      allocated: 0,
      safetyStock: 20,
    });
    expect(net.netRequirement).toBe(0);
    const lot = applyLotSizing({
      netRequirement: net.netRequirement,
      safetyStock: 0,
      minOrderQty: 50,
      packMultiple: 0,
      fixedLot: 0,
    });
    expect(lot.suggestedQty).toBe(0);
  });

  it('①b 期间口径同值：整期一笔 → 合计建议 0', () => {
    const result = computePeriodLots({
      basis: 'off',
      independent: [{ date: WEEK1, qty: 100 }],
      onHand: 200,
      inTransit: 0,
      allocated: 0,
      safetyStock: 20,
      minOrderQty: 50,
      packMultiple: 0,
      fixedLot: 0,
    });
    expect(result.totalSuggestedQty).toBe(0);
  });

  it('② 按周需求 120 / 80 / 40、初存 100、起订 100 → 建议 100 / 0 / 100（余量逐周传递）', () => {
    const result = computePeriodLots({
      basis: 'week',
      independent: [
        { date: WEEK1, qty: 120 },
        { date: WEEK2, qty: 80 },
        { date: WEEK3, qty: 40 },
      ],
      onHand: 100,
      inTransit: 0,
      allocated: 0,
      safetyStock: 0,
      minOrderQty: 100,
      packMultiple: 0,
      fixedLot: 0,
    });
    expect(result.groups.map((g) => g.suggestedQty)).toEqual([100, 0, 100]);
    expect(result.groups.map((g) => g.netRequirement)).toEqual([20, 0, 40]);
  });
});

/* ───────────── P0-3 · 供应时点 ───────────── */

describe('P0-3 · 供应时点（期间对齐）', () => {
  it('① 第三周入库不得冲第一周缺口（按周对齐）', () => {
    const result = computePeriodLots({
      basis: 'week',
      independent: [
        { date: WEEK1, qty: 100 },
        { date: WEEK2, qty: 50 },
        { date: WEEK3, qty: 50 },
      ],
      onHand: 0,
      inTransit: 0,
      allocated: 0,
      supply: [{ date: WEEK3, qty: 100 }],
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
    });
    expect(result.groups[0]!.netRequirement).toBe(100);
    expect(result.groups[1]!.netRequirement).toBe(50);
    expect(result.groups[2]!.netRequirement).toBe(0);
  });

  it('② 分来源：快照 onHand 期初可用；带预计日的批次按期冲抵，且不与扁平 inTransit 重复计数', () => {
    const result = computePeriodLots({
      basis: 'week',
      independent: [
        { date: WEEK1, qty: 100 },
        { date: WEEK2, qty: 50 },
      ],
      onHand: 20,
      inTransit: 50, // 扁平在途：传了 dated supply 后不再重复计入
      allocated: 0,
      supply: [{ date: WEEK2, qty: 50 }],
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
    });
    // 第一周只有期初 onHand 20 可用 → 缺口 80；第二周批次 50 入库冲抵 → 缺口 0
    expect(result.groups[0]!.netRequirement).toBe(80);
    expect(result.groups[1]!.netRequirement).toBe(0);
  });

  it('③ 标准版毛需求制不读取供应（grossOnly 回归保护）', async () => {
    const fixture = createFixture();
    let supplyCalls = 0;
    const deps = {
      ...fixture.deps,
      grossRequirementsOnly: true,
      supplyRepo: {
        ...fixture.deps.supplyRepo,
        async listSupplyBatches(orgId: string, snapshotNo: string) {
          supplyCalls += 1;
          return fixture.deps.supplyRepo.listSupplyBatches(orgId, snapshotNo);
        },
      },
    };
    const run = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    expect(run.stage).toBe('completed');
    expect(supplyCalls).toBe(0);
  });
});
