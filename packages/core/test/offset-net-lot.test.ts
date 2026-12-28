/**
 * PRD 07 章算例单测 · 冲销（7.1）与净需求（7.3）与批量取整（7.4）。
 *
 * R-01 验收：订单剩余 7,100 台、预测剩余 4,300 台、毛需求 11,400 台。
 * R-03 验收：27,160 件与 533,200 件。
 * R-04 验收：四条规则；533,200 → 534,000（抬高 800 件）。
 */
import { describe, expect, it } from 'vitest';
import { offsetDemand } from '../src/domain/demand/offset';
import type { ForecastLine, ForecastSource, SalesOrderLine } from '../src/domain/demand/types';
import { computeNetRequirement } from '../src/domain/engine/netRequirement';
import { applyLotSizing } from '../src/domain/engine/lotSizing';

const MATERIAL = 'FG-HEADLAMP-L';

function order(orderNo: string, qty: number, deliveryDate: string): SalesOrderLine {
  return {
    lineId: `${orderNo}-1`,
    orgId: 'ORG',
    orderNo,
    lineNo: 1,
    materialId: MATERIAL,
    qty,
    deliveryDate,
    customerId: 'CUST',
    status: 'approved',
    offsetQty: 0,
    remainingQty: qty,
    isSample: true,
  };
}

function forecast(lineId: string, weekStart: string, qty: number, batchId: string): ForecastLine {
  return {
    lineId,
    batchId,
    orgId: 'ORG',
    materialId: MATERIAL,
    weekBucketStart: weekStart,
    qty,
    offsetQty: 0,
    remainingQty: qty,
    isSample: true,
  };
}

describe('7.1 毛需求归集与冲销', () => {
  // 构造与 PRD 7.1 算例一致的数据集：
  // 4 张订单的剩余量与文档逐行一致（700 / 2,900 / 1,100 / 2,400 → 合计 7,100）。
  // 预测侧：4 个被完全冲销的周桶 + 4 个未被冲销的周桶（合计剩余 4,300）。
  // 注：PRD 7.1 的逐行冲销金额是部分快照（订单冲销 6,600 与所列预测冲销 1,200 不守恒），
  // 本用例在守恒的前提下复现文档的三项合计与四张订单的逐行剩余。
  const orders = [
    order('XSDD000001', 3000, '2026-11-30'),
    order('XSDD000002', 4500, '2026-12-07'),
    order('XSDD000003', 2600, '2026-12-28'),
    order('XSDD000011', 3600, '2027-01-11'),
  ];

  const forecasts = [
    // 与订单同周桶、被完全冲销
    forecast('F1', '2026-11-30', 2300, 'B-ERP'),
    forecast('F2', '2026-12-07', 1600, 'B-ERP'),
    forecast('F3', '2026-12-28', 1500, 'B-ERP'),
    forecast('F4', '2027-01-11', 1200, 'B-ERP'),
    // 无订单的周桶，全额剩余
    forecast('F5', '2026-12-14', 1200, 'B-ERP'),
    forecast('F6', '2027-01-18', 1400, 'B-ERP'),
    forecast('F7', '2027-01-25', 1300, 'B-EXCEL'),
    forecast('F8', '2027-02-01', 400, 'B-EXCEL'),
  ];

  const sourceByBatch = new Map<string, ForecastSource>([
    ['B-ERP', 'erp'],
    ['B-EXCEL', 'excel'],
  ]);

  it('订单全额保留 13,700 台（批28 · P0-1：订单是实需求，不因消耗预测而减少）', () => {
    const result = offsetDemand({ runId: 'RUN', orders, forecasts, forecastSourceByBatch: sourceByBatch });
    const byOrder = new Map(result.orders.map((o) => [o.orderNo, o.remainingQty]));

    expect(byOrder.get('XSDD000001')).toBe(3000);
    expect(byOrder.get('XSDD000002')).toBe(4500);
    expect(byOrder.get('XSDD000003')).toBe(2600);
    expect(byOrder.get('XSDD000011')).toBe(3600);

    const total = result.orders.reduce((acc, o) => acc + o.remainingQty, 0);
    expect(total).toBe(13700);
    // 消耗登记仍在（审计 + 跨轮幂等）：四张订单合计消耗预测 6,600，只是自身需求不再被扣减。
    // PRD 07 章算例的「订单剩余 7,100」是旧口径（订单被预测冲销），随本批修订挂账。
    expect(result.orders.reduce((acc, o) => acc + o.offsetQty, 0)).toBe(6600);
  });

  it('预测剩余合计 4,300 台', () => {
    const result = offsetDemand({ runId: 'RUN', orders, forecasts, forecastSourceByBatch: sourceByBatch });
    const total = result.forecasts.reduce((acc, f) => acc + f.remainingQty, 0);
    expect(total).toBe(4300);
  });

  it('毛需求 18,000 台（订单全额 13,700 + 预测剩余 4,300）', () => {
    const result = offsetDemand({ runId: 'RUN', orders, forecasts, forecastSourceByBatch: sourceByBatch });
    expect(result.grossByMaterial.get(MATERIAL)).toBe(18000);
  });

  it('冲销守恒：订单冲销量之和 = 预测冲销量之和', () => {
    const result = offsetDemand({ runId: 'RUN', orders, forecasts, forecastSourceByBatch: sourceByBatch });
    const orderOffset = result.orders.reduce((acc, o) => acc + o.offsetQty, 0);
    const forecastOffset = result.forecasts.reduce((acc, f) => acc + f.offsetQty, 0);
    expect(orderOffset).toBe(forecastOffset);
    expect(orderOffset).toBe(6600);
  });

  it('预测先取 ERP 来源再取 Excel 来源（先进先出）', () => {
    // 同周桶内两张订单（合计 120）+ ERP 50 与 Excel 150
    const localOrders = [order('A', 60, '2026-12-07'), order('B', 60, '2026-12-08')];
    const localForecasts = [
      forecast('FE', '2026-12-07', 150, 'B-EXCEL'),
      forecast('FR', '2026-12-07', 50, 'B-ERP'),
    ];
    const result = offsetDemand({
      runId: 'RUN',
      orders: localOrders,
      forecasts: localForecasts,
      forecastSourceByBatch: sourceByBatch,
    });
    // ERP 预测先被完全消耗
    const erp = result.forecasts.find((f) => f.lineId === 'FR')!;
    const excel = result.forecasts.find((f) => f.lineId === 'FE')!;
    expect(erp.remainingQty).toBe(0);
    // Excel 预测被消耗 70（120 − 50），剩余 80
    expect(excel.offsetQty).toBe(70);
    expect(excel.remainingQty).toBe(80);
    // 订单按交付日期排序，A 先冲销；两张订单都被完全冲销
    const a = result.orders.find((o) => o.orderNo === 'A')!;
    const b = result.orders.find((o) => o.orderNo === 'B')!;
    expect(a.offsetQty).toBe(60);
    expect(b.offsetQty).toBe(60);
    // 第一条冲销明细必须指向 ERP 预测
    const first = result.details.find((d) => d.sequence === 1)!;
    expect(first.forecastLineId).toBe('FR');
    expect(first.orderLineId).toBe(a.lineId);
  });

  it('草稿与已关闭订单不参与运算', () => {
    const draft = { ...order('DRAFT', 999, '2026-12-07'), status: 'draft' as const };
    const closed = { ...order('CLOSED', 888, '2026-12-07'), status: 'closed' as const };
    const result = offsetDemand({
      runId: 'RUN',
      orders: [draft, closed],
      forecasts: [],
      forecastSourceByBatch: sourceByBatch,
    });
    expect(result.orders[0]!.offsetQty).toBe(0);
    expect(result.orders[1]!.offsetQty).toBe(0);
    // 非已审核订单不计入毛需求
    expect(result.grossByMaterial.get(MATERIAL)).toBeUndefined();
  });
});

describe('7.3 净需求与建议量', () => {
  it('LED 恒流驱动 IC：32,160 − 2,600 − 3,000 + 600 = 27,160', () => {
    const result = computeNetRequirement({
      grossRequirement: 32160,
      onHand: 2600,
      inTransit: 3000,
      allocated: 600,
    });
    expect(result.netRequirement).toBe(27160);
  });

  it('3030 贴片 LED 灯珠：647,200 − 86,000 − 40,000 + 12,000 = 533,200', () => {
    const result = computeNetRequirement({
      grossRequirement: 647200,
      onHand: 86000,
      inTransit: 40000,
      allocated: 12000,
    });
    expect(result.netRequirement).toBe(533200);
  });

  it('净需求下限为 0', () => {
    const result = computeNetRequirement({
      grossRequirement: 100,
      onHand: 500,
      inTransit: 0,
      allocated: 0,
    });
    expect(result.netRequirement).toBe(0);
  });

  it('六条计算行与净需求同源同值', () => {
    const result = computeNetRequirement({
      grossRequirement: 32160,
      onHand: 2600,
      inTransit: 3000,
      allocated: 600,
    });
    expect(result.rows.grossRequirement).toBe(32160);
    expect(result.rows.minusOnHand).toBe(2600);
    expect(result.rows.minusInTransit).toBe(3000);
    expect(result.rows.plusExpectedReceipt).toBe(3000);
    expect(result.rows.plusAllocated).toBe(600);
    expect(result.rows.netRequirement).toBe(result.netRequirement);
  });
});

describe('7.4 批量与取整规则', () => {
  it('按需：未配置任何批量参数 → 建议量 = 净需求 + 安全库存', () => {
    const result = applyLotSizing({
      netRequirement: 27160,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
    });
    expect(result.suggestedQty).toBe(27160);
    expect(result.roundingBasis).toBe('按需');
  });

  it('按起订量：低于起订量时抬到起订量', () => {
    const result = applyLotSizing({
      netRequirement: 100,
      safetyStock: 0,
      minOrderQty: 500,
      packMultiple: 0,
      fixedLot: 0,
    });
    expect(result.suggestedQty).toBe(500);
    expect(result.roundingBasis).toContain('起订量 500');
  });

  it('按包装倍数：533,200 → 534,000（抬高 800 件）', () => {
    const result = applyLotSizing({
      netRequirement: 533200,
      safetyStock: 0,
      minOrderQty: 500000,
      packMultiple: 1000,
      fixedLot: 0,
    });
    expect(result.suggestedQty).toBe(534000);
    expect(result.raisedQty).toBe(800);
    expect(result.roundingBasis).toContain('包装倍数 1000');
    // 起订量判断：533,200 ≥ 500,000，不抬高
    expect(result.roundingBasis).toContain('不抬高');
  });

  it('按固定批量：⌈值 ÷ 固定批量⌉ × 固定批量', () => {
    const result = applyLotSizing({
      netRequirement: 1000,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 300,
    });
    expect(result.suggestedQty).toBe(1200);
    expect(result.roundingBasis).toContain('固定批量 300');
  });

  it('规则顺序：起订量 → 包装倍数 → 固定批量', () => {
    const result = applyLotSizing({
      netRequirement: 100,
      safetyStock: 0,
      minOrderQty: 500,
      packMultiple: 128,
      fixedLot: 1000,
    });
    // 100 → 起订量 500 → 包装倍数 ⌈500/128⌉×128 = 512 → 固定批量 ⌈512/1000⌉×1000 = 1000
    expect(result.suggestedQty).toBe(1000);
  });
});
