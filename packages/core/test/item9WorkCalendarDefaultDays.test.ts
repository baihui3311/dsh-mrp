/**
 * item 9 · 第 2 项（docs/25）：组织级周工作模式领域值对象 / 编码 / 倒排接线单测。
 *
 * 钉住：
 *  ① 7 位 `'0'/'1'` 存储编码与 7 布尔互转；旧数据 / 缺省 / 非法值回落周一至周五；
 *  ② `WorkCalendar` 档案带 `defaultWorkingDays` 时，`toEngineCalendar` / `workingCalendarFromRecord`
 *     把它真正送入倒排（配置周六为工作日 → 倒排经过该周六，最晚下单日比缺省时少退 1 个工作日）；
 *  ③ 缺省回落周一至周五：PRD 7.6 的 2027-02-09 倒排 45 个工作日仍为 2026-12-04（含两条例外）；
 *  ④ 领域校验：长度非 7 → LENGTH；全 false → NO_WORKING_DAY；消息与既有口径一致。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKING_DAYS,
  DomainError,
  decodeWorkingDays,
  encodeWorkingDays,
  isCalendarWorkingDay,
  latestOrderDateFor,
  toEngineCalendar,
  validateWorkCalendar,
  workingCalendarFromRecord,
  workingDaysBetween,
} from '../src/index';
import type { CalendarException, WorkCalendar } from '../src/domain/masterdata/types';

function calendar(overrides: Partial<WorkCalendar> = {}): WorkCalendar {
  return {
    calendarId: 'CAL-STD',
    orgId: 'ORG-A',
    code: 'CAL-STD',
    name: '标准日历',
    isSample: false,
    ...overrides,
  };
}

const SATURDAY_WORKING = [true, true, true, true, true, true, false] as const;
/** 2026-12-12 是周六；2026-12-14 是周一 */
const SATURDAY = '2026-12-12';
const MONDAY = '2026-12-14';

describe('① 默认工作日 7 位 0/1 存储编码', () => {
  it('默认周一至周五 ↔ 1111100；自定义 6 天工作制 ↔ 1111110', () => {
    expect(encodeWorkingDays(DEFAULT_WORKING_DAYS)).toBe('1111100');
    expect(encodeWorkingDays(SATURDAY_WORKING)).toBe('1111110');
    expect(decodeWorkingDays('1111100')).toEqual([true, true, true, true, true, false, false]);
    expect(decodeWorkingDays('1111110')).toEqual([true, true, true, true, true, true, false]);
    expect(decodeWorkingDays('0000001')).toEqual([false, false, false, false, false, false, true]);
  });

  it('旧数据 / 缺省 / 非法值一律回落周一至周五（不抛错、不改变既有运算结果）', () => {
    for (const raw of [null, undefined, '', '1', '11111', '11111000', '11x1100', 'true1100']) {
      expect(decodeWorkingDays(raw), `decode(${String(raw)})`).toEqual([...DEFAULT_WORKING_DAYS]);
    }
  });

  it('编码长度不是 7 → VALIDATION_FAILED（details.field=defaultWorkingDays / code=LENGTH）', () => {
    expect(() => encodeWorkingDays([true, true, true])).toThrow(DomainError);
    try {
      encodeWorkingDays([true, true, true]);
      throw new Error('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const domain = error as DomainError;
      expect(domain.code).toBe('VALIDATION_FAILED');
      expect(domain.details).toMatchObject({ field: 'defaultWorkingDays', code: 'LENGTH' });
      expect(domain.message).toContain('7 天');
    }
  });
});

describe('② 日历档案的 defaultWorkingDays 送入倒排（配置周六为工作日）', () => {
  it('档案带 7 日模式 → toEngineCalendar / workingCalendarFromRecord 都带上', () => {
    const cal = calendar({ defaultWorkingDays: SATURDAY_WORKING });
    expect(toEngineCalendar({ calendar: cal, exceptions: [] }).defaultWorkingDays).toEqual([...SATURDAY_WORKING]);
    expect(workingCalendarFromRecord(cal, []).defaultWorkingDays).toEqual([...SATURDAY_WORKING]);
    // 显式 spec.defaultWorkingDays 优先于档案
    expect(
      toEngineCalendar({ calendar: cal, exceptions: [], defaultWorkingDays: DEFAULT_WORKING_DAYS }).defaultWorkingDays,
    ).toEqual([...DEFAULT_WORKING_DAYS]);
  });

  it('缺省（档案与 spec 都无 defaultWorkingDays）→ 不写该字段 → 内核回落周一至周五（既有口径）', () => {
    expect(toEngineCalendar({ calendar: calendar(), exceptions: [] }).defaultWorkingDays).toBeUndefined();
    expect(workingCalendarFromRecord(calendar(), []).defaultWorkingDays).toBeUndefined();
    expect(workingCalendarFromRecord(undefined, []).defaultWorkingDays).toBeUndefined();
  });

  it('配置周六为工作日 → 该周六被算作工作日；倒排经过它，最晚下单日比缺省时少退 1 个工作日', () => {
    const satCalendar = calendar({ defaultWorkingDays: SATURDAY_WORKING });
    const withSat = toEngineCalendar({ calendar: satCalendar, exceptions: [] });
    const defaultCal = toEngineCalendar({ calendar: calendar(), exceptions: [] });

    expect(isCalendarWorkingDay({ calendar: satCalendar, exceptions: [] }, SATURDAY)).toBe(true);
    expect(isCalendarWorkingDay({ calendar: calendar(), exceptions: [] }, SATURDAY)).toBe(false);

    // 需求日 2026-12-14（周一），提前期 2 个工作日：
    // - 缺省周一至周五：退到 2026-12-10（周四；跳过周六/周日）
    // - 周六为工作日：12-12 周六被计入 → 退到 2026-12-11（周五；少退 1 个工作日）
    expect(latestOrderDateFor({ calendar: calendar(), exceptions: [] }, MONDAY, 2)).toBe('2026-12-10');
    expect(latestOrderDateFor({ calendar: satCalendar, exceptions: [] }, MONDAY, 2)).toBe('2026-12-11');
    expect(
      workingDaysBetween({ calendar: satCalendar, exceptions: [] }, MONDAY, '2026-12-19'),
    ).toBe(
      workingDaysBetween({ calendar: calendar(), exceptions: [] }, MONDAY, '2026-12-19') + 1,
    );
    // 直接走内核形态同样成立（防领域封装与内核两套口径）
    expect(withSat.defaultWorkingDays).toEqual([...SATURDAY_WORKING]);
    expect(defaultCal.defaultWorkingDays).toBeUndefined();
  });
});

describe('③ 缺省回落周一至周五：PRD 7.6 算例结果不变', () => {
  it('2027-02-09 倒排 45 个工作日 → 只跳周末 2026-12-08 / 含两条例外 2026-12-04', () => {
    const exceptions: CalendarException[] = [
      { exceptionId: 'CE-1', calendarId: 'CAL-STD', date: '2027-02-05', isWorkingDay: false, name: '春节假期', isSample: true },
      { exceptionId: 'CE-2', calendarId: 'CAL-STD', date: '2027-02-08', isWorkingDay: false, name: '春节假期', isSample: true },
    ];
    expect(latestOrderDateFor({ calendar: calendar(), exceptions: [] }, '2027-02-09', 45)).toBe('2026-12-08');
    expect(latestOrderDateFor({ calendar: calendar(), exceptions }, '2027-02-09', 45)).toBe('2026-12-04');
  });
});

describe('④ 领域校验：长度 / 至少一天工作日（沿用既有错误码与消息）', () => {
  it('7 天全 false → NO_WORKING_DAY；长度不是 7 → LENGTH', () => {
    const allOff = validateWorkCalendar({
      calendar: calendar(),
      exceptions: [],
      defaultWorkingDays: [false, false, false, false, false, false, false],
    });
    expect(allOff.map((i) => `${i.field}:${i.code}`)).toContain('defaultWorkingDays:NO_WORKING_DAY');
    expect(allOff.find((i) => i.code === 'NO_WORKING_DAY')?.message).toContain('至少需要一天为工作日');

    const short = validateWorkCalendar({
      calendar: calendar(),
      exceptions: [],
      defaultWorkingDays: [true, true, true],
    });
    expect(short.map((i) => `${i.field}:${i.code}`)).toContain('defaultWorkingDays:LENGTH');
  });

  it('校验同时覆盖日历档案上的 defaultWorkingDays（不只 spec 覆盖字段）', () => {
    const issues = validateWorkCalendar({
      calendar: calendar({ defaultWorkingDays: [false, false, false, false, false, false, false] }),
      exceptions: [],
    });
    expect(issues.map((i) => `${i.field}:${i.code}`)).toContain('defaultWorkingDays:NO_WORKING_DAY');
  });
});
