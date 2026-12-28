/**
 * 数据层单测 —— R-10 迁移可执行、**45 张业务表**（30 + instance_registry + erp_adapter_config docs/78 + open_api_token docs/81
 * + plan_discharge / erp_outbound_record docs/91 · M2 + ai_suggestion / ai_suggestion_evidence / mcp_call_log docs/96 · M3）、许可 **4 张表独立库**、
 * 唯一约束覆盖「组织 + 编码」、快照表只追加、示例数据按编码去重幂等、
 * 示例数据集可复现 PRD 07 章算例。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backwardSchedule } from '@mrp/core';
import {
  APPEND_ONLY_TABLE_NAMES,
  assertNoLicenseInBusinessDb,
  backupBusinessDatabase,
  BUSINESS_MIGRATIONS,
  BUSINESS_TABLE_NAMES,
  createBusinessRepositories,
  createDataLayer,
  LICENSE_MIGRATIONS,
  LICENSE_TABLE_NAMES,
  previewPurge,
  purgeSampleData,
  renderMigrationStatements,
  dialectOf,
  migration0014,
  VOID_COLUMN,
  VOID_COLUMN_TABLES,
  mssqlDialect,
  sqliteDialect,
  runMigrations,
  seedSampleData,
  SqliteConnection,
} from '../src/index';

function tempPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'mrp-data-')), name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

function openLicense(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('license.db'));
  runMigrations(connection, LICENSE_MIGRATIONS, { target: 'license' });
  return connection;
}

function countOf(connection: SqliteConnection, table: string, where = '1 = 1'): number {
  const row = connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`);
  return Number(row?.n ?? 0);
}

const SAMPLE_TABLES = [
  'material',
  'bom_version',
  'bom_line',
  'supplier',
  'customer',
  'work_calendar',
  'calendar_exception',
  'forecast_batch',
  'forecast_line',
  'sales_order_line',
  'wip_ledger',
  'in_transit_ledger',
  'supply_batch',
  'run_parameter',
  'snapshot_header',
  'inventory_snapshot_line',
  'run_task',
  'stage_event',
  'offset_detail',
  'plan_order',
  'plan_source',
  'explosion_path',
  'kitting_result',
  'issue',
  'demand_pool_component',
  'setup_progress',
  'setup_task',
];

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('R-10 迁移与表结构', { timeout: 20_000 }, () => {
  // docs/91 · M2：0013 追加 plan_discharge / erp_outbound_record 两表 → 33 变 35（计数口径同步，非放宽断言）
  it('业务库建成恰好 45 张表（30 + instance_registry + erp_adapter_config + open_api_token + M2 两表 + M3 三表 + agent 四表 + 0025 占用登记 + doc 88 投放生成链两表，docs/78/81/91/95/105/88）', () => {
    const connection = openBusiness();
    const tables = connection.listTables();
    expect(tables.length).toBe(45);
    expect(tables).toEqual([...BUSINESS_TABLE_NAMES].sort());
    connection.close();
  });

  it('许可库建成恰好 4 张表', () => {
    const connection = openLicense();
    const tables = connection.listTables();
    expect(tables.length).toBe(4);
    expect([...tables].sort()).toEqual(['license', 'license_entitlement', 'license_event', 'license_file']);
    expect([...LICENSE_TABLE_NAMES].sort()).toEqual(['license', 'license_entitlement', 'license_event', 'license_file']);
    connection.close();
  });

  it('业务库不含许可表（D-AUTH-01）', () => {
    const connection = openBusiness();
    for (const name of LICENSE_TABLE_NAMES) {
      expect(connection.listAllTables()).not.toContain(name);
    }
    connection.close();
  });

  it('门禁：业务迁移清单不创建任何许可表', () => {
    expect(() => assertNoLicenseInBusinessDb()).not.toThrow();
  });

  it('迁移幂等：重复执行不重复建表、不重复写记录', () => {
    const connection = openBusiness();
    const second = runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    expect(second.applied.length).toBe(0);
    expect(second.skipped.length).toBe(BUSINESS_MIGRATIONS.length);
    expect(connection.listTables().length).toBe(45);
    connection.close();
  });

  it('迁移失败整体回滚', () => {
    const connection = SqliteConnection.open(tempPath('rollback.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const failing = {
      version: 99,
      name: '0099_fail',
      target: 'business' as const,
      data: () => {
        throw new Error('boom');
      },
    };
    expect(() => runMigrations(connection, [...BUSINESS_MIGRATIONS, failing], { target: 'business' })).toThrow('boom');
    expect(connection.listTables().length).toBe(45);
    expect(countOf(connection, 'schema_migrations', 'version = 99')).toBe(0);
    connection.close();
  });

  it('唯一约束覆盖「组织 + 编码」', () => {
    const connection = openBusiness();
    const indexes = connection.listIndexes();
    const find = (name: string) => indexes.find((i) => i.name === name);

    expect(find('uq_material_org_code')).toMatchObject({
      table: 'material',
      unique: true,
      columns: ['organization_id', 'material_code'],
    });
    expect(find('uq_supplier_org_code')?.unique).toBe(true);
    expect(find('uq_customer_org_code')?.unique).toBe(true);
    expect(find('uq_work_calendar_org_code')?.unique).toBe(true);
    expect(find('uq_forecast_batch_org_batch_no')?.unique).toBe(true);
    expect(find('uq_sales_order_line_org_order_line')?.columns).toEqual([
      'organization_id',
      'order_no',
      'line_no',
    ]);

    // 实际生效：同组织同编码第二次插入必须失败
    const now = new Date().toISOString();
    const insert = (id: string) =>
      connection.run(
        `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type,
           acquisition, base_unit, purchase_lead_time_days, manufacturing_lead_time_days, safety_stock,
           min_order_qty, pack_multiple, fixed_lot, default_supplier_id, is_sample, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, 'ORG', 'CODE-1', 'A', 'finished', 'self-made', 'PCS', null, 1, 0, 0, 0, 0, null, 0, 'enabled'],
      );
    insert('M1');
    expect(() => insert('M2')).toThrow();
    void now;
    connection.close();
  });

  it('金额与数量列不允许负值', () => {
    const connection = openBusiness();
    expect(() =>
      connection.run(
        `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type,
           acquisition, base_unit, purchase_lead_time_days, manufacturing_lead_time_days, safety_stock,
           min_order_qty, pack_multiple, fixed_lot, default_supplier_id, is_sample, status)
         VALUES ('NEG','ORG','NEG-1','A','finished','self-made','PCS',NULL,1,-1,0,0,0,NULL,0,'enabled')`,
      ),
    ).toThrow();
    connection.close();
  });

  it('主键不可更新', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    expect(() => connection.run(`UPDATE material SET material_id = 'X' WHERE material_id = 'FG-HEADLAMP-L'`)).toThrow();
    connection.close();
  });

  it('SQL Server 方言只生成语句（本轮不建连）', () => {
    const statements = renderMigrationStatements(mssqlDialect, BUSINESS_MIGRATIONS[0]!);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.join('\n')).toContain('uniqueidentifier');
    expect(statements.join('\n')).toContain('nvarchar(');
    expect(statements.join('\n')).toContain('decimal(18,4)');
    // 企业版建物理外键；个人版不建
    expect(mssqlDialect.foreignKey('material', {
      name: 'fk_x',
      columns: ['organization_id'],
      referencesTable: 'organization',
      referencesColumns: ['organization_id'],
    })).toContain('FOREIGN KEY');
  });
});

describe('R-09 示例数据', { timeout: 20_000 }, () => {
  it('按编码去重幂等：重复载入不产生重复数据', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const first = SAMPLE_TABLES.map((t) => countOf(connection, t));
    seedSampleData(connection);
    const second = SAMPLE_TABLES.map((t) => countOf(connection, t));
    expect(second).toEqual(first);
    expect(first[0]).toBe(7); // 7 个物料
    connection.close();
  });

  it('全部示例行带 is_sample 标记', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    for (const table of [
      'material',
      'bom_version',
      'bom_line',
      'supplier',
      'customer',
      'work_calendar',
      'calendar_exception',
      'forecast_batch',
      'forecast_line',
      'sales_order_line',
      'wip_ledger',
      'in_transit_ledger',
      'supply_batch',
      'inventory_snapshot_line',
    ]) {
      expect(countOf(connection, table, 'is_sample = 0')).toBe(0);
    }
    // 无 is_sample 列的结果表由 run_task 承载
    expect(countOf(connection, 'run_task', 'input_contains_sample_data = 0')).toBe(0);
    connection.close();
  });

  it('包含完整的 4 次快照序列，每次都有计划数据', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    expect(countOf(connection, 'snapshot_header')).toBe(4);
    expect(countOf(connection, 'run_task')).toBe(4);
    for (const row of connection.all<{ run_id: string }>(`SELECT run_id FROM run_task`)) {
      expect(countOf(connection, 'plan_order', `run_id = '${row.run_id}'`)).toBeGreaterThan(0);
    }
    connection.close();
  });

  it('清除预览条数与实际删除条数一致，且真实数据保留', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    connection.run(
      `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type,
         acquisition, base_unit, purchase_lead_time_days, manufacturing_lead_time_days, safety_stock,
         min_order_qty, pack_multiple, fixed_lot, default_supplier_id, is_sample, status)
       VALUES ('REAL-1','ORG-HZ','REAL-CODE','真实物料','finished','self-made','PCS',NULL,1,0,0,0,0,NULL,0,'enabled')`,
    );
    const preview = previewPurge(connection, 'ORG-HZ');
    const result = purgeSampleData(connection, 'ORG-HZ', { now: '2026-12-05T00:00:00.000Z' });
    expect(preview.previewCount).toBeGreaterThan(0);
    expect(result.deletedCount).toBe(preview.previewCount);
    expect(countOf(connection, 'material', 'is_sample = 1')).toBe(0);
    expect(countOf(connection, 'material', "material_id = 'REAL-1'")).toBe(1);
    connection.close();
  });
});

describe('PRD 07 章算例可由示例数据复现', { timeout: 20_000 }, () => {
  it('7.1 冲销：订单全额 13,700 / 预测剩余 4,300 / 毛需求 18,000（批28 · P0-1 新口径）', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const sum = (table: string, column: string) =>
      Number(
        connection.get<{ s: number }>(
          `SELECT COALESCE(SUM(${column}), 0) AS s FROM ${table} WHERE material_id = 'FG-HEADLAMP-L'`,
        )?.s ?? 0,
      );
    const orderRemaining = sum('sales_order_line', 'remaining_qty');
    const forecastRemaining = sum('forecast_line', 'remaining_qty');
    // 批28 · P0-1：订单是实需求，消耗预测不减自身需求 ⇒ 订单侧全额 13,700（旧口径 7,100）；
    // 预测侧照旧被消耗，剩余 4,300。PRD 07 章算例的 7,100 / 11,400 随本批修订挂账。
    expect(orderRemaining).toBe(13700);
    expect(forecastRemaining).toBe(4300);
    expect(orderRemaining + forecastRemaining).toBe(18000);

    const byOrder = new Map(
      connection
        .all<{ order_no: string; remaining_qty: number }>(
          `SELECT order_no, remaining_qty FROM sales_order_line WHERE material_id = 'FG-HEADLAMP-L'`,
        )
        .map((r) => [r.order_no, Number(r.remaining_qty)]),
    );
    expect(byOrder.get('XSDD000001')).toBe(3000);
    expect(byOrder.get('XSDD000002')).toBe(4500);
    expect(byOrder.get('XSDD000003')).toBe(2600);
    expect(byOrder.get('XSDD000011')).toBe(3600);
    connection.close();
  });

  it('7.2 展开：18,400 / 47,360 / 578,400 / 653,160（最新快照 · 批28 新口径）', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const repositories = createBusinessRepositories(connection);
    const latest = repositories.runTask.listByOrg('ORG-HZ').sort((a, b) => b.snapshotDate.localeCompare(a.snapshotDate))[0]!;
    const grossOf = (materialId: string) =>
      repositories.planOrder.listByRunMaterial(latest.runId, materialId)?.grossRequirement;

    // 父件毛需求 11,400 → 18,000（订单不再被预测冲销）逐层传导放大
    expect(grossOf('SA-HEAD-DRV')).toBe(18400);
    expect(grossOf('RM-DRV-IC-7080')).toBe(47360);
    expect(grossOf('RM-RES-0603')).toBe(578400);
    expect(grossOf('RM-CAP-0805')).toBe(653160);
    connection.close();
  });

  it('7.3 净需求：42,360（最新快照 · 批28 新口径）与 533,200（2026-12-01 旧快照原样保留）', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const repositories = createBusinessRepositories(connection);
    const runs = repositories.runTask.listByOrg('ORG-HZ');
    const latest = runs.find((r) => r.snapshotDate === '2026-12-04')!;
    const previous = runs.find((r) => r.snapshotDate === '2026-12-01')!;

    expect(repositories.planOrder.listByRunMaterial(latest.runId, 'RM-DRV-IC-7080')?.netRequirement).toBe(42360);
    expect(repositories.planOrder.listByRunMaterial(previous.runId, 'RM-LED-3030')?.netRequirement).toBe(533200);
    connection.close();
  });

  it('7.6 倒排：2027-02-09 倒排 45 个工作日 → 2026-12-08 / 2026-12-04', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const repositories = createBusinessRepositories(connection);
    const exceptions = repositories.calendarException.exceptionMap('CAL-STD');

    expect(exceptions.get('2027-02-05')).toBe(false);
    expect(exceptions.get('2027-02-08')).toBe(false);

    expect(
      backwardSchedule({ demandDate: '2027-02-09', leadTimeDays: 45, calendar: { exceptions: new Map() } }),
    ).toBe('2026-12-08');
    expect(
      backwardSchedule({ demandDate: '2027-02-09', leadTimeDays: 45, calendar: { exceptions } }),
    ).toBe('2026-12-04');

    // 采购提前期 45 个工作日落在物料档案上
    expect(repositories.material.findByCode('ORG-HZ', 'RM-DRV-IC-7080')?.purchaseLeadTimeDays).toBe(45);
    connection.close();
  });
});

describe('快照表只允许追加', { timeout: 20_000 }, () => {
  it('UPDATE / DELETE 被拒绝，归档通道可用', () => {
    const connection = openBusiness();
    seedSampleData(connection);
    expect(APPEND_ONLY_TABLE_NAMES).toContain('inventory_snapshot_line');
    expect(APPEND_ONLY_TABLE_NAMES).toContain('snapshot_header');

    expect(() => connection.run(`UPDATE inventory_snapshot_line SET on_hand = 1`)).toThrow();
    expect(() => connection.run(`DELETE FROM offset_detail`)).toThrow();

    const repositories = createBusinessRepositories(connection);
    const archiveFile = tempPath('archive.ndjson');
    const before = countOf(connection, 'offset_detail');
    const result = repositories.offsetDetail.archiveRun(
      connection.all<{ run_id: string }>(`SELECT run_id FROM run_task LIMIT 1`)[0]!.run_id,
      archiveFile,
    );
    expect(result.archived).toBe(result.deleted);
    expect(countOf(connection, 'offset_detail')).toBe(before - result.deleted);
    connection.close();
  });
});

describe('备份与装配', { timeout: 20_000 }, () => {
  it('备份只碰 business.db，拒绝 license.db', async () => {
    const connection = openBusiness();
    seedSampleData(connection);
    const target = tempPath('backup.db');
    const result = await backupBusinessDatabase(connection, target);
    expect(result.pages).toBeGreaterThan(0);
    await expect(backupBusinessDatabase(tempPath('license.db'), tempPath('x.db'))).rejects.toThrow();
    connection.close();
  });

  it('createDataLayer 建两个库并暴露仓储', () => {
    const layer = createDataLayer(tempPath('business.db'), tempPath('license.db'));
    const samePath = tempPath('a.db');
    expect(layer.business.listTables().length).toBe(45);
    expect(layer.license.listTables().length).toBe(4);
    expect(layer.materialRepo).toBeDefined();
    expect(layer.planRepo).toBeDefined();
    expect(layer.licenseRepo).toBeDefined();
    expect(() => createDataLayer(samePath, samePath)).toThrow();
    layer.close();
  });
});

/**
 * docs/92 · 第 4 项（用户裁决，18 号 §6④）：M2 落的 11 处物理 DELETE 端点收敛为停用 / 软删。
 * 迁移 0014 只增不改：给 9 张表补 `voided` 列，**不增表**（0014 时业务库仍是 35 张；
 * 0015（docs/96 · M3）追加三表后为 41 张、agent 四表 42 张、
 * 0025（doc 53 · O7b）占用登记 45 张，本用例随迁移链更新期望）。
 *
 * 这里钉住三件事，缺一件就会静默失效：
 * ① 双方言都出 DDL（`statements` 通道，`mssql` 侧不能空跑）；
 * ② 列真的落到库里且缺省 0（存量行不被误判为已停用）；
 * ③ 9 张表一张不多一张不少（Track A 的 material / supplier 复用既有状态列，**不补列**）。
 */
describe('docs/92 · 第 4 项 停用（软删）列迁移 0014', { timeout: 20_000 }, () => {
  const TRACK_B = [
    'bom_version',
    'bom_line',
    'customer',
    'work_calendar',
    'calendar_exception',
    'forecast_batch',
    'forecast_line',
    'sales_order_line',
    'supply_batch',
  ];

  it('双方言各出 9 条 ALTER，且都点到 voided 列', () => {
    for (const name of ['sqlite', 'mssql'] as const) {
      const statements = renderMigrationStatements(dialectOf(name), migration0014);
      expect(statements).toHaveLength(VOID_COLUMN_TABLES.length);
      for (const sql of statements) {
        expect(sql.toLowerCase()).toContain(VOID_COLUMN);
      }
    }
  });

  it('mssql 与 sqlite 的 DDL 形状不同（bit / INTEGER），不是同一串复制', () => {
    const lite = renderMigrationStatements(sqliteDialect, migration0014);
    const ms = renderMigrationStatements(mssqlDialect, migration0014);
    expect(lite[0]).toContain('ADD COLUMN');
    expect(lite[0]).toContain('INTEGER NOT NULL DEFAULT 0');
    expect(ms[0]).toContain('ADD');
    expect(ms[0]).toContain('bit NOT NULL DEFAULT 0');
    expect(ms[0]).not.toBe(lite[0]);
  });

  it('表清单与迁移文件一致：9 张，不含 Track A 的 material / supplier', () => {
    expect(VOID_COLUMN_TABLES.map((c) => c.table)).toEqual(TRACK_B);
    expect(VOID_COLUMN_TABLES.map((c) => c.table)).not.toContain('material');
    expect(VOID_COLUMN_TABLES.map((c) => c.table)).not.toContain('supplier');
  });

  it('0014 只增列不增表：0015 之后业务库 45 张（含 0025），9 张表都有 voided 且缺省 0', () => {
    const connection = openBusiness();
    expect(connection.listTables().length).toBe(45);
    for (const table of TRACK_B) {
      const columns = connection
        .all<{ name: string; dflt_value: unknown }>(`PRAGMA table_info("${table}")`)
        .map((c) => ({ name: c.name, dflt_value: c.dflt_value }));
      const hit = columns.find((c) => c.name === VOID_COLUMN);
      expect(hit, `${table} 缺 ${VOID_COLUMN} 列`).toBeDefined();
      // PRAGMA 回的是声明字面量（sqlite 侧是 `'0'`），只钉「缺省就是未停用」这件事
      expect(Number(hit!.dflt_value)).toBe(0);
      expect(countOf(connection, table, `${VOID_COLUMN} = 0`)).toBe(countOf(connection, table));
    }
    connection.close();
  });

  it('存量行不会被误判为已停用：先建库插行，再补 0014，行仍是未停用态', () => {
    const connection = SqliteConnection.open(tempPath('legacy.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS.filter((m) => m.version < 14), { target: 'business' });
    connection.run(
      `INSERT INTO "organization" ("organization_id", "org_code", "org_name", "timezone", "default_calendar_id")
       VALUES ('o1', 'O1', '组织一', 'Asia/Shanghai', 'cal-1')`,
    );
    connection.run(
      `INSERT INTO "customer" ("customer_id", "organization_id", "customer_code", "customer_name")
       VALUES ('c1', 'o1', 'C001', '老客户')`,
    );
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    expect(countOf(connection, 'customer', `${VOID_COLUMN} = 1`)).toBe(0);
    expect(countOf(connection, 'customer', `${VOID_COLUMN} = 0 AND "customer_code" = 'C001'`)).toBe(1);
    connection.close();
  });

  it('0014 已进业务迁移链，且链上版本号不重复不倒退（迁移只增）', () => {
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    expect(BUSINESS_MIGRATIONS.some((m) => m.version === 14)).toBe(true);
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
  });
});
