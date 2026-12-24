/**
 * doc 33 · A-1（doc 36 §A-1）—— 迁移 0019 `bom_line.offset_days` 与仓储读写验收。
 *
 * 钉住：
 *  ① **只增不改**：0019 在业务链上、版本号严格递增；0001–0018 的 checksum 与开工基线逐条一致
 *     （动旧迁移即判红）；0019 只发一条补列语句，**不增表**（业务表 43 张 = 0025 起，本迁移不增表）；
 *  ② **双方言渲染**：SQLite `ADD COLUMN … INTEGER NOT NULL DEFAULT 0` /
 *     mssql `ADD … int NOT NULL DEFAULT 0`，整数默认值不加引号（`quoteLiteral` 只管字符串）；
 *  ③ **旧行自动回填 0**：0019 之前插入的行升级后读到 0；新插行不带该列也拿默认 0；
 *  ④ **示例库零偏置**：7 条 BOM 行全为 0 —— 这是「运算输出与改造前逐值等值」的数据前提
 *     （整轮等值证据在 `demoLibraryRecalc.test.ts`，它钉住 28 条 seeded `latest_order_date`，本批一字未改）；
 *  ⑤ 仓储往返：写 7 / 写 −3 / 读回一致（负值必须能存，这是与 `nonNegative` 列的关键差别）。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BOM_LINES,
  BUSINESS_MIGRATIONS,
  BOM_LINE_OFFSET_COLUMN,
  BOM_LINE_OFFSET_STORAGE_DEFAULT,
  SqliteConnection,
  bomLineOffsetDaysStatements,
  createBusinessRepositories,
  migration0019,
  migrationChecksum,
  mssqlDialect,
  renderMigrationStatements,
  runMigrations,
  sqliteDialect,
  BUSINESS_TABLE_NAMES,
} from '../src/index';

function tempPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'mrp-a1-offset-')), name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

/** 开工基线（0001–0018）：追加 0019 / 0020 **不得**改动任何旧迁移的校验和 */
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
  [17, '325d2f29bd2053e1b55a9d2ba92cff89'],
  [18, 'db927f1bcf4e1a0528bd4671b5dc1c7f'],
];

describe('A-1 · 迁移 0019 只增不改', () => {
  it('0019 在链上、版本严格递增，0001–0018 校验和与基线逐条一致，业务表 43 张（0025 起）', () => {
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    expect(versions).toContain(19);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    for (const [version, checksum] of LEGACY_MIGRATION_CHECKSUMS) {
      const migration = BUSINESS_MIGRATIONS.find((m) => m.version === version);
      expect(migration, `迁移 ${version} 应仍在链上`).toBeDefined();
      expect(migrationChecksum(migration!), checksum).toBe(checksum);
    }
    const connection = openBusiness();
    expect(connection.listTables().length).toBe(43);
    expect([...BUSINESS_TABLE_NAMES].sort()).toEqual(connection.listTables().sort((a, b) => a.localeCompare(b)));
    connection.close();
  });

  it('只发一条补列语句；双方言默认值都是不带引号的整数 0', () => {
    const sqlite = bomLineOffsetDaysStatements(sqliteDialect);
    const mssql = bomLineOffsetDaysStatements(mssqlDialect);
    expect(sqlite.length).toBe(1);
    expect(sqlite[0]).toBe('ALTER TABLE "bom_line" ADD COLUMN "offset_days" INTEGER NOT NULL DEFAULT 0');
    expect(mssql[0]).toBe('ALTER TABLE "bom_line" ADD "offset_days" int NOT NULL DEFAULT 0');
    // 渲染通道（执行器实际走的）与直接调用同结果，且不含建表语句
    const rendered = renderMigrationStatements(sqliteDialect, migration0019);
    expect(rendered).toEqual(sqlite);
    expect(rendered.join(' ')).not.toMatch(/CREATE TABLE/i);
    expect(BOM_LINE_OFFSET_COLUMN).toBe('offset_days');
    expect(BOM_LINE_OFFSET_STORAGE_DEFAULT).toBe(0);
  });

  it('迁移前插入的旧行升级后回填 0；不带该列的新行同样拿默认 0', () => {
    const connection = SqliteConnection.open(tempPath('legacy.db'));
    // 只跑到 0018（0019 之前）再手工插一行，模拟「老库里已有的 BOM 行」。
    // 版本 / 子件挑的是示例库里**没被占过**的组合：`bom_line` 有
    // `uq_bom_line_version_child (version_id, child_material_id)`，撞上了会先报唯一约束而不是列缺省。
    runMigrations(connection, BUSINESS_MIGRATIONS.filter((m) => m.version < 19), { target: 'business' });
    connection.run(
      `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate, substitute_material_id, substitute_ratio, is_sample)
       VALUES ('BL-LEGACY', 'BV-HEAD-A', 'RM-LED-3030', 1, 0, NULL, NULL, 1)`,
    );
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const repos = createBusinessRepositories(connection);
    expect(repos.bomLine.findById('BL-LEGACY')?.offsetDays).toBe(0);

    // 不写该列的 upsert（老代码路径）也必须落到 0，而不是报错或 NULL
    connection.run(
      `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate, substitute_material_id, substitute_ratio, is_sample)
       VALUES ('BL-NODEF', 'BV-TAIL-A', 'RM-DRV-IC-7080', 1, 0, NULL, NULL, 1)`,
    );
    expect(repos.bomLine.findById('BL-NODEF')?.offsetDays).toBe(0);
    connection.close();
  });
});

describe('A-1 · 仓储读写与示例库零偏置', () => {
  it('示例库 7 条 BOM 行的 offset_days 全为 0（等值前提），且逐行落库与 dataset 一致', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const stored = repos.bomLine.listByVersion('BV-FG-A').concat(repos.bomLine.listByVersion('BV-HEAD-A'), repos.bomLine.listByVersion('BV-TAIL-A'));
    expect(stored.length).toBe(BOM_LINES.length);
    expect(stored.every((line) => line.offsetDays === 0)).toBe(true);
    for (const line of BOM_LINES) expect(line.offsetDays).toBe(0);
    connection.close();
  });

  it('往返：写 +7 读回 7；改成 −3 读回 −3（负值可存，未被 non-negative CHECK 挡下）', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const base = repos.bomLine.listByVersion('BV-HEAD-A')[0]!;
    repos.bomLine.save({ ...base, offsetDays: 7 });
    expect(repos.bomLine.findById(base.lineId)?.offsetDays).toBe(7);
    repos.bomLine.save({ ...base, offsetDays: -3 });
    expect(repos.bomLine.findById(base.lineId)?.offsetDays).toBe(-3);
    // 其余行不受影响（按行存储，不是版本级或物料级）
    const others = repos.bomLine.listByVersion('BV-HEAD-A').filter((l) => l.lineId !== base.lineId);
    expect(others.every((l) => l.offsetDays === 0)).toBe(true);
    connection.close();
  });
});
