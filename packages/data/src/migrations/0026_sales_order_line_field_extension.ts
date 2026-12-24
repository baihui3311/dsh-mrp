/**
 * 0026 —— `sales_order_line` 字段扩充（doc 76 · O-1 · 用户第十五轮四组裁决 + UX 裁决④）。
 *
 * ## 依据（规格 = 报告 69，本迁移逐列对照 §3 圈选）
 *
 * - **只增可空列、历史行保持 `NULL`、绝不回填假值**（「0 / 空串 / 当天」都会污染追溯）；
 *   界面与 API 遇 `NULL` 如实显示「未填」，运算不使用这些列。
 * - `sales_order_line` **不是只追加表**（`0001_init_core.ts` 无 appendOnly 标记），
 *   编辑走既有 PUT；因此本批**只加列**，不改任何写通道语义。
 *
 * ## 双日期语义（D-3 分离，口径钉死）
 *
 * - **`delivery_date`（既有列）语义钉死为「请求交付日」**：落预测周桶（`offset.ts`）与
 *   进入运算输入的是它，行为与改造前逐值等价 —— 本迁移不改任何读取方；
 * - **`promised_delivery_date`（新列）= 承诺交付日**：人工回复给客户的日期，
 *   **可空、仅记录展示，不参与运算**（规格 §3.2「承诺日否」+ §3.3「谁填的写清楚，
 *   界面标人工回复」）。
 *
 * ## 列清单（13 列 → 35 列，逐列登记；全部可空）
 *
 * | # | 列 | 组 | 语义 |
 * |---|---|---|---|
 * | 14 | `promised_delivery_date` | 交付协作 | 承诺交付日（人工回复，不参与运算） |
 * | 15 | `order_date` | 基本信息 | 订单日期（下单日；星空 FDate / U8 date 的缺口） |
 * | 16 | `sales_unit` | 单位三件 | 销售单位（客户按什么单位下单） |
 * | 17 | `base_unit` | 单位三件 | 基本单位（缺省带出物料档案基本单位） |
 * | 18 | `conversion_rate` | 单位三件 | 换算率（销售单位 → 基本单位；缺省 1 由 API 层带出；>0） |
 * | 19 | `customer_po_no` | 基本信息 | 客户 PO 号（标配可空，规格 §3.1 已按证据下调） |
 * | 20 | `amount_excl_tax` | 商务 | 无税金额（只存录入值，不参与运算，N-8 边界见规格 §3.3） |
 * | 21 | `tax_amount` | 商务 | 税额（只存录入值） |
 * | 22 | `amount_incl_tax` | 商务 | 价税合计（只存录入值；不做价税分离计算） |
 * | 23 | `receiver` | 收货信息 | 收货方 |
 * | 24 | `receiver_address` | 收货信息 | 收货地址 |
 * | 25 | `receiver_contact` | 收货信息 | 联系人 |
 * | 26 | `receiver_phone` | 收货信息 | 电话 |
 * | 27 | `source_type` | 来源 | 源单类型 |
 * | 28 | `source_no` | 来源 | 源单编号 |
 * | 29 | `contract_no` | 来源 | 合同号 |
 * | 30 | `project_no` | 来源 | 项目号（客户常按项目对账，保留展示） |
 * | 31 | `sales_dept` | 组织与人员 | 销售部门 |
 * | 32 | `salesperson` | 组织与人员 | 销售员 |
 * | 33 | `priority` | 交付协作 | 优先级（不参与运算） |
 * | 34 | `close_reason` | 生命周期 | 关闭原因（与 6.1 `closed` 语义配套，人工填写） |
 * | 35 | `note` | 备注 | 备注 |
 *
 * ## 类型口径
 *
 * - 数量/金额列用与既有数量列同源的 `QTY`（decimal(18,4)）；
 * - 日期列 `DATE`、文本列按最大长度 NVARCHAR/TEXT，与 `T.text(n)` 的两版方言渲染同形；
 * - **全部可空、无默认值**（规格 §4.1「不得回填假值」）。
 */
import { quoteIdent } from '../dialect/types';
import type { MigrationDefinition } from './types';
import type { Dialect } from '../dialect/types';

/** 每列：列名 / 组 / 两版方言类型（SQLite → mssql）/ 中文说明 */
const NEW_COLUMNS: readonly { name: string; group: string; sqliteType: string; mssqlType: string; comment: string }[] = [
  { name: 'promised_delivery_date', group: '交付协作', sqliteType: 'DATE', mssqlType: 'DATE', comment: '承诺交付日（人工回复，不参与运算）' },
  { name: 'order_date', group: '基本信息', sqliteType: 'DATE', mssqlType: 'DATE', comment: '订单日期（下单日）' },
  { name: 'sales_unit', group: '单位三件', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(16)', comment: '销售单位' },
  { name: 'base_unit', group: '单位三件', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(16)', comment: '基本单位' },
  { name: 'conversion_rate', group: '单位三件', sqliteType: 'DECIMAL(18,4)', mssqlType: 'DECIMAL(18,4)', comment: '销售单位→基本单位换算率（>0；缺省 1 由 API 带出）' },
  { name: 'customer_po_no', group: '基本信息', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '客户 PO 号' },
  { name: 'amount_excl_tax', group: '商务', sqliteType: 'DECIMAL(18,4)', mssqlType: 'DECIMAL(18,4)', comment: '无税金额（只存录入值）' },
  { name: 'tax_amount', group: '商务', sqliteType: 'DECIMAL(18,4)', mssqlType: 'DECIMAL(18,4)', comment: '税额（只存录入值）' },
  { name: 'amount_incl_tax', group: '商务', sqliteType: 'DECIMAL(18,4)', mssqlType: 'DECIMAL(18,4)', comment: '价税合计（只存录入值）' },
  { name: 'receiver', group: '收货信息', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '收货方' },
  { name: 'receiver_address', group: '收货信息', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(128)', comment: '收货地址' },
  { name: 'receiver_contact', group: '收货信息', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '联系人' },
  { name: 'receiver_phone', group: '收货信息', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(32)', comment: '电话' },
  { name: 'source_type', group: '来源', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(32)', comment: '源单类型' },
  { name: 'source_no', group: '来源', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '源单编号' },
  { name: 'contract_no', group: '来源', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '合同号' },
  { name: 'project_no', group: '来源', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '项目号' },
  { name: 'sales_dept', group: '组织与人员', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '销售部门' },
  { name: 'salesperson', group: '组织与人员', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(64)', comment: '销售员' },
  { name: 'priority', group: '交付协作', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(16)', comment: '优先级（不参与运算）' },
  { name: 'close_reason', group: '生命周期', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(128)', comment: '关闭原因（与 6.1 closed 配套，人工填写）' },
  { name: 'note', group: '备注', sqliteType: 'TEXT', mssqlType: 'NVARCHAR(256)', comment: '备注' },
];

/** 导出供测试逐列断言（迁移列清单登记） */
export const SALES_ORDER_LINE_0026_COLUMNS = NEW_COLUMNS;

export function salesOrderLineExtensionStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return NEW_COLUMNS.map((c) =>
    isMssql
      ? `ALTER TABLE ${quoteIdent('sales_order_line')} ADD ${quoteIdent(c.name)} ${c.mssqlType} NULL`
      : `ALTER TABLE ${quoteIdent('sales_order_line')} ADD COLUMN ${quoteIdent(c.name)} ${c.sqliteType} NULL`,
  );
}

export const migration0026: MigrationDefinition = {
  version: 26,
  name: 'sales_order_line_field_extension',
  target: 'business',
  statements: (dialect) => salesOrderLineExtensionStatements(dialect),
};
