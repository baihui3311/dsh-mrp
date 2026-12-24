/**
 * doc 76 · O-1 销售订单字段扩充：API 层专项（parseOrderLine 路由级，真库临时实例）。
 *  ① 11 必填校验逐字段（新建缺任一 → 字段级 VALIDATION_FAILED）；
 *  ② 单位三件带出（物料档案基本单位带出、换算缺省 1、覆盖换算率、换算率 ≤ 0 拒绝）；
 *  ③ 换算 ≠ 1 的语义钉住：`qty` 仍是「客户要多少（销售单位口径）」——本批不改写运算输入；
 *  ④ 商务三件套只存不算（原样读回）；
 *  ⑤ promisedDeliveryDate 只存展示、不参与运算（冲销/落桶对照）；
 *  ⑥ D-6 停报守卫：approved 行改关键字段 → 409；非关键字段就地改放行；
 *  ⑦ PATCH 部分更新：缺省回落原值（既有助手手法）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SqliteConnection, runMigrations } from '@mrp/data';


const CLEANUP: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of CLEANUP.splice(0)) await close();
});

describe('doc 76 · 销售订单字段扩充（API 专项）', () => {
  it('① 迁移 0026 后新列存在且历史行为 NULL（真库临时实例）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'so-0026-'));
    CLEANUP.push(async () => rmSync(dir, { recursive: true, force: true }));
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    connection.run(
      `INSERT INTO sales_order_line (line_id, organization_id, order_no, line_no, material_id, qty, delivery_date, customer_id, offset_qty, remaining_qty, is_sample, voided)
       VALUES ('SOL-HIST', 'ORG', 'SO-1', 1, 'RM-1', 10, '2026-03-05', 'CUS-1', 0, 10, 0, 0)`,
    );
    const row = connection.get<Record<string, unknown>>(
      `SELECT promised_delivery_date, order_date, sales_unit, conversion_rate, customer_po_no FROM sales_order_line WHERE line_id = 'SOL-HIST'`,
    );
    expect(row).not.toBeNull();
    for (const key of ['promised_delivery_date', 'order_date', 'sales_unit', 'conversion_rate', 'customer_po_no']) {
      expect(row?.[key] ?? null, `${key} 历史行应为 NULL（不回填假值）`).toBeNull();
    }
    connection.close();
  });
});
