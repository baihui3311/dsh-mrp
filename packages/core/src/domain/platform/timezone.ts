/**
 * 组织级时区 —— P-02（PRD 7.7）。
 *
 * 口径：业务日期（需求日 / 交付日 / 下单日 / 到货日）按所属组织的时区解释，
 * **落库统一存 UTC**；快照日取发起运算的组织时区当日；
 * 跨组织汇总时按各组织时区分别展示，**不做统一换算**。
 *
 * 类型陷阱：HTTP JSON 给的是**字符串**不是 `Date`。
 * 任何 `.getTime()` / `.toISOString()` 前必须先兼容两者，否则 React 整页卸载且控制台不报错。
 */
import type { BusinessDate } from '../../shared/date';

export type UtcInstant = string | Date | number;

/** 统一转成毫秒时间戳；无法解析返回 null（不抛错，避免整页卸载） */
export function toEpochMs(value: UtcInstant | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** 校验 IANA 时区标识；非法返回 null */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * UTC 存储 → 按组织时区展示。
 * 返回 `YYYY-MM-DD HH:mm`；无法解析时返回 `—`（不抛错）。
 */
export function formatInOrgTimeZone(value: UtcInstant | null | undefined, timeZone: string): string {
  const ms = toEpochMs(value);
  if (ms === null) return '—';
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/**
 * 只取日期部分（业务日期按组织时区解释）。
 *
 * 两类输入要分开处理：
 *  - **完整时间戳**（含 `T...Z` 等）：是 UTC 时刻，按组织时区换算到当地日期
 *    （跨日边界用，如 UTC 20:00 在东八区已是次日）；
 *  - **纯日期 `YYYY-MM-DD`**：本身就是「组织时区的业务日期」（需求日 / 交付日 /
 *    到货日 / 下单日落库口径），**不再二次换算** —— 否则在负偏移时区（如
 *    America/New_York）会被 UTC 零点换算成前一天（`2026-12-08` → `2026-12-07`）。
 */
const BUSINESS_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function dateInOrgTimeZone(value: UtcInstant | null | undefined, timeZone: string): BusinessDate | '—' {
  if (typeof value === 'string' && BUSINESS_DATE_ONLY.test(value.trim())) return value.trim() as BusinessDate;
  const text = formatInOrgTimeZone(value, timeZone);
  return text === '—' ? '—' : text.slice(0, 10);
}

/** 常用时区清单（界面切换用） */
export const COMMON_TIME_ZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Europe/Berlin',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'UTC',
] as const;
