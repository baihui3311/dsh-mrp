/**
 * 报告 33 · A-2（doc 37 §A-2）—— 迁移 0021 `run_parameter.period_lot_basis` 与仓储读写验收。
 *
 * 钉住：
 *  ① 只增不改：0021 在链上（链尾 ≥ 21）、版本严格递增、**不增表**（业务表 45 张 = 0025 起，本迁移不增表）、只发一条 ALTER；
 *  ② 双方言渲染逐字符，默认值是带引号的字符串 `'off'`（这列存枚举码，与 0020 的整数默认不同）；
 *  ③ 旧参数行 / 不带该列写入 → 读回 `'off'`（关闭 = 改造前一次性凑整，等值要求的存储侧前提）；
 *  ④ 仓储往返：写 `'week'` 读回 `'week'`；空串 / 空白读回 `'off'`（不产出 `' '` 这种脏值喂内核）；
 *  ⑤ 默认值常量与域侧 `PERIOD_LOT_BASIS_LABELS.off` 不漂移（两处一个是 DDL、一个是语义）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PERIOD_LOT_BASIS_LABELS } from '@mrp/core';
import {
  BUSINESS_MIGRATIONS,
  PERIOD_LOT_BASIS_COLUMN,
  PERIOD_LOT_BASIS_STORAGE_DEFAULT,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  migrationChecksum,
  migration0021,
  mssqlDialect,
  renderMigrationStatements,
  runMigrations,
  periodLotBasisStatements,
  seedSampleData,
  sqliteDialect,
} from '../src/index';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-a2-period-'));
  dirs.push(dir);
  return join(dir, name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

describe('A-2 · 迁移 0021 只增不改', () => {
  it('0021 仍在链上（链尾可追加只增迁移）、版本严格递增；旧迁移校验和可复核；表数仍 45', () => {
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    expect(versions).toContain(21);
    // doc 38 §3 追加了 0022（plan_order.scheduling_basis，同样只增不改）：
    // 钉「0021 没被挤掉」而不是「0021 必须最后」，与 0017 / 0018 / 0020 的处置口径一致
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(22);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    for (const migration of BUSINESS_MIGRATIONS.filter((m) => m.version < 21)) {
      expect(migrationChecksum(migration)).toMatch(/^[0-9a-f]{32}$/);
    }
    const connection = openBusiness();
    expect(connection.listTables().length).toBe(45);
    connection.close();
  });

  it('只发一条补列语句；双方言默认值都是带引号的 off，且与域侧标签同值', () => {
    const sqlite = periodLotBasisStatements(sqliteDialect);
    const mssql = periodLotBasisStatements(mssqlDialect);
    expect(sqlite).toEqual([
      `ALTER TABLE "run_parameter" ADD COLUMN "${PERIOD_LOT_BASIS_COLUMN}" TEXT NOT NULL DEFAULT 'off'`,
    ]);
    expect(mssql).toEqual([
      `ALTER TABLE "run_parameter" ADD "${PERIOD_LOT_BASIS_COLUMN}" nvarchar(16) NOT NULL DEFAULT 'off'`,
    ]);
    expect(renderMigrationStatements(sqliteDialect, migration0021)).toEqual(sqlite);
    expect(sqlite[0]).not.toMatch(/CREATE TABLE/i);
    expect(PERIOD_LOT_BASIS_STORAGE_DEFAULT).toBe('off');
    expect(PERIOD_LOT_BASIS_LABELS.off).toBe(PERIOD_LOT_BASIS_STORAGE_DEFAULT.replace('off', '关闭'));
  });

  it('0021 之前落的参数行与不带该列的写入都读回 off（关闭 = 改造前口径）', () => {
    const connection = SqliteConnection.open(tempPath('legacy.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS.filter((m) => m.version < 21), { target: 'business' });
    connection.run(
      `INSERT INTO run_parameter (parameter_id, organization_id, parameter_version, horizon, plan_levels, lot_sizing_rule, substitute_strategy, include_scrap, calendar_id, offset_backward_days, offset_forward_days)
       VALUES ('PRM-P1', 'ORG-L', 'PV-P1', 26, 1, 'lot-for-lot', 'none', 1, 'CAL-STD', 0, 0)`,
    );
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const repos = createBusinessRepositories(connection);
    expect(repos.runParameters.findByVersion('ORG-L', 'PV-P1')?.periodLotBasis).toBe('off');
    connection.close();
  });
});

describe('A-2 · 仓储读写', () => {
  it('示例参数行是 off；写 week 读回 week；空白值读回 off 而不是脏值', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const repos = createBusinessRepositories(connection);
    const seeded = repos.runParameters.listByOrg(SAMPLE_ORG_ID)[0];
    expect(seeded, '示例库应有一条运算参数').toBeDefined();
    expect(seeded!.periodLotBasis).toBe('off');

    repos.runParameters.save({ ...seeded!, parameterId: 'PRM-W', parameterVersion: 'PV-W', periodLotBasis: 'week' });
    expect(repos.runParameters.findByVersion(SAMPLE_ORG_ID, 'PV-W')?.periodLotBasis).toBe('week');

    connection.run(
      `INSERT INTO run_parameter (parameter_id, organization_id, parameter_version, horizon, plan_levels, lot_sizing_rule, substitute_strategy, include_scrap, calendar_id, offset_backward_days, offset_forward_days, period_lot_basis)
       VALUES ('PRM-BLANK', 'ORG-L', 'PV-BLANK', 26, 1, 'lot-for-lot', 'none', 1, 'CAL-STD', 0, 0, '   ')`,
    );
    expect(repos.runParameters.findByVersion('ORG-L', 'PV-BLANK')?.periodLotBasis).toBe('off');
    connection.close();
  });
});
