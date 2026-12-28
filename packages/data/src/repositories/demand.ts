/**
 * 需求仓储 —— 预测批次 / 预测行 / 销售订单行 / 冲销明细 / 需求池构成明细。
 * 冲销明细与需求池构成明细按快照固化，**只允许追加**。
 */
import type {
  ForecastBatch,
  ForecastBatchVoidImpact,
  ForecastBatchVoidResult,
  ForecastLine,
  ForecastSource,
  OffsetDetail,
  SalesOrderLine,
  SalesOrderStatus,
} from '@mrp/core';
import type { SqlParam } from '../connection';
import { BaseRepository, q, toBool, toNumber } from './base';

export class ForecastBatchRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项）。`sourceByBatch` 走 `listByOrg`，
     因此冲销排序自动拿不到已停用批次的来源，不需要另写过滤 */

  findById(batchId: string): ForecastBatch | undefined {
    const row = this.selectOne(`SELECT * FROM forecast_batch WHERE batch_id = ? AND voided = 0`, [batchId]);
    return row ? mapForecastBatch(row) : undefined;
  }

  listByOrg(orgId: string): ForecastBatch[] {
    return this.selectAll(
      `SELECT * FROM forecast_batch WHERE organization_id = ? AND voided = 0 ORDER BY imported_at DESC, batch_no`,
      [orgId],
    ).map(mapForecastBatch);
  }

  /** 冲销排序需要的「批次 → 来源」映射（ERP 先于 Excel） */
  sourceByBatch(orgId: string): Map<string, ForecastSource> {
    return new Map(this.listByOrg(orgId).map((b) => [b.batchId, b.source] as const));
  }

  /**
   * 预测批次停用的只读预查询（item 6 · Q2，2026-12-16 覆盖 docs/92 旧「不连带停行」口径）。
   *
   * 只统计活动行（`voided = 0`）且限当前组织 / 该批次；批次不存在、不属本组织或已停用 → `null`。
   * 判定与 `void()` 的连带 UPDATE 共用同一 WHERE 谓词，保证预查询计数与停用实际结果一致：
   *  - `offset_qty = 0` 且 `offset_detail` 无记录 → 将随批次停用；
   *  - `offset_qty > 0` 或存在 `offset_detail` 记录（含部分冲销 / 0 冲销量但有明细）→ 保留不动。
   */
  voidImpact(orgId: string, batchId: string): ForecastBatchVoidImpact | null {
    const batch = this.selectOne(
      `SELECT 1 AS present FROM forecast_batch WHERE batch_id = ? AND organization_id = ? AND voided = 0`,
      [batchId, orgId],
    );
    if (!batch) return null;
    return this.lineImpact(orgId, batchId);
  }

  /** 活动预测行的「将停用 / 保留」计数（与连带 UPDATE 同谓词） */
  private lineImpact(orgId: string, batchId: string): ForecastBatchVoidImpact {
    const row = this.selectOne<{ will_void: number; retain: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN l.offset_qty = 0
                            AND NOT EXISTS (SELECT 1 FROM offset_detail d WHERE d.forecast_line_id = l.line_id)
                           THEN 1 ELSE 0 END), 0) AS will_void,
         COALESCE(SUM(CASE WHEN l.offset_qty > 0
                            OR EXISTS (SELECT 1 FROM offset_detail d WHERE d.forecast_line_id = l.line_id)
                           THEN 1 ELSE 0 END), 0) AS retain
       FROM forecast_line l
       WHERE l.batch_id = ? AND l.organization_id = ? AND l.voided = 0`,
      [batchId, orgId],
    );
    return {
      willVoidCount: Number(row?.will_void ?? 0),
      retainCount: Number(row?.retain ?? 0),
    };
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**，
   * 并于 **2026-12-16 由 item 6 · Q2 覆盖连带口径**：
   *
   * - 先按主键 + 组织范围 + `voided = 0` 停用批次头（0 行 = 不存在 / 不属本组织 / 已停用 → 不动任何行）；
   * - 同一动作内连带停用批次下**无冲销记录的活动行**（`offset_qty = 0` 且无 `offset_detail`）；
   * - **有冲销记录的行保留不动**（`offset_qty > 0` 或存在 `offset_detail`，含部分冲销与
   *   `offset_qty = 0` 但有冲销明细的边界），冲销痕迹按 `line_id` 回指不被打断；
   * - `offset_qty` / `remaining_qty` 与 `offset_detail` 一律不改写。
   *
   * 事务性：接入层 `writeAudited` 已包同一事务（业务写 + 审计）；本方法在**无外层事务**时
   * 自带事务（批次头 + 连带行一起提交 / 回滚）—— 外部若已开事务（`writeAudited` 或调用方
   * 的手写事务），用 SQLite 的 `isTransaction` 判断并复用外层，不重复 `BEGIN`。
   */
  void(orgId: string, batchId: string): ForecastBatchVoidResult {
    const run = (): ForecastBatchVoidResult => {
      const batchVoided = this.voidById('forecast_batch', 'batch_id', batchId, [['organization_id', orgId]]);
      if (batchVoided === 0) {
        return { batchVoided: 0, willVoidCount: 0, retainCount: 0 };
      }
      const impact = this.lineImpact(orgId, batchId);
      const result = this.connection.run(
        `UPDATE ${q('forecast_line')}
            SET ${q('voided')} = 1
          WHERE ${q('batch_id')} = ? AND ${q('organization_id')} = ? AND ${q('voided')} = 0
            AND ${q('offset_qty')} = 0
            AND NOT EXISTS (
              SELECT 1 FROM ${q('offset_detail')} d WHERE d.${q('forecast_line_id')} = ${q('forecast_line')}.${q('line_id')}
            )`,
        [batchId, orgId],
      );
      return {
        batchVoided,
        willVoidCount: result.changes,
        retainCount: impact.retainCount,
      };
    };
    // SQLite 的 `isTransaction` 是唯一可信判定：适配器事务直接 `connection.exec('BEGIN')`，
    // 不走 `connection.transaction()` 的 depth 计数；只看 connection.inTransaction 会误判并重复 BEGIN。
    return this.connection.database.isTransaction ? run() : this.connection.transaction(run);
  }

  save(batch: ForecastBatch): void {
    this.upsert('forecast_batch', ['batch_id'], {
      batch_id: batch.batchId,
      organization_id: batch.orgId,
      batch_no: batch.batchNo,
      source: batch.source,
      source_batch: batch.sourceBatch,
      imported_at: batch.importedAt,
      operator: batch.operator,
      is_sample: batch.isSample,
    });
  }
}

function mapForecastBatch(row: Record<string, unknown>): ForecastBatch {
  return {
    batchId: String(row.batch_id),
    orgId: String(row.organization_id),
    batchNo: String(row.batch_no),
    source: String(row.source) as ForecastSource,
    sourceBatch: row.source_batch === null || row.source_batch === undefined ? null : String(row.source_batch),
    importedAt: String(row.imported_at),
    operator: String(row.operator),
    isSample: toBool(row.is_sample),
  };
}

export class ForecastLineRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项）：停用的预测行不再进净需求与冲销 */

  findById(lineId: string): ForecastLine | undefined {
    const row = this.selectOne(`SELECT * FROM forecast_line WHERE line_id = ? AND voided = 0`, [lineId]);
    return row ? mapForecastLine(row) : undefined;
  }

  listByBatch(batchId: string): ForecastLine[] {
    return this.selectAll(
      `SELECT * FROM forecast_line WHERE batch_id = ? AND voided = 0 ORDER BY material_id, week_bucket_start`,
      [batchId],
    ).map(mapForecastLine);
  }

  listByOrg(orgId: string): ForecastLine[] {
    return this.selectAll(
      `SELECT * FROM forecast_line WHERE organization_id = ? AND voided = 0 ORDER BY material_id, week_bucket_start, line_id`,
      [orgId],
    ).map(mapForecastLine);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * 组织范围写进 WHERE，防跨组织停用；返回 0 行 = 不存在 / 不属本组织 / 已停用。
   */
  void(orgId: string, lineId: string): number {
    return this.voidById('forecast_line', 'line_id', lineId, [['organization_id', orgId]]);
  }

  save(line: ForecastLine): void {
    this.upsert('forecast_line', ['line_id'], {
      line_id: line.lineId,
      batch_id: line.batchId,
      organization_id: line.orgId,
      material_id: line.materialId,
      week_bucket_start: line.weekBucketStart,
      qty: line.qty,
      offset_qty: line.offsetQty,
      remaining_qty: line.remainingQty,
      is_sample: line.isSample,
    });
  }
}

function mapForecastLine(row: Record<string, unknown>): ForecastLine {
  return {
    lineId: String(row.line_id),
    batchId: String(row.batch_id),
    orgId: String(row.organization_id),
    materialId: String(row.material_id),
    weekBucketStart: String(row.week_bucket_start),
    qty: toNumber(row.qty),
    offsetQty: toNumber(row.offset_qty),
    remainingQty: toNumber(row.remaining_qty),
    isSample: toBool(row.is_sample),
  };
}

export class SalesOrderLineRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项）。
     ⚠️ 这张表**有** `order_status`，但停用走 `voided` 而**不是** `order_status`：
     `draft` / `approved` / `closed` 是订单履行生命周期（PRD 8.4.7），由业务人员按订单事实维护；
     让「机器停用」去改它，两种来源就混在同一个字段里、再也分不清是订单关闭还是记录停用。
     判据见迁移 0014 文件头。 */

  findById(lineId: string): SalesOrderLine | undefined {
    const row = this.selectOne(`SELECT * FROM sales_order_line WHERE line_id = ? AND voided = 0`, [lineId]);
    return row ? mapSalesOrderLine(row) : undefined;
  }

  /** 批31 · P1-6：按「组织 + 单号 + 行号」查行（**含 voided**——作废行占号，新单不复用作废号） */
  findByOrderAndLineNo(orgId: string, orderNo: string, lineNo: number): SalesOrderLine | undefined {
    const row = this.selectOne(
      `SELECT * FROM sales_order_line WHERE organization_id = ? AND order_no = ? AND line_no = ?`,
      [orgId, orderNo, lineNo],
    );
    return row ? mapSalesOrderLine(row) : undefined;
  }

  listByOrg(orgId: string, options: { status?: SalesOrderStatus } = {}): SalesOrderLine[] {
    const conditions = ['organization_id = ?', 'voided = 0'];
    const params: SqlParam[] = [orgId];
    if (options.status) {
      conditions.push('order_status = ?');
      params.push(options.status);
    }
    return this.selectAll(
      `SELECT * FROM sales_order_line WHERE ${conditions.join(' AND ')} ORDER BY delivery_date, order_no, line_no`,
      params,
    ).map(mapSalesOrderLine);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * 组织范围写进 WHERE，防跨组织停用；返回 0 行 = 不存在 / 不属本组织 / 已停用。
   */
  void(orgId: string, lineId: string): number {
    return this.voidById('sales_order_line', 'line_id', lineId, [['organization_id', orgId]]);
  }

  save(line: SalesOrderLine): void {
    this.upsert('sales_order_line', ['line_id'], {
      line_id: line.lineId,
      organization_id: line.orgId,
      order_no: line.orderNo,
      line_no: line.lineNo,
      material_id: line.materialId,
      qty: line.qty,
      delivery_date: line.deliveryDate,
      customer_id: line.customerId,
      order_status: line.status,
      offset_qty: line.offsetQty,
      remaining_qty: line.remainingQty,
      is_sample: line.isSample,
      // ── 迁移 0026 扩充列（可空；null 存 NULL，不回填假值） ──
      promised_delivery_date: line.promisedDeliveryDate ?? null,
      order_date: line.orderDate ?? null,
      sales_unit: line.salesUnit ?? null,
      base_unit: line.baseUnit ?? null,
      conversion_rate: line.conversionRate ?? null,
      customer_po_no: line.customerPoNo ?? null,
      amount_excl_tax: line.amountExclTax ?? null,
      tax_amount: line.taxAmount ?? null,
      amount_incl_tax: line.amountInclTax ?? null,
      receiver: line.receiver ?? null,
      receiver_address: line.receiverAddress ?? null,
      receiver_contact: line.receiverContact ?? null,
      receiver_phone: line.receiverPhone ?? null,
      source_type: line.sourceType ?? null,
      source_no: line.sourceNo ?? null,
      contract_no: line.contractNo ?? null,
      project_no: line.projectNo ?? null,
      sales_dept: line.salesDept ?? null,
      salesperson: line.salesperson ?? null,
      priority: line.priority ?? null,
      close_reason: line.closeReason ?? null,
      note: line.note ?? null,
    });
  }
}

function mapSalesOrderLine(row: Record<string, unknown>): SalesOrderLine {
  return {
    lineId: String(row.line_id),
    orgId: String(row.organization_id),
    orderNo: String(row.order_no),
    lineNo: toNumber(row.line_no),
    materialId: String(row.material_id),
    qty: toNumber(row.qty),
    deliveryDate: String(row.delivery_date),
    customerId: String(row.customer_id),
    status: String(row.order_status) as SalesOrderStatus,
    offsetQty: toNumber(row.offset_qty),
    remainingQty: toNumber(row.remaining_qty),
    isSample: toBool(row.is_sample),
    promisedDeliveryDate: row.promised_delivery_date === null || row.promised_delivery_date === undefined ? null : String(row.promised_delivery_date),
    orderDate: row.order_date === null || row.order_date === undefined ? null : String(row.order_date),
    salesUnit: row.sales_unit === null || row.sales_unit === undefined ? null : String(row.sales_unit),
    baseUnit: row.base_unit === null || row.base_unit === undefined ? null : String(row.base_unit),
    conversionRate: row.conversion_rate === null || row.conversion_rate === undefined ? null : toNumber(row.conversion_rate),
    customerPoNo: row.customer_po_no === null || row.customer_po_no === undefined ? null : String(row.customer_po_no),
    amountExclTax: row.amount_excl_tax === null || row.amount_excl_tax === undefined ? null : toNumber(row.amount_excl_tax),
    taxAmount: row.tax_amount === null || row.tax_amount === undefined ? null : toNumber(row.tax_amount),
    amountInclTax: row.amount_incl_tax === null || row.amount_incl_tax === undefined ? null : toNumber(row.amount_incl_tax),
    receiver: row.receiver === null || row.receiver === undefined ? null : String(row.receiver),
    receiverAddress: row.receiver_address === null || row.receiver_address === undefined ? null : String(row.receiver_address),
    receiverContact: row.receiver_contact === null || row.receiver_contact === undefined ? null : String(row.receiver_contact),
    receiverPhone: row.receiver_phone === null || row.receiver_phone === undefined ? null : String(row.receiver_phone),
    sourceType: row.source_type === null || row.source_type === undefined ? null : String(row.source_type),
    sourceNo: row.source_no === null || row.source_no === undefined ? null : String(row.source_no),
    contractNo: row.contract_no === null || row.contract_no === undefined ? null : String(row.contract_no),
    projectNo: row.project_no === null || row.project_no === undefined ? null : String(row.project_no),
    salesDept: row.sales_dept === null || row.sales_dept === undefined ? null : String(row.sales_dept),
    salesperson: row.salesperson === null || row.salesperson === undefined ? null : String(row.salesperson),
    priority: row.priority === null || row.priority === undefined ? null : String(row.priority),
    closeReason: row.close_reason === null || row.close_reason === undefined ? null : String(row.close_reason),
    note: row.note === null || row.note === undefined ? null : String(row.note),
  };
}

/* ───────────── 冲销明细（只追加） ───────────── */

export class OffsetDetailRepository extends BaseRepository {
  listByRun(runId: string): OffsetDetail[] {
    return this.selectAll(`SELECT * FROM offset_detail WHERE run_id = ? ORDER BY sequence`, [runId]).map(
      mapOffsetDetail,
    );
  }

  append(detail: OffsetDetail): void {
    this.insertIgnore('offset_detail', {
      detail_id: detail.detailId,
      run_id: detail.runId,
      order_line_id: detail.orderLineId,
      forecast_line_id: detail.forecastLineId,
      qty: detail.qty,
      sequence: detail.sequence,
      offset_at: detail.offsetAt,
    });
  }

  /** 归档某次运算的冲销明细（禁止 UPDATE / DELETE，只能归档） */
  /** P-12 需求池：按组织列出冲销明细（只读；快照只追加） */
  listOffsetDetailsByOrg(orgId: string, limit = 500): OffsetDetail[] {
    /*
      ⚠️ 这里 `JOIN sales_order_line` **刻意不加 `o.voided = 0`**（docs/92 · 第 4 项）：
      冲销明细是**已经发生过的历史事实**（`offset_detail` 只追加，PRD 09），
      订单行后来被停用不该让历史明细从需求池里消失 —— 那等于换个地方再抹一次痕迹。
      本文件其余读通道过滤 `voided` 是为了「停用的行不再进运算」，两者目的不同，不要一刀切。
    */
    return this.selectAll(
      `SELECT d.* FROM offset_detail d
         JOIN sales_order_line o ON o.line_id = d.order_line_id
        WHERE o.organization_id = ?
        ORDER BY d.offset_at DESC LIMIT ?`,
      [orgId, limit],
    ).map((row) => ({
      detailId: String(row.detail_id),
      runId: String(row.run_id),
      orderLineId: String(row.order_line_id),
      forecastLineId: String(row.forecast_line_id),
      qty: Number(row.qty),
      sequence: Number(row.sequence),
      offsetAt: String(row.offset_at),
    }));
  }

  archiveRun(runId: string, archiveFile: string): { archived: number; deleted: number } {
    return this.archive('offset_detail', 'run_id = ?', [runId], archiveFile);
  }
}

function mapOffsetDetail(row: Record<string, unknown>): OffsetDetail {
  return {
    detailId: String(row.detail_id),
    runId: String(row.run_id),
    orderLineId: String(row.order_line_id),
    forecastLineId: String(row.forecast_line_id),
    qty: toNumber(row.qty),
    sequence: toNumber(row.sequence),
    offsetAt: String(row.offset_at),
  };
}

/* ───────────── 需求池构成明细（只追加） ───────────── */

export interface DemandPoolComponentRecord {
  readonly componentId: string;
  readonly organizationId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly componentType: 'independent-demand' | 'upstream-explosion';
  readonly sourceDocNo: string | null;
  readonly parentPlanId: string | null;
  readonly usage: number | null;
  readonly contribution: number;
  readonly period: string | null;
  readonly createdAt: string;
}

export class DemandPoolComponentRepository extends BaseRepository {
  listByRun(runId: string): DemandPoolComponentRecord[] {
    return this.selectAll(
      `SELECT * FROM demand_pool_component WHERE run_id = ? ORDER BY material_id, component_id`,
      [runId],
    ).map(mapComponent);
  }

  listByRunMaterial(runId: string, materialId: string): DemandPoolComponentRecord[] {
    return this.selectAll(
      `SELECT * FROM demand_pool_component WHERE run_id = ? AND material_id = ? ORDER BY component_id`,
      [runId, materialId],
    ).map(mapComponent);
  }

  append(record: DemandPoolComponentRecord): void {
    this.insertIgnore('demand_pool_component', {
      component_id: record.componentId,
      organization_id: record.organizationId,
      run_id: record.runId,
      material_id: record.materialId,
      component_type: record.componentType,
      source_doc_no: record.sourceDocNo,
      parent_plan_id: record.parentPlanId,
      usage: record.usage,
      contribution: record.contribution,
      period: record.period,
      created_at: record.createdAt,
    });
  }

  /** P-12 需求池：按组织列出冲销明细（只读；快照只追加） */
  listOffsetDetailsByOrg(orgId: string, limit = 500): OffsetDetail[] {
    /*
      ⚠️ 与 `OffsetDetailRepository.listOffsetDetailsByOrg` 同口径：这里 `JOIN sales_order_line`
      **刻意不加 `o.voided = 0`**（docs/92 · 第 4 项）—— 冲销明细是已发生过的历史事实
      （`offset_detail` 只追加，PRD 09），订单行后来被停用不该让历史明细消失。
      别把这里的「没过滤」当成漏写去补一刀。
      另注：**本方法当前无调用方**（装配侧 `adapters.ts:181` 走的是 `repos.offsetDetail` 那一份），
      属既有的重复实现；本批只做「口径一致 + 如实标注」，**删除重复实现不属本批范围**（登记 §7.2）。
    */
    return this.selectAll(
      `SELECT d.* FROM offset_detail d
         JOIN sales_order_line o ON o.line_id = d.order_line_id
        WHERE o.organization_id = ?
        ORDER BY d.offset_at DESC LIMIT ?`,
      [orgId, limit],
    ).map((row) => ({
      detailId: String(row.detail_id),
      runId: String(row.run_id),
      orderLineId: String(row.order_line_id),
      forecastLineId: String(row.forecast_line_id),
      qty: Number(row.qty),
      sequence: Number(row.sequence),
      offsetAt: String(row.offset_at),
    }));
  }

  archiveRun(runId: string, archiveFile: string): { archived: number; deleted: number } {
    return this.archive('demand_pool_component', 'run_id = ?', [runId], archiveFile);
  }
}

function mapComponent(row: Record<string, unknown>): DemandPoolComponentRecord {
  return {
    componentId: String(row.component_id),
    organizationId: String(row.organization_id),
    runId: String(row.run_id),
    materialId: String(row.material_id),
    componentType: String(row.component_type) as DemandPoolComponentRecord['componentType'],
    sourceDocNo: row.source_doc_no === null || row.source_doc_no === undefined ? null : String(row.source_doc_no),
    parentPlanId: row.parent_plan_id === null || row.parent_plan_id === undefined ? null : String(row.parent_plan_id),
    usage: row.usage === null || row.usage === undefined ? null : Number(row.usage),
    contribution: toNumber(row.contribution),
    period: row.period === null || row.period === undefined ? null : String(row.period),
    createdAt: String(row.created_at),
  };
}
