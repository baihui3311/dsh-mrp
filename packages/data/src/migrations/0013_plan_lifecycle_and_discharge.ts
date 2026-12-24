/**
 * 0013 —— M2 · 运算与事务闭环的落库补齐（docs/91；PRD 6.1 / 6.2 / 6.4 / 09）。
 *
 * 三件事，一件都不改 0001–0012：
 *
 * ## ① `plan_order` 补 5 个生命周期列（PRD 6.4 两条支线的留痕落点）
 *
 * M1 已把「作废」与「变更」收成领域纯函数（`domain/plan/planOrderStatus.ts` 的
 * `voidRecord()` / `createPlanOrderRevision()`），但**落不了库**：
 *  - `plan_order.status` 只有五值枚举（PRD 6.1 原词，不得改字），
 *    作废是「终态且**不可恢复**」（6.4），五值里没有它的位置；
 *  - 变更要「生成新版本，**保留旧版本**」（6.4），而旧版行没有任何「被取代」标记，
 *    查询侧无法区分「当前版」与「历史版」。
 *
 * 因此补列而**不改枚举**（改枚举 = 改 PRD 6.1 的五态原词，明令禁止）：
 *
 * | 列 | 用途 | PRD 依据 |
 * |---|---|---|
 * | `voided` | 作废标记（1 = 已作废，终态不可恢复） | 6.4「单据作废：仅建议与待审核可作废，不可恢复」 |
 * | `void_reason` | 作废原因（必填才落库） | 6.4「记录作废原因与操作人」 |
 * | `voided_by` | 作废操作人 | 6.4 同上 |
 * | `voided_at` | 作废时间 | 09「全量记录…与时间」 |
 * | `superseded_by` | 被哪一行的新版本取代（NULL = 当前版） | 6.4「计划订单变更：生成新版本，保留旧版本」 |
 *
 * 为什么用 `statements` 通道：补列是 `ALTER TABLE … ADD COLUMN`，
 * `tables` / `indexes` / `addForeignKeys` 三个结构化通道都只能「建新对象」（与 0008 同一理由）。
 * 幂等由执行器按版本号跳过保证；**不做「列已存在则跳过」的运行期判断** ——
 * 两版方言的 `ADD COLUMN` 都不支持 `IF NOT EXISTS`，手工补过的库会显式失败而不是静默漂移（同 0008 口径）。
 *
 * ### ①-b 唯一口径同步收紧：全量唯一 → 「当前版唯一」
 *
 * 0004 建了 `uq_plan_order_run_material`（`run_id + material_id` 全量唯一）。
 * 它与 6.4「变更生成新版本，**保留旧版本**」直接冲突：新旧两版同运算同物料，
 * 全量唯一索引会让新版行**插不进去**，于是「保留旧版本」永远落不了地。
 *
 * 处理办法不是取消约束，而是把约束口径对齐到 PRD：
 * **删掉全量唯一索引，改建过滤唯一索引 `uq_plan_order_run_material_current`
 * （`WHERE superseded_by IS NULL`）** —— 「同一运算同一物料只能有一个当前版」这条保证
 * 一字不少地保留下来（历史版不参与），与仓内既有先例同形
 * （`0007_init_portal.ts:406` 的 `uq_activation_record_key_current`
 * 「同一 key 至多一条当前有效」就是同形先例：`…_current` 后缀 + 过滤谓词）。
 *
 * 因此本迁移**不改 0004 的文件**（改文件 = 改校验和 = 已落库的库全部报错），
 * 只在 0013 里按方言渲染「删旧索引 + 补列 + 建新索引」三条语句。
 * 顺序有硬约束：过滤索引的谓词引用 `superseded_by`，**必须在补列之后**建，
 * 所以它不能走 `indexes` 结构化通道（执行器把 `indexes` 排在 `statements` 之前），只能一起写进 `statements`。
 *
 * ## ② `plan_discharge` —— 计划下达单（PRD 6.2 三条下推关系的落点）
 *
 * 6.2 的下推关系表写死了三条「一对多」：
 *
 * | 上游 | 下游 | 数量控制 |
 * |---|---|---|
 * | 计划订单（采购） | 请购建议 | 按供应商配额拆分，合计不超过建议量 |
 * | 计划订单（自制） | 生产计划 | 按批量规则拆分，合计不超过建议量 |
 * | 计划订单（委外） | 委外计划 | 同上 |
 *
 * 三条下游单据在 PRD 8.4 的 21 张表里**没有独立表定义**（已核 `tables.md`：
 * 「请购」「生产计划」「委外」零命中），故收成**一张** `plan_discharge`，
 * 用 `discharge_type` 枚举区分三种下游单据 —— 字段口径三者同构
 * （物料 / 数量 / 需求日 / 最晚下单日 / 拆分依据），拆成三张表只会复制同一份列定义。
 * **不臆造 PRD 没有的字段**：配额与交期承诺在 PRD 5.3.3 属供应商档案字段，
 * 本轮供应商表没有这两列，故 `split_basis` 只记录「按什么拆」的口径文本，不落配额数值。
 *
 * ## ③ `erp_outbound_record` —— ERP 出向回写记录（待回写队列）
 *
 * PRD 6.2 第五条：计划订单（已投放）→ ERP 计划订单，**一对一**，回写数量等于投放数量；
 * PRD 3.6 出向两行「计划订单、请购建议 → 计划确认或投放后触发；同上；**不创建采购订单**」；
 * PRD `shared/mod_integration.md` §{{M}}.1 输出「同步记录、接口日志、**回写结果**」。
 *
 * 本轮（M2 / B-6）只做到「**生成待回写记录**」：真实外呼属 M4 适配器（A-9 的映射 / 增量同步 / 对账 / 失败队列）。
 * 因此本表是**队列行**而不是回写结果行：`status` 只有 `pending` / `written-back` / `failed`，
 * `written_back_at` 与 `error_code` 留给 M4 填。**不得**在本轮假装「已回写 ERP」。
 *
 * 授权范围：**只追加本迁移文件**；不改 0001–0012 的文件，不改 `plan_order` 的既有列。
 * 对 0004 唯一索引的处理是「在 0013 里删旧建新」（见 ①-b），不是改写 0004。
 * `registry.ts` 追加一条清单项是让本迁移可达的唯一方式（所有消费方都读 `BUSINESS_MIGRATIONS`）。
 */
import { DISCHARGE_TYPES } from '@mrp/core';
import {
  NOW,
  QTY,
  T,
  column,
  numDefault,
  quoteIdent,
  quoteLiteral,
  textDefault,
  type TableDef,
} from '../dialect/types';
import type { Dialect, ForeignKeyDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 外键定义糖（与 `0002_init_supplement.ts:14` 同形：不级联，引用完整性由应用层兜底） */
const fk = (
  name: string,
  columns: readonly string[],
  referencesTable: string,
  referencesColumns: readonly string[],
): ForeignKeyDef => ({
  name,
  columns,
  referencesTable,
  referencesColumns,
  onDelete: 'no action',
  onUpdate: 'no action',
});

/**
 * PRD 6.2 三条下推关系的下游单据类型枚举 —— **唯一一份在领域层**
 * （`@mrp/core` 的 `domain/plan/discharge.ts`），本文件只取来渲染 DDL 枚举，
 * 不再抄一份字面量（抄两份就会漂移，而漂移的表现是「界面能选、库建不出来」）。
 */

/** docs/91：`plan_discharge` 逻辑表定义（登记进 `schema.ts` 业务表清单） */
export const planDischarge: TableDef = {
  name: 'plan_discharge',
  comment: 'PRD 6.2 计划下推单据（请购建议 / 生产计划 / 委外计划）；M2 · A-6，一对多拆分',
  primaryKey: ['discharge_id'],
  // 同一上游计划行的同一下推单据类型下，拆单序号唯一 → 重复投放不会重复拆单
  uniques: [{ name: 'uq_plan_discharge_split', columns: ['source_plan_id', 'discharge_type', 'split_no'] }],
  columns: [
    column('discharge_id', T.id(), false, { comment: '下达单标识' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('run_id', T.id(), false, { comment: '来源运算编号（追溯用）' }),
    column('source_plan_id', T.id(), false, { comment: '上游计划订单标识（PRD 6.2 上游单据）' }),
    column('discharge_type', T.enum([...DISCHARGE_TYPES]), false, { comment: '下游单据类型（PRD 6.2）' }),
    column('split_no', T.int(), false, { default: numDefault(1), comment: '拆单序号（一对多，从 1 起）' }),
    column('material_id', T.id(), false, { comment: '物料标识' }),
    column('qty', QTY, false, { nonNegative: true, comment: '下达数量（PRD 6.2：合计不超过建议量）' }),
    column('suggested_qty', QTY, false, { nonNegative: true, comment: '计划订单建议量（数量控制上限）' }),
    column('supplier_id', T.id(), true, { comment: '供应商（PRD 6.2 采购层按供应商配额拆分）' }),
    column('demand_date', T.date(), false, { comment: '需求日（取自计划订单）' }),
    column('latest_order_date', T.date(), false, { comment: '最晚下单日（取自计划订单）' }),
    column('split_basis', T.text(256), false, { comment: '拆分依据：供应商配额 / 批量规则（PRD 6.2 数量控制列）' }),
    column('status', T.enum(['pending', 'written-back']), false, {
      default: textDefault('pending'),
      comment: '下达单状态；请购建议属出向回写对象（PRD 3.6）',
    }),
    column('created_by', T.text(128), false, { comment: '投放操作人（PRD 6.4 留痕）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  // 外键走迁移的 `addForeignKeys` 通道（`TableDef.foreignKeys` 两版方言都不渲染，写在这里是死配置）
};

/** docs/91：`erp_outbound_record` 逻辑表定义 —— ERP 出向回写**队列**（真实外呼属 M4 适配器） */
export const erpOutboundRecord: TableDef = {
  name: 'erp_outbound_record',
  comment: 'PRD 6.2 / 3.6 ERP 出向回写记录（计划订单、请购建议）；M2 只落待回写队列，外呼属 M4',
  primaryKey: ['record_id'],
  // 6.2「计划订单（已投放）→ ERP 计划订单：一对一」—— 同一计划订单只允许一条待回写记录
  uniques: [{ name: 'uq_erp_outbound_source', columns: ['source_type', 'source_id'] }],
  columns: [
    column('record_id', T.id(), false, { comment: '回写记录标识' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('run_id', T.id(), false, { comment: '来源运算编号' }),
    // PRD 3.6 出向只有两类对象：计划订单、请购建议（**不含采购订单**，验收③硬口径）
    column('source_type', T.enum(['plan-order', 'purchase-requisition']), false, {
      comment: '回写对象类型（PRD 3.6 出向两行）',
    }),
    column('source_id', T.id(), false, { comment: '来源单据标识（计划订单标识 / 下达单标识）' }),
    column('material_id', T.id(), false, { comment: '物料标识' }),
    column('qty', QTY, false, { nonNegative: true, comment: '回写数量（PRD 6.2：等于投放数量）' }),
    column('erp_object', T.text(64), false, { comment: 'ERP 侧对象名（字段映射属 M4，本轮只登记口径）' }),
    column('status', T.enum(['pending', 'written-back', 'failed']), false, {
      default: textDefault('pending'),
      comment: '回写状态；M2 只产生 pending，后两态由 M4 适配器填写',
    }),
    column('error_code', T.text(64), true, { comment: '失败错误码（可重放；M4）' }),
    column('written_back_at', T.datetime(), true, { comment: '实际回写时间（M4）' }),
    column('created_by', T.text(128), false, { comment: '投放操作人（PRD 6.4 留痕）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  // 外键同 `plan_discharge`：走 `addForeignKeys` 通道
};

/**
 * `plan_order` 补入的 5 个生命周期列：逻辑定义 + 两版物理类型。
 *
 * `defaultLiteral` 兼作**可空性开关**：写 `'NULL'` 的列建成可空列（不带 NOT NULL / DEFAULT），
 * 写具体值的列建成 `NOT NULL DEFAULT <值>`。
 * 这不是风格选择而是硬约束 —— SQLite 对「NOT NULL 且 DEFAULT NULL」的 ADD COLUMN
 * 直接报 `Cannot add a NOT NULL column with default value NULL`，
 * SQL Server 同样拒绝 `NOT NULL DEFAULT NULL`（实测口径见 docs/91）。
 *
 * 既有行不受影响：补列后旧行 `voided` 自动取 0，其余四列取 NULL（= 未作废 / 当前版）。
 */
export const PLAN_ORDER_LIFECYCLE_COLUMNS: readonly {
  readonly name: string;
  readonly sqliteType: string;
  readonly mssqlType: string;
  /** 默认值字面量（两版通用）；`'NULL'` = 建成可空列 */
  readonly defaultLiteral: string;
  readonly comment: string;
}[] = [
  {
    name: 'voided',
    sqliteType: 'INTEGER',
    mssqlType: 'bit',
    defaultLiteral: '0',
    comment: '作废标记（PRD 6.4：仅建议与待审核可作废，不可恢复）',
  },
  {
    name: 'void_reason',
    sqliteType: 'TEXT',
    mssqlType: 'nvarchar(512)',
    defaultLiteral: 'NULL',
    comment: '作废原因（PRD 6.4：记录作废原因与操作人）',
  },
  {
    name: 'voided_by',
    sqliteType: 'TEXT',
    mssqlType: 'nvarchar(128)',
    defaultLiteral: 'NULL',
    comment: '作废操作人（PRD 6.4）',
  },
  {
    name: 'voided_at',
    sqliteType: 'TEXT',
    mssqlType: 'datetime2',
    defaultLiteral: 'NULL',
    comment: '作废时间（PRD 09：全量记录…与时间）',
  },
  {
    name: 'superseded_by',
    sqliteType: 'TEXT',
    mssqlType: 'nvarchar(64)',
    defaultLiteral: 'NULL',
    comment: '被取代标记：指向新版本计划行标识；NULL = 当前版（PRD 6.4：生成新版本，保留旧版本）',
  },
];

/** 0004 建的 `run_id + material_id` **全量**唯一索引（本迁移删除，理由见文件头 ①-b） */
export const PLAN_ORDER_LEGACY_UNIQUE_INDEX = 'uq_plan_order_run_material';

/**
 * 替代它的**过滤**唯一索引：同一运算同一物料只允许一个「当前版」（`superseded_by IS NULL`）。
 * 命名与 `0007` 的 `uq_activation_record_key_current` 同形。
 */
export const PLAN_ORDER_CURRENT_UNIQUE_INDEX = 'uq_plan_order_run_material_current';

/** 单列补列语句（两版方言；可空列不写 NOT NULL / DEFAULT，见 `PLAN_ORDER_LIFECYCLE_COLUMNS` 说明） */
function lifecycleColumnStatement(dialect: Dialect, c: (typeof PLAN_ORDER_LIFECYCLE_COLUMNS)[number]): string {
  const isMssql = dialect.name === 'mssql';
  const type = isMssql ? c.mssqlType : c.sqliteType;
  if (c.defaultLiteral === 'NULL') {
    return isMssql
      ? `ALTER TABLE plan_order ADD ${c.name} ${type} NULL`
      : `ALTER TABLE plan_order ADD COLUMN ${c.name} ${type}`;
  }
  return isMssql
    ? `ALTER TABLE plan_order ADD ${c.name} ${type} NOT NULL DEFAULT ${c.defaultLiteral}`
    : `ALTER TABLE plan_order ADD COLUMN ${c.name} ${type} NOT NULL DEFAULT ${c.defaultLiteral}`;
}

/**
 * 按方言渲染 `plan_order` 的生命周期语句（与 0008 同口径：两版都拿得到正确 DDL）。
 *
 * 顺序是硬约束：**删旧唯一索引 → 补 5 列 → 建过滤唯一索引**。
 * 过滤索引的谓词引用 `superseded_by`，必须等列补上才能建。
 */
export function planOrderLifecycleStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const legacy = PLAN_ORDER_LEGACY_UNIQUE_INDEX;
  const current = PLAN_ORDER_CURRENT_UNIQUE_INDEX;
  const dropLegacy = isMssql
    ? `IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = ${quoteLiteral(legacy)} AND object_id = OBJECT_ID(N'plan_order')) DROP INDEX ${quoteIdent(legacy)} ON ${quoteIdent('plan_order')};`
    : `DROP INDEX IF EXISTS ${quoteIdent(legacy)};`;
  const createCurrent = isMssql
    ? `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = ${quoteLiteral(current)} AND object_id = OBJECT_ID(N'plan_order'))
CREATE UNIQUE INDEX ${quoteIdent(current)} ON ${quoteIdent('plan_order')} (${['run_id', 'material_id'].map(quoteIdent).join(', ')}) WHERE ${quoteIdent('superseded_by')} IS NULL;`
    : `CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdent(current)} ON ${quoteIdent('plan_order')} (${['run_id', 'material_id']
        .map(quoteIdent)
        .join(', ')}) WHERE ${quoteIdent('superseded_by')} IS NULL;`;
  return [dropLegacy, ...PLAN_ORDER_LIFECYCLE_COLUMNS.map((c) => lifecycleColumnStatement(dialect, c)), createCurrent];
}

export const migration0013: MigrationDefinition = {
  version: 13,
  name: 'plan_lifecycle_and_discharge',
  target: 'business',
  // 建表走声明式 `tables`（runner 按方言渲染）；**不得再写 statements 的 CREATE TABLE**（docs/78 实测）
  tables: [planDischarge, erpOutboundRecord],
  // 新表指向既有表的外键：与 0002 同通道（`tables` 里声明的 foreignKeys 两版都不渲染，见 dialect）
  addForeignKeys: [
    { table: 'plan_discharge', fk: fk('fk_plan_discharge_run', ['run_id'], 'run_task', ['run_id']) },
    {
      table: 'plan_discharge',
      fk: fk('fk_plan_discharge_plan', ['source_plan_id'], 'plan_order', ['plan_id']),
    },
    { table: 'erp_outbound_record', fk: fk('fk_erp_outbound_run', ['run_id'], 'run_task', ['run_id']) },
  ],
  // 补列 + 唯一口径调整走裸语句通道（ALTER / DROP INDEX 表达不了在结构化通道里；
  // 且过滤索引的谓词引用新列，必须排在补列之后，见文件头 ①-b）
  statements: (dialect) => planOrderLifecycleStatements(dialect),
};