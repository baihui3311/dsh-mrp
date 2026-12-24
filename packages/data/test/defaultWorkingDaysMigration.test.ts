/**
 * item 9 · 第 2 项（docs/25）：迁移 0017（work_calendar.default_working_days）与仓储映射验收。
 *
 * 钉住：
 *  ① 只增不改：0017 在业务迁移链末尾；0001–0016 的 checksum 与开工基线一致（改旧迁移即判红）；
 *     0017 只发一条补列语句，不增表、不删列；
 *  ② 双方言渲染：SQLite TEXT / mssql nvarchar(7)，默认值都是 '1111100'；
 *  ③ 旧库回填 / 缺省：0017 前建的日历行升级后自动为 '1111100'；新插行不写该列也拿默认值；
 *  ④ 仓储映射：读返回 7 布尔（旧数据 / 缺省回落周一至周五），写持久化 7 位 0/1 字符串。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKING_DAYS, encodeWorkingDays } from '@mrp/core';
import {
  BUSINESS_MIGRATIONS,
  createBusinessRepositories,
  DEFAULT_WORKING_DAYS_STORAGE,
  migrationChecksum,
  migration0017,
  mssqlDialect,
  renderMigrationStatements,
  sqliteDialect,
  runMigrations,
  SqliteConnection,
  WORK_CALENDAR_DEFAULT_WORKING_DAYS_COLUMN,
  workCalendarDefaultWorkingDaysStatements,
} from '../src/index';

function tempPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'mrp-item9-')), name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

/** 开工时（0017 之前）0001–0016 的迁移校验和：任何旧迁移被改写都会在这里判红 */
const LEGACY_MIGRATION_CHECKSUMS: readonly (readonly [number, string])[] = [
  [1, '9151e7bb3e9fbfa99ecd428d707fa5fc'],
  [2, 'c6cbbd7fdef451dde504aba7f8eb3d69'],
  [3, 'e6dc45e4081b049e34d3e26a42f1f917'],
  [4, '0a6757ca2cab30cc3af2acbb8b93a7cf'],
  [6, '67533980344004fd800a234de5eb0749'],
  [8, '066ae2f960755e355896c0c74a92e3c4'],
  [9, 'a759318b7de277b604b835ac62a441d1'],
  [10, '95fbe0d47f95d49cf7cf0de18d20aa2c'],
  [11, '5b14e7a0f8a867118669f3b83f460624'],
  [13, '4c39b994c3151f2873f65647c4a17dbb'],
  [14, '1d3f6b9d68f5fa0a80c8c685908d0403'],
  [15, '2eb2f296ad5f17d2950430c859672cf6'],
  [16, 'd90068789c8d13ae3ef7b20987c913bd'],
];

describe('迁移 0017 · 只增不改与双方言渲染', () => {
  it('0017 仍在迁移链上（链尾可追加只增迁移）、版本号唯一严格递增，0001–0016 checksum 与基线逐条一致', () => {
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    /*
      item 46 · 合法迁移登记（docs/110）：迁移只增不改，追加 0018（Agent 运行时四表）后
      0017 不再是链尾。原断言「chain tail === 17」改为「链尾 >= 17 且 0017 在链上」，
      版本号唯一/严格递增与 0001–0016 逐条 checksum 基线判定一字未改。
    */
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(17);
    expect(versions).toContain(17);
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(BUSINESS_MIGRATIONS.some((m) => m.version === 17)).toBe(true);
    expect(migration0017).toMatchObject({ version: 17, name: 'work_calendar_default_working_days', target: 'business' });

    for (const [version, checksum] of LEGACY_MIGRATION_CHECKSUMS) {
      const migration = BUSINESS_MIGRATIONS.find((m) => m.version === version);
      expect(migration, `缺旧迁移 ${String(version)}`).toBeDefined();
      expect(migrationChecksum(migration!), `旧迁移 ${String(version)} 被改写（违反只增不改）`).toBe(checksum);
    }
  });

  it('0017 只有一条 ALTER TABLE ADD COLUMN，不增表不删列；默认值 = 周一至周五 1111100', () => {
    expect(migration0017.tables).toBeUndefined();
    expect(migration0017.indexes).toBeUndefined();
    expect(migration0017.addForeignKeys).toBeUndefined();
    expect(DEFAULT_WORKING_DAYS_STORAGE).toBe(encodeWorkingDays(DEFAULT_WORKING_DAYS));
    expect(DEFAULT_WORKING_DAYS_STORAGE).toBe('1111100');
    expect(WORK_CALENDAR_DEFAULT_WORKING_DAYS_COLUMN).toBe('default_working_days');

    const lite = renderMigrationStatements(sqliteDialect, migration0017);
    const ms = renderMigrationStatements(mssqlDialect, migration0017);
    expect(lite).toHaveLength(1);
    expect(ms).toHaveLength(1);
    expect(lite[0]).toContain('ALTER TABLE "work_calendar" ADD COLUMN "default_working_days" TEXT NOT NULL DEFAULT \'1111100\'');
    expect(ms[0]).toContain('ALTER TABLE "work_calendar" ADD "default_working_days" nvarchar(7) NOT NULL DEFAULT \'1111100\'');
    expect(lite[0]).not.toBe(ms[0]);
    expect(workCalendarDefaultWorkingDaysStatements(sqliteDialect)).toEqual(lite);
  });
});

describe('库内落列：旧库回填 / 新行默认 / 仓储映射', () => {
  it('0017 前建的日历行升级后自动回填 1111100；新插行不写该列也拿默认值', () => {
    const connection = SqliteConnection.open(tempPath('legacy.db'));
    try {
      runMigrations(
        connection,
        BUSINESS_MIGRATIONS.filter((m) => m.version < 17),
        { target: 'business' },
      );
      // 旧库（迁移 0017 之前）：列还不存在，插一条存量日历（0003 已播 ORG-HZ 与 CAL-STD）
      connection.run(
        `INSERT INTO work_calendar (calendar_id, organization_id, calendar_code, calendar_name)
         VALUES ('CAL-LEGACY', 'ORG-HZ', 'CAL-LEGACY', '存量日历')`,
      );
      const before = connection
        .all<{ name: string }>(`PRAGMA table_info("work_calendar")`)
        .map((c) => c.name);
      expect(before).not.toContain('default_working_days');

      runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });

      const legacy = connection.get<{ default_working_days: string }>(
        `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-LEGACY'`,
      )!;
      const sample = connection.get<{ default_working_days: string }>(
        `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-STD'`,
      )!;
      expect(legacy.default_working_days).toBe('1111100');
      expect(sample.default_working_days).toBe('1111100');

      // 不写该列的新插行同样拿默认值（旧代码 / 示例播种路径兼容）
      connection.run(
        `INSERT INTO work_calendar (calendar_id, organization_id, calendar_code, calendar_name)
         VALUES ('CAL-NEW-NOCOL', 'ORG-HZ', 'CAL-NEW-NOCOL', '不写列的新日历')`,
      );
      const fresh = connection.get<{ default_working_days: string }>(
        `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-NEW-NOCOL'`,
      )!;
      expect(fresh.default_working_days).toBe('1111100');

      const column = connection
        .all<{ name: string; notnull: number; dflt_value: string }>(`PRAGMA table_info("work_calendar")`)
        .find((c) => c.name === 'default_working_days')!;
      expect(column.notnull).toBe(1);
      expect(String(column.dflt_value)).toContain('1111100');
    } finally {
      connection.close();
    }
  });

  it('仓储读返回 7 布尔（旧数据/缺省周一至周五）；写持久化 7 位 0/1 字符串', () => {
    const connection = openBusiness();
    try {
      const repos = createBusinessRepositories(connection);
      const seeded = repos.workCalendar.listByOrg('ORG-HZ').find((c) => c.calendarId === 'CAL-STD')!;
      expect(seeded.defaultWorkingDays).toEqual([...DEFAULT_WORKING_DAYS]);

      // 写：配置周六为工作日（6 天工作制）
      repos.workCalendar.save({
        calendarId: 'CAL-6D',
        orgId: 'ORG-HZ',
        code: 'CAL-6D',
        name: '六天工作制',
        isSample: false,
        defaultWorkingDays: [true, true, true, true, true, true, false],
      });
      const stored = connection.get<{ default_working_days: string }>(
        `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-6D'`,
      )!;
      expect(stored.default_working_days).toBe('1111110');

      const readBack = repos.workCalendar.findById('CAL-6D')!;
      expect(readBack.defaultWorkingDays).toEqual([true, true, true, true, true, true, false]);

      // 写未传 defaultWorkingDays → 落默认周一至周五
      repos.workCalendar.save({
        calendarId: 'CAL-DEFAULT',
        orgId: 'ORG-HZ',
        code: 'CAL-DEFAULT',
        name: '默认周模式',
        isSample: false,
      });
      expect(
        connection.get<{ default_working_days: string }>(
          `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-DEFAULT'`,
        )!.default_working_days,
      ).toBe('1111100');

      // 旧 / 非法存储值读取时回落周一至周五（不炸倒排）
      connection.run(`UPDATE work_calendar SET default_working_days = 'bad' WHERE calendar_id = 'CAL-6D'`);
      expect(repos.workCalendar.findById('CAL-6D')!.defaultWorkingDays).toEqual([...DEFAULT_WORKING_DAYS]);
    } finally {
      connection.close();
    }
  });
});
