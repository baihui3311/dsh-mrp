/**
 * 日期与周桶工具 —— PRD 7.1：冲销按「同物料、同周桶（周一起始）」。
 * 业务日期按所属组织时区解释，落库统一存 UTC（PRD 7.7）。
 * 本模块只处理「业务日期」（YYYY-MM-DD 文本），不做时区换算。
 */

export type BusinessDate = string;

/** 解析 YYYY-MM-DD 为 UTC 零点时间戳，避免本机时区干扰 */
export function parseDate(date: BusinessDate): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new RangeError(`日期格式应为 YYYY-MM-DD：${date}`);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

export function formatDate(epochMs: number): BusinessDate {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function addDays(date: BusinessDate, days: number): BusinessDate {
  return formatDate(parseDate(date) + days * 86_400_000);
}

/** 0=周日 … 6=周六 */
export function dayOfWeek(date: BusinessDate): number {
  return new Date(parseDate(date)).getUTCDay();
}

export function isWeekend(date: BusinessDate): boolean {
  const dow = dayOfWeek(date);
  return dow === 0 || dow === 6;
}

/** 周一起始的周桶起始日 */
export function weekBucketStart(date: BusinessDate): BusinessDate {
  const dow = dayOfWeek(date);
  // 周一=1 → 偏移 0；周日=0 → 偏移 6
  const offset = dow === 0 ? 6 : dow - 1;
  return addDays(date, -offset);
}

/** 按组织时区取「当日」业务日期（PRD 7.7：快照日取发起运算的组织时区当日） */
export function todayInTimeZone(timeZone: string, now: Date = new Date()): BusinessDate {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * 组织时区来源（PRD 7.7）：既可以是静态字符串（单组织配置 / 测试），
 * 也可以是按组织标识取时区的解析函数（企业版多组织、个人版组织表可改）。
 */
export type OrgTimeZoneSource = string | ((orgId: string) => string | Promise<string>);

/** 合法 IANA 时区才返回（去空白）；非法 / 空 / 解析失败回退 fallback，再不行回退 UTC */
export function safeOrgTimeZone(value: string | null | undefined, fallback = 'UTC'): string {
  const candidate = typeof value === 'string' ? value.trim() : '';
  if (candidate !== '') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch {
      /* 非法时区 → 尝试 fallback */
    }
  }
  const fallbackTrimmed = typeof fallback === 'string' ? fallback.trim() : '';
  if (fallbackTrimmed !== '') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: fallbackTrimmed });
      return fallbackTrimmed;
    } catch {
      /* fallthrough */
    }
  }
  return 'UTC';
}

/** 按组织解析时区（兼容静态字符串与异步 resolver），再做合法性兜底 */
export async function resolveOrgTimeZoneFor(
  source: OrgTimeZoneSource,
  orgId: string,
  fallback = 'UTC',
): Promise<string> {
  const raw = typeof source === 'function' ? await source(orgId) : source;
  return safeOrgTimeZone(raw, fallback);
}
