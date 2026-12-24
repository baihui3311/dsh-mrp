/**
 * 0014 —— DELETE → 停用 / 软删收敛的落库补齐（docs/92 · 第 4 项；用户裁决见 `18` 号 §6④）。
 *
 * ## 为什么要这一支迁移
 *
 * M2 · A-15 落的 11 条写端点删除通道**全是物理 DELETE**（`DELETE FROM <表> WHERE <主键> AND <组织>`）。
 * 用户已裁决收敛为**停用 / 软删**语义，对齐已批决策 11 的「单条增 / 改 / 停用」首版形态。理由两条：
 *
 * 1. **快照引用不被抹掉**：M2 验收留的缺口「删除不拦截快照引用」在物理删除下永远存在
 *    （行没了，快照行还指着它）。改成软删后行还在库里，缺口**自然消解** —— 不需要再建拦截。
 * 2. **追溯与重放**：`supply_batch`（PRD 5.7.4 批次追溯）、`forecast_line` / `sales_order_line`
 *    （冲销明细 `offset_detail` 按 `line_id` 回指）都靠行还在。物理删除会让「这批需求曾经参与过冲销」
 *    的痕迹断掉，重放对不上。
 *
 * ## 为什么只有 9 张表要补列（另 2 张不补）
 *
 * 判据一句话：**表里有没有一个「语义就是这条记录不再使用」的状态字段**。有就直接落那个值，
 * 没有才补 `voided` 列 —— 能复用既有语义的不另造一套标记。
 *
 * | 表 | 落法 | 依据 |
 * |---|---|---|
 * | `material` | **不补列**：`status` → `'disabled'` | PRD 4.1「停用物料不参与运算」；`isPlannable()`（`domain/masterdata/material.ts`）已是运算筛选口径 |
 * | `supplier` | **不补列**：`status` → `'suspended'` | 供应商三态里 `suspended` = 暂停合作。**不用** `'blacklisted'`：那是风控拉黑，语义更重且按 PRD 属另一条决策 |
 * | `bom_version` / `bom_line` / `customer` / `work_calendar` / `calendar_exception` / `forecast_batch` / `forecast_line` / `sales_order_line` / `supply_batch` | **补 `voided`** | 这 9 张表没有任何状态列可复用 |
 *
 * ⚠️ `sales_order_line` 明明有 `order_status`，为什么还补列？因为那是**订单履行生命周期**
 * （`draft` / `approved` / `closed`，PRD 8.4.7），由业务人员按订单事实维护；
 * 让「机器停用」去改它，会造成两种来源混在同一个字段里、再也分不清是订单关闭还是记录停用。
 * 这跟 `material.status`（就是停用开关）不是一回事 —— 判据看的是**字段语义**，不是**有没有字段**。
 *
 * ## 为什么走 `statements` 通道（与 0008 / 0012 / 0013 同口径）
 *
 * 补列是 `ALTER TABLE … ADD COLUMN`，`tables` / `indexes` / `addForeignKeys` 三个结构化通道
 * 都只能「建新对象」；补列不进这个通道，**企业版（mssql）就一条 DDL 都拿不到**。
 *
 * 幂等由执行器按版本号跳过保证；**不做「列已存在则跳过」的运行期判断** ——
 * 两版方言的 `ADD COLUMN` 都不支持 `IF NOT EXISTS`，手工补过的库会显式失败而不是静默漂移（同 0008 / 0013 口径）。
 *
 * ## 只增不改（硬约束）
 *
 * 本迁移**不动 0001–0013 的任何文件**（改文件 = 改校验和 = 已落库的库全部报错），
 * 也**不删既有列、不改既有列类型**：`voided` 是纯追加列，`NOT NULL DEFAULT 0`
 * 保证种子行与现场存量行一律「未停用」，载入行为与迁移前分毫不差。
 */
import { quoteIdent } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/**
 * 要补 `voided` 列的 9 张表（顺序 = 语句顺序，与 `BUSINESS_MIGRATIONS` 的建表顺序一致，便于对账）。
 * `comment` 只用于本文件与 docs/92 的对账，不参与渲染（DDL 注释两版方言写法不同，不值这份复杂度）。
 */
export const VOID_COLUMN_TABLES: readonly { readonly table: string; readonly comment: string }[] = [
  { table: 'bom_version', comment: 'BOM 版本停用（连带停用其下的行）' },
  { table: 'bom_line', comment: 'BOM 行停用' },
  { table: 'customer', comment: '客户档案停用' },
  { table: 'work_calendar', comment: '工作日历停用（连带停用其下的例外日）' },
  { table: 'calendar_exception', comment: '日历例外日停用' },
  { table: 'forecast_batch', comment: '预测批次停用（不连带停用行：冲销痕迹要留）' },
  { table: 'forecast_line', comment: '预测行停用' },
  { table: 'sales_order_line', comment: '销售订单行停用' },
  { table: 'supply_batch', comment: '供应批次停用（批次追溯与重放要行还在）' },
];

/** 停用标记列名（与 `plan_order.voided`（0013）同名同义：1 = 已停用，读通道不再返回） */
export const VOID_COLUMN = 'voided';

/**
 * 按方言渲染 9 条补列语句。
 *
 * - SQLite：`INTEGER NOT NULL DEFAULT 0`（布尔按 0/1 存，与仓内 `is_sample` 同形）；
 * - mssql：`bit NOT NULL DEFAULT 0`（与 0013 的 `voided` 同形）。
 */
export function voidColumnStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return VOID_COLUMN_TABLES.map((c) =>
    isMssql
      ? `ALTER TABLE ${quoteIdent(c.table)} ADD ${quoteIdent(VOID_COLUMN)} bit NOT NULL DEFAULT 0`
      : `ALTER TABLE ${quoteIdent(c.table)} ADD COLUMN ${quoteIdent(VOID_COLUMN)} INTEGER NOT NULL DEFAULT 0`,
  );
}

export const migration0014: MigrationDefinition = {
  version: 14,
  name: 'void_columns_for_soft_disable',
  target: 'business',
  statements: (dialect) => voidColumnStatements(dialect),
};