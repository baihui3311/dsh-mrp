/**
 * 计划下推单据与 ERP 出向回写队列仓储 —— 迁移 0013 的两张新表（docs/91 · M2 · A-6 / B-6）。
 *
 * - `plan_discharge`：PRD 6.2 三条下推关系（采购→请购建议 / 自制→生产计划 / 委外→委外计划）
 *   的落点，一对多拆分，`split_no` 从 1 起。
 * - `erp_outbound_record`：PRD 3.6 出向两行（计划订单、请购建议）+ 6.2 第五条
 *   「计划订单（已投放）→ ERP 计划订单，一对一」的**待回写队列**。
 *   **本轮只产生 `pending`**：真实外呼属 M4 适配器，不得在这里假装「已回写 ERP」。
 *
 * 两张表都**只追加**：拆分序号唯一约束（`uq_plan_discharge_split`）与来源唯一约束
 * （`uq_erp_outbound_source`）让重复投放走 `INSERT OR IGNORE` 幂等落地，而不是报错或重复拆单。
 */
import type { DischargeType } from '@mrp/core';
import { BaseRepository, toNullableString, toNumber } from './base';

/* ───────────── 计划下推单据（PRD 6.2） ───────────── */

export interface PlanDischargeRecord {
  readonly dischargeId: string;
  readonly orgId: string;
  readonly runId: string;
  /** 上游计划订单标识 */
  readonly sourcePlanId: string;
  readonly dischargeType: DischargeType;
  /** 拆单序号，从 1 起（一对多） */
  readonly splitNo: number;
  readonly materialId: string;
  /** 下达数量：同一上游行的同类型拆单合计不超过 `suggestedQty` */
  readonly qty: number;
  /** 计划订单建议量（数量控制上限，落库便于对账） */
  readonly suggestedQty: number;
  /** 供应商：采购层按供应商配额拆分时填写 */
  readonly supplierId: string | null;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  /** 拆分依据口径文本（供应商配额 / 批量规则）；配额数值属供应商档案，本轮不落 */
  readonly splitBasis: string;
  readonly status: 'pending' | 'written-back';
  readonly createdBy: string;
  readonly createdAt: string;
}

export class PlanDischargeRepository extends BaseRepository {
  insert(record: PlanDischargeRecord): void {
    this.insertIgnore('plan_discharge', {
      discharge_id: record.dischargeId,
      organization_id: record.orgId,
      run_id: record.runId,
      source_plan_id: record.sourcePlanId,
      discharge_type: record.dischargeType,
      split_no: record.splitNo,
      material_id: record.materialId,
      qty: record.qty,
      suggested_qty: record.suggestedQty,
      supplier_id: record.supplierId,
      demand_date: record.demandDate,
      latest_order_date: record.latestOrderDate,
      split_basis: record.splitBasis,
      status: record.status,
      created_by: record.createdBy,
      created_at: record.createdAt,
    });
  }

  /** 某计划行的下推清单（按类型 + 拆单序号，界面按此渲染一对多） */
  listByPlan(planId: string): PlanDischargeRecord[] {
    return this.selectAll(
      `SELECT * FROM plan_discharge WHERE source_plan_id = ? ORDER BY discharge_type, split_no`,
      [planId],
    ).map(mapDischarge);
  }

  listByRun(runId: string): PlanDischargeRecord[] {
    return this.selectAll(`SELECT * FROM plan_discharge WHERE run_id = ? ORDER BY source_plan_id, split_no`, [
      runId,
    ]).map(mapDischarge);
  }

  /** 某计划行某类型的已拆合计（数量控制：合计不超过建议量） */
  sumByPlanType(planId: string, dischargeType: DischargeType): number {
    const row = this.selectOne<{ total: number | null }>(
      `SELECT SUM(qty) AS total FROM plan_discharge WHERE source_plan_id = ? AND discharge_type = ?`,
      [planId, dischargeType],
    );
    return toNumber(row?.total);
  }
}

function mapDischarge(row: Record<string, unknown>): PlanDischargeRecord {
  return {
    dischargeId: String(row.discharge_id),
    orgId: String(row.organization_id),
    runId: String(row.run_id),
    sourcePlanId: String(row.source_plan_id),
    dischargeType: String(row.discharge_type) as DischargeType,
    splitNo: toNumber(row.split_no),
    materialId: String(row.material_id),
    qty: toNumber(row.qty),
    suggestedQty: toNumber(row.suggested_qty),
    supplierId: toNullableString(row.supplier_id),
    demandDate: String(row.demand_date),
    latestOrderDate: String(row.latest_order_date),
    splitBasis: String(row.split_basis),
    status: String(row.status) as PlanDischargeRecord['status'],
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
  };
}

/* ───────────── ERP 出向回写队列（PRD 3.6 / 6.2 第五条） ───────────── */

export type ErpOutboundSourceType = 'plan-order' | 'purchase-requisition';
export type ErpOutboundStatus = 'pending' | 'written-back' | 'failed';

export interface ErpOutboundRecordRow {
  readonly recordId: string;
  readonly orgId: string;
  readonly runId: string;
  /** PRD 3.6 出向只有两类对象：计划订单、请购建议（**不含采购订单**） */
  readonly sourceType: ErpOutboundSourceType;
  readonly sourceId: string;
  readonly materialId: string;
  /** 回写数量 = 投放数量（PRD 6.2 第五条） */
  readonly qty: number;
  /** ERP 侧对象名（字段映射属 M4，本轮只登记口径） */
  readonly erpObject: string;
  readonly status: ErpOutboundStatus;
  readonly errorCode: string | null;
  readonly writtenBackAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export class ErpOutboundRecordRepository extends BaseRepository {
  /**
   * 入队。`uq_erp_outbound_source`（来源类型 + 来源标识唯一）让重复投放幂等：
   * 同一计划订单只有一条待回写记录（PRD 6.2「一对一」），重复调用不会堆出第二行。
   */
  insert(record: ErpOutboundRecordRow): void {
    this.insertIgnore('erp_outbound_record', {
      record_id: record.recordId,
      organization_id: record.orgId,
      run_id: record.runId,
      source_type: record.sourceType,
      source_id: record.sourceId,
      material_id: record.materialId,
      qty: record.qty,
      erp_object: record.erpObject,
      status: record.status,
      error_code: record.errorCode,
      written_back_at: record.writtenBackAt,
      created_by: record.createdBy,
      created_at: record.createdAt,
    });
  }

  listByRun(runId: string): ErpOutboundRecordRow[] {
    return this.selectAll(`SELECT * FROM erp_outbound_record WHERE run_id = ? ORDER BY created_at, record_id`, [
      runId,
    ]).map(mapOutbound);
  }

  /** 待回写队列（M4 适配器的取件口；本轮只产生 pending） */
  listPending(orgId: string): ErpOutboundRecordRow[] {
    return this.selectAll(
      `SELECT * FROM erp_outbound_record WHERE organization_id = ? AND status = 'pending' ORDER BY created_at, record_id`,
      [orgId],
    ).map(mapOutbound);
  }

  findBySource(sourceType: ErpOutboundSourceType, sourceId: string): ErpOutboundRecordRow | undefined {
    const row = this.selectOne(`SELECT * FROM erp_outbound_record WHERE source_type = ? AND source_id = ?`, [
      sourceType,
      sourceId,
    ]);
    return row ? mapOutbound(row) : undefined;
  }
}

function mapOutbound(row: Record<string, unknown>): ErpOutboundRecordRow {
  return {
    recordId: String(row.record_id),
    orgId: String(row.organization_id),
    runId: String(row.run_id),
    sourceType: String(row.source_type) as ErpOutboundSourceType,
    sourceId: String(row.source_id),
    materialId: String(row.material_id),
    qty: toNumber(row.qty),
    erpObject: String(row.erp_object),
    status: String(row.status) as ErpOutboundStatus,
    errorCode: toNullableString(row.error_code),
    writtenBackAt: toNullableString(row.written_back_at),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
  };
}