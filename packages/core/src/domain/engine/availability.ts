/**
 * 可满足性视图 —— 报告 33 §3 A-7 / §2 G-13，措辞按裁决 **C-5** 执行：
 * **对外一律叫「可满足性」，不叫 ATP**（ERP 的 ATP 是一整套规则体系，与这里不同物，
 * 混称会让客户以为我们交付了那套东西），且**只做物料承诺、不做产能承诺（CTP 属 N-3 不做）**。
 *
 * ## 它补的是哪个洞
 *
 * 5.7.3 只回答「缺多少」（缺口），销售问「这单能不能接、最早啥时交」时，
 * 计划员得把齐套结果**口算**成承诺（G-13）。本模块把那句口算写成一份可核对的判定。
 *
 * ## 四条口径（都是「不能再起第二套判定」的要求，不是风格偏好）
 *
 *  1. **供给合计与缺口沿用 5.7.3 那一份函数**：`supplyTotal()` / `computeShortage()`
 *     （`kitting.ts:35-41`）。本模块**不改**它们的定义，只在其上加承诺层的两件事。
 *     等值关系由用例逐条钉住（视图算出的缺口必须等于已落库的 `kitting_result.shortage_qty`），
 *     否则同一个物料会在「齐套与缺口」页与「可满足性」视图里报出两个数。
 *  2. **承诺层要扣掉已分配**：缺口问的是「供给够不够」，承诺问的是「还能不能再许给别人」——
 *     已被占用的量不能再许给第二个人，所以可承诺量上限是「供给合计 − 已分配」。
 *     「已分配把可用供应占空」这件事**已有 EX-06 一条判定**，这里复用同一个谓词
 *     （`overAllocated()`，见 `exceptionCodes.ts` 的 EX-06 分支也改调它），
 *     占空时承诺量归零并给出原因，而不是先许一遍再冲突。
 *  3. **补齐日按批次到货日 + 组织日历**：今日已有（现存 − 已分配）就够 → 承诺日 = 今日顺延到工作日；
 *     不够就按批次**预计到货日升序**累计，首次凑够可承诺量的那一天就是补齐日；
 *     落非工作日按 `rollForward()`（`backwardSchedule.ts:66`，RS-01 既有语义）顺延。
 *     **凑不够就不给日期**：需要靠「到货日未知」的批次才能凑够时返回 `null` 并写明原因——
 *     编一个日期比说「算不出来」危险得多。
 *  4. **不叠加提前期**：批次到货日已含采购/生产周期，再叠一次物料提前期就是重复扣时间。
 *     这条边界写进依据串，免得用户以为承诺日还能更早。
 *
 * 本模块是**纯函数**（只读计算视图），不写任何表、不新增单据 / 对象 / 状态，判定里也没有版本分支。
 */
import { floorZero, q4 } from '../../shared/decimal';
import {
  countWorkingDaysBetween,
  isWorkingDay,
  rollForward,
  type WorkingCalendar,
} from './backwardSchedule';
import { computeShortage, supplyTotal, type KittingSupply } from './kitting';

/** 参与承诺的到货批次（只取带类型的可延期供给：在途 / 在制 / 已确认计划） */
export interface AvailabilityArrival {
  readonly batchNo: string;
  readonly supplyType: 'purchase-in-transit' | 'production-wip' | 'internal-confirmed-plan';
  readonly qty: number;
  /** 预计到货日；`internal-confirmed-plan` 允许为空（PRD 5.7.4 只在在途 / 在制强制） */
  readonly expectedDate: string | null;
  readonly sourceDocNo: string | null;
}

export interface AvailabilityInput {
  /** 本行需求数量（计划行的需求口径，与 5.7.3 的「需求数量」同源） */
  readonly demandQty: number;
  readonly supply: KittingSupply;
  /** 已分配量（快照列） */
  readonly allocated: number;
  /** 现存 + 预计入库（EX-06 占空判定的口径，逐字沿用该分支的两个加数） */
  readonly onHand: number;
  readonly inTransit: number;
  readonly arrivals: readonly AvailabilityArrival[];
  readonly demandDate: string;
  /** 组织时区下的「今天」（PRD 7.7：同一时刻两组织可能不同日） */
  readonly today: string;
  readonly calendar: WorkingCalendar;
}

export interface AvailabilityBasis {
  /** 今日已可给的量（现存 − 已分配，下限 0） */
  readonly availableToday: number;
  /** 到货日未知的批量合计（这部分不参与补齐日累计，只参与数量） */
  readonly unknownDateQty: number;
  /** 参与补齐日推算的批次（按到货日升序，原样回传以便逐条核对） */
  readonly arrivals: readonly AvailabilityArrival[];
  /** 无法给出承诺日时的原因；能给就为 null（不写「未知」这种没用的话） */
  readonly unmetReason: string | null;
}

export interface AvailabilityView {
  /** 与 5.7.3 同一份函数：供给合计 */
  readonly supplyQty: number;
  /** 与 5.7.3 同一份函数：齐套缺口（等值断言的对象） */
  readonly shortage: number;
  /** 本行可承诺量 = min(需求, 供给合计 − 已分配) */
  readonly promisedQty: number;
  /** 可承诺量是否已覆盖整行需求 */
  readonly fullyAvailable: boolean;
  /** 最早可满足日；`null` = 算不出（见 basis.unmetReason），不编日期 */
  readonly earliestDate: string | null;
  /** 承诺日因落在非工作日而顺延时的原日期（没顺延为 null） */
  readonly rolledFrom: string | null;
  /** 承诺日晚于需求日的工作日数（不晚为 0），与 PRD 7.6 同一份计数函数 */
  readonly lateWorkingDays: number;
  readonly basis: AvailabilityBasis;
  readonly notes: readonly string[];
}

/** 对外固定措辞（屏侧、导出、文档都引这一份，别各处再写一遍近似话） */
export const AVAILABILITY_LABEL = '可满足性';
export const AVAILABILITY_NOTES: readonly string[] = [
  '仅物料承诺，不含产能：本视图不校验产线负荷与工序能力（产能承诺属另一件事，本产品不提供）。',
  '只读计算视图：不落库、不占用量，也不改变计划行的状态与版本。',
  '补齐日按批次预计到货日与组织工作日历推算（含日历例外），不再叠加物料提前期。',
];

/**
 * 「已分配把可用供应占空」的判定 —— **EX-06 与本视图共用这一份**（原判定内联在
 * `exceptionCodes.ts` 的 EX-06 分支里，抽出来是为了两侧不可能各说一套）。
 * 加数口径逐字沿用原分支：可用供应 = 现存 + 预计入库。
 */
export function overAllocated(input: {
  onHand: number;
  inTransit: number;
  allocated: number;
}): { readonly available: number; readonly over: number } | null {
  const available = q4(input.onHand + input.inTransit);
  if (!(input.allocated > 0 && available < input.allocated)) return null;
  return { available, over: q4(input.allocated - available) };
}

export function computeAvailability(input: AvailabilityInput): AvailabilityView {
  const supplyQty = supplyTotal(input.supply);
  const shortage = computeShortage(input.demandQty, supplyQty);
  const occupied = overAllocated({
    onHand: input.onHand,
    inTransit: input.inTransit,
    allocated: input.allocated,
  });
  // 占空：可用供应已被前面的单子吃光，这一行**不能再许**（先把原因摊开，不假装还有量可承诺）
  const promisable = occupied
    ? 0
    : floorZero(q4(supplyQty - input.allocated));
  const promisedQty = floorZero(q4(Math.min(input.demandQty, promisable)));

  const availableToday = floorZero(q4(input.onHand - Math.min(input.allocated, input.onHand)));
  const dated = input.arrivals
    .filter((item) => item.expectedDate !== null && item.qty > 0)
    .sort((a, b) => String(a.expectedDate).localeCompare(String(b.expectedDate)));
  const unknownDateQty = q4(
    input.arrivals.filter((item) => item.expectedDate === null).reduce((sum, item) => sum + item.qty, 0),
  );

  let earliestDate: string | null = null;
  let unmetReason: string | null = null;
  if (promisedQty <= 0) {
    unmetReason = occupied
      ? `已分配 ${q4(input.allocated)} 已把可用供应（现存 ${q4(input.onHand)} + 预计入库 ${q4(input.inTransit)} = ${occupied.available}）占空 ${occupied.over}，本行无可承诺量。`
      : '当前供应与已确认计划合计为 0，无可承诺量。';
  } else if (promisedQty <= availableToday) {
    // 今日已有就够承诺（现存扣掉已分配后的余量）
    earliestDate = input.today;
  } else {
    let running = availableToday;
    for (const arrival of dated) {
      running = q4(running + arrival.qty);
      if (running >= promisedQty) {
        earliestDate = arrival.expectedDate;
        break;
      }
    }
    if (earliestDate === null) {
      unmetReason =
        unknownDateQty > 0
          ? `还差 ${q4(promisedQty - running)} 只能靠「预计到货日未知」的供给（合计 ${unknownDateQty}）补齐，不推算日期——需要承诺请先把批次到货日补全。`
          : `带到货日的供给累计到 ${q4(running)} 仍不足可承诺量 ${q4(promisedQty)}，不推算日期。`;
    }
  }

  let rolledFrom: string | null = null;
  if (earliestDate !== null && !isWorkingDay(earliestDate, input.calendar)) {
    const rolled = rollForward(earliestDate, input.calendar);
    rolledFrom = earliestDate;
    earliestDate = rolled;
  }

  return {
    supplyQty,
    shortage,
    promisedQty,
    fullyAvailable: promisedQty >= input.demandQty,
    earliestDate,
    rolledFrom,
    lateWorkingDays:
      earliestDate !== null && earliestDate > input.demandDate
        ? countWorkingDaysBetween(input.demandDate, earliestDate, input.calendar)
        : 0,
    basis: { availableToday, unknownDateQty, arrivals: dated, unmetReason },
    notes: AVAILABILITY_NOTES,
  };
}
