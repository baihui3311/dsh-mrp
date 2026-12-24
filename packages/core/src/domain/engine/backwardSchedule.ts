/**
 * 提前期倒排与最晚下单日 —— PRD 7.6。
 *
 * 最晚下单日 = 需求日按组织工作日历向前推「提前期」个工作日；
 * 工作日判定**必须应用日历例外**（法定节假日为非工作日，调休上班为工作日）。
 *
 * RS-01（滚动线预留）：顺延能力做成**可选参数** `rollForwardIfNonWorkday`，
 * 不新建第二个倒排函数。滚动线 7.1 比 MRP 7.6 多一步「到货日落在非工作日时顺延到下一个工作日」。
 */
import { addDays, dayOfWeek, isWeekend, type BusinessDate } from '../../shared/date';

export interface WorkingCalendar {
  /** 例外日期 → 是否工作日；未列出的日期按「默认工作日」或「周一至周五」判定 */
  readonly exceptions: ReadonlyMap<BusinessDate, boolean>;
  /**
   * 默认工作日逐日配置（PRD 4.4「默认工作日周一至周日逐日配置」），
   * 下标 **0=周一 … 6=周日**。缺省 = 不配置，按「周一至周五为工作日」判定
   * （改造前口径，保持不变）。主数据侧的工作日历值对象见
   * `domain/masterdata/workCalendar.ts`，它把逐日配置与例外一起收拢后再转成本接口。
   */
  readonly defaultWorkingDays?: readonly boolean[];
}

export interface BackwardScheduleInput {
  readonly demandDate: BusinessDate;
  /** 提前期（工作日） */
  readonly leadTimeDays: number;
  readonly calendar: WorkingCalendar;
  /**
   * RS-01：结果落在非工作日时顺延到下一个工作日。
   * MRP 线不传（默认 false）；滚动线 7.1 传 true。
   */
  readonly rollForwardIfNonWorkday?: boolean;
}

export function isWorkingDay(date: BusinessDate, calendar: WorkingCalendar): boolean {
  const exception = calendar.exceptions.get(date);
  if (exception !== undefined) return exception;
  // 默认工作日逐日配置（PRD 4.4）优先于「周一至周五」兜底
  const defaults = calendar.defaultWorkingDays;
  if (defaults !== undefined && defaults.length === 7) {
    const dow = dayOfWeek(date);
    return defaults[dow === 0 ? 6 : dow - 1] === true;
  }
  return !isWeekend(date);
}

/** 向前推 N 个工作日（不含需求日当天） */
export function backwardSchedule(input: BackwardScheduleInput): BusinessDate {
  if (input.leadTimeDays <= 0) {
    return input.rollForwardIfNonWorkday ? rollForward(input.demandDate, input.calendar) : input.demandDate;
  }

  let cursor = input.demandDate;
  let remaining = input.leadTimeDays;
  // 逐日回推，跳过非工作日（含日历例外）
  while (remaining > 0) {
    cursor = addDays(cursor, -1);
    if (isWorkingDay(cursor, input.calendar)) remaining -= 1;
  }

  return input.rollForwardIfNonWorkday ? rollForward(cursor, input.calendar) : cursor;
}

/** 顺延到下一个工作日（RS-01，滚动线用；MRP 线不启用） */
export function rollForward(date: BusinessDate, calendar: WorkingCalendar): BusinessDate {
  let cursor = date;
  while (!isWorkingDay(cursor, calendar)) cursor = addDays(cursor, 1);
  return cursor;
}

/** 两日期之间的工作日数量（用于口径差异说明） */
export function countWorkingDaysBetween(
  from: BusinessDate,
  to: BusinessDate,
  calendar: WorkingCalendar,
): number {
  let count = 0;
  let cursor = addDays(from, 1);
  while (cursor <= to) {
    if (isWorkingDay(cursor, calendar)) count += 1;
    cursor = addDays(cursor, 1);
  }
  return count;
}
