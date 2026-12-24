/**
 * 0025 —— `plan_allocation_source`：**逐单占用登记**（doc 53 · O7b / 用户第九轮裁决①）。
 *
 * ## 为什么要这张表（报告 50 §1 的实读结论 + 报告 52 §7 的移交）
 *
 * 改造前系统**只在物料级**记录已分配量：`plan_order.allocated` 的唯一上游是
 * `inventory_snapshot_line.allocated`（两列见 `0001_init_core.ts:214 / :316`），
 * 从录入到运算**没有任何一处按单据粒度记录占用**。因此 A-8 视图当时只能给
 * 「按规则摊分」的结果并把余额留在「未记录」里，并如实说明「要拿真实明细必须建分配明细表
 * **+ 录入侧写入路径**」（doc 50 §7①）。用户第九轮裁决① 批准建表，
 * 并指定**录入时点 = 冲销 / 分配生效**。
 *
 * ## 这张表登记什么（口径边界，写在这里以免被误读成上游事实）
 *
 * `occupation_kind` 当前只有一个值 `'inventory-allocation'`：**本轮运算把这颗物料
 * 物料级的已分配量登记到了哪张需求单据上**。登记的份额由运算的分配规则决定
 * （`rule_id` 记规则号、`basis` 记可复算依据串，两者随行入库，界面原样念）——
 * 它是**运算时落盘的登记结果**，可核对、可重放、不可改写，
 * 但**不等于**「上游系统逐单登记的占用事实」；那句话由视图与界面继续负责说清。
 * 之所以不另建「冲销占用」列：冲销生效的逐单事实**已经在 `offset_detail`**
 * （订单行 ↔ 预测行 ↔ 数量 ↔ 序号），再抄一份进本表就是第二份事实（本仓纪律禁止）。
 * 本表登记的单据集合与数量上限正是**冲销之后**的剩余需求（`offsetResult` 已回写），
 * 所以「冲销 / 分配生效」这两个时点在本表上收敛成一个自然落点：**阶段四算完净需求、
 * 计划行与来源行同事务落库的那一刻**。
 *
 * ## 列的取舍（最小充分集，逐项给依据）
 *
 * | 列 | 为什么必须有 |
 * |---|---|
 * | `allocation_id` | 主键；**编号由 run_id + 顺序号确定性生成**（同 `offset_detail.detail_id` 的做法），重放同输入 ⇒ 同编号 ⇒ 可逐值复现 |
 * | `organization_id` | PRD 2.3 组织一等字段；跨组织隔离 |
 * | `material_id` | 占用落在哪颗料（视图按物料 + 计划行取数） |
 * | `run_id` | 按运算 scoped：历史登记的运算与新运算并存，视图才能判「这轮有没有登记」 |
 * | `snapshot_no` | 占用属于哪一份冻结输入（与可满足性 / 重放同一口径，否则复现不了） |
 * | `plan_id` | 挂到计划行：A-8 视图入口就是 `planId`（可空：无计划行的物料级登记仍可存在） |
 * | `occupation_kind` | 占用口径；当前只有 `inventory-allocation`，留这一列是为了「以后接冲销 / 人工登记时不必改判定」 |
 * | `doc_type` / `doc_no` / `doc_line_no` | 被哪张单占：销售订单（带行号）/ 预测批次（`doc_line_no` 用空串，不用 NULL —— 两版方言的唯一索引对 NULL 的处理不一致，用空串才能把唯一性钉住） |
 * | `occupied_qty` | 占用量（非负，`QTY` 精度与其余数量列同源） |
 * | `need_date` | 需求日：摊分顺序的判定依据，也是计划员核对的第一列 |
 * | `rule_id` / `basis` | **登记规则号与可复算依据串**：没有它们，这张表就只是又一份「看着合理的数」 |
 * | `occupied_at` / `created_at` | 占用时点与落库时点（PRD 09 留痕） |
 *
 * ## 只追加 + 唯一口径
 *
 * `appendOnly: true` → 进 `APPEND_ONLY_TABLE_NAMES`，UPDATE / DELETE 由数据层守卫拒
 * （与 `plan_source` / `offset_detail` 同形）。唯一索引
 * `uq_plan_allocation_source_run_doc`（`run_id + material_id + occupation_kind + doc_type + doc_no + doc_line_no`）
 * 把「同一轮同一颗料同一张单同一行只登记一次」钉死：重复运算换 run_id 不冲突，
 * 同轮重复写直接报错（宁可失败也不要两份数）。
 *
 * 外键走 `addForeignKeys` 通道（`TableDef.foreignKeys` 两版方言都不渲染，见 0013 注）：
 * 指向 `run_task` / `plan_order`，与既有表一致不级联。
 *
 * 授权范围：**只增本迁移与登记**，不改 0001–0024 任何文件（改旧迁移即动校验和）。
 */
import { ALLOCATION_OCCUPATION_KINDS } from '@mrp/core';
import { mssqlDialect } from '../dialect/mssql';
import { NOW, QTY, T, column, textDefault, type IndexDef, type TableDef } from '../dialect/types';
import type { Dialect, ForeignKeyDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 外键糖（与 0013 同形：不级联，引用完整性由应用层兜底） */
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

/** docs/105 · O7b：`plan_allocation_source` 逻辑表定义（登记进 `schema.ts` 业务表清单） */
export const planAllocationSource: TableDef = {
  name: 'plan_allocation_source',
  comment:
    'O7b 逐单占用登记（PRD 5.7.3 已分配拆来源）：运算在分配生效时把物料级已分配量登记到需求单据；只追加',
  appendOnly: true,
  primaryKey: ['allocation_id'],
  uniques: [
    {
      name: 'uq_plan_allocation_source_run_doc',
      columns: ['run_id', 'material_id', 'occupation_kind', 'doc_type', 'doc_no', 'doc_line_no'],
    },
  ],
  columns: [
    column('allocation_id', T.id(), false, { comment: '登记标识（run_id + 顺序号确定性生成，重放可复现）' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('material_id', T.id(), false, { comment: '被占用的物料' }),
    column('run_id', T.id(), false, { comment: '登记所属运算（按 run scoped，历史轮次并存）' }),
    column('snapshot_no', T.id(), false, { comment: '登记所依据的冻结快照号（与可满足性 / 重放同一口径）' }),
    column('plan_id', T.id(), true, { comment: '关联计划行标识；NULL = 只有物料级登记，无对应计划行' }),
    column('occupation_kind', T.enum([...ALLOCATION_OCCUPATION_KINDS]), false, {
      comment: '占用口径；当前只有 inventory-allocation（分配生效登记），冲销事实不重复登记（见 offset_detail）',
    }),
    column('doc_type', T.enum(['sales-order', 'forecast', 'unknown']), false, {
      comment: '被哪类单据占用（与销售订单号 / 预测批次号对应）',
    }),
    column('doc_no', T.text(64), false, { comment: '来源单据号（订单 order_no / 预测 batch_no）' }),
    column('doc_line_no', T.text(32), false, {
      default: textDefault(''),
      comment: '来源行号；预测等无行号场景存空串（不用 NULL：唯一索引在两版方言对 NULL 处理不一致）',
    }),
    column('occupied_qty', QTY, false, { nonNegative: true, comment: '登记到本单据的占用量' }),
    column('need_date', T.date(), true, { comment: '需求日（订单交付日 / 预测周桶起始日）——摊分顺序判定依据' }),
    column('rule_id', T.text(64), false, { comment: '登记规则号（与领域层 ALLOCATION_RULE_ID 同源）' }),
    column('basis', T.text(512), false, { comment: '可复算依据串（界面原样念，不再拼第二份）' }),
    column('occupied_at', T.datetime(), false, { comment: '占用生效时点（PRD 09 留痕）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
};

/**
 * 0025 附带的 `plan_source(source_doc_no)` 索引：0025 之后运算会把来源单号写实（doc 53 §3），
 * A-8 视图按单号回连需求行、反查按单号过滤都要用它，没索引就是每轮全表扫。
 * 走结构化 `indexes` 通道（两版方言各自渲染，含 `IF NOT EXISTS` 语义差异由 dialect 负责）。
 */
export const PLAN_SOURCE_DOC_NO_INDEX: IndexDef = {
  name: 'ix_plan_source_doc_no',
  table: 'plan_source',
  columns: ['source_doc_no'],
};

export function planAllocationSourceStatements(dialect: Dialect): readonly string[] {
  return [dialect.createIndex(PLAN_SOURCE_DOC_NO_INDEX)];
}

export const migration0025: MigrationDefinition = {
  version: 25,
  name: 'plan_allocation_source',
  target: 'business',
  // 建表走声明式 `tables`（runner 按方言渲染，含 `uniques` 的唯一索引，见 dialect/sqlite.ts:133）
  tables: [planAllocationSource],
  indexes: [PLAN_SOURCE_DOC_NO_INDEX],
  // 指向既有表的外键：与 0013 同通道（`TableDef.foreignKeys` 两版都不渲染）
  addForeignKeys: [
    { table: 'plan_allocation_source', fk: fk('fk_plan_allocation_source_run', ['run_id'], 'run_task', ['run_id']) },
    {
      table: 'plan_allocation_source',
      fk: fk('fk_plan_allocation_source_plan', ['plan_id'], 'plan_order', ['plan_id']),
    },
  ],
};

/** 供单测与企业版部署脚本引用：mssql 侧应执行的裸语句 */
export const PLAN_ALLOCATION_SOURCE_MSSQL_STATEMENTS: readonly string[] =
  planAllocationSourceStatements(mssqlDialect);
