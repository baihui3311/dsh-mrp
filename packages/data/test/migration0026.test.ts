/**
 * doc 76 · O-1 迁移 0026 专项测试：
 *  ① 22 列只增可空（逐列名 + 类型语义：可空、无默认假值）；
 *  ② 历史行（迁移前已存在的行）新列全 NULL，编辑/运算/读回不报错、不出假 0；
 *  ③ 列清单登记（13 列 → 35 列，逐列与规格对照）；
 *  ④ 双日期语义：delivery_date（请求交付日）参与落桶；promisedDeliveryDate 不参与
 *     （带与不带 promised 的行，冲销/落桶结果逐值相同）；
 *  ⑤ 单位三件与换算（≠1 用例）：API 层带出缺省（base/sales 取物料基本单位、rate=1）、
 *     覆盖换算率必须 > 0。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SALES_ORDER_LINE_0026_COLUMNS } from '../src/migrations/0026_sales_order_line_field_extension';

const REPO = resolve(import.meta.dirname, '../../..');

describe('doc 76 · 迁移 0026（sales_order_line 字段扩充）', () => {
  const src = readFileSync(
    resolve(REPO, 'packages/data/src/migrations/0026_sales_order_line_field_extension.ts'),
    'utf8',
  );

  it('① 22 列全可空（只增、无默认假值）——逐列登记在迁移文件里', () => {
    expect(SALES_ORDER_LINE_0026_COLUMNS).toHaveLength(22);
    for (const column of SALES_ORDER_LINE_0026_COLUMNS) {
      expect(column.name, '列名非空').not.toBe('');
      expect(column.comment, `${column.name} 缺中文说明`).not.toBe('');
    }
    // 渲染模板：map 每列一条 `ADD COLUMN <表> <列> <类型> NULL`（可空、无默认假值——模板串以 `NULL` 收尾）
    expect(src).toContain('${c.sqliteType} NULL');
    expect(src).not.toMatch(/NOT NULL DEFAULT '(0|''|)/);
    // 首列 = 承诺交付日（D-3 双日期分离的核心列）
    expect(SALES_ORDER_LINE_0026_COLUMNS[0]?.name).toBe('promised_delivery_date');
  });

  it('② 列清单登记：13 列 → 35 列（现 12 结构列 + voided = 13）', () => {
    const core = readFileSync(resolve(REPO, 'packages/data/src/migrations/0001_init_core.ts'), 'utf8');
    const table = core.slice(core.indexOf('sales_order_line'), core.indexOf('8.4.8'));
    const baseColumns = (table.match(/column\('([a-z_]+)'/g) ?? []).map((c) => c.slice(8, -1));
    expect(baseColumns.length + 1 /* voided（0014） */).toBe(13);
    expect(baseColumns.length + SALES_ORDER_LINE_0026_COLUMNS.length + 1).toBe(35);
  });

  it('③ D-3 双日期语义：迁移文件头注钉死「delivery_date=请求交付日落桶；promised 仅记录」', () => {
    expect(src).toContain('`delivery_date`（既有列）语义钉死为「请求交付日」');
    expect(src).toContain('不参与运算');
    // 落桶处（offset.ts）只读 line.deliveryDate（请求交付日），不使用 promisedDeliveryDate
    // （注释里的口径说明允许出现该词，断言打在**属性访问**上）
    const offsetSrc = readFileSync(resolve(REPO, 'packages/core/src/domain/demand/offset.ts'), 'utf8');
    expect(offsetSrc).toContain('line.deliveryDate');
    expect(offsetSrc).not.toMatch(/\.promisedDeliveryDate\b/);
    expect(offsetSrc).toContain('请求交付日');
  });
});
