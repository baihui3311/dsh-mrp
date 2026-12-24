/**
 * 工作日历值对象 —— PRD 4.4（`shared/ch04_masterdata.md`）/ 7.6 / 7.7。
 *
 * **A-1 缺口**：改造前 `masterdata/types.ts` 的 `WorkCalendar` 只有
 * 「日历标识 / 组织 / 编码 / 名称 / 示例标记」五个字段，**没有默认工作日逐日配置**，
 * 于是「周一到周日哪些天上班」只能靠内核里的「周一至周五」兜底硬编码，
 * 例外（法定节假日置非工作日、调休上班置工作日）虽有一张表却没有归属。
 *
 * 本模块把日历收成一份值对象：
 *  - `defaultWorkingDays`：周一至周日逐日配置（下标 0=周一 … 6=周日）；
 *  - `exceptions`：例外优先于默认配置（PRD 7.6「工作日判定必须应用日历例外」）；
 *  - 倒排**复用** `engine/backwardSchedule.ts` 的唯一实现，不另写第二套口径（附录 C）。
 *
 * 口径边界（写死在代码里，避免误用）：
 *  - 每组织一套日历（4.4），跨时区组织不共用（7.7）；
 *  - `defaultWorkingDays` 缺省 = 周一至周五为工作日（改造前内核兜底口径，未改）；
 *  - **至少必须有一个工作日**：全为否会让倒排与顺延无解（内核逐日回推会永不终止），
 *    故在 `validateWorkCalendar` 里作为阻断项报出，而不是等运行期卡死。
 */
import type { BusinessDate } from '../../shared/date';
import { dayOfWeek } from '../../shared/date';
import type { CalendarException, WorkCalendar } from './types';
import type { WorkingCalendar } from '../engine/backwardSchedule';
import {
  backwardSchedule,
  countWorkingDaysBetween,
  isWorkingDay,
} from '../engine/backwardSchedule';
import { DomainError } from '../errors/codes';
import type { ValidationIssue } from './material';

/** 下标约定：0=周一 … 6=周日（PRD 4.4「默认工作日周一至周日逐日配置」） */
export const WEEKDAY_LABELS: readonly string[] = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 周一至周五为工作日（改造前内核兜底口径） */
export const DEFAULT_WORKING_DAYS: readonly boolean[] = [true, true, true, true, true, false, false];

/**
 * 默认工作日 → 持久化编码：7 位 `'0'/'1'` 字符串（下标 0=周一 … 6=周日，`'1'` = 工作日）。
 *
 * 为什么用 7 位 0/1 字符串而不 JSON：SQLite `TEXT NOT NULL DEFAULT '1111100'` 与
 * SQL Server `nvarchar(7) NOT NULL DEFAULT '1111100'` 都能直接渲染同一默认值、存量行自动回填，
 * 不依赖任一方的 JSON 函数；长度固定 7、字符集固定 `{0,1}`，可被单测逐位钉死。
 */
export function encodeWorkingDays(days: readonly boolean[]): string {
  if (days.length !== 7) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `默认工作日必须逐日配置 7 天（周一至周日），收到 ${days.length} 天。`,
      { field: 'defaultWorkingDays', code: 'LENGTH' },
    );
  }
  return days.map((day) => (day === true ? '1' : '0')).join('');
}

/**
 * 持久化编码 → 默认工作日（7 布尔）。
 * 旧数据 / 缺省 / 非法值一律回落周一至周五（与改造前内核兜底口径一致，不改变既有运算结果）。
 */
export function decodeWorkingDays(value: unknown): readonly boolean[] {
  if (typeof value === 'string' && /^[01]{7}$/.test(value)) {
    return [...value].map((ch) => ch === '1');
  }
  return [...DEFAULT_WORKING_DAYS];
}

/** 日历值对象：档案 + 例外 + 默认工作日 */
export interface WorkCalendarSpec {
  readonly calendar: WorkCalendar;
  /** 例外（法定节假日 / 调休上班）；优先级高于默认配置 */
  readonly exceptions: readonly CalendarException[];
  /** 周一至周日逐日配置；缺省 = `DEFAULT_WORKING_DAYS` */
  readonly defaultWorkingDays?: readonly boolean[];
}

/** 例外是否属于本日历（防串日历：例外表按日历标识挂载） */
export function belongsToCalendar(exception: CalendarException, calendarId: string): boolean {
  return exception.calendarId === calendarId;
}

/** 同一日期多条例外时取**后录入**的一条（按数组顺序，后者覆盖前者），口径写死便于断言 */
export function effectiveException(
  exceptions: readonly CalendarException[],
  date: BusinessDate,
): CalendarException | null {
  let hit: CalendarException | null = null;
  for (const exception of exceptions) {
    if (exception.date === date) hit = exception;
  }
  return hit;
}

/**
 * 某日期是否工作日 —— 例外优先，其次默认逐日配置，最后周一至周日兜底。
 * 与 `engine/backwardSchedule.ts` 的 `isWorkingDay` 同一判定（本函数是其主数据侧入口，
 * 实现上直接委托，不复制判定逻辑）。
 */
export function isCalendarWorkingDay(spec: WorkCalendarSpec, date: BusinessDate): boolean {
  return isWorkingDay(date, toEngineCalendar(spec));
}

/**
 * 转成内核 `WorkingCalendar` 形态：例外 + 默认逐日配置一起带上。
 * 显式 `spec.defaultWorkingDays` 优先；否则取日历档案上的 `calendar.defaultWorkingDays`
 * （仓储读通道返回 7 布尔）；两者都缺省时不带该字段 → 内核按周一至周五兜底（既有行为不变）。
 */
export function toEngineCalendar(spec: WorkCalendarSpec): WorkingCalendar {
  const exceptions = new Map<BusinessDate, boolean>();
  for (const exception of spec.exceptions) {
    exceptions.set(exception.date, exception.isWorkingDay);
  }
  const calendar: { exceptions: Map<BusinessDate, boolean>; defaultWorkingDays?: readonly boolean[] } = { exceptions };
  const defaults = spec.defaultWorkingDays ?? spec.calendar.defaultWorkingDays;
  if (defaults !== undefined) calendar.defaultWorkingDays = [...defaults];
  return calendar;
}

/**
 * 由「日历档案（仓储读通道）+ 例外」组装内核 `WorkingCalendar`（runMrp / replayRun 共用）。
 * 档案缺省 / 旧数据没有 `defaultWorkingDays` 时不写该字段，内核回落周一至周五；不改既有结果。
 */
export function workingCalendarFromRecord(
  calendar: WorkCalendar | undefined,
  exceptions: readonly CalendarException[],
): WorkingCalendar {
  const base: { exceptions: Map<BusinessDate, boolean>; defaultWorkingDays?: readonly boolean[] } = {
    exceptions: new Map(exceptions.map((e) => [e.date, e.isWorkingDay] as const)),
  };
  if (calendar?.defaultWorkingDays !== undefined) {
    base.defaultWorkingDays = [...calendar.defaultWorkingDays];
  }
  return base;
}

/**
 * 倒排最晚下单日 —— PRD 7.6：需求日按组织工作日历向前推「提前期」个工作日。
 * **直接复用内核 `backwardSchedule`**，本函数只做入参组装。
 */
export function latestOrderDateFor(spec: WorkCalendarSpec, demandDate: BusinessDate, leadTimeDays: number): BusinessDate {
  return backwardSchedule({ demandDate, leadTimeDays, calendar: toEngineCalendar(spec) });
}

/** 两日期之间的工作日数（口径差异说明用，PRD 7.6「口径差异 4 个工作日」） */
export function workingDaysBetween(spec: WorkCalendarSpec, from: BusinessDate, to: BusinessDate): number {
  return countWorkingDaysBetween(from, to, toEngineCalendar(spec));
}

/** 某日期是周几（0=周一 … 6=周日，与本模块下标约定一致） */
export function weekdayIndex(date: BusinessDate): number {
  const dow = dayOfWeek(date);
  return dow === 0 ? 6 : dow - 1;
}

export interface WorkCalendarValidationContext {
  /** 同组织既有日历编码（不含自身），用于「每组织一套」与编码唯一判定 */
  readonly existingCodes?: readonly string[];
  readonly selfCode?: string;
}

/**
 * 日历取值校验 —— 返回全部违规（不短路）。
 * 规则：① 编码与名称非空、组织内唯一；② 默认工作日长度 7 且**至少一个工作日**；
 * ③ 例外日期格式合法、必须属于本日历、同一日期重复配置给出提示级违规。
 */
export function validateWorkCalendar(
  spec: WorkCalendarSpec,
  context: WorkCalendarValidationContext = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (field: string, code: string, message: string) => issues.push({ field, code, message });
  const { calendar } = spec;

  if (calendar.code.trim() === '') push('code', 'REQUIRED', '日历编码必填。');
  if (calendar.name.trim() === '') push('name', 'REQUIRED', '日历名称必填。');
  if (calendar.orgId.trim() === '') push('orgId', 'REQUIRED', '日历必须归属组织（4.4 每组织一套）。');

  const existing = (context.existingCodes ?? []).filter((code) => code !== context.selfCode);
  if (calendar.code.trim() !== '' && existing.includes(calendar.code)) {
    push('code', 'DUPLICATE', `日历编码 ${calendar.code} 在本组织内已存在（4.4 每组织一套）。`);
  }

  const defaults = spec.defaultWorkingDays ?? spec.calendar.defaultWorkingDays ?? DEFAULT_WORKING_DAYS;
  if (defaults.length !== 7) {
    push('defaultWorkingDays', 'LENGTH', `默认工作日必须逐日配置 7 天（周一至周日），收到 ${defaults.length} 天。`);
  } else if (!defaults.some((day) => day === true)) {
    // 全为否 → 倒排与顺延无解（内核逐日回推永不终止），必须在配置期拦住
    push('defaultWorkingDays', 'NO_WORKING_DAY', '默认工作日至少需要一天为工作日，否则提前期倒排无解。');
  }

  const seen = new Map<BusinessDate, number>();
  for (const exception of spec.exceptions) {
    if (!belongsToCalendar(exception, calendar.calendarId)) {
      push('exceptions', 'ORPHAN', `例外 ${exception.exceptionId} 不属于本日历（日历标识不一致）。`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exception.date)) {
      push('exceptions', 'DATE_FORMAT', `例外日期格式应为 YYYY-MM-DD：${exception.date}。`);
    }
    if (exception.name.trim() === '') {
      push('exceptions', 'REQUIRED', `例外 ${exception.exceptionId} 必须写明名称（法定节假日 / 调休上班）。`);
    }
    const count = (seen.get(exception.date) ?? 0) + 1;
    seen.set(exception.date, count);
    if (count === 2) {
      push('exceptions', 'DUPLICATE_DATE', `日期 ${exception.date} 配置了多条例外，按后录入的一条生效。`);
    }
  }

  return issues;
}

/** 阻断级校验：不通过抛 `VALIDATION_FAILED`（`DUPLICATE_DATE` 是提示级，不阻断） */
export function assertWorkCalendarValid(
  spec: WorkCalendarSpec,
  context: WorkCalendarValidationContext = {},
): void {
  const blocking = validateWorkCalendar(spec, context).filter((issue) => issue.code !== 'DUPLICATE_DATE');
  if (blocking.length > 0) {
    throw new DomainError('VALIDATION_FAILED', blocking[0]!.message, { issues: blocking });
  }
}

/**
 * 例外分类 —— PRD 4.4：「法定节假日置非工作日 / 调休上班置工作日」。
 * 返回两类清单，便于界面与校验分别呈现。
 */
export function classifyExceptions(
  exceptions: readonly CalendarException[],
): { holidays: readonly CalendarException[]; makeUpWorkdays: readonly CalendarException[] } {
  return {
    holidays: exceptions.filter((e) => e.isWorkingDay === false),
    makeUpWorkdays: exceptions.filter((e) => e.isWorkingDay === true),
  };
}