/**
 * P1-1 防回归：导出与备份端点。
 *
 * 403 文案承诺「数据可查看、可导出、可备份」——必须真的做得到，
 * 且在**只读降级态下同样可用**（这正是该功能的全部意义）。
 * 备份口径（D-AUTH-01）：只备份 `business.db`，**绝不触碰 `license.db`**。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, statSync, readFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SqliteConnection, BUSINESS_MIGRATIONS, runMigrations } from '@mrp/data';
import { Router } from '../src/http/router';
import { registerExportBackupRoutes, toCsv, EXPORTABLE_TABLES } from '../src/routes/exportBackup';

let dir: string;
let dbPath: string;
let conn: SqliteConnection;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'p1-1-'));
  dbPath = join(dir, 'business.db');
  conn = SqliteConnection.open(dbPath);
  runMigrations(conn, BUSINESS_MIGRATIONS, { target: 'business' });
  conn.run(
    `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, safety_stock, min_order_qty, pack_multiple, fixed_lot, is_sample, status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['M1', 'ORG', 'C-1', '测试物料', 'finished', 'self-made', 'PCS', 0, 0, 0, 0, 0, 'enabled'],
  );
});

afterAll(() => conn.close());

function buildRouter() {
  const router = new Router();
  registerExportBackupRoutes(router, {
    businessDbPath: dbPath,
    backupDir: join(dir, 'backups'),
    listTables: () => conn.listTables(),
    queryAll: (sql) => conn.all<Record<string, unknown>>(sql),
    now: () => new Date('2026-12-08T06:00:00.000Z'),
  });
  return router;
}

function ctxFor(router: Router, method: 'GET' | 'POST', path: string, query = '') {
  const matched = router.match(method, path);
  if (!matched) throw new Error(`路由未命中：${method} ${path}`);
  return {
    method,
    path,
    query: new URLSearchParams(query),
    params: matched.params,
    headers: {},
    body: {},
    orgId: 'ORG',
    operator: 'admin',
    idempotencyKey: null,
  } as never;
}

describe('P1-1 · 导出', () => {
  it('CSV 导出返回真实行与表头', async () => {
    const router = buildRouter();
    const result = (await router.match('GET', '/api/v1/export')!.handler(
      ctxFor(router, 'GET', '/api/v1/export', 'table=material&format=csv'),
    )) as { fileName: string; rowCount: number; content: string };

    // 行数与库内实际一致（不硬编码，避免夹具插入失败时误报）
    const actual = conn.all<Record<string, unknown>>('SELECT * FROM material').length;
    expect(result.rowCount).toBe(actual);
    expect(result.fileName).toMatch(/^material-.*\.csv$/);
    expect(result.content).toContain('material_code');
  });

  it('JSON 导出可解析', async () => {
    const router = buildRouter();
    const result = (await router.match('GET', '/api/v1/export')!.handler(
      ctxFor(router, 'GET', '/api/v1/export', 'table=material&format=json'),
    )) as { content: string; rowCount: number };
    expect(JSON.parse(result.content)).toHaveLength(result.rowCount);
  });

  it('非白名单表被拒（不得导出许可表）', async () => {
    const router = buildRouter();
    await expect(
      router.match('GET', '/api/v1/export')!.handler(ctxFor(router, 'GET', '/api/v1/export', 'table=license&format=csv')),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('导出白名单不含任何许可表', () => {
    for (const name of ['license', 'license_entitlement', 'license_event', 'license_file']) {
      expect(EXPORTABLE_TABLES as readonly string[]).not.toContain(name);
    }
  });

  it('toCsv 转义含逗号/引号/换行的值', () => {
    expect(toCsv([{ a: 'x,y' }])).toContain('"x,y"');
    expect(toCsv([{ a: 'he said "hi"' }])).toContain('"he said ""hi"""');
  });
});

describe('P1-1 · 备份', () => {
  it('备份落盘、返回大小与 SHA-256，且声明不含许可库', async () => {
    const router = buildRouter();
    const result = (await router.match('POST', '/api/v1/backup')!.handler(
      ctxFor(router, 'POST', '/api/v1/backup'),
    )) as { fileName: string; targetPath: string; sizeBytes: number; sha256: string; excludesLicenseDb: boolean };

    expect(result.excludesLicenseDb).toBe(true);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(statSync(result.targetPath).size).toBe(result.sizeBytes);
    // SHA-256 与磁盘文件一致
    const actual = createHash('sha256').update(readFileSync(result.targetPath)).digest('hex');
    expect(result.sha256).toBe(actual);
  });

  it('备份文件不含任何许可表（D-AUTH-01）', async () => {
    const router = buildRouter();
    const result = (await router.match('POST', '/api/v1/backup')!.handler(
      ctxFor(router, 'POST', '/api/v1/backup'),
    )) as { targetPath: string };

    const backup = SqliteConnection.open(result.targetPath);
    const tables = backup.listAllTables();
    for (const name of ['license', 'license_entitlement', 'license_event', 'license_file']) {
      expect(tables).not.toContain(name);
    }
    backup.close();
  });

  it('GET 与 POST 均可触发备份（界面用 window.open）', async () => {
    const router = buildRouter();
    expect(router.match('GET', '/api/v1/backup')).not.toBeNull();
    expect(router.match('POST', '/api/v1/backup')).not.toBeNull();
  });
});

describe('备份保留策略', () => {
  it('只保留最近 N 份，且只删备份产物', async () => {
    const router = new Router();
    const keepDir = join(dir, 'backups-keep');
    mkdirSync(keepDir, { recursive: true });
    registerExportBackupRoutes(router, {
      businessDbPath: dbPath,
      backupDir: keepDir,
      listTables: () => conn.listTables(),
      queryAll: (sql) => conn.all<Record<string, unknown>>(sql),
      now: () => new Date('2026-12-08T06:00:00.000Z'),
      backupKeep: 2,
    });
    // 放一个「非备份」文件，验证不会被删
    writeFileSync(join(keepDir, 'business.db'), 'NOT-A-BACKUP');
    writeFileSync(join(keepDir, 'license.db'), 'NOT-A-BACKUP');

    for (let i = 0; i < 4; i += 1) {
      const r = new Router();
      registerExportBackupRoutes(r, {
        businessDbPath: dbPath,
        backupDir: keepDir,
        listTables: () => conn.listTables(),
        queryAll: (sql) => conn.all<Record<string, unknown>>(sql),
        now: () => new Date(Date.UTC(2026, 11, 8, 6, i, 0)),
        backupKeep: 2,
      });
      await r.match('POST', '/api/v1/backup')!.handler(ctxFor(r, 'POST', '/api/v1/backup'));
    }

    const left = readdirSync(keepDir);
    const backups = left.filter((n) => n.startsWith('business-') && n.endsWith('.db'));
    expect(backups.length).toBe(2);
    // 业务库与许可库**绝不被删**
    expect(left).toContain('business.db');
    expect(left).toContain('license.db');
  });
});
