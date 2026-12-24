/**
 * M5 · 备份恢复演练自动化用例（决策 12）。
 *
 * 在系统临时目录内（`mkdtempSync`）建一份**临时测试库**，走现有备份路由
 * `POST /api/v1/backup`（`registerExportBackupRoutes`，与 `GET` 同 handler），
 * 再按《个人版手工恢复指引》把备份复制到**全新临时目录**恢复并校验：
 *  - 备份返回真实 SHA-256 / 大小 / `excludesLicenseDb: true`；
 *  - `PRAGMA integrity_check = ok`、`PRAGMA foreign_key_check` 空；
 *  - `schema_migrations` 版本与 max 一致；
 *  - 全部业务表行数、关键表抽样数据一致；
 *  - 备份不含许可表；`license.db` 不在备份/恢复目录，且备份前后源 `license.db` 未变；
 *  - 恢复后的库可被应用打开并幂等执行 `runMigrations`（不报错）。
 *
 * 全程不触碰 `apps/personal/.dev-data/` 与 `apps/personal/data/`，不启停任何服务。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  BUSINESS_MIGRATIONS,
  LICENSE_MIGRATIONS,
  LICENSE_TABLE_NAMES,
  SqliteConnection,
  runMigrations,
} from '@mrp/data';
import { Router } from '../src/http/router';
import { registerExportBackupRoutes } from '../src/routes/exportBackup';

interface BackupResult {
  readonly fileName: string;
  readonly targetPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly excludesLicenseDb: boolean;
  readonly pruned: readonly string[];
}

let tmpRoot: string;
let sourceDataDir: string;
let businessDbPath: string;
let licenseDbPath: string;
let backupDir: string;
let business: SqliteConnection;
let backupResult: BackupResult;
let router: Router;
let sourceLicenseSha256: string;
let sourceCounts: Record<string, number>;
let sourceMigrations: { version: number; name: string }[];

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function tableCounts(conn: SqliteConnection): Record<string, number> {
  const result: Record<string, number> = {};
  for (const table of conn.listTables()) {
    const row = conn.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
    result[table] = Number(row?.n ?? 0);
  }
  return result;
}

function migrationsOf(conn: SqliteConnection): { version: number; name: string }[] {
  return conn.all<{ version: number; name: string }>('SELECT version, name FROM schema_migrations ORDER BY version');
}

function integrityOf(conn: SqliteConnection): string {
  const rows = conn.all<{ integrity_check: string }>('PRAGMA integrity_check');
  return rows.map((row) => row.integrity_check).join(';');
}

function ctxFor(r: Router, method: 'GET' | 'POST', path: string) {
  const matched = r.match(method, path);
  if (!matched) throw new Error(`路由未命中：${method} ${path}`);
  return {
    method,
    path,
    query: new URLSearchParams(),
    params: matched.params,
    headers: {},
    body: {},
    orgId: 'ORG-M5',
    operator: 'admin',
    idempotencyKey: null,
  } as never;
}

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'm5-backup-drill-'));
  sourceDataDir = join(tmpRoot, 'source-data');
  mkdirSync(sourceDataDir, { recursive: true });
  businessDbPath = join(sourceDataDir, 'business.db');
  licenseDbPath = join(sourceDataDir, 'license.db');
  backupDir = join(sourceDataDir, 'backups');

  business = SqliteConnection.open(businessDbPath);
  runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
  business.run(
    `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, safety_stock, min_order_qty, pack_multiple, fixed_lot, is_sample, status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['M5-MAT-1', 'ORG-M5', 'C-M5-1', 'M5 演练物料 A', 'finished', 'self-made', 'PCS', 0, 0, 0, 0, 0, 'enabled'],
  );
  business.run(
    `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, safety_stock, min_order_qty, pack_multiple, fixed_lot, is_sample, status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['M5-MAT-2', 'ORG-M5', 'C-M5-2', 'M5 演练物料 B', 'raw', 'purchase', 'PCS', 10, 50, 1, 0, 0, 'enabled'],
  );
  business.run(
    `INSERT INTO bom_version (version_id, organization_id, parent_material_id, version_no, effective_from)
     VALUES (?,?,?,?,?)`,
    ['M5-BV-1', 'ORG-M5', 'M5-MAT-1', 'V1', '2026-01-01'],
  );
  business.run(
    `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate)
     VALUES (?,?,?,?,?)`,
    ['M5-BL-1', 'M5-BV-1', 'M5-MAT-2', 2, 0.05],
  );
  business.run(
    `INSERT INTO audit_log (audit_id, organization_id, operator, object_type, object_id, before_value, after_value, operated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['M5-AUD-1', 'ORG-M5', 'admin', 'material', 'M5-MAT-1', null, '{"materialCode":"C-M5-1"}', '2026-12-16T09:00:00.000Z'],
  );

  // 同一数据目录里的许可库（独立迁移线）：备份**绝不触碰**
  const license = SqliteConnection.open(licenseDbPath);
  runMigrations(license, LICENSE_MIGRATIONS, { target: 'license' });
  license.close();
  sourceLicenseSha256 = sha256File(licenseDbPath);

  sourceCounts = tableCounts(business);
  sourceMigrations = migrationsOf(business);

  router = new Router();
  registerExportBackupRoutes(router, {
    businessDbPath,
    backupDir,
    listTables: () => business.listTables(),
    queryAll: (sql) => business.all<Record<string, unknown>>(sql),
    now: () => new Date('2026-12-16T10:00:00.000Z'),
  });
  backupResult = (await router.match('POST', '/api/v1/backup')!.handler(
    ctxFor(router, 'POST', '/api/v1/backup'),
  )) as BackupResult;
});

afterAll(() => {
  try {
    business.close();
  } catch {
    /* 已关闭 */
  }
  if (tmpRoot !== undefined) rmSync(tmpRoot, { recursive: true, force: true });
});

describe('M5 · 备份（现有 POST /api/v1/backup 逻辑）', () => {
  it('落盘到 backups/business-<UTC>.db，返回真实大小与 SHA-256，声明不含许可库', () => {
    expect(backupResult.excludesLicenseDb).toBe(true);
    expect(backupResult.fileName).toMatch(/^business-\d{8}T\d{6}Z\.db$/);
    expect(backupResult.targetPath).toBe(join(backupDir, backupResult.fileName));
    expect(backupResult.sizeBytes).toBeGreaterThan(0);
    expect(statSync(backupResult.targetPath).size).toBe(backupResult.sizeBytes);
    expect(backupResult.sha256).toBe(sha256File(backupResult.targetPath));
    expect(backupResult.sha256).toMatch(/^[0-9a-f]{64}$/);
    // GET 与 POST 同 handler 均已注册（界面 window.open 走 GET）
    expect(router.match('GET', '/api/v1/backup')).not.toBeNull();
    expect(router.match('POST', '/api/v1/backup')).not.toBeNull();
    // 备份前后源 license.db 未变（只备份 business.db）
    expect(sha256File(licenseDbPath)).toBe(sourceLicenseSha256);
  });

  it('备份文件完整性：integrity_check=ok、迁移版本/表行数/抽样数据与源一致、不含许可表', () => {
    const backup = SqliteConnection.open(backupResult.targetPath, { readOnly: true });
    try {
      expect(integrityOf(backup)).toBe('ok');
      expect(migrationsOf(backup)).toEqual(sourceMigrations);
      expect(tableCounts(backup)).toEqual(sourceCounts);
      const allTables = backup.listAllTables();
      for (const name of LICENSE_TABLE_NAMES) expect(allTables).not.toContain(name);
      const materials = backup.all<Record<string, unknown>>(
        'SELECT material_id, material_code, material_name FROM material WHERE material_id LIKE ? ORDER BY material_id',
        ['M5-MAT-%'],
      );
      expect(materials).toEqual([
        { material_id: 'M5-MAT-1', material_code: 'C-M5-1', material_name: 'M5 演练物料 A' },
        { material_id: 'M5-MAT-2', material_code: 'C-M5-2', material_name: 'M5 演练物料 B' },
      ]);
      expect(materials).toEqual(
        business.all<Record<string, unknown>>(
          'SELECT material_id, material_code, material_name FROM material WHERE material_id LIKE ? ORDER BY material_id',
          ['M5-MAT-%'],
        ),
      );
    } finally {
      backup.close();
    }
  });
});

describe('M5 · 手工恢复演练（全新临时目录，按指引复制备份文件）', () => {
  it('复制备份到全新目录 → 校验完整/迁移/行数/抽样；应用可打开并幂等迁移', () => {
    const restoredDir = join(tmpRoot, 'restored-data');
    mkdirSync(restoredDir, { recursive: true });
    const restoredPath = join(restoredDir, 'business.db');
    // 指引口径：先复制为 .restoring 临时名，再 rename 就位（避免半截文件）
    copyFileSync(backupResult.targetPath, `${restoredPath}.restoring`);
    renameSync(`${restoredPath}.restoring`, restoredPath);
    expect(existsSync(join(restoredDir, 'license.db'))).toBe(false);

    const restored = SqliteConnection.open(restoredPath);
    try {
      expect(integrityOf(restored)).toBe('ok');
      expect(restored.all('PRAGMA foreign_key_check')).toEqual([]);
      expect(migrationsOf(restored)).toEqual(sourceMigrations);
      expect(tableCounts(restored)).toEqual(sourceCounts);
      expect(restored.all<Record<string, unknown>>('SELECT * FROM bom_line WHERE line_id = ?', ['M5-BL-1'])).toEqual(
        business.all<Record<string, unknown>>('SELECT * FROM bom_line WHERE line_id = ?', ['M5-BL-1']),
      );
      expect(restored.all<Record<string, unknown>>('SELECT * FROM audit_log WHERE audit_id = ?', ['M5-AUD-1'])).toEqual(
        business.all<Record<string, unknown>>('SELECT * FROM audit_log WHERE audit_id = ?', ['M5-AUD-1']),
      );

      // 应用打开恢复库并跑迁移：不得报错，已应用版本保持不变（幂等）
      const before = migrationsOf(restored);
      expect(() => runMigrations(restored, BUSINESS_MIGRATIONS, { target: 'business' })).not.toThrow();
      expect(migrationsOf(restored)).toEqual(before);
      expect(
        restored.get<{ material_name: string }>('SELECT material_name FROM material WHERE material_code = ?', ['C-M5-1'])
          ?.material_name,
      ).toBe('M5 演练物料 A');
      expect(tableCounts(restored)).toEqual(sourceCounts);
    } finally {
      restored.close();
    }

    // 恢复目录里的 business.db 与备份文件逐字节一致（SHA-256 相同）
    expect(sha256File(restoredPath)).toBe(backupResult.sha256);
  });
});
