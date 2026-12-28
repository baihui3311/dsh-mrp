/**
 * 毛需求归集与冲销 —— PRD 7.1（V2.9 起含**冲销窗口**，doc 33 · A-4 / 差距 G-1）。
 *
 * 毛需求 = 订单全额（实需求，不因消耗预测而减少）+ 未被消耗的预测剩余 + 上游展开贡献量。
 * 冲销规则：同物料内，销售订单按交付日期排序，预测按「距订单周桶近的桶优先、
 * 同桶内先 ERP 后 Excel、再按**业务批号**与行号稳定排序」，先进先出逐行消耗预测，
 * 直到订单数量耗尽或窗口内预测耗尽。
 *
 * ## 订单与预测不相互抵消（批28 · P0-1「预测双扣」修复）
 *
 * 旧口径把同一笔消耗**同时**记在订单与预测两侧（订单 remaining 减少、预测 remaining 减少），
 * 于是同桶订单 100 + 预测 100 会相消成 0 —— 订单是实需求，预测只是对同一批需求的估计，
 * 两者相遇应当「订单优先、预测补差」：`max(订单, 预测)`，而不是相减。
 *
 * 现在的口径：
 *  - `order.offsetQty` = 该订单**已消耗的预测量**（审计 + 跨轮幂等：重跑不会把同一张订单
 *    再拿去吃一遍剩余预测）；
 *  - `order.remainingQty` = `order.qty`（订单实需求全额保留，**不因消耗预测而减少**）；
 *  - `forecast.offsetQty / remainingQty` = 预测被消耗量 / 剩余（预测侧照旧递减）；
 *  - 毛需求 = Σ 已审核订单全额 + Σ 预测剩余 ⇒ 同窗 `max(订单, 预测)`、跨窗相加。
 *
 * ## 稳定业务行序（批28 · P0-1 验收④）
 *
 * `lineId` / `batchId` 是**代理主键**（导入时 `ids.next('FCL')` 现取），重导即变——
 * 用它们排序会让「同一份业务内容重导一次」改变预测行的消耗顺序。
 * 因此排序键在批次维度改用**业务批号**（`forecastBatchNoByBatch`，缺省回落 `batchId`），
 * 代理主键只做最后决胜（同批同桶同物料的重复行）。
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
   * 预测行所属批次的**业务批号**（`forecast_batch.batch_no`）——稳定业务行序的排序键。
   * 缺省时回落 `batchId`（代理主键，重导即变）；传入后同桶内按业务批号排序，
   * 重导同一份业务内容不会改变预测行的消耗顺序（批28 · P0-1 验收④）。
   */
  readonly forecastBatchNoByBatch?: ReadonlyMap<string, string>;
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
    const batchNoOf = (line: ForecastLine): string =>
      input.forecastBatchNoByBatch?.get(line.batchId) ?? line.batchId;
    bucketForecasts.sort((a, b) => {
      const startA = bucketOf.get(a.lineId)!;
      const startB = bucketOf.get(b.lineId)!;
      const weightA = bucketWeightOf.get(a.lineId)!;
      const weightB = bucketWeightOf.get(b.lineId)!;
      if (weightA !== weightB) return weightA - weightB;
      if (startA !== startB) return startA.localeCompare(startB);
      const rankA = SOURCE_RANK[input.forecastSourceByBatch.get(a.batchId) ?? 'excel'];
      const rankB = SOURCE_RANK[input.forecastSourceByBatch.get(b.batchId) ?? 'excel'];
      // 业务批号优先于代理主键（批28 · P0-1 验收④：重导不改匹配顺序）；代理主键只做最后决胜
      return (
        rankA - rankB ||
        batchNoOf(a).localeCompare(batchNoOf(b)) ||
        a.weekBucketStart.localeCompare(b.weekBucketStart) ||
        a.materialId.localeCompare(b.materialId) ||
        a.lineId.localeCompare(b.lineId)
      );
    });

    // 先进先出逐行消耗预测（订单侧只登记消耗量，不减少自身需求）
    let orderIndex = 0;
    let forecastIndex = 0;
    while (orderIndex < bucketOrders.length && forecastIndex < bucketForecasts.length) {
      const order = bucketOrders[orderIndex]!;
      const forecast = bucketForecasts[forecastIndex]!;
      /** 该订单**还能**消耗多少预测（已消耗的不重复吃——跨轮幂等） */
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

  // 毛需求 = 订单全额 + 预测剩余（上游展开贡献量在展开阶段叠加）
  const grossByMaterial = new Map<string, number>();
  const add = (materialId: string, value: number) => {
    grossByMaterial.set(materialId, q4((grossByMaterial.get(materialId) ?? 0) + value));
  };
  for (const line of orders) {
    // 订单是实需求：不因消耗预测而减少（`remainingQty` 恒等于 `qty`；旧口径两端相减即「双扣」）
    if (line.status === 'approved') {
      line.remainingQty = q4(line.qty);
      add(line.materialId, q4(line.qty));
    }
  }
  for (const line of forecasts) add(line.materialId, q4(line.qty - line.offsetQty));

  return { orders, forecasts, details, grossByMaterial };
}
