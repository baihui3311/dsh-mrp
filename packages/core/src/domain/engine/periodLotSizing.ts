/**
 * 期间批量（按期间合并）—— PRD 7.4 第五条 / 5.6.1 运算参数 / 5.7.2 需求计算表
 * （报告 33 §3 A-2 · 差距 G-4；用户裁决 C-2 授权改写 7.4，**默认关闭**）。
 *
 * ## 一句话语义
 *
 * 同一物料在**同一期间**（日 / 周 / 月）内的净需求先合并成一笔，再按 7.4 既有的
 * 「起订量 → 包装倍数 → 固定批量」顺序取整；**基准未配置（`off`）即跳过本条**，
 * 全部需求落进唯一一组 = 完全等于改造前的「整期一笔」。
 *
 * ## 为什么这样落在本仓架构里（必须写清，别让下一个人以为还能再省一步）
 *
 * - 本仓计划行是「**同一物料同一运算一笔**」（`runMrp` 阶段四按展开物料逐行产出），
 *   行业 POQ 的「每期间一行」在本波**不做**——改计划行基数会连带 6.1 状态机、
 *   滚动线归因（按物料对齐两期）与 `planIdByMaterial` 的既有口径，属结构性变更，已登记待裁决。
 *   因此本模块产出的是「**每期间一笔建议量 + 本行合计**」：凑整真正按期间发生，
 *   期间过程在需求计算表可见，计划行基数不变。
 * - 本模块只算「一个物料的期间合并结果」，**跨层传导不在这里做**：
 *   父件合并后的合计量由 `periodFeedback.ts` 的不动点循环回灌给 7.2 展开层
 *   （doc 39 · 用户裁决「修：二次展开回灌」；此前的「不回灌」缺口登记在 doc 37 §7②，已在本批关闭）。
 *   因此阶段四必须复用**收敛那一轮**的分析结果，不能重算第二遍。
 *
 * ## 与既有口径的两条等值关系（不是推演，`periodLotSizing.test.ts` 逐值钉住）
 *
 * 1. **净需求合计等值**：供应按期滚动抵扣（早期没用完的余量顺延给下一期）时，
 *    分期净需求之和 == 7.3 一次性净需求
 *    `floorZero(毛 + 已分配 − 库存 − 在途 − 在制)`；所以 `off` 时本模块的输出
 *    与改造前**逐值相同**（同基数、同取整次数、同依据串）；
 * 2. **周基准复用现有周桶口径**：期间起点直接取 `weekBucketStart`（周一起始），
 *    与 7.1 冲销、5.7.2 需求计算表的周桶是同一个函数，不另立一套周边界。
 */
import { floorZero, q4 } from '../../shared/decimal';
import { addDays, weekBucketStart, type BusinessDate } from '../../shared/date';
import { applyLotSizing, type LotSizingRuleSelection } from './lotSizing';

/** 期间批量基准：三档可选，`off` = 关闭（默认，等价于改造前的一次性凑整） */
export type PeriodLotBasis = 'day' | 'week' | 'month';
export type PeriodLotBasisSelection = PeriodLotBasis | 'off';

/** 中文标签（界面与取整依据共用一份） */
export const PERIOD_LOT_BASIS_LABELS: Readonly<Record<PeriodLotBasisSelection, string>> = {
  off: '关闭',
  day: '按日',
  week: '按周',
  month: '按月',
};

/** 归一：认枚举码与 PRD 中文原词；认不出返回 `null`（由参数校验报违规，不静默兜底） */
export function normalizePeriodLotBasis(raw: unknown): PeriodLotBasisSelection | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '' || text === 'off' || text === '关闭' || text === '不适用') return 'off';
  if (text === 'day' || text === '按日' || text === '日') return 'day';
  if (text === 'week' || text === '按周' || text === '周' || text === '按周（复用周桶）') return 'week';
  if (text === 'month' || text === '按月' || text === '月') return 'month';
  return null;
}

/** 无任何需求时的占位组键（不会有组产出，仅避免 `offKey` 取到 undefined） */
const SNAPSHOT_LESS_PERIOD: BusinessDate = '1970-01-01';

/** 一条期间需求来源（订单剩余按交付日、预测剩余按周桶、上游展开贡献按本行需求日） */
export interface PeriodDemandSource {
  readonly date: BusinessDate;
  readonly qty: number;
}

/** 单个期间组（基准的一格）：合并结果 + 该组走完 7.4 既有顺序后的建议量 */
export interface PeriodLotGroup {
  /** 期间起点（日基准 = 当日；周基准 = 周一起始；月基准 = 月首日） */
  readonly periodStart: BusinessDate;
  /** 期间终点（含），用于界面标注覆盖区间 */
  readonly periodEnd: BusinessDate;
  readonly basis: PeriodLotBasisSelection;
  /** 本组合并的原始需求笔数（`off` 时 = 全部笔数） */
  readonly mergedSources: number;
  /** 本组合并后的毛需求（含首期叠加已分配，口径见模块头注） */
  readonly grossRequirement: number;
  /** 滚动抵扣供应后的本期间净需求（下限 0） */
  readonly netRequirement: number;
  /** 参与本组凑整的「净需求 + 安全库存」安全库存只加在**第一个有需求的期间**，不逐期重复计提 */
  readonly beforeRounding: number;
  readonly suggestedQty: number;
  readonly raisedQty: number;
  /** 该组走 7.4 既有顺序的依据串（未配置即跳过 → 按需） */
  readonly roundingBasis: string;
  /** 本组安全库存计提量（其余组为 0） */
  readonly safetyStockApplied: number;
}

export interface PeriodLotInput {
  readonly basis: PeriodLotBasisSelection;
  /** 独立需求剩余（订单交付日 / 预测周桶） */
  readonly independent: readonly PeriodDemandSource[];
  /** 上游展开贡献（PRD 7.2），按本行需求日归期；不传 = 无上游贡献 */
  readonly upstream?: readonly PeriodDemandSource[];
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  /** 在制（滚动 PRD 7.5 口径；MRP 线不传即 0） */
  readonly wip?: number;
  /**
   * **带预计入库日的供应**（批28 · P0-3：采购在途 / 生产在制 / 内部确认计划，按 `expectedDate` 归期）。
   * 传入后按期间对齐冲抵：第三周入库**不得**冲第一周缺口；且**不再重复计入扁平 `inTransit`**
   * （PRD 5.7.4：批次数量之和即该行预计入库）。不传 = 改造前口径（扁平在途期初一次性可用）。
   */
  readonly supply?: readonly PeriodDemandSource[];
  readonly safetyStock: number;
  readonly minOrderQty: number;
  readonly packMultiple: number;
  readonly fixedLot: number;
  /** 与 7.4 既有档位完全同参：期间批量不改变单档行为，只改变「凑整发生的分组」 */
  readonly lotSizingRule?: LotSizingRuleSelection | null;
}

export interface PeriodLotResult {
  readonly basis: PeriodLotBasisSelection;
  readonly groups: readonly PeriodLotGroup[];
  readonly totalGrossRequirement: number;
  readonly totalNetRequirement: number;
  readonly totalSuggestedQty: number;
  /** 写进计划行 `rounding_basis` 的汇总串（关闭时与改造前逐字相同） */
  readonly basisNote: string;
}

/** 期间起点：周基准直接复用 7.1 / 5.7.2 的同一个周桶函数 */
function periodStartOf(date: BusinessDate, basis: PeriodLotBasis): BusinessDate {
  if (basis === 'day') return date;
  if (basis === 'week') return weekBucketStart(date);
  return `${date.slice(0, 7)}-01`;
}

function periodEndOf(start: BusinessDate, basis: PeriodLotBasis, demandDates: readonly BusinessDate[]): BusinessDate {
  if (basis === 'day') return start;
  if (basis === 'week') return addDays(start, 6);
  const monthEnd = `${start.slice(0, 7)}-01`;
  // 月末取该月内实际出现的最晚需求日与「下月首日前一天」中的较小者：
  // 期间终点只为界面标注覆盖区间，不得越过本组真实需求
  const within = demandDates.filter((d) => d >= monthEnd && d.slice(0, 7) === start.slice(0, 7));
  const lastDay = within.length > 0 ? within.reduce((a, b) => (a > b ? a : b)) : monthEnd;
  return lastDay;
}

/**
 * 按期间合并并逐组凑整。
 *
 * `basis = 'off'` 时所有需求落进**唯一一组**：毛需求 = 全部之和、供应一次性抵扣、
 * 安全库存一次计提、取整一次 → 与改造前 `applyLotSizing(净需求 + 安全库存)` 逐值相同。
 */
export function computePeriodLots(input: PeriodLotInput): PeriodLotResult {
  const entries: { date: BusinessDate; qty: number }[] = [
    ...input.independent.map((s) => ({ date: s.date, qty: q4(s.qty) })),
    ...(input.upstream ?? []).map((s) => ({ date: s.date, qty: q4(s.qty) })), 
  ].filter((entry) => entry.qty > 0);

  const basis: PeriodLotBasisSelection = input.basis;
  /**
   * 关闭 = 单组。组键取**最早那条需求的日期**而不是哨兵字符串：
   * 一是 `periodStart` 会被计划行依据串与需求计算表当日期消费（写成 'ALL' 直接崩
   * ——本仓实测过：`gridBucketKey` 收到 'ALL' 抛 `日期格式应为 YYYY-MM-DD`）；
   * 二是「这一组覆盖 最早日 → 最晚日」本来就是关闭态的正确描述。
   */
  const sortedDates = entries.map((entry) => entry.date).sort();
  const offKey = sortedDates.length > 0 ? sortedDates[0]! : SNAPSHOT_LESS_PERIOD;
  const keyOf = (date: BusinessDate): BusinessDate =>
    basis === 'off' ? offKey : periodStartOf(date, basis);

  const buckets = new Map<BusinessDate, { gross: number; sources: number; dates: BusinessDate[] }>();
  for (const entry of entries) {
    const key = keyOf(entry.date);
    const bucket = buckets.get(key) ?? { gross: 0, sources: 0, dates: [] };
    bucket.gross = q4(bucket.gross + entry.qty);
    bucket.sources += 1;
    bucket.dates.push(entry.date);
    buckets.set(key, bucket);
  }

  const totalGross = q4(entries.reduce((sum, entry) => sum + entry.qty, 0));
  const allocated = q4(input.allocated);
  /**
   * 期初可用：
   *  - 传了带预计日的供应批次（批28 · P0-3）⇒ 只算快照 onHand（扁平在途不再重复计入，
   *    PRD 5.7.4：批次数量之和即该行预计入库）；
   *  - 没传 ⇒ 改造前口径：onHand + 扁平在途 − 在制，期初一次性可用。
   */
  const available =
    input.supply !== undefined
      ? q4(input.onHand - q4(input.wip ?? 0))
      : q4(input.onHand + input.inTransit - q4(input.wip ?? 0));

  const orderedKeys = [...buckets.keys()].sort();
  /** 各期间的期末日（供应归期用：`off` 单组取组内最晚需求日） */
  const periodEndByKey = new Map<BusinessDate, BusinessDate>();
  for (const key of orderedKeys) {
    const bucket = buckets.get(key)!;
    periodEndByKey.set(
      key,
      basis === 'off'
        ? (bucket.dates.length > 0 ? bucket.dates.reduce((a, b) => (a > b ? a : b)) : key)
        : periodEndOf(key, basis as PeriodLotBasis, bucket.dates),
    );
  }
  /**
   * 批28 · P0-3：带预计入库日的供应归到「期末 ≥ 预计入库日」的**第一个期间**——
   * 第三周入库冲第三周及之后，绝不冲第一周缺口；晚于最后一个期间的供应本轮不冲抵。
   */
  const arrivalByKey = new Map<BusinessDate, number>();
  for (const supply of (input.supply ?? []).map((s) => ({ date: s.date, qty: q4(s.qty) }))) {
    if (supply.qty <= 0) continue;
    const key = orderedKeys.find((k) => (periodEndByKey.get(k) ?? k) >= supply.date);
    if (key === undefined) continue;
    arrivalByKey.set(key, q4((arrivalByKey.get(key) ?? 0) + supply.qty));
  }

  const groups: PeriodLotGroup[] = [];
  let remaining = available;
  let totalNet = 0;
  let totalSuggested = 0;

  for (const key of orderedKeys) {
    const bucket = buckets.get(key)!;
    // 已分配是需求侧占用（7.3 加项）：归入**第一个有需求的期间**，与整期口径等值
    const gross = q4(bucket.gross + (groups.length === 0 ? allocated : 0));
    /** 本期期初可用 = 上期期末结余 + 本期到货（批28 · P0-2 余量传递 / P0-3 到货归期） */
    const startAvailable = q4(remaining + (arrivalByKey.get(key) ?? 0));
    /**
     * 安全库存**整笔计提在第一个有需求的期间**（不是按净需求比例分摊、也不逐期重复计提）：
     * 一是 `off` 单组时才能与改造前口径等值；二是安全库存的语义就是「最早那一版货到手时必须在库」。
     * 批28 · P0-2：按**目标库存水平**计入净需求（毛需求 + 目标 − 期初可用），取整前不再重复叠加。
     */
    const safetyStockApplied = groups.length === 0 ? q4(input.safetyStock) : 0;
    const net = floorZero(q4(gross + safetyStockApplied - startAvailable));

    const lot = applyLotSizing({
      netRequirement: net,
      safetyStock: 0,
      minOrderQty: input.minOrderQty,
      packMultiple: input.packMultiple,
      fixedLot: input.fixedLot,
      lotSizingRule: input.lotSizingRule,
    });

    /**
     * 余量逐期传递（批28 · P0-2 验收②）：本期期末结余 = 期初可用 + **本期建议量** − 本期毛需求。
     * 旧口径只按毛需求递减、不把本期建的单算进来，于是「120/80/40、初存 100、起订 100」
     * 会算出 100/100/100 而不是 100/0/100（第二周的缺口其实已被第一周多订的量覆盖）。
     */
    remaining = q4(Math.max(0, startAvailable + lot.suggestedQty - gross));

    totalNet = q4(totalNet + net);
    totalSuggested = q4(totalSuggested + lot.suggestedQty);

    groups.push({
      periodStart: key,
      periodEnd: periodEndByKey.get(key) ?? key,
      basis,
      mergedSources: bucket.sources,
      grossRequirement: gross,
      netRequirement: net,
      beforeRounding: lot.beforeRounding,
      suggestedQty: lot.suggestedQty,
      raisedQty: lot.raisedQty,
      roundingBasis: lot.roundingBasis,
      safetyStockApplied,
    });
  }

  const basisNote =
    basis === 'off' || groups.length <= 1
      ? (groups[0]?.roundingBasis ?? '按需')
      : `期间批量（${PERIOD_LOT_BASIS_LABELS[basis]}）合并 ${groups.length} 个期间逐组凑整：` +
        groups
          .map((group) => `${group.periodStart} → ${String(group.suggestedQty)}（${group.roundingBasis}）`)
          .join('；') +
        `；合计 ${String(totalSuggested)}`;

  return {
    basis,
    groups,
    totalGrossRequirement: totalGross,
    totalNetRequirement: q4(totalNet),
    totalSuggestedQty: q4(totalSuggested),
    basisNote,
  };
}
