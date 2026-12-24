/**
 * item 9 · 第 3 项（docs/25）：调休上班例外的独立数据集 **库级** 覆盖。
 *
 * 验证两件硬事实（真实 SQLite 临时库，不是纯函数单测）：
 *  ① 独立数据集（ORG-MAKEUP / CAL-MAKEUP）落库后，从仓储读出日历档案 + 例外（`exceptionMap`），
 *     驱动 `backwardSchedule`：2026-12-12 周六 `is_working_day=true` 被算作工作日 →
 *     需求日 2026-12-14 / 提前期 2 个工作日在配置后 = 2026-12-11（对照未配置 = 2026-12-10；
 *     少退 1 个工作日 / 最晚下单日向需求日推进 1 天）；
 *  ② 独立数据集**不污染** PRD 7.6 演示库：ORG-HZ 7 物料 × 4 快照 = 28 行逐字节不变、
 *     CAL-STD 两条例外与默认周模式不动、7.6 倒排仍为 2026-12-04；且默认迁移库不含 ORG-MAKEUP。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  backwardSchedule,
  DEFAULT_WORKING_DAYS,
  isWorkingDay,
  toEngineCalendar,
} from '@mrp/core';
import {
  BUSINESS_MIGRATIONS,
  CALENDAR_EXCEPTIONS,
  createBusinessRepositories,
  MAKEUP_BASELINE_LATEST_ORDER_DATE,
  MAKEUP_CALENDAR_EXCEPTIONS,
  MAKEUP_CALENDAR_ID,
  MAKEUP_DEMAND_DATE,
  MAKEUP_EXCEPTION_DATE,
  MAKEUP_LEAD_TIME_DAYS,
  MAKEUP_ORG_ID,
  MAKEUP_WITH_EXCEPTION_LATEST_ORDER_DATE,
  runMigrations,
  SAMPLE_CALENDAR_ID,
  SAMPLE_ORG_ID,
  seedMakeupWorkdaySample,
  seedSampleData,
  SqliteConnection,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');

function tempConnection(): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-item9-makeup-'));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  return connection;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function standardPlanRows(connection: SqliteConnection): string {
  return JSON.stringify(
    connection.all<Record<string, unknown>>(
      `SELECT * FROM plan_order WHERE organization_id = ? ORDER BY plan_id`,
      [SAMPLE_ORG_ID],
    ),
  );
}

describe('独立数据集默认不加载 / 显式播种幂等', () => {
  it('仅跑迁移（含 0003 标准示例）时没有 ORG-MAKEUP / CAL-MAKEUP；源码也不默认引用该种子', () => {
    const connection = tempConnection();
    try {
      const org = connection.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM organization WHERE organization_id = ?`,
        [MAKEUP_ORG_ID],
      )!;
      const calendar = connection.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM work_calendar WHERE calendar_id = ?`,
        [MAKEUP_CALENDAR_ID],
      )!;
      expect(Number(org.n)).toBe(0);
      expect(Number(calendar.n)).toBe(0);

      const migration0003 = readFileSync(
        join(REPO, 'packages/data/src/migrations/0003_seed_sample_data.ts'),
        'utf8',
      );
      const standardSeed = readFileSync(join(REPO, 'packages/data/src/sample/seed.ts'), 'utf8');
      expect(migration0003).not.toContain('makeup');
      expect(standardSeed).not.toContain('seedMakeupWorkdaySample');
    } finally {
      connection.close();
    }
  });

  it('显式播种幂等：重复调用不产生重复行', () => {
    const connection = tempConnection();
    try {
      expect(seedMakeupWorkdaySample(connection).rowCount).toBe(8);
      const tables = ['organization', 'work_calendar', 'calendar_exception', 'supplier', 'customer', 'material', 'sales_order_line', 'run_parameter'];
      const counts = () =>
        tables.map((table) =>
          Number(
            connection.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM "${table}" WHERE ${
                table === 'calendar_exception' ? 'calendar_id' : table === 'run_parameter' ? 'organization_id' : 'organization_id'
              } = ?`,
              [table === 'calendar_exception' ? MAKEUP_CALENDAR_ID : MAKEUP_ORG_ID],
            )!.n,
          ),
        );
      const first = counts();
      expect(first.every((n) => n === 1)).toBe(true);
      expect(seedMakeupWorkdaySample(connection).rowCount).toBe(8);
      expect(counts()).toEqual(first);
    } finally {
      connection.close();
    }
  });
});

describe('库级覆盖：调休上班例外从库里读出并驱动倒排', () => {
  it('ORG-MAKEUP 日历/例外落库；仓储读出 7 日模式与 exceptionMap；周六被计为工作日', () => {
    const connection = tempConnection();
    try {
      seedMakeupWorkdaySample(connection);
      const repos = createBusinessRepositories(connection);

      // 1) 库内原始列：默认周模式 7 位 0/1 字符串；例外 is_working_day = 1（调休上班）
      const calendarRow = connection.get<{ default_working_days: string }>(
        `SELECT default_working_days FROM work_calendar WHERE calendar_id = ?`,
        [MAKEUP_CALENDAR_ID],
      )!;
      expect(calendarRow.default_working_days).toBe('1111100');
      const exceptionRow = connection.get<{ exception_date: string; is_working_day: number; voided: number }>(
        `SELECT exception_date, is_working_day, voided FROM calendar_exception
          WHERE calendar_id = ? AND exception_id = ?`,
        [MAKEUP_CALENDAR_ID, MAKEUP_CALENDAR_EXCEPTIONS[0]!.exceptionId],
      )!;
      expect(exceptionRow.exception_date).toBe(MAKEUP_EXCEPTION_DATE);
      expect(Number(exceptionRow.is_working_day)).toBe(1);
      expect(Number(exceptionRow.voided)).toBe(0);

      // 2) 仓储读通道：日历返回 7 布尔；exceptionMap 带 2026-12-12=true
      const calendar = repos.workCalendar.listByOrg(MAKEUP_ORG_ID).find((c) => c.calendarId === MAKEUP_CALENDAR_ID)!;
      expect(calendar.defaultWorkingDays).toEqual([...DEFAULT_WORKING_DAYS]);
      const exceptions = repos.calendarException.listByCalendar(MAKEUP_CALENDAR_ID);
      expect(exceptions).toHaveLength(1);
      expect(exceptions[0]).toMatchObject({
        calendarId: MAKEUP_CALENDAR_ID,
        date: MAKEUP_EXCEPTION_DATE,
        isWorkingDay: true,
      });
      const exceptionMap = repos.calendarException.exceptionMap(MAKEUP_CALENDAR_ID);
      expect(exceptionMap.get(MAKEUP_EXCEPTION_DATE)).toBe(true);

      // 3) 从库读出的日历 + 例外送入内核：周六是工作日；倒排结果与未配置对照差 1 天
      const withException = toEngineCalendar({
        calendar,
        exceptions,
        defaultWorkingDays: calendar.defaultWorkingDays,
      });
      const withoutException = toEngineCalendar({ calendar, exceptions: [] });
      expect(isWorkingDay(MAKEUP_EXCEPTION_DATE, withoutException)).toBe(false);
      expect(isWorkingDay(MAKEUP_EXCEPTION_DATE, withException)).toBe(true);

      const withDate = backwardSchedule({
        demandDate: MAKEUP_DEMAND_DATE,
        leadTimeDays: MAKEUP_LEAD_TIME_DAYS,
        calendar: withException,
      });
      const withoutDate = backwardSchedule({
        demandDate: MAKEUP_DEMAND_DATE,
        leadTimeDays: MAKEUP_LEAD_TIME_DAYS,
        calendar: withoutException,
      });
      expect(withoutDate).toBe(MAKEUP_BASELINE_LATEST_ORDER_DATE);
      expect(withDate).toBe(MAKEUP_WITH_EXCEPTION_LATEST_ORDER_DATE);
      expect(withDate).toBe('2026-12-11');
      expect(withoutDate).toBe('2026-12-10');
      // 配置调休上班后最晚下单日向需求日推进 1 个日历日（少退 1 个工作日）
      expect(Date.parse(`${withDate}T00:00:00Z`) - Date.parse(`${withoutDate}T00:00:00Z`)).toBe(24 * 60 * 60 * 1000);
    } finally {
      connection.close();
    }
  });
});

describe('不污染 PRD 7.6 演示库（7 物料 × 4 快照 = 28 行逐字节不变）', () => {
  it('播种独立数据集前后：ORG-HZ 计划行哈希/条数/CAL-STD 例外与结果完全不变', () => {
    const connection = tempConnection();
    try {
      const beforeHash = sha256(standardPlanRows(connection));
      const beforeCount = Number(
        connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_order WHERE organization_id = ?`, [SAMPLE_ORG_ID])!.n,
      );
      expect(beforeCount).toBe(28);

      const repos = createBusinessRepositories(connection);
      const stdCalendarBefore = repos.workCalendar.findById(SAMPLE_CALENDAR_ID)!;
      const stdExceptionsBefore = repos.calendarException.listByCalendar(SAMPLE_CALENDAR_ID);
      expect(stdCalendarBefore.defaultWorkingDays).toEqual([...DEFAULT_WORKING_DAYS]);
      expect(stdExceptionsBefore.map((e) => [e.date, e.isWorkingDay])).toEqual([
        ['2027-02-05', false],
        ['2027-02-08', false],
      ]);

      seedMakeupWorkdaySample(connection);

      const afterHash = sha256(standardPlanRows(connection));
      expect(afterHash).toBe(beforeHash);
      const afterCount = Number(
        connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_order WHERE organization_id = ?`, [SAMPLE_ORG_ID])!.n,
      );
      expect(afterCount).toBe(28);
      // 总计划行仍是 28（独立数据集只播主数据/需求，不写计划结果，也不改变演示库）
      expect(
        Number(connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_order`)!.n),
      ).toBe(28);

      const stdCalendarAfter = repos.workCalendar.findById(SAMPLE_CALENDAR_ID)!;
      const stdExceptionsAfter = repos.calendarException.listByCalendar(SAMPLE_CALENDAR_ID);
      expect(stdCalendarAfter).toEqual(stdCalendarBefore);
      expect(stdExceptionsAfter).toEqual(stdExceptionsBefore);
      expect(CALENDAR_EXCEPTIONS).toHaveLength(2);

      // 7.6 倒排结果不变：从库读 CAL-STD + 两条例外 → 2026-12-04
      const engineStd = toEngineCalendar({
        calendar: stdCalendarAfter,
        exceptions: stdExceptionsAfter,
      });
      expect(
        backwardSchedule({
          demandDate: '2027-02-09',
          leadTimeDays: 45,
          calendar: engineStd,
        }),
      ).toBe('2026-12-04');
    } finally {
      connection.close();
    }
  });
});
