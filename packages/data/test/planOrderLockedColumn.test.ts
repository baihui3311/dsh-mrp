/**
 * doc 41 · A-5 —— 迁移 0024 `plan_order.locked`（建议锁定标记）与锁定落库口。
 *
 * 钉住：
 *  ① 只增不改：0024 在链上、只发一条 ALTER、**布尔默认 0（未锁定）**且不建表（业务表 46 张 = 0025 起，本迁移不增表）；
 *  ② 双方言逐字符（SQLite `INTEGER` / SQL Server `bit`），旧行与示例行一律拿默认 0；
 *  ③ 仓储「携带才写」：不带该字段的一次写入**不得把既有锁定清成 0**
 *     （与 0013 `voided` / 0022 `scheduling_basis` 同一坑位——计划行的写入是 upsert）；
 *  ④ `setLock` 带组织谓词且不动 `status` / `version`（锁定不是 6.1 的状态迁移）；
 *  ⑤ 0024 之前的历史行读回 `false`，不因为缺列报错；
 *  ⑥ 机检：`runMrp` 与 `replayRun` **两处都写**该字段（只改一处就会「原运算受保护、重放不保护」）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  PLAN_ORDER_LOCKED_COLUMN,
  PLAN_ORDER_LOCKED_MSSQL_STATEMENT,
  SqliteConnection,
  createBusinessRepositories,
  migration0024,
  mssqlDialect,
  renderMigrationStatements,
  runMigrations,
  seedSampleData,
  sqliteDialect,
  planOrderLockedStatements,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openBusiness(): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-a5-locked-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  return connection;
}

describe('A-5 · 迁移 0024 与锁定落库口', () => {
  it('只发一条布尔补列语句、不建表，且仍在链上', () => {
    const sqlite = planOrderLockedStatements(sqliteDialect);
    expect(sqlite).toEqual(['ALTER TABLE plan_order ADD COLUMN locked INTEGER NOT NULL DEFAULT 0']);
    expect(PLAN_ORDER_LOCKED_MSSQL_STATEMENT).toEqual([
      'ALTER TABLE plan_order ADD locked bit NOT NULL DEFAULT 0',
    ]);
    expect(renderMigrationStatements(sqliteDialect, migration0024)).toEqual(sqlite);
    expect(sqlite[0]).not.toMatch(/CREATE TABLE/i);
    expect(PLAN_ORDER_LOCKED_COLUMN).toBe('locked');

    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    expect(versions).toContain(24);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    // 链尾 ≥ 24：后续批次追加迁移时本断言不会假红（同 0019 / 0021 / 0023 的处置口径）
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(24);

    const connection = openBusiness();
    expect(connection.listTables().length).toBe(46);
    connection.close();
  });

  it('示例库全部计划行默认未锁定（等值前提），且锁定后读回 true', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const row = connection.get<Record<string, unknown>>(`SELECT * FROM plan_order LIMIT 1`)!;
    const planId = String(row.plan_id);
    expect(repos.planOrder.findById(planId)?.locked).toBe(false);

    const changed = repos.planOrder.setLock(planId, String(row.organization_id), true);
    expect(changed).toBe(1);
    const after = repos.planOrder.findById(planId)!;
    expect(after.locked).toBe(true);
    // **不改状态也不递增版本**（裁决 C-1：锁定不是 6.1 的状态迁移）
    expect(after.status).toBe(String(row.status));
    expect(after.version).toBe(Number(row.version));
    connection.close();
  });

  it('组织谓词生效：另一组织的同一 plan_id 改不动（返回 0 行，不假装成功）', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const row = connection.get<Record<string, unknown>>(`SELECT * FROM plan_order LIMIT 1`)!;
    expect(repos.planOrder.setLock(String(row.plan_id), 'ORG-NOT-EXIST', true)).toBe(0);
    expect(repos.planOrder.findById(String(row.plan_id))?.locked).toBe(false);
    connection.close();
  });

  it('携带才写：不带 `locked` 字段的第二次写入不得把既有锁定抹成未锁定', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const row = connection.get<Record<string, unknown>>(`SELECT * FROM plan_order LIMIT 1`)!;
    const planId = String(row.plan_id);
    repos.planOrder.setLock(planId, String(row.organization_id), true);

    const base = {
      planId,
      runId: String(row.run_id),
      orgId: String(row.organization_id),
      materialId: String(row.material_id),
      materialCode: String(row.material_code ?? ''),
      materialName: String(row.material_name ?? ''),
      planType: String(row.plan_type) as 'purchase',
      planLevel: Number(row.plan_level),
      grossRequirement: Number(row.gross_requirement),
      onHand: Number(row.on_hand),
      inTransit: Number(row.expected_receipt),
      allocated: Number(row.allocated),
      netRequirement: Number(row.net_requirement),
      safetyStock: Number(row.safety_stock),
      suggestedQty: Number(row.suggested_qty),
      roundingBasis: String(row.rounding_basis ?? ''),
      demandDate: String(row.demand_date),
      latestOrderDate: String(row.latest_order_date),
      suggestedSupplierId: (row.suggested_supplier_id as string | null) ?? null,
      riskCode: (row.risk_code as string | null) ?? null,
      status: String(row.status) as 'suggested',
      version: Number(row.version),
    };
    // 第二次写入**完全不带**该字段（老代码路径 / 变更生成新版的复制行）
    repos.planOrder.save(base as never);
    expect(repos.planOrder.findById(planId)?.locked).toBe(true);

    // 显式写 false 才能解锁（携带才写 ≠ 写不掉）
    repos.planOrder.save({ ...base, locked: false } as never);
    expect(repos.planOrder.findById(planId)?.locked).toBe(false);
    connection.close();
  });

  it('0024 之前的库读回未锁定（缺列不报错），升级后仍为 false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrp-a5-legacy-'));
    dirs.push(dir);
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS.filter((m) => m.version < 24), { target: 'business' });
    seedSampleData(connection);
    const row = connection.get<Record<string, unknown>>(`SELECT * FROM plan_order LIMIT 1`)!;
    const planId = String(row.plan_id);
    expect(createBusinessRepositories(connection).planOrder.findById(planId)?.locked).toBe(false);

    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    expect(createBusinessRepositories(connection).planOrder.findById(planId)?.locked).toBe(false);
    connection.close();
  });

  it('机检：runMrp 与 replayRun 两处都写 locked（原运算与重放同一保护口径）', () => {
    // 共用保护管线（判定 / 承接问题行 / 落库标记三件套，两侧必须一份）
    for (const file of [
      'packages/core/src/application/usecases/runMrp.ts',
      'packages/core/src/application/usecases/replayRun.ts',
    ]) {
      const src = readFileSync(join(REPO, file), 'utf8');
      expect(src, file).toContain('applyLock(');
      expect(src, file).toContain('lockedConflictIssue(');
      expect(src, file).toContain('locked: true');
    }
    // 锁定基准的获取路径各归其位（批26 · doc 118）：runMrp 现采上一轮活行；
    // 重放读冻结输入里的锁定值（重放冻结「当时生效的锁定」，不再现采——否则重放不复现原轮）
    const runSrc = readFileSync(join(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');
    expect(runSrc).toContain('collectLockedLines(');
    expect(runSrc).toContain('selectPriorRun(');
    const replaySrc = readFileSync(join(REPO, 'packages/core/src/application/usecases/replayRun.ts'), 'utf8');
    expect(replaySrc).toContain('new Map(frozen.locks)');
  });

  it('机检：mssql 侧走同一函数渲染（不在部署脚本里手写第二份 DDL）', () => {
    expect(mssqlDialect.name).toBe('mssql');
    expect(planOrderLockedStatements(mssqlDialect)).toEqual(PLAN_ORDER_LOCKED_MSSQL_STATEMENT);
  });
});
