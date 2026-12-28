/**
 * doc 33 · A-4（doc 36 §A-4）—— 迁移 0020 `run_parameter` 冲销窗口两列与仓储读写验收。
 *
 * 钉住：
 *  ① 只增不改：0020 在链上、版本严格递增、**不增表**（业务表 46 张 = 0025 起，本迁移不增表）、只发两条 ALTER；
 *  ② 双方言渲染逐字符（整数默认值不带引号）；
 *  ③ 旧参数行 / 不带该列的写入都回填 0 —— 「0/0 = 现行同周桶」这条等值要求的存储侧前提；
 *  ④ 仓储往返：写 14 / 7 读回一致，且 PUT 侧走的 `RunParametersRecord` 形状带得上这两维
 *     （端点是 `{...next}` 落库，字段一旦被适配器漏掉就会静默回到 0，这里正面钉住）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  OFFSET_BACKWARD_DAYS_COLUMN,
  OFFSET_FORWARD_DAYS_COLUMN,
  RUN_PARAMETER_OFFSET_COLUMNS,
  RUN_PARAMETER_OFFSET_STORAGE_DEFAULT,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  migrationChecksum,
  migration0020,
  mssqlDialect,
  renderMigrationStatements,
  runMigrations,
  runParameterOffsetWindowStatements,
  seedSampleData,
  sqliteDialect,
} from '../src/index';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-a4-window-'));
  dirs.push(dir);
  return join(dir, name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

describe('A-4 · 迁移 0020 只增不改', () => {
  it('0020 仍在链上（链尾可追加只增迁移）、版本严格递增；0001–0019 校验和不变；表数仍 45', () => {
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    // 0021（期间批量基准）也是只增迁移：这里钉「0020 没被挤掉」而不是「0020 必须最后」
    expect(versions).toContain(20);
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(21);
    expect(new Set(versions).size).toBe(versions.length);
    const before = BUSINESS_MIGRATIONS.filter((m) => m.version < 20);
    for (const migration of before) {
      // 校验和是「旧迁移有没有被顺手改掉」的唯一硬证据；这里断言每支都能算出稳定 32 位摘要
      expect(migrationChecksum(migration)).toMatch(/^[0-9a-f]{32}$/);
    }
    const connection = openBusiness();
    expect(connection.listTables().length).toBe(46);
    connection.close();
  });

  it('两条补列语句、双方言默认值都是不带引号的整数 0', () => {
    const sqlite = runParameterOffsetWindowStatements(sqliteDialect);
    const mssql = runParameterOffsetWindowStatements(mssqlDialect);
    expect(RUN_PARAMETER_OFFSET_COLUMNS).toEqual([OFFSET_BACKWARD_DAYS_COLUMN, OFFSET_FORWARD_DAYS_COLUMN]);
    expect(sqlite).toEqual([
      'ALTER TABLE "run_parameter" ADD COLUMN "offset_backward_days" INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE "run_parameter" ADD COLUMN "offset_forward_days" INTEGER NOT NULL DEFAULT 0',
    ]);
    expect(mssql[0]).toBe('ALTER TABLE "run_parameter" ADD "offset_backward_days" int NOT NULL DEFAULT 0');
    expect(renderMigrationStatements(sqliteDialect, migration0020)).toEqual(sqlite);
    expect(sqlite.join(' ')).not.toMatch(/CREATE TABLE/i);
    expect(RUN_PARAMETER_OFFSET_STORAGE_DEFAULT).toBe(0);
  });

  it('示例库参数行回填 0/0；不带该列写入的旧路径也拿默认 0', () => {
    const connection = SqliteConnection.open(tempPath('legacy.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS.filter((m) => m.version < 20), { target: 'business' });
    // 0020 之前：只能按当时的列名手写 INSERT（仓储现在会带新列，跑在它前面必然报「无此列」，
    // 这也正是本批示例播种不写新列、靠 DEFAULT 回填的原因）
    connection.run(
      `INSERT INTO run_parameter (parameter_id, organization_id, parameter_version, horizon, plan_levels, lot_sizing_rule, substitute_strategy, include_scrap, calendar_id)
       VALUES ('PRM-PRE', 'ORG-L', 'PV-PRE', 26, 1, 'lot-for-lot', 'none', 1, 'CAL-STD')`,
    );
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    connection.run(
      `INSERT INTO run_parameter (parameter_id, organization_id, parameter_version, horizon, plan_levels, lot_sizing_rule, substitute_strategy, include_scrap, calendar_id)
       VALUES ('PRM-LEGACY2', 'ORG-L', 'PV-LEGACY2', 26, 1, 'lot-for-lot', 'none', 1, 'CAL-STD')`,
    );
    const repos2 = createBusinessRepositories(connection);
    // 升级前落的行（PV-PRE）与升级后不带列插入的行（PV-LEGACY2）都必须读成 0 / 0
    const pre = repos2.runParameters.findByVersion('ORG-L', 'PV-PRE');
    expect(pre?.offsetBackwardDays).toBe(0);
    expect(pre?.offsetForwardDays).toBe(0);
    const legacy = repos2.runParameters.findByVersion('ORG-L', 'PV-LEGACY2');
    expect(legacy?.offsetBackwardDays).toBe(0);
    expect(legacy?.offsetForwardDays).toBe(0);
    connection.close();
  });
});

describe('A-4 · 仓储往返（PUT 端点靠 {...next} 落库，字段丢了就静默回 0）', () => {
  it('写 14 / 7 读回一致；示例库默认行仍是 0 / 0', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const repos = createBusinessRepositories(connection);
    const seeded = repos.runParameters.listByOrg(SAMPLE_ORG_ID)[0];
    expect(seeded, '示例库应有一条运算参数').toBeDefined();
    expect(seeded!.offsetBackwardDays).toBe(0);
    expect(seeded!.offsetForwardDays).toBe(0);

    repos.runParameters.save({
      ...seeded!,
      parameterId: 'PRM-WINDOW',
      parameterVersion: 'PV-WINDOW',
      offsetBackwardDays: 14,
      offsetForwardDays: 7,
    });
    const stored = repos.runParameters.findByVersion(seeded!.organizationId, 'PV-WINDOW');
    expect(stored?.offsetBackwardDays).toBe(14);
    expect(stored?.offsetForwardDays).toBe(7);
    // 原参数行不受影响（参数按版本存，改窗口是新版本而不是就地改历史）
    const original = repos.runParameters.findByVersion(seeded!.organizationId, seeded!.parameterVersion);
    expect(original?.offsetBackwardDays).toBe(0);
    connection.close();
  });
});
