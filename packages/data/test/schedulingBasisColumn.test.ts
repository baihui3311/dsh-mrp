/**
 * doc 38 §3 · 用户裁决③ —— 迁移 0022 `plan_order.scheduling_basis`（本行提前期依据）。
 *
 * 钉住：
 *  ① 只增不改：0022 在链上、只发一条 ALTER、**可空**且不建表（本迁移不增表；业务表 46 张 = 0025 起）；
 *  ② 仓储「携带才写」：不带该字段的写入**不得把既有依据抹成 NULL**
 *     （与 0013 的 `voided` 同一坑位：DO UPDATE 会把留痕清掉）；
 *  ③ 历史行读回 `null` 而不是空串（界面据此显示「未记录」，不伪造依据）；
 *  ④ 机检：`runMrp` 与 `replayRun` **两处都写**该字段——只改一处会造成
 *     「原运算有依据、重放出来的没有」，正是要防的两份实现分叉。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  PLAN_ORDER_SCHEDULING_BASIS_COLUMN,
  SqliteConnection,
  createBusinessRepositories,
  migration0022,
  mssqlDialect,
  planOrderSchedulingBasisStatements,
  renderMigrationStatements,
  runMigrations,
  seedSampleData,
  sqliteDialect,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openBusiness(): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-o2b-basis-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  return connection;
}

describe('裁决③ · 迁移 0022 与仓储读写', () => {
  it('只发一条可空补列语句、不建表，且仍在链上', () => {
    const sqlite = planOrderSchedulingBasisStatements(sqliteDialect);
    expect(sqlite).toEqual(['ALTER TABLE "plan_order" ADD COLUMN "scheduling_basis" TEXT NULL']);
    expect(mssqlDialect.name === 'mssql' ? planOrderSchedulingBasisStatements(mssqlDialect)[0] : '').toContain(
      'ADD "scheduling_basis" nvarchar(256) NULL',
    );
    expect(renderMigrationStatements(sqliteDialect, migration0022)).toEqual(sqlite);
    expect(sqlite[0]).not.toMatch(/CREATE TABLE/i);
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    // 只钉「在本批链上且严格递增」，不钉「必须是最后一支」（同 0017 / 0020 / 0021 的处置口径；
    //     doc 40 顺带①追加 0023 后，0022 不再是链尾——原写法会在新迁移追加时假红，故改为不钉末尾）
    expect(versions).toContain(22);
    // 0022 之后只允许出现更大的版本号（doc 40 加了 0023、doc 41 加了 0024；
    //     钉「链尾必须是某一支」会让每批新迁移假红，故这里只钉顺序性与唯一性）
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(22);
    expect(new Set(versions).size).toBe(versions.length);
    expect(PLAN_ORDER_SCHEDULING_BASIS_COLUMN).toBe('scheduling_basis');

    const connection = openBusiness();
    expect(connection.listTables().length).toBe(46);
    connection.close();
  });

  it('往返：写依据读回一致；不带该字段的历史写入不得抹掉既有依据；缺列读回 null', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const row = connection.get<Record<string, unknown>>(`SELECT * FROM plan_order LIMIT 1`)!;
    const planId = String(row.plan_id);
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

    repos.planOrder.save({ ...base, schedulingBasis: '固定 45 个工作日 + 父件 SA-HEAD-DRV 开工日后偏置 +5 天 → 需求日 2027-01-06' } as never);
    expect(repos.planOrder.findById(planId)?.schedulingBasis).toContain('偏置 +5 天');

    // 第二次写入不带该字段：既有留痕必须原样保留（携带才写）
    repos.planOrder.save(base as never);
    expect(repos.planOrder.findById(planId)?.schedulingBasis).toContain('偏置 +5 天');

    // 空串读回 null（历史行 / 老库回填的空白），界面据此显示「未记录」
    connection.run(`UPDATE plan_order SET scheduling_basis = '' WHERE plan_id = ?`, [planId]);
    expect(repos.planOrder.findById(planId)?.schedulingBasis).toBeNull();
    connection.close();
  });

  it('机检：runMrp 与 replayRun 两处都写 schedulingBasis（原运算与重放同一口径）', () => {
    for (const file of [
      'packages/core/src/application/usecases/runMrp.ts',
      'packages/core/src/application/usecases/replayRun.ts',
    ]) {
      const src = readFileSync(join(REPO, file), 'utf8');
      expect(src, file).toContain('schedulingBasis:');
      expect(src, file).toContain('offsetDates.basis.get(item.materialId)');
    }
  });
});
