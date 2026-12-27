/**
 * 0027 —— 投放生成链单据化（doc 88 规格 · 团长定案简化版 · doc 90）。
 *
 * ## 用户三裁决（边界锚，规格 88 的简化对照）
 * ① 乙案新两张薄表（`purchase_requisition` / `production_order`，各持 `discharge_id` 一对一挂下推行）；
 * ② 采购申请确认 = 标记「已下单」纯状态流转 —— **规格 88 §3 的在途台账联动整体作废**
 *    （在途台账退出个人版：运算不读、菜单撤入口，数据与屏保留）⇒ 本迁移**不建**
 *    `in_transit_ledger.auto_source` 列与 `(organization_id, source_doc_no)` 唯一索引（规格 §5 该两项取消）；
 * ③ 只单据化 purchase → 采购申请 / self-made → 生产订单 两类（前缀 CGSQ / MO）；
 *    subcontract 仍只生成下推行（规格 §1 三向分流中的委外分支维持）。
 *
 * ## 内容（规格 88 §5 简化后 = 2 新表 + 1 处既表变更）
 * 1. 表 `purchase_requisition`：req_id 主键；org 一等字段；req_no 组织内唯一；
 *    discharge_id 一对一（uq）；supplier/material/qty/unit/demand_date/source_plan_id/
 *    status(`open`→`confirmed`→`closed`+`cancelled` 四态，无回退边)/confirmed_qty/note/created_by/at。
 * 2. 表 `production_order`：同构 + `completed_qty`（P2 完工回写预留，可空）。
 * 3. `plan_discharge` 补 `req_id` / `mo_id` 可空反向快链（不建 FK，读侧 join——规格 §5 原口径）。
 *
 * ## 与 0014 同口径的通道纪律
 * 建表走声明式 `tables`（runner 按方言渲染）；补列走 `statements` 通道（ADD COLUMN
 * 两版方言形状不同；幂等由版本号跳过保证，不做「列已存在则跳过」运行期判断）。
 * 示例数据**不加**（投放是用户动作；示例库保持纯运算域——规格 §5 纪律）。
 */
import {
  NOW,
  QTY,
  T,
  column,
  quoteIdent,
  textDefault,
  type TableDef,
} from '../dialect/types';
import type { Dialect, ForeignKeyDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 外键描述器（0013 同款本地小函数；dialect/types 不渲染 foreignKeys，走 addForeignKeys 通道） */
const fk = (
  name: string,
  columns: readonly string[],
  refTable: string,
  refColumns: readonly string[],
): ForeignKeyDef => ({
  name,
  columns,
  referencesTable: refTable,
  referencesColumns: refColumns,
});

/** doc 88 §2.2 采购申请（个人版最小单据：台账 + 四态，无审核态——投放已两段审批） */
export const purchaseRequisition: TableDef = {
  name: 'purchase_requisition',
  comment: 'doc 88 · 投放生成的采购申请（个人版最小单据：open→confirmed→closed+cancelled 四态，无回退边）',
  primaryKey: ['req_id'],
  uniques: [
    { name: 'uq_purchase_requisition_org_no', columns: ['organization_id', 'req_no'] },
    { name: 'uq_purchase_requisition_discharge', columns: ['discharge_id'] },
  ],
  columns: [
    column('req_id', T.id(), false, { comment: '采购申请标识' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('req_no', T.text(32), false, { comment: '单据编号（CGSQ+YYYYMMDD+流水；组织内唯一）' }),
    column('discharge_id', T.id(), false, { comment: '一对一来源下推行（回溯 source_plan_id/run_id）' }),
    column('supplier_id', T.id(), true, { comment: '供应商（继承下推行；建议无供应商时允许后补）' }),
    column('material_id', T.id(), false, { comment: '物料标识' }),
    column('qty', QTY, false, { nonNegative: true, comment: '申请数量（=投放 qty）' }),
    column('unit', T.text(16), false, { comment: '单位（带物料档案基本单位）' }),
    column('demand_date', T.date(), false, { comment: '需求日（继承下推行）' }),
    column('source_plan_id', T.id(), false, { comment: '冗余计划订单标识（列表免 join）' }),
    column('status', T.enum(['open', 'confirmed', 'closed', 'cancelled']), false, {
      default: textDefault('open'),
      comment: '四态状态机（open→confirmed→closed；任意非终态可 cancelled；无回退边）',
    }),
    column('confirmed_qty', QTY, true, { nonNegative: true, comment: '确认数量（单据自身字段；confirmed 时填）' }),
    column('created_by', T.text(128), false, { comment: '投放操作人（留痕惯例同 0013）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('note', T.text(256), true, { comment: '备注' }),
  ],
};

/** doc 88 §2.3 生产订单（同构；completed_qty 为 P2 完工回写预留列——本迁移一并给，避免二次 ALTER） */
export const productionOrder: TableDef = {
  name: 'production_order',
  comment: 'doc 88 · 投放生成的生产订单（个人版最小单据：四态；完工回写属后续批 P2）',
  primaryKey: ['mo_id'],
  uniques: [
    { name: 'uq_production_order_org_no', columns: ['organization_id', 'mo_no'] },
    { name: 'uq_production_order_discharge', columns: ['discharge_id'] },
  ],
  columns: [
    column('mo_id', T.id(), false, { comment: '生产订单标识' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('mo_no', T.text(32), false, { comment: '单据编号（MO+YYYYMMDD+流水；组织内唯一）' }),
    column('discharge_id', T.id(), false, { comment: '一对一来源下推行' }),
    column('material_id', T.id(), false, { comment: '物料标识' }),
    column('qty', QTY, false, { nonNegative: true, comment: '订单数量（=投放 qty）' }),
    column('unit', T.text(16), false, { comment: '单位（带物料档案基本单位）' }),
    column('demand_date', T.date(), false, { comment: '需求日（=完工需求日；开工参考日由 UI 按 lead time 展示不落库）' }),
    column('source_plan_id', T.id(), false, { comment: '冗余计划订单标识' }),
    column('status', T.enum(['open', 'confirmed', 'closed', 'cancelled']), false, {
      default: textDefault('open'),
      comment: '四态状态机（同采购申请；无回退边）',
    }),
    column('completed_qty', QTY, true, { nonNegative: true, comment: '完工数量（P2 完工回写预留，本批不联动）' }),
    column('created_by', T.text(128), false, { comment: '投放操作人' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('note', T.text(256), true, { comment: '备注' }),
  ],
};

/** plan_discharge 反向快链补列（规格 §5：不建 FK 以免双向依赖，读侧 join） */
export function planDischargeDocLinksStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return [
    isMssql
      ? `ALTER TABLE ${quoteIdent('plan_discharge')} ADD ${quoteIdent('req_id')} NVARCHAR(64) NULL`
      : `ALTER TABLE ${quoteIdent('plan_discharge')} ADD COLUMN ${quoteIdent('req_id')} TEXT NULL`,
    isMssql
      ? `ALTER TABLE ${quoteIdent('plan_discharge')} ADD ${quoteIdent('mo_id')} NVARCHAR(64) NULL`
      : `ALTER TABLE ${quoteIdent('plan_discharge')} ADD COLUMN ${quoteIdent('mo_id')} TEXT NULL`,
  ];
}

export const migration0027: MigrationDefinition = {
  version: 27,
  name: 'discharge_document_generation',
  target: 'business',
  // 建表走声明式 `tables`（runner 按方言渲染）；补列走 `statements`（0014 口径）
  tables: [purchaseRequisition, productionOrder],
  statements: (dialect) => planDischargeDocLinksStatements(dialect),
  addForeignKeys: [
    { table: 'purchase_requisition', fk: fk('fk_pr_discharge', ['discharge_id'], 'plan_discharge', ['discharge_id']) },
    { table: 'production_order', fk: fk('fk_mo_discharge', ['discharge_id'], 'plan_discharge', ['discharge_id']) },
  ],
};

