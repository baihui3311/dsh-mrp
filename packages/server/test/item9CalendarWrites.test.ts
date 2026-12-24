/**
 * item 9 · 第 2 项：日历维护写接口入参 `defaultWorkingDays` 解析 / 校验（接入层纯函数单测）。
 *
 * 口径（docs/25）：
 *  - POST 未传 → 新建落默认周一至周五；PUT 未传 → 保留既有值（向后兼容）；
 *  - 传则必须是 7 个布尔；至少一天工作日；违规 400 `VALIDATION_FAILED`，
 *    `details.field = 'defaultWorkingDays'`（长度 / 至少一天沿用领域错误码 LENGTH / NO_WORKING_DAY）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKING_DAYS, DomainError } from '@mrp/core';
import { parseCalendar } from '../src/routes/businessWrites';

const ORG = 'ORG-1';
const SIX_DAY: readonly boolean[] = [true, true, true, true, true, true, false];

function capture(action: () => unknown): DomainError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('期望抛出 DomainError，但正常返回了');
}

describe('parseCalendar · defaultWorkingDays 向后兼容与校验', () => {
  it('POST 未传 defaultWorkingDays → 新建落默认周一至周五（7 布尔）', () => {
    const calendar = parseCalendar({ code: 'CAL-1', name: '标准日历' }, { orgId: ORG, calendarId: 'CAL-NEW' });
    expect(calendar.defaultWorkingDays).toEqual([...DEFAULT_WORKING_DAYS]);
  });

  it('传入 7 个布尔 → 按值返回（可配置周六为工作日）', () => {
    const calendar = parseCalendar(
      { code: 'CAL-6D', name: '六天工作制', defaultWorkingDays: SIX_DAY },
      { orgId: ORG, calendarId: 'CAL-6D' },
    );
    expect(calendar.defaultWorkingDays).toEqual([...SIX_DAY]);
  });

  it('PUT（existing）未传该字段 → 保留既有值，不静默重置回周一至周五', () => {
    const existing = {
      calendarId: 'CAL-6D',
      orgId: ORG,
      code: 'CAL-6D',
      name: '六天工作制',
      isSample: false,
      defaultWorkingDays: SIX_DAY,
    };
    const calendar = parseCalendar({ code: 'CAL-6D', name: '改名' }, { orgId: ORG, calendarId: 'CAL-6D', existing });
    expect(calendar.name).toBe('改名');
    expect(calendar.defaultWorkingDays).toEqual([...SIX_DAY]);
  });

  it('非法输入 → 400 VALIDATION_FAILED，details.field = defaultWorkingDays，错误消息明确', () => {
    // 非数组
    const notArray = capture(() =>
      parseCalendar({ code: 'C', name: 'N', defaultWorkingDays: '1111100' }, { orgId: ORG, calendarId: 'C' }),
    );
    expect(notArray.code).toBe('VALIDATION_FAILED');
    expect(notArray.details).toMatchObject({ field: 'defaultWorkingDays' });
    expect(notArray.message).toContain('布尔数组');

    // 长度不是 7（沿用领域 LENGTH 口径）
    const short = capture(() =>
      parseCalendar(
        { code: 'C', name: 'N', defaultWorkingDays: [true, true, true, true, true, false] },
        { orgId: ORG, calendarId: 'C' },
      ),
    );
    expect(short.code).toBe('VALIDATION_FAILED');
    expect(short.details).toMatchObject({ field: 'defaultWorkingDays', code: 'LENGTH' });
    expect(short.message).toContain('7 天');
    expect(short.message).toContain('收到 6 天');

    // 元素不是布尔
    const nonBool = capture(() =>
      parseCalendar(
        { code: 'C', name: 'N', defaultWorkingDays: ['true', true, true, true, true, false, false] },
        { orgId: ORG, calendarId: 'C' },
      ),
    );
    expect(nonBool.code).toBe('VALIDATION_FAILED');
    expect(nonBool.details).toMatchObject({ field: 'defaultWorkingDays' });
    expect(nonBool.message).toContain('布尔值');

    // 全 false（沿用领域 NO_WORKING_DAY 口径）
    const allOff = capture(() =>
      parseCalendar(
        { code: 'C', name: 'N', defaultWorkingDays: [false, false, false, false, false, false, false] },
        { orgId: ORG, calendarId: 'C' },
      ),
    );
    expect(allOff.code).toBe('VALIDATION_FAILED');
    expect(allOff.details).toMatchObject({ field: 'defaultWorkingDays', code: 'NO_WORKING_DAY' });
    expect(allOff.message).toContain('至少需要一天为工作日');
  });
});
