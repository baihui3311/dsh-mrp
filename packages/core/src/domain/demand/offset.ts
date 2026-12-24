/**
 * 毛需求归集与冲销 —— PRD 7.1（V2.9 起含**冲销窗口**，doc 33 · A-4 / 差距 G-1）。
 *
 * 毛需求 = 未冲销订单剩余 + 未冲销预测剩余 + 上游展开贡献量。
 * 冲销规则：同物料内，销售订单按交付日期排序，预测按「距订单周桶近的桶优先、
 * 同桶内先 ERP 后 Excel、再按批次号与行号稳定排序」，先进先出逐行冲销，
 * 直到订单数量耗尽或窗口内预测耗尽。
 *
 * ## 窗口（`window`，缺省 = 0/0）
 *
 * `backwardDays` / `forwardDays` 把「只能同周桶冲销」放宽为「订单周桶向前 / 向后各 N 天内的预测桶都可冲销」，
 * 对应 Oracle `backward / forward consumption days`[O5][O7] 与金蝶四策略里真正决定结果的那一维[K1]。
 * **0/0 时候选集退化为「同一个周桶」**：相邻桶的区间与本桶窗口 [周一, 周日] 不相交，
 * 排序键在本桶内也退化成改造前的 (来源, 批次, 行号) —— 于是逐值等值（含 `sequence` 与 `detailId`）
 * 是**结构上成立**的，不是靠分支绕过去的（`forecastOffsetWindow.test.ts` 用整轮结果逐值对比钉住）。
 *
 * 两条口径边界（写进 PRD 7.1，实现里不藏）：
 *  - **超窗不冲销**、剩余量保留为未冲销需求（不放宽成「最后兜底全冲」）；
 *  - 同一预测行可被多个订单周桶看到，**先处理的订单桶先吃**（贪心，处理顺序 = 订单周桶的输入顺序，
 *    同桶内按交付日 / 单号 / 行号）；仓储侧订单与预测都带 `ORDER BY`，故该顺序是确定的。
 */
import { q4 } from '../../shared/decimal';
import { addDays, parseDate, weekBucketStart } from '../../shared/date';
import type { ForecastLine, ForecastSource, OffsetDetail, SalesOrderLine } from './types';

/** 冲销窗口：允许订单周桶向前（较早）/ 向后（较晚）各扩 N 天 */
export interface OffsetWindow {
  readonly backwardDays: number;
  readonly forwardDays: number;
}

/** 无窗口 = 改造前口径（同一个周桶） */
export const NO_OFFSET_WINDOW: OffsetWindow = { backwardDays: 0, forwardDays: 0 };

export interface OffsetInput {
  readonly runId: string;
  readonly orders: readonly SalesOrderLine[];
  readonly forecasts: readonly ForecastLine[];
  /** 预测行所属批次的来源，用于 ERP 优先于 Excel */
  readonly forecastSourceByBatch: ReadonlyMap<string, ForecastSource>;
  /**
   * 冲销窗口（天）。**缺省或 0/0 = 现行同周桶口径**（PRD 7.1 · doc 33 A-4）。
   * 判定用「周桶区间与订单周桶扩窗后是否相交」，因此窗口按天给、粒度仍是周桶。
   */
  readonly window?: OffsetWindow;
  readonly now?: string;
}

export interface OffsetResult {
  readonly orders: readonly SalesOrderLine[];
  readonly forecasts: readonly ForecastLine[];
  readonly details: readonly OffsetDetail[];
  /** 按物料汇总的毛需求（订单剩余 + 预测剩余） */
  readonly grossByMaterial: ReadonlyMap<string, number>;
}

const SOURCE_RANK: Readonly<Record<ForecastSource, number>> = { erp: 0, excel: 1 };

export function offsetDemand(input: OffsetInput): OffsetResult {
  const now = input.now ?? new Date().toISOString();

  const orders = input.orders.map((line) => ({ ...line }));
  const forecasts = input.forecasts.map((line) => ({ ...line }));
  const details: OffsetDetail[] = [];

  // 只让「已审核」订单参与运算（PRD 5.4.2）
  const activeOrders = orders.filter((line) => line.status === 'approved');

  // 按「物料 + 周桶」分组
  const keyOf = (materialId: string, date: string) => `${materialId}@@${weekBucketStart(date)}`;

  const ordersByBucket = new Map<string, typeof activeOrders>();
  for (const line of activeOrders) {
    // `deliveryDate` = **请求交付日**（doc 76 · D-3）：落预测周桶只吃它；承诺交付日（promisedDeliveryDate，0026）不参与运算。
    const key = keyOf(line.materialId, line.deliveryDate);
    const list = ordersByBucket.get(key);
    if (list) list.push(line);
    else ordersByBucket.set(key, [line]);
  }

  const forecastsByBucket = new Map<string, typeof forecasts>();
  for (const line of forecasts) {
    const key = keyOf(line.materialId, line.weekBucketStart);
    const list = forecastsByBucket.get(key);
    if (list) list.push(line);
    else forecastsByBucket.set(key, [line]);
  }

  let sequence = 0;

  const window = input.window ?? NO_OFFSET_WINDOW;
  const bucketStartOf = (key: string) => key.slice(key.indexOf('@@') + 2);
  const materialOf = (key: string) => key.slice(0, key.indexOf('@@'));

  /** 某物料的全部预测桶（含桶起始日，便于按「距订单桶远近」排序） */
  const forecastBucketsOf = new Map<string, { start: string; lines: ForecastLine[] }[]>();
  for (const [key, lines] of forecastsByBucket) {
    const materialId = materialOf(key);
    const list = forecastBucketsOf.get(materialId);
    const entry = { start: bucketStartOf(key), lines };
    if (list) list.push(entry);
    else forecastBucketsOf.set(materialId, [entry]);
  }

  for (const [key, bucketOrders] of ordersByBucket) {
    /**
     * 候选预测行 = 与本订单周桶的**扩窗区间**相交的那些周桶里的预测行。
     * 0/0 时区间就是本桶 [周一, 周日]，只有同一个周桶相交 → 与改造前完全同一份列表。
     */
    const orderStart = bucketStartOf(key);
    const orderEnd = addDays(orderStart, 6);
    const from = addDays(orderStart, -Math.max(0, window.backwardDays));
    const to = addDays(orderEnd, Math.max(0, window.forwardDays));
    const overlapping = (forecastBucketsOf.get(materialOf(key)) ?? []).filter(
      (bucket) => bucket.start <= to && addDays(bucket.start, 6) >= from,
    );
    if (overlapping.length === 0) continue;

    // 销售订单按交付日期排序（同日按行号稳定排序）
    bucketOrders.sort(
      // `deliveryDate` = **请求交付日**（doc 76 · D-3）：落预测周桶只吃它；承诺交付日（promisedDeliveryDate，0026）不参与运算。
      (a, b) => a.deliveryDate.localeCompare(b.deliveryDate) || a.orderNo.localeCompare(b.orderNo) || a.lineNo - b.lineNo,
    );

    /**
     * 预测顺序：**距订单周桶近的桶优先**（同距离先较早的桶），同桶内先 ERP 后 Excel、
     * 再按批次号与行号稳定排序。
     * 0/0 只有一个候选桶，距离项恒为 0 → 排序键退化成改造前的 (来源, 批次, 行号)，逐值不变。
     */
    const DAY_MS = 86_400_000;
    const orderEpoch = parseDate(orderStart);
    /** 桶起始日与订单周桶起始日的自然日差（带符号） */
    const dayGap = (start: string) => Math.round((parseDate(start) - orderEpoch) / DAY_MS);
    // 权重 = 距离 × 4 + 方向偏移（+1 保证非负）：距离小的先冲，同距离先较早的桶
    const bucketWeight = (start: string) => Math.abs(dayGap(start)) * 4 + (dayGap(start) < 0 ? 0 : dayGap(start) > 0 ? 2 : 1);
    const bucketOf = new Map<string, string>();
    const bucketWeightOf = new Map<string, number>();
    for (const bucket of overlapping) {
      for (const line of bucket.lines) {
        bucketOf.set(line.lineId, bucket.start);
        bucketWeightOf.set(line.lineId, bucketWeight(bucket.start));
      }
    }
    const bucketForecasts = overlapping.flatMap((bucket) => bucket.lines);
    bucketForecasts.sort((a, b) => {
      const startA = bucketOf.get(a.lineId)!;
      const startB = bucketOf.get(b.lineId)!;
      const weightA = bucketWeightOf.get(a.lineId)!;
      const weightB = bucketWeightOf.get(b.lineId)!;
      if (weightA !== weightB) return weightA - weightB;
      if (startA !== startB) return startA.localeCompare(startB);
      const rankA = SOURCE_RANK[input.forecastSourceByBatch.get(a.batchId) ?? 'excel'];
      const rankB = SOURCE_RANK[input.forecastSourceByBatch.get(b.batchId) ?? 'excel'];
      return rankA - rankB || a.batchId.localeCompare(b.batchId) || a.lineId.localeCompare(b.lineId);
    });

    // 先进先出逐行冲销
    let orderIndex = 0;
    let forecastIndex = 0;
    while (orderIndex < bucketOrders.length && forecastIndex < bucketForecasts.length) {
      const order = bucketOrders[orderIndex]!;
      const forecast = bucketForecasts[forecastIndex]!;
      const orderLeft = q4(order.qty - order.offsetQty);
      const forecastLeft = q4(forecast.qty - forecast.offsetQty);
      if (orderLeft <= 0) {
        orderIndex += 1;
        continue;
      }
      if (forecastLeft <= 0) {
        forecastIndex += 1;
        continue;
      }
      const qty = q4(Math.min(orderLeft, forecastLeft));
      order.offsetQty = q4(order.offsetQty + qty);
      order.remainingQty = q4(order.qty - order.offsetQty);
      forecast.offsetQty = q4(forecast.offsetQty + qty);
      forecast.remainingQty = q4(forecast.qty - forecast.offsetQty);
      sequence += 1;
      details.push({
        detailId: `${input.runId}-OFF-${String(sequence).padStart(6, '0')}`,
        runId: input.runId,
        orderLineId: order.lineId,
        forecastLineId: forecast.lineId,
        qty,
        sequence,
        offsetAt: now,
      });
    }
  }

  // 毛需求 = 订单剩余 + 预测剩余（上游展开贡献量在展开阶段叠加）
  const grossByMaterial = new Map<string, number>();
  const add = (materialId: string, value: number) => {
    grossByMaterial.set(materialId, q4((grossByMaterial.get(materialId) ?? 0) + value));
  };
  for (const line of orders) {
    if (line.status === 'approved') add(line.materialId, q4(line.qty - line.offsetQty));
  }
  for (const line of forecasts) add(line.materialId, q4(line.qty - line.offsetQty));

  return { orders, forecasts, details, grossByMaterial };
}
