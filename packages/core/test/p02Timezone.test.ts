/**
 * P-02 组织级时区 —— UTC 存储、按组织时区展示（PRD 7.7）。
 */
import { describe, expect, it } from 'vitest';
import {
  COMMON_TIME_ZONES,
  dateInOrgTimeZone,
  formatInOrgTimeZone,
  isValidTimeZone,
  toEpochMs,
} from '../src/domain/platform/timezone';
import { resolveOrgTimeZoneFor, safeOrgTimeZone, todayInTimeZone } from '../src/shared/date';

const UTC_INSTANT = '2026-12-08T02:00:00.000Z';

describe('P-02 · 类型陷阱（string / Date / number / null）', () => {
  it('四种形态都能解析，不抛错', () => {
    expect(toEpochMs(UTC_INSTANT)).toBe(Date.parse(UTC_INSTANT));
    expect(toEpochMs(new Date(UTC_INSTANT))).toBe(Date.parse(UTC_INSTANT));
    expect(toEpochMs(Date.parse(UTC_INSTANT))).toBe(Date.parse(UTC_INSTANT));
    expect(toEpochMs(null)).toBeNull();
    expect(toEpochMs(undefined)).toBeNull();
    expect(toEpochMs('')).toBeNull();
    expect(toEpochMs('not-a-date')).toBeNull();
  });

  it('非法值不抛错（否则 React 整页卸载且控制台不报错）', () => {
    expect(() => formatInOrgTimeZone('garbage', 'Asia/Shanghai')).not.toThrow();
    expect(formatInOrgTimeZone('garbage', 'Asia/Shanghai')).toBe('—');
    expect(formatInOrgTimeZone(null, 'Asia/Shanghai')).toBe('—');
  });
});

describe('P-02 · UTC 存储按组织时区展示', () => {
  it('同一 UTC 时刻在不同时区展示不同本地时间', () => {
    expect(formatInOrgTimeZone(UTC_INSTANT, 'UTC')).toBe('2026-12-08 02:00');
    expect(formatInOrgTimeZone(UTC_INSTANT, 'Asia/Shanghai')).toBe('2026-12-08 10:00');
    expect(formatInOrgTimeZone(UTC_INSTANT, 'America/New_York')).toBe('2026-12-07 21:00');
  });

  it('跨日边界：UTC 夜里在东八区已是次日', () => {
    const late = '2026-12-08T20:00:00.000Z';
    expect(dateInOrgTimeZone(late, 'UTC')).toBe('2026-12-08');
    expect(dateInOrgTimeZone(late, 'Asia/Shanghai')).toBe('2026-12-09');
  });

  it('非法时区回退 UTC，不抛错', () => {
    expect(formatInOrgTimeZone(UTC_INSTANT, 'Not/AZone')).toBe('2026-12-08 02:00');
  });

  it('时区校验', () => {
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('Not/AZone')).toBe(false);
  });

  it('常用时区清单均有效', () => {
    for (const tz of COMMON_TIME_ZONES) expect(isValidTimeZone(tz)).toBe(true);
  });
});

/* ───────────── docs/97 · M3 · 决策 18：多时区补接线（跨时区 / 日期口径） ───────────── */

describe('M3 · 多时区补接线（PRD 7.7）', () => {
  it('跨时区同日边界：同一 UTC 时刻在纽约与上海属于不同业务日', () => {
    const instant = '2026-12-16T02:00:00.000Z';
    expect(dateInOrgTimeZone(instant, 'Asia/Shanghai')).toBe('2026-12-16');
    expect(dateInOrgTimeZone(instant, 'America/New_York')).toBe('2026-12-15');
    expect(todayInTimeZone('Asia/Shanghai', new Date(instant))).toBe('2026-12-16');
    expect(todayInTimeZone('America/New_York', new Date(instant))).toBe('2026-12-15');
  });

  it('纯业务日期 YYYY-MM-DD 不再二次换算（负偏移时区不会少一天）', () => {
    // 需求日 / 到货日等业务日期落库即组织日历上的日期，不是 UTC 零点时刻
    expect(dateInOrgTimeZone('2026-12-08', 'America/New_York')).toBe('2026-12-08');
    expect(dateInOrgTimeZone('2026-12-08', 'Asia/Shanghai')).toBe('2026-12-08');
    expect(dateInOrgTimeZone('2026-12-08', 'UTC')).toBe('2026-12-08');
    // 完整时间戳仍按组织时区换算（UTC 零点在纽约是前一天）
    expect(dateInOrgTimeZone('2026-12-08T00:00:00.000Z', 'America/New_York')).toBe('2026-12-07');
  });

  it('组织时区 resolver：静态字符串 / 同步函数 / 异步函数都按 orgId 解析；非法回退', async () => {
    expect(await resolveOrgTimeZoneFor('Asia/Shanghai', 'ORG-A')).toBe('Asia/Shanghai');
    expect(await resolveOrgTimeZoneFor((orgId) => (orgId === 'ORG-NY' ? 'America/New_York' : 'Asia/Shanghai'), 'ORG-NY')).toBe(
      'America/New_York',
    );
    expect(
      await resolveOrgTimeZoneFor(async (orgId) => (orgId === 'ORG-UTC' ? 'UTC' : 'Asia/Tokyo'), 'ORG-UTC'),
    ).toBe('UTC');
    // 非法 / 空 / 未定义 → fallback（默认 UTC），不抛错
    expect(safeOrgTimeZone('Not/AZone', 'Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(safeOrgTimeZone('', 'Not/AZone')).toBe('UTC');
    expect(await resolveOrgTimeZoneFor(() => '', 'ORG-X', 'Asia/Shanghai')).toBe('Asia/Shanghai');
  });
});
