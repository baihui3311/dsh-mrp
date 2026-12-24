/**
 * 组织时区展示 —— P-02（PRD 7.7）。
 *
 * UTC 存储不变，**只改展示层**。
 * 类型陷阱：HTTP JSON 给的是字符串不是 `Date`；非法值返回 `—` 而**不抛错**
 * （否则 React 整页卸载且控制台不报错）。
 *
 * ⚠️ **本模块刻意不依赖 `@mrp/core`**（上一轮回归的根因）：
 * core 的桶 `index.ts` 用 `export *` 转出了 `domain/licensing/*`，
 * 那些模块 `import { createHash } from 'node:crypto'`，
 * 一旦 UI 层从桶导入，就会把 **node-only 模块拖进浏览器包**，
 * 导致预览应用**整页卸载且控制台不报错**（rootLen=0）。
 *
 * 原则：**UI 层从领域包导入时必须走窄路径，不能从桶导入**。
 * 时区换算只用到 `Intl`，这里就地实现，零依赖。
 */

export type UtcInstant = string | Date | number;

export const DEFAULT_ORG_TIME_ZONE = 'Asia/Shanghai';

/** 统一转毫秒时间戳；无法解析返回 null（**不抛错**） */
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

/** 校验 IANA 时区；非法返回 false（不抛错） */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** 组织时区无效时回退，避免整页卸载 */
export function resolveOrgTimeZone(timeZone: string | null | undefined): string {
  if (typeof timeZone !== 'string' || timeZone === '') return DEFAULT_ORG_TIME_ZONE;
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_ORG_TIME_ZONE;
}

/** UTC → `YYYY-MM-DD HH:mm`（组织时区）；无法解析返回 `—` */
export function orgDateTime(
  value: UtcInstant | null | undefined,
  timeZone: string | null | undefined,
): string {
  const ms = toEpochMs(value);
  if (ms === null) return '—';
  const tz = resolveOrgTimeZone(timeZone);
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

/** 只取日期（业务日期按组织时区解释） */
export function orgDate(
  value: UtcInstant | null | undefined,
  timeZone: string | null | undefined,
): string {
  const text = orgDateTime(value, timeZone);
  return text === '—' ? '—' : text.slice(0, 10);
}
