/**
 * 供应仓储 —— 快照头 / 库存快照行 / 在制台账 / 在途台账 / 供应批次。
 * 快照头与库存快照行**只允许追加**（PRD 5.5.1「快照落库后不可修改」）。
 */
import type { InventoryPosition } from '@mrp/core';
import { BaseRepository, toBool, toNullableString, toNumber } from './base';

export interface SnapshotHeaderRecord {
  readonly frozenInput?: string;
  readonly snapshotNo: string;
  readonly organizationId: string;
  readonly snapshotDate: string;
  readonly inputHash: string;
  readonly createdAt: string;
}

export class SnapshotHeaderRepository extends BaseRepository {
  findById(snapshotNo: string): SnapshotHeaderRecord | undefined {
    const row = this.selectOne(`SELECT * FROM snapshot_header WHERE snapshot_no = ?`, [snapshotNo]);
    return row ? mapSnapshotHeader(row) : undefined;
  }

  listByOrg(orgId: string): SnapshotHeaderRecord[] {
    // doc 81 · O9 必须修 #2：同日并列时用写入时刻 `created_at` 做单调决胜键（快照号是随机 hex，
    // 与「哪份更新」无关）；清单 / 留存候选 / 来源选法三处同序，界面第一行 = 下一轮吃的那份 = 额度内保留的那份
    return this.selectAll(
      `SELECT snapshot_no, organization_id, snapshot_date, input_hash, created_at FROM snapshot_header WHERE organization_id = ? ORDER BY snapshot_date DESC, created_at DESC, snapshot_no DESC`,
      [orgId],
    ).map(mapSnapshotHeader);
  }

  append(record: SnapshotHeaderRecord): void {
    this.insertIgnore('snapshot_header', {
      snapshot_no: record.snapshotNo,
      organization_id: record.organizationId,
      snapshot_date: record.snapshotDate,
      input_hash: record.inputHash,
      ...(record.frozenInput ? { frozen_input: record.frozenInput } : {}),
      created_at: record.createdAt,
    });
  }

  /**
   * 归档一个快照头（doc 81 · O9 必须修 #4）：`defer = true` 时数据内存留存、许可内删除、
   * 不写盘，NDJSON 段随 `content` 返回，由调用方在事务提交前经 {@link appendArchiveFile} 落盘。
   */
  archiveSnapshot(
    snapshotNo: string,
    archiveFile: string,
    defer = false,
  ): { archived: number; deleted: number; content?: string } {
    return this.archive('snapshot_header', 'snapshot_no = ?', [snapshotNo], archiveFile, defer);
  }

  /** 归档文件落盘（事务提交前；调用方负责重试） */
  appendArchiveFile(archiveFile: string, content: string): void {
    this.flushArchiveFile(archiveFile, content);
  }

  /**
   * 留存裁剪候选（doc 60 · 裁决③）：按快照日倒序，逐份带上
   * 「被多少轮运算引用」与「有几行库存行」。
   * 引用数子查询**不带 voided / 状态过滤**——重放对任何历史轮都必须成立，
   * 只要还有 `run_task` 指着这份快照，它就不可清。
   */
  retentionCandidates(orgId: string): {
    snapshotNo: string;
    snapshotDate: string;
    referencedByRuns: number;
    inventoryLines: number;
  }[] {
    return this.selectAll<{
      snapshot_no: string;
      snapshot_date: string;
      refs: number | string;
      lines: number | string;
    }>(
      `SELECT h.snapshot_no AS snapshot_no,
              h.snapshot_date AS snapshot_date,
              (SELECT COUNT(*) FROM run_task r WHERE r.snapshot_no = h.snapshot_no) AS refs,
              (SELECT COUNT(*) FROM inventory_snapshot_line l WHERE l.snapshot_no = h.snapshot_no) AS lines
         FROM snapshot_header h
        WHERE h.organization_id = ?
        ORDER BY h.snapshot_date DESC, h.created_at DESC, h.snapshot_no DESC`,
      [orgId],
    ).map((row) => ({
      snapshotNo: String(row.snapshot_no),
      snapshotDate: String(row.snapshot_date),
      referencedByRuns: Number(row.refs),
      inventoryLines: Number(row.lines),
    }));
  }
}

function mapSnapshotHeader(row: Record<string, unknown>): SnapshotHeaderRecord {
  return {
    snapshotNo: String(row.snapshot_no),
    organizationId: String(row.organization_id),
    snapshotDate: String(row.snapshot_date),
    inputHash: String(row.input_hash),
    ...(typeof row.frozen_input === "string" ? { frozenInput: row.frozen_input } : {}),
    createdAt: String(row.created_at),
  };
}

export interface InventorySnapshotLineRecord {
  readonly lineId: string;
  readonly snapshotNo: string;
  readonly organizationId: string;
  readonly materialId: string;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  readonly isSample: boolean;
}

export class InventorySnapshotRepository extends BaseRepository {
  listBySnapshot(snapshotNo: string): InventorySnapshotLineRecord[] {
    return this.selectAll(`SELECT * FROM inventory_snapshot_line WHERE snapshot_no = ? ORDER BY material_id`, [
      snapshotNo,
    ]).map(mapInventoryLine);
  }

  /** 直接给出 `explodeBom` 需要的 `InventoryPosition` 映射 */
  positionsOf(snapshotNo: string): Map<string, InventoryPosition> {
    return new Map(
      this.listBySnapshot(snapshotNo).map((line) => [
        line.materialId,
        { onHand: line.onHand, inTransit: line.inTransit, allocated: line.allocated },
      ]),
    );
  }

  append(record: InventorySnapshotLineRecord): void {
    this.insertIgnore('inventory_snapshot_line', {
      line_id: record.lineId,
      snapshot_no: record.snapshotNo,
      organization_id: record.organizationId,
      material_id: record.materialId,
      on_hand: record.onHand,
      in_transit: record.inTransit,
      allocated: record.allocated,
      is_sample: record.isSample,
    });
  }

  /**
   * 按「组织 + 快照号」读行（doc 54 · O8a）。
   * 与 `listBySnapshot` 的差别不是便利而是**隔离口径**：PRD 2.3 组织是一等字段，
   * 端口侧的读法必须带组织，否则跨组织同快照号能读到别人的库存。
   */
  listBySnapshotAndOrg(orgId: string, snapshotNo: string): InventorySnapshotLineRecord[] {
    return this.selectAll(
      `SELECT * FROM inventory_snapshot_line WHERE organization_id = ? AND snapshot_no = ? ORDER BY material_id`,
      [orgId, snapshotNo],
    ).map(mapInventoryLine);
  }

  /**
   * 本组织**有库存行的**快照来源候选（doc 54 · O8a 建，doc 59 · 必须修 #2 加「真实优先」）。
   *
   * 排序规则**只有这一份**（领域层照顺序取第一份，界面也照同一份清单回显「会不会被下一轮用上」）：
   *  1. **含 `is_sample = 0` 行的快照优先** ⇒ 用户手工录入 / 导入的真实库存不会被示例库里
   *     日期更大的那份静默盖过（改造前正是这样：示例四批快照恒被选中，真实快照反而吃不到）；
   *  2. 同档内按快照日倒序、同日按**写入时刻（created_at）**倒序、最后才按快照号兜底——
   *     与 `SnapshotHeaderRepository.listByOrg` / 留存候选同口径（doc 81 · O9 必须修 #2：
   *     快照号是随机 hex / 幂等哈希前缀，与「哪份更新」无关，不能当决胜键）；
   *  3. 「有快照头但没有行」的一份都不出现——那正是改造前新运算读到空图的根因。
   * `sampleOnly` 由 `real_lines = 0` 直接导出（整份都是示例行）。
   */
  snapshotSourcesWithLines(orgId: string): { snapshotNo: string; sampleOnly: boolean }[] {
    return this.selectAll<{ snapshot_no: string; real_lines: number | string }>(
      `SELECT l.snapshot_no AS snapshot_no,
              SUM(CASE WHEN l.is_sample = 0 THEN 1 ELSE 0 END) AS real_lines
         FROM inventory_snapshot_line l JOIN snapshot_header h ON h.snapshot_no = l.snapshot_no
        WHERE l.organization_id = ? AND h.organization_id = ?
        GROUP BY l.snapshot_no, h.snapshot_date, h.created_at
        ORDER BY SUM(CASE WHEN l.is_sample = 0 THEN 1 ELSE 0 END) DESC,
                 h.snapshot_date DESC,
                 h.created_at DESC,
                 l.snapshot_no DESC`,
      [orgId, orgId],
    ).map((row) => ({
      snapshotNo: String(row.snapshot_no),
      // 两版方言对聚合布尔的返回类型不同（SQLite 给数字、MSSQL 给 bit/字符串），统一按「>0」判定
      sampleOnly: Number(row.real_lines) === 0,
    }));
  }

  countBySnapshot(snapshotNo: string): number {
    return this.countOf('inventory_snapshot_line', 'snapshot_no = ?', [snapshotNo]);
  }

  archiveSnapshot(
    snapshotNo: string,
    archiveFile: string,
    defer = false,
  ): { archived: number; deleted: number; content?: string } {
    return this.archive('inventory_snapshot_line', 'snapshot_no = ?', [snapshotNo], archiveFile, defer);
  }
}

function mapInventoryLine(row: Record<string, unknown>): InventorySnapshotLineRecord {
  return {
    lineId: String(row.line_id),
    snapshotNo: String(row.snapshot_no),
    organizationId: String(row.organization_id),
    materialId: String(row.material_id),
    onHand: toNumber(row.on_hand),
    inTransit: toNumber(row.in_transit),
    allocated: toNumber(row.allocated),
    isSample: toBool(row.is_sample),
  };
}

/* ───────────── 在制台账 ───────────── */

export interface WipLedgerRecord {
  readonly lineId: string;
  readonly organizationId: string;
  readonly materialId: string;
  readonly productionOrderNo: string;
  readonly wipQty: number;
  readonly expectedCompletionDate: string;
  readonly isSample: boolean;
}

export class WipLedgerRepository extends BaseRepository {
  listByOrg(orgId: string): WipLedgerRecord[] {
    return this.selectAll(`SELECT * FROM wip_ledger WHERE organization_id = ? ORDER BY material_id, line_id`, [orgId]).map(
      mapWip,
    );
  }

  listByMaterial(orgId: string, materialId: string): WipLedgerRecord[] {
    return this.selectAll(`SELECT * FROM wip_ledger WHERE organization_id = ? AND material_id = ?`, [
      orgId,
      materialId,
    ]).map(mapWip);
  }

  save(record: WipLedgerRecord): void {
    this.upsert('wip_ledger', ['line_id'], {
      line_id: record.lineId,
      organization_id: record.organizationId,
      material_id: record.materialId,
      production_order_no: record.productionOrderNo,
      wip_qty: record.wipQty,
      expected_completion_date: record.expectedCompletionDate,
      is_sample: record.isSample,
    });
  }
}

function mapWip(row: Record<string, unknown>): WipLedgerRecord {
  return {
    lineId: String(row.line_id),
    organizationId: String(row.organization_id),
    materialId: String(row.material_id),
    productionOrderNo: String(row.production_order_no),
    wipQty: toNumber(row.wip_qty),
    expectedCompletionDate: String(row.expected_completion_date),
    isSample: toBool(row.is_sample),
  };
}

/* ───────────── 在途台账 ───────────── */

export interface InTransitLedgerRecord {
  readonly lineId: string;
  readonly organizationId: string;
  readonly materialId: string;
  readonly sourceDocNo: string;
  readonly inTransitQty: number;
  readonly expectedArrivalDate: string;
  readonly isSample: boolean;
}

export class InTransitLedgerRepository extends BaseRepository {
  listByOrg(orgId: string): InTransitLedgerRecord[] {
    return this.selectAll(
      `SELECT * FROM in_transit_ledger WHERE organization_id = ? ORDER BY material_id, line_id`,
      [orgId],
    ).map(mapInTransit);
  }

  listByMaterial(orgId: string, materialId: string): InTransitLedgerRecord[] {
    return this.selectAll(`SELECT * FROM in_transit_ledger WHERE organization_id = ? AND material_id = ?`, [
      orgId,
      materialId,
    ]).map(mapInTransit);
  }

  save(record: InTransitLedgerRecord): void {
    this.upsert('in_transit_ledger', ['line_id'], {
      line_id: record.lineId,
      organization_id: record.organizationId,
      material_id: record.materialId,
      source_doc_no: record.sourceDocNo,
      in_transit_qty: record.inTransitQty,
      expected_arrival_date: record.expectedArrivalDate,
      is_sample: record.isSample,
    });
  }
}

function mapInTransit(row: Record<string, unknown>): InTransitLedgerRecord {
  return {
    lineId: String(row.line_id),
    organizationId: String(row.organization_id),
    materialId: String(row.material_id),
    sourceDocNo: String(row.source_doc_no),
    inTransitQty: toNumber(row.in_transit_qty),
    expectedArrivalDate: String(row.expected_arrival_date),
    isSample: toBool(row.is_sample),
  };
}

/* ───────────── 供应批次 ───────────── */

export type SupplyType = 'on-hand' | 'purchase-in-transit' | 'production-wip' | 'internal-confirmed-plan';

export interface SupplyBatchRecord {
  readonly batchId: string;
  readonly organizationId: string;
  readonly materialId: string;
  readonly batchNo: string;
  readonly supplyType: SupplyType;
  readonly qty: number;
  readonly expectedDate: string | null;
  readonly sourceDocNo: string | null;
  readonly isSample: boolean;
}

export interface SupplyBatchTrace {
  readonly materialId: string;
  /** 采购在途 + 生产在制；批次数量之和必须等于该行预计入库（PRD 5.7.4） */
  readonly inTransit: number;
  readonly batches: readonly SupplyBatchRecord[];
}

export class SupplyBatchRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项）：停用的批次不再进净需求，与物理删除对运算不可区分 */

  listByOrg(orgId: string): SupplyBatchRecord[] {
    return this.selectAll(
      `SELECT * FROM supply_batch WHERE organization_id = ? AND voided = 0 ORDER BY material_id, batch_no`,
      [orgId],
    ).map(mapSupplyBatch);
  }

  listByMaterial(orgId: string, materialId: string): SupplyBatchRecord[] {
    return this.selectAll(
      `SELECT * FROM supply_batch WHERE organization_id = ? AND material_id = ? AND voided = 0 ORDER BY batch_no`,
      [orgId, materialId],
    ).map(mapSupplyBatch);
  }

  /** 供应批次追溯（PRD 5.7.4）：批次数量之和 = 该行预计入库 */
  trace(orgId: string, materialId: string): SupplyBatchTrace {
    const batches = this.listByMaterial(orgId, materialId);
    const inTransit = batches
      .filter((b) => b.supplyType === 'purchase-in-transit' || b.supplyType === 'production-wip')
      .reduce((sum, b) => sum + b.qty, 0);
    return { materialId, inTransit, batches };
  }

  /** A-15 写端点：按批次号取单条（组织不符或已停用视为不存在） */
  findById(orgId: string, batchId: string): SupplyBatchRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM supply_batch WHERE batch_id = ? AND organization_id = ? AND voided = 0`,
      [batchId, orgId],
    );
    return row ? mapSupplyBatch(row) : undefined;
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * 组织范围写进 WHERE：接入层给的 id 不可信，不带范围就能跨组织停用别人的批次。
   *
   * 软删对这张表尤其要紧：供应批次是**运算输入**（现存 / 在途 / 在制都进净需求），
   * 也是 PRD 5.7.4 **批次追溯**的对象。物理删除会把「这个批次曾经供过货」的痕迹整条抹掉；
   * 停用则行还在库里，追溯与重放都对得上，而运算侧因为 `voided = 0` 过滤照样拿不到它。
   */
  void(orgId: string, batchId: string): number {
    return this.voidById('supply_batch', 'batch_id', batchId, [['organization_id', orgId]]);
  }

  save(record: SupplyBatchRecord): void {
    this.upsert('supply_batch', ['batch_id'], {
      batch_id: record.batchId,
      organization_id: record.organizationId,
      material_id: record.materialId,
      batch_no: record.batchNo,
      supply_type: record.supplyType,
      qty: record.qty,
      expected_date: record.expectedDate,
      source_doc_no: record.sourceDocNo,
      is_sample: record.isSample,
    });
  }
}

function mapSupplyBatch(row: Record<string, unknown>): SupplyBatchRecord {
  return {
    batchId: String(row.batch_id),
    organizationId: String(row.organization_id),
    materialId: String(row.material_id),
    batchNo: String(row.batch_no),
    supplyType: String(row.supply_type) as SupplyType,
    qty: toNumber(row.qty),
    expectedDate: toNullableString(row.expected_date),
    sourceDocNo: toNullableString(row.source_doc_no),
    isSample: toBool(row.is_sample),
  };
}
