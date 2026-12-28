/**
 * 投放生成链单据仓储（doc 88 · 迁移 0027 两张新表）：
 *  - `purchase_requisition`：采购申请（CGSQ 编号；open→confirmed→closed+cancelled 四态无回退边）；
 *  - `production_order`：生产订单（MO 编号；同构四态；completed_qty 为 P2 预留）。
 *
 * 纪律：append **只追加**（uq org_no / uq discharge_id 由唯一约束挡重复投放）；
 * `updateStatus` 走显式 WHERE（org 二等隔离 + 状态前置判定由用例层负责，仓储只认行）；
 * `linkDischarges` 把新单据 id 回写 `plan_discharge.req_id / mo_id`（投放事务内调用）。
 */
import type { DischargeDocStatus, DischargeDocRepo, ProductionOrderRecord, PurchaseRequisitionRecord } from '@mrp/core';
import type { SqliteConnection } from '../connection';
import { BaseRepository, toNumber } from './base';

/* ───────────── 采购申请 ───────────── */

function mapReq(row: Record<string, unknown>): PurchaseRequisitionRecord {
  return {
    reqId: String(row.req_id),
    orgId: String(row.organization_id),
    reqNo: String(row.req_no),
    dischargeId: String(row.discharge_id),
    supplierId: row.supplier_id === null || row.supplier_id === undefined ? null : String(row.supplier_id),
    materialId: String(row.material_id),
    qty: toNumber(row.qty),
    unit: String(row.unit ?? ''),
    demandDate: String(row.demand_date ?? ''),
    sourcePlanId: String(row.source_plan_id ?? ''),
    status: String(row.status) as DischargeDocStatus,
    confirmedQty: row.confirmed_qty === null || row.confirmed_qty === undefined ? null : toNumber(row.confirmed_qty),
    createdBy: String(row.created_by ?? ''),
    createdAt: String(row.created_at ?? ''),
    note: row.note === null || row.note === undefined ? null : String(row.note),
  };
}

/* ───────────── 生产订单 ───────────── */

function mapMo(row: Record<string, unknown>): ProductionOrderRecord {
  return {
    moId: String(row.mo_id),
    orgId: String(row.organization_id),
    moNo: String(row.mo_no),
    dischargeId: String(row.discharge_id),
    materialId: String(row.material_id),
    qty: toNumber(row.qty),
    unit: String(row.unit ?? ''),
    demandDate: String(row.demand_date ?? ''),
    sourcePlanId: String(row.source_plan_id ?? ''),
    status: String(row.status) as DischargeDocStatus,
    completedQty: row.completed_qty === null || row.completed_qty === undefined ? null : toNumber(row.completed_qty),
    createdBy: String(row.created_by ?? ''),
    createdAt: String(row.created_at ?? ''),
    note: row.note === null || row.note === undefined ? null : String(row.note),
  };
}

export class PurchaseRequisitionRepository extends BaseRepository {
  append(row: PurchaseRequisitionRecord): void {
    this.insertIgnore('purchase_requisition', {
      req_id: row.reqId,
      organization_id: row.orgId,
      req_no: row.reqNo,
      discharge_id: row.dischargeId,
      supplier_id: row.supplierId,
      material_id: row.materialId,
      qty: row.qty,
      unit: row.unit,
      demand_date: row.demandDate,
      source_plan_id: row.sourcePlanId,
      status: row.status,
      confirmed_qty: row.confirmedQty,
      created_by: row.createdBy,
      created_at: row.createdAt,
      note: row.note,
    });
  }

  listByOrg(orgId: string, filter?: { status?: DischargeDocStatus }): PurchaseRequisitionRecord[] {
    const where = filter?.status !== undefined
      ? `WHERE organization_id = '${orgId.replace(/'/g, "''")}' AND status = '${filter.status}'`
      : `WHERE organization_id = '${orgId.replace(/'/g, "''")}'`;
    return this.selectAll(`SELECT * FROM purchase_requisition ${where} ORDER BY created_at DESC, req_no`).map(mapReq);
  }

  findById(reqId: string, orgId: string): PurchaseRequisitionRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM purchase_requisition WHERE req_id = ? AND organization_id = ?`,
      [reqId, orgId],
    );
    return row ? mapReq(row) : undefined;
  }

  updateStatus(reqId: string, orgId: string, status: DischargeDocStatus, confirmedQty?: number | null): number {
    if (status === 'confirmed' && confirmedQty !== undefined) {
      return this.connection.run(
        `UPDATE purchase_requisition SET status = ?, confirmed_qty = ? WHERE req_id = ? AND organization_id = ?`,
        [status, confirmedQty ?? null, reqId, orgId],
      ).changes;
    }
    return this.connection.run(
      `UPDATE purchase_requisition SET status = ? WHERE req_id = ? AND organization_id = ?`,
      [status, reqId, orgId],
    ).changes;
  }

  /** doc 91-①：cancel 原因落库（note 列承载用户输入；审计同时留痕） */
  updateNote(reqId: string, orgId: string, note: string): number {
    return this.connection.run(
      `UPDATE purchase_requisition SET note = ? WHERE req_id = ? AND organization_id = ?`,
      [note, reqId, orgId],
    ).changes;
  }
}

export class ProductionOrderRepository extends BaseRepository {
  append(row: ProductionOrderRecord): void {
    this.insertIgnore('production_order', {
      mo_id: row.moId,
      organization_id: row.orgId,
      mo_no: row.moNo,
      discharge_id: row.dischargeId,
      material_id: row.materialId,
      qty: row.qty,
      unit: row.unit,
      demand_date: row.demandDate,
      source_plan_id: row.sourcePlanId,
      status: row.status,
      completed_qty: row.completedQty,
      created_by: row.createdBy,
      created_at: row.createdAt,
      note: row.note,
    });
  }

  listByOrg(orgId: string, filter?: { status?: DischargeDocStatus }): ProductionOrderRecord[] {
    const where = filter?.status !== undefined
      ? `WHERE organization_id = '${orgId.replace(/'/g, "''")}' AND status = '${filter.status}'`
      : `WHERE organization_id = '${orgId.replace(/'/g, "''")}'`;
    return this.selectAll(`SELECT * FROM production_order ${where} ORDER BY created_at DESC, mo_no`).map(mapMo);
  }

  findById(moId: string, orgId: string): ProductionOrderRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM production_order WHERE mo_id = ? AND organization_id = ?`,
      [moId, orgId],
    );
    return row ? mapMo(row) : undefined;
  }

  /** 批31 · P1-5：completedQty 给出时**登记完工实绩**（撤销不动实绩列——历史实绩保留） */
  updateStatus(moId: string, orgId: string, status: DischargeDocStatus, completedQty?: number | null): number {
    return this.connection.run(
      `UPDATE production_order SET status = ?, completed_qty = COALESCE(?, completed_qty) WHERE mo_id = ? AND organization_id = ?`,
      [status, completedQty === undefined ? null : completedQty, moId, orgId],
    ).changes;
  }
}

/** doc 88 · 合成端口的 data 层实现（linkDischarges 走窄口 UPDATE plan_discharge） */
export class DischargeDocRepositories implements DischargeDocRepo {
  readonly requisitions: PurchaseRequisitionRepository;
  readonly productionOrders: ProductionOrderRepository;
  constructor(private readonly connection: SqliteConnection) {
    this.requisitions = new PurchaseRequisitionRepository(connection);
    this.productionOrders = new ProductionOrderRepository(connection);
  }

  async appendReq(row: PurchaseRequisitionRecord): Promise<void> {
    this.requisitions.append(row);
  }
  async appendMo(row: ProductionOrderRecord): Promise<void> {
    this.productionOrders.append(row);
  }

  async linkDischarges(links: readonly { dischargeId: string; reqId?: string; moId?: string }[]): Promise<void> {
    for (const link of links) {
      if (link.reqId !== undefined) {
        this.connection.run(`UPDATE plan_discharge SET req_id = ? WHERE discharge_id = ?`, [link.reqId, link.dischargeId]);
      }
      if (link.moId !== undefined) {
        this.connection.run(`UPDATE plan_discharge SET mo_id = ? WHERE discharge_id = ?`, [link.moId, link.dischargeId]);
      }
    }
  }
}
