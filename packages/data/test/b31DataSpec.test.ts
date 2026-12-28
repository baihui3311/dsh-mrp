/**
 * 批31 · 数据规范与覆盖限制（总单 §数据规范四条中的三条可验证项 + 现状盘点钉子）。
 *
 *  1. **小数精度**：0.1 累加十次的浮点误差处理——取整点在**应用层 q4**（落库 REAL，
 *     读取/汇总后归一到 4 位小数；DB 层不做定点）。非负数量有 DB CHECK 兜底。
 *  2. **非法状态**：枚举列**无 DB CHECK**（现状盘点——`columnClause` 只给 bool/decimal 生成
 *     CHECK），合法性由应用层类型联合（TS 编译期）+ 写入点白名单（字面量映射闭合）保证；
 *     本文件用源码机检钉住这条现状，防止有人误以为 DB 层有闸。
 *  3. **附属表组织范围**：`bom_line` 等附属表无组织列，读写一律经父级（bom_version）解析组织；
 *     样例清理（`purgeSampleData`）必须覆盖附属表——清理后无样例残留。
 *  4. **单替代字段**（0001:93-106）：多候选优先级（有效期/顺序/换算比例）属企业版设计议题，
 *     本批只挂账不实现（见报告 123）。
 */
import { mkdtempSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { q4 } from '@mrp/core';
import {
  BUSINESS_MIGRATIONS,
  purgeSampleData,
  runMigrations,
  seedSampleData,
  SqliteConnection,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批31 · 数据规范', () => {
  it('① 0.1 累加十次：裸 REAL 求和有浮点误差 ⇒ 应用层 q4 归一是取整点（0.1×10 → 1）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b31-'));
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    // 组织/物料/客户/订单头：SQLite 外键关闭，直接最小插行（只验数值口径）
    connection.run(
      `INSERT INTO organization (organization_id, org_code, org_name, timezone, default_calendar_id, status)
       VALUES ('ORG-B31','B31','组织','Asia/Shanghai','CAL-B31','enabled')`,
    );
    connection.run(
      `INSERT INTO work_calendar (calendar_id, organization_id, calendar_code, calendar_name, is_sample)
       VALUES ('CAL-B31','ORG-B31','CAL-B31','日历',0)`,
    );
    connection.run(
      `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, is_sample)
       VALUES ('MAT-B31','ORG-B31','MAT-B31','物料','purchased','purchase','PC',0)`,
    );
    connection.run(
      `INSERT INTO customer (customer_id, organization_id, customer_code, customer_name, is_sample)
       VALUES ('CUS-B31','ORG-B31','CUS-B31','客户',0)`,
    );
    for (let lineNo = 1; lineNo <= 10; lineNo += 1) {
      connection.run(
        `INSERT INTO sales_order_line (line_id, organization_id, order_no, line_no, material_id, qty, offset_qty, remaining_qty, delivery_date, customer_id, is_sample)
         VALUES (?, 'ORG-B31', 'SO-B31', ?, 'MAT-B31', 0.1, 0, 0.1, '2026-12-31', 'CUS-B31', 0)`,
        [`SOL-B31-${String(lineNo).padStart(3, '0')}`, lineNo],
      );
    }
    const raw = connection.get<{ s: number }>(`SELECT SUM(qty) AS s FROM sales_order_line WHERE order_no = 'SO-B31'`)!.s;
    // 裸 REAL 求和允许 1 或 0.9999999999999999（平台浮点序）；口径取整点在应用层 q4
    expect([1, 0.9999999999999999, 1.0000000000000002]).toContain(raw);
    expect(q4(raw)).toBe(1);
    connection.close();
  });

  it('② 现状盘点：枚举列无 DB CHECK（合法性由应用层类型联合 + 写入点白名单保证）', () => {
    const dialect = read('packages/data/src/dialect/sqlite.ts');
    expect(dialect).toContain("column.type.kind === 'bool'");
    expect(dialect).toContain("column.type.kind === 'decimal' && column.nonNegative !== false");
    // 枚举列确实没有生成 CHECK（现状登记，防止误以为 DB 层有闸）
    expect(dialect).not.toContain("column.type.kind === 'enum'");
    // 应用层闸在：状态流转的动作映射是闭合字面量（不收自由字符串）
    const lifecycle = read('packages/core/src/application/usecases/planLifecycle.ts');
    expect(lifecycle).toContain("input.action === 'approve'");
    const writes = read('packages/server/src/routes/index.ts');
    expect(writes).toContain("const toStatus: Record<string, 'confirmed' | 'closed' | 'cancelled'>");
  });

  it('③ 附属表组织范围：bom_line 无组织列（经父级解析）+ 样例清理覆盖附属表', async () => {
    // 3a. 现状机检：bom_line 无 organization_id 列（组织由 bom_version 父级解析，PRD 2.3 附属口径）
    const mig = read('packages/data/src/migrations/0001_init_core.ts');
    const bomLineBlock = mig.slice(mig.indexOf("name: 'bom_line'"), mig.indexOf("name: 'forecast_batch'"));
    expect(bomLineBlock).not.toContain('organization_id');

    // 3b. 样例清理覆盖附属表：清理后样例行（含 bom_line / plan_order / plan_source 附属产物）清零
    const dir = mkdtempSync(join(tmpdir(), 'b31-purge-'));
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    seedSampleData(connection);
    purgeSampleData(connection, 'ORG-HZ'); // 样例数据的组织（dataset SAMPLE_ORG_ID）
    // 清理覆盖面：带 is_sample 标记的表（主数据 + 附属表）必须全归零；
    // plan_order / purchase_requisition 等运行时行无该标记，其清理口径见 purge.ts 的 SAMPLE_SCOPE
    for (const table of [
      'material', 'customer', 'bom_version', 'bom_line', 'forecast_batch', 'forecast_line',
      'sales_order_line', 'supply_batch', 'work_calendar', 'calendar_exception',
    ]) {
      const row = connection.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE is_sample = 1`);
      expect(row?.c ?? 0, `${table} 仍有样例残留`).toBe(0);
    }
    // 附属表组织范围：bom_line 清理后无孤儿（父版本已清，子行必须同清）
    expect(connection.get<{ c: number }>(`SELECT COUNT(*) AS c FROM bom_line`)?.c).toBe(0);
    connection.close();
  });
});
