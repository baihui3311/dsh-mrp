/**
 * 示例数据写入器 —— PRD 5.1.4。
 *
 * 幂等：全部按编码 / 主键去重（`ON CONFLICT DO UPDATE` 或 `INSERT OR IGNORE`），重跑不产生重复行。
 * 计划结果**由 `@mrp/core` 内核实算**，不是手写的假数字 —— 这保证数据集与 PRD 07 章算例同源。
 *
 * 历史快照：4 次快照各自带完整的计划数据（`08` 章 §6.2 ⑥），全部标记为示例结果
 * （`run_task.input_contains_sample_data = 1`）。载入示例数据**不触发新的运算**。
 */
import { createHash } from 'node:crypto';
import {
  backwardSchedule,
  completeStep,
  createProgress,
  explodeBom,
  offsetDemand,
  rollUpShortages,
  SETUP_VERSION,
  type BomLine,
  type BomVersion,
  type ExplodedMaterial,
  type ForecastLine,
  type InventoryPosition,
  type Material,
  type OffsetDetail,
  type ProductLine,
  type SalesOrderLine,
} from '@mrp/core';
import type { SqliteConnection, SqlParam } from '../connection';
import {
  BOM_LINES,
  BOM_VERSIONS,
  CALENDAR_EXCEPTIONS,
  CUSTOMERS,
  FORECAST_BATCHES,
  FORECAST_LINES,
  IN_TRANSIT_ROWS,
  MATERIALS,
  RUN_PARAMETERS,
  SALES_ORDER_LINES,
  SAMPLE_ALGORITHM_VERSION,
  SAMPLE_IMPORTED_AT,
  SAMPLE_OPERATOR,
  SAMPLE_ORG_CODE,
  SAMPLE_ORG_ID,
  SAMPLE_ORG_NAME,
  SAMPLE_PARAMETER_VERSION,
  SAMPLE_TIMEZONE,
  SNAPSHOTS,
  SUPPLIERS,
  SUPPLY_BATCH_ROWS,
  WIP_ROWS,
  WORK_CALENDAR,
  type SampleSnapshot,
} from './dataset';

const PRODUCT_LINE: ProductLine = 'mrp';

const q = (name: string): string => `"${name}"`;

function toParam(value: unknown): SqlParam {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') return value;
  return String(value);
}

function insertIgnore(connection: SqliteConnection, table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  connection.run(
    `INSERT OR IGNORE INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${columns
      .map(() => '?')
      .join(', ')})`,
    columns.map((c) => toParam(row[c])),
  );
}

function upsert(
  connection: SqliteConnection,
  table: string,
  primaryKey: readonly string[],
  row: Record<string, unknown>,
): void {
  const columns = Object.keys(row);
  const updatable = columns.filter((c) => !primaryKey.includes(c));
  const conflict = `ON CONFLICT (${primaryKey.map(q).join(', ')})`;
  const tail = updatable.length > 0 ? `DO UPDATE SET ${updatable.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}` : 'DO NOTHING';
  connection.run(
    `INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ${conflict} ${tail}`,
    columns.map((c) => toParam(row[c])),
  );
}

/* ───────────── 内核实算 ───────────── */

interface ComputedRun {
  readonly orders: readonly SalesOrderLine[];
  readonly forecasts: readonly ForecastLine[];
  readonly details: readonly OffsetDetail[];
  readonly grossByMaterial: ReadonlyMap<string, number>;
  readonly exploded: readonly ExplodedMaterial[];
  readonly demandDateOf: ReadonlyMap<string, string>;
}

function calendarExceptions(): Map<string, boolean> {
  return new Map(CALENDAR_EXCEPTIONS.map((e) => [e.date, e.isWorkingDay]));
}

function leadTimeOf(material: Material): number {
  if (material.acquisition === 'self-made') return material.manufacturingLeadTimeDays ?? 0;
  return material.purchaseLeadTimeDays ?? 0;
}

/**
 * 需求日口径（聚合计划行）：该物料**全部需求来源中最晚的日期**。
 * - 独立需求：订单交付日 / 预测周桶起始日（不区分是否已被冲销 —— 聚合行覆盖整个展望期）
 * - 上游展开：继承父件计划的需求日
 * PRD 7.6 的「需求日 2027-02-09」正是 RM-DRV-IC-7080 在本数据集里的最晚需求日
 * （来自 SA-HEAD-DRV 的订单 XSDD000014）。
 */
function computeDemandDates(
  orders: readonly SalesOrderLine[],
  forecasts: readonly ForecastLine[],
  exploded: readonly ExplodedMaterial[],
): Map<string, string> {
  const own = new Map<string, string>();
  const consider = (materialId: string, date: string) => {
    const current = own.get(materialId);
    if (current === undefined || date > current) own.set(materialId, date);
  };
  for (const line of orders) {
    if (line.status === 'approved') consider(line.materialId, line.deliveryDate);
  }
  for (const line of forecasts) {
    consider(line.materialId, line.weekBucketStart);
  }

  const parentsOf = new Map<string, Set<string>>();
  for (const material of exploded) {
    for (const contribution of material.contributions) {
      const set = parentsOf.get(material.materialId) ?? new Set<string>();
      set.add(contribution.parentMaterialId);
      parentsOf.set(material.materialId, set);
    }
  }

  const result = new Map<string, string>(own);
  for (let round = 0; round < 16; round += 1) {
    let changed = false;
    for (const material of exploded) {
      let candidate = own.get(material.materialId);
      for (const parent of parentsOf.get(material.materialId) ?? []) {
        const parentDate = result.get(parent);
        if (parentDate !== undefined && (candidate === undefined || parentDate > candidate)) candidate = parentDate;
      }
      if (candidate !== undefined && result.get(material.materialId) !== candidate) {
        result.set(material.materialId, candidate);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return result;
}

function computeRun(snapshot: SampleSnapshot): ComputedRun {
  const sourceByBatch = new Map(FORECAST_BATCHES.map((b) => [b.batchId, b.source] as const));
  const offset = offsetDemand({
    runId: snapshot.runId,
    orders: SALES_ORDER_LINES,
    forecasts: FORECAST_LINES,
    forecastSourceByBatch: sourceByBatch,
    now: snapshot.startedAt,
  });

  const materials = new Map<string, Material>(MATERIALS.map((m) => [m.materialId, m] as const));
  const inventory = new Map<string, InventoryPosition>(
    Object.entries(snapshot.inventory).map(([materialId, [onHand, inTransit, allocated]]) => [
      materialId,
      { onHand, inTransit, allocated },
    ]),
  );

  const exploded = explodeBom({
    snapshotDate: snapshot.snapshotDate,
    materials,
    bomVersions: BOM_VERSIONS as readonly BomVersion[],
    bomLines: BOM_LINES as readonly BomLine[],
    independentGross: offset.grossByMaterial,
    inventory,
    includeScrap: RUN_PARAMETERS.includeScrap,
  }).materials;

  return {
    orders: offset.orders,
    forecasts: offset.forecasts,
    details: offset.details,
    grossByMaterial: offset.grossByMaterial,
    exploded,
    demandDateOf: computeDemandDates(offset.orders, offset.forecasts, exploded),
  };
}

function inputHashOf(snapshot: SampleSnapshot): string {
  const payload = JSON.stringify({
    org: SAMPLE_ORG_ID,
    snapshotDate: snapshot.snapshotDate,
    parameterVersion: SAMPLE_PARAMETER_VERSION,
    algorithmVersion: SAMPLE_ALGORITHM_VERSION,
    materials: MATERIALS.map((m) => [m.materialId, m.acquisition, m.purchaseLeadTimeDays, m.manufacturingLeadTimeDays, m.safetyStock, m.minOrderQty, m.packMultiple, m.fixedLot]),
    bom: BOM_LINES.map((l) => [l.versionId, l.childMaterialId, l.usage, l.scrapRate]),
    orders: SALES_ORDER_LINES.map((o) => [o.orderNo, o.materialId, o.qty, o.deliveryDate, o.status]),
    forecasts: FORECAST_LINES.map((f) => [f.lineId, f.materialId, f.weekBucketStart, f.qty]),
    inventory: Object.entries(snapshot.inventory).sort(([a], [b]) => a.localeCompare(b)),
  });
  return createHash('sha256').update(payload).digest('hex');
}

/* ───────────── 主流程 ───────────── */

export interface SeedResult {
  readonly rowCount: number;
}

export function seedSampleData(connection: SqliteConnection): SeedResult {
  let rowCount = 0;
  const count = (n = 1) => {
    rowCount += n;
  };

  /* 组织 */
  upsert(connection, 'organization', ['organization_id'], {
    organization_id: SAMPLE_ORG_ID,
    org_code: SAMPLE_ORG_CODE,
    org_name: SAMPLE_ORG_NAME,
    parent_organization_id: null,
    timezone: SAMPLE_TIMEZONE,
    default_calendar_id: WORK_CALENDAR.calendarId,
    erp_org_code: null,
    status: 'enabled',
    created_at: SAMPLE_IMPORTED_AT,
    updated_at: SAMPLE_IMPORTED_AT,
  });
  count();

  /* 供应商 / 客户 / 日历 */
  for (const supplier of SUPPLIERS) {
    upsert(connection, 'supplier', ['supplier_id'], {
      supplier_id: supplier.supplierId,
      organization_id: supplier.orgId,
      supplier_code: supplier.code,
      supplier_name: supplier.name,
      status: supplier.status,
      is_sample: supplier.isSample,
    });
    count();
  }
  for (const customer of CUSTOMERS) {
    upsert(connection, 'customer', ['customer_id'], {
      customer_id: customer.customerId,
      organization_id: customer.orgId,
      customer_code: customer.code,
      customer_name: customer.name,
      priority: customer.priority,
      is_sample: customer.isSample,
    });
    count();
  }
  upsert(connection, 'work_calendar', ['calendar_id'], {
    calendar_id: WORK_CALENDAR.calendarId,
    organization_id: WORK_CALENDAR.orgId,
    calendar_code: WORK_CALENDAR.code,
    calendar_name: WORK_CALENDAR.name,
    is_sample: WORK_CALENDAR.isSample,
  });
  count();
  for (const exception of CALENDAR_EXCEPTIONS) {
    upsert(connection, 'calendar_exception', ['exception_id'], {
      exception_id: exception.exceptionId,
      calendar_id: exception.calendarId,
      exception_date: exception.date,
      is_working_day: exception.isWorkingDay,
      exception_name: exception.name,
      is_sample: exception.isSample,
    });
    count();
  }

  /* 物料 */
  for (const material of MATERIALS) {
    upsert(connection, 'material', ['material_id'], {
      material_id: material.materialId,
      organization_id: material.orgId,
      material_code: material.code,
      material_name: material.name,
      material_type: material.materialType,
      acquisition: material.acquisition,
      base_unit: material.baseUnit,
      purchase_lead_time_days: material.purchaseLeadTimeDays,
      manufacturing_lead_time_days: material.manufacturingLeadTimeDays,
      safety_stock: material.safetyStock,
      min_order_qty: material.minOrderQty,
      pack_multiple: material.packMultiple,
      fixed_lot: material.fixedLot,
      default_supplier_id: material.defaultSupplierId,
      is_sample: material.isSample,
      status: material.status,
    });
    count();
  }

  /* BOM */
  for (const version of BOM_VERSIONS) {
    upsert(connection, 'bom_version', ['version_id'], {
      version_id: version.versionId,
      organization_id: version.orgId,
      parent_material_id: version.parentMaterialId,
      version_no: version.versionNo,
      effective_from: version.effectiveFrom,
      effective_to: version.effectiveTo,
      is_sample: version.isSample,
    });
    count();
  }
  for (const line of BOM_LINES) {
    upsert(connection, 'bom_line', ['line_id'], {
      line_id: line.lineId,
      version_id: line.versionId,
      child_material_id: line.childMaterialId,
      usage: line.usage,
      scrap_rate: line.scrapRate,
      substitute_material_id: line.substituteMaterialId,
      substitute_ratio: line.substituteRatio,
      is_sample: line.isSample,
      /**
       * **故意不写 `offset_days`**（doc 33 · A-1 / doc 36 §A-1）：
       * 本函数既被迁移 0003 调用（此时 0019 的补列还没跑，写这列直接报
       * `table bom_line has no column named offset_days`——实测红过 30 个测试文件），
       * 也被迁移后的测试显式调用。两条路径都靠 0019 的 `NOT NULL DEFAULT 0` 回填，
       * 而 `dataset.ts` 的 `BOM_LINES[].offsetDays` 全是 0，两者同值。
       * 若将来示例库要带非 0 偏置，必须改成「迁移后再补写」而不是把列塞回 0003。
       */
    });
    count();
  }

  /* 预测批次与预测行（数量先按原始值写，冲销结果稍后回写） */
  for (const batch of FORECAST_BATCHES) {
    upsert(connection, 'forecast_batch', ['batch_id'], {
      batch_id: batch.batchId,
      organization_id: batch.orgId,
      batch_no: batch.batchNo,
      source: batch.source,
      source_batch: batch.sourceBatch,
      imported_at: batch.importedAt,
      operator: batch.operator,
      is_sample: batch.isSample,
    });
    count();
  }

  /* 运算参数 */
  upsert(connection, 'run_parameter', ['parameter_id'], {
    parameter_id: RUN_PARAMETERS.parameterId,
    organization_id: SAMPLE_ORG_ID,
    parameter_version: RUN_PARAMETERS.parameterVersion,
    horizon: RUN_PARAMETERS.horizon,
    plan_levels: RUN_PARAMETERS.planLevels,
    lot_sizing_rule: RUN_PARAMETERS.lotSizingRule,
    substitute_strategy: RUN_PARAMETERS.substituteStrategy,
    include_scrap: RUN_PARAMETERS.includeScrap,
    /**
     * **故意不写 `offset_backward_days` / `offset_forward_days`**（doc 33 · A-4）：
     * 本函数被迁移 0003 调用，那时 0020 / 0021 的补列还没跑。
     * 示例库口径就是「窗口关闭 = 同周桶冲销、期间批量关闭」，由 0020 的
     * `NOT NULL DEFAULT 0` 与 0021 的 `NOT NULL DEFAULT 'off'` 回填。
     */
    calendar_id: RUN_PARAMETERS.calendarId,
    created_at: SAMPLE_IMPORTED_AT,
  });
  count();

  /* 在制 / 在途 / 供应批次 */
  for (const row of WIP_ROWS) {
    upsert(connection, 'wip_ledger', ['line_id'], {
      line_id: row.lineId,
      organization_id: SAMPLE_ORG_ID,
      material_id: row.materialId,
      production_order_no: row.productionOrderNo,
      wip_qty: row.wipQty,
      expected_completion_date: row.expectedCompletionDate,
      is_sample: true,
    });
    count();
  }
  for (const row of IN_TRANSIT_ROWS) {
    upsert(connection, 'in_transit_ledger', ['line_id'], {
      line_id: row.lineId,
      organization_id: SAMPLE_ORG_ID,
      material_id: row.materialId,
      source_doc_no: row.sourceDocNo,
      in_transit_qty: row.inTransitQty,
      expected_arrival_date: row.expectedArrivalDate,
      is_sample: true,
    });
    count();
  }
  for (const row of SUPPLY_BATCH_ROWS) {
    upsert(connection, 'supply_batch', ['batch_id'], {
      batch_id: row.batchId,
      organization_id: SAMPLE_ORG_ID,
      material_id: row.materialId,
      batch_no: row.batchNo,
      supply_type: row.supplyType,
      qty: row.qty,
      expected_date: row.expectedDate,
      source_doc_no: row.sourceDocNo,
      is_sample: true,
    });
    count();
  }

  /* 快照头与库存快照行（只允许追加） */
  for (const snapshot of SNAPSHOTS) {
    insertIgnore(connection, 'snapshot_header', {
      snapshot_no: snapshot.snapshotNo,
      organization_id: SAMPLE_ORG_ID,
      snapshot_date: snapshot.snapshotDate,
      input_hash: inputHashOf(snapshot),
      created_at: snapshot.startedAt,
    });
    count();
    for (const [materialId, [onHand, inTransit, allocated]] of Object.entries(snapshot.inventory)) {
      insertIgnore(connection, 'inventory_snapshot_line', {
        line_id: `${snapshot.snapshotNo}-${materialId}`,
        snapshot_no: snapshot.snapshotNo,
        organization_id: SAMPLE_ORG_ID,
        material_id: materialId,
        on_hand: onHand,
        in_transit: inTransit,
        allocated: allocated,
        is_sample: true,
      });
      count();
    }
  }

  /* 逐快照实算并落计划结果 */
  const materialsById = new Map(MATERIALS.map((m) => [m.materialId, m] as const));
  const calendar = { exceptions: calendarExceptions() };
  const batchNoById = new Map(FORECAST_BATCHES.map((b) => [b.batchId, b.batchNo] as const));

  for (const snapshot of SNAPSHOTS) {
    const run = computeRun(snapshot);

    /* 需求行的冲销结果（同一份需求在各快照下相同，回写一次即可） */
    for (const line of run.orders) {
      upsert(connection, 'sales_order_line', ['line_id'], {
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
      });
      count();
    }
    for (const line of run.forecasts) {
      upsert(connection, 'forecast_line', ['line_id'], {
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
      count();
    }

    /* 运算任务与阶段事件 */
    upsert(connection, 'run_task', ['run_id'], {
      run_id: snapshot.runId,
      organization_id: SAMPLE_ORG_ID,
      snapshot_no: snapshot.snapshotNo,
      snapshot_date: snapshot.snapshotDate,
      input_hash: inputHashOf(snapshot),
      algorithm_version: SAMPLE_ALGORITHM_VERSION,
      parameter_version: SAMPLE_PARAMETER_VERSION,
      stage: 'completed',
      progress: 100,
      error_message: null,
      input_contains_sample_data: true,
      started_at: snapshot.startedAt,
      ended_at: snapshot.endedAt,
    });
    count();

    const stages = ['snapshot', 'offset', 'explode', 'net-requirement', 'kitting', 'completed'] as const;
    for (const stage of stages) {
      upsert(connection, 'stage_event', ['event_id'], {
        event_id: `${snapshot.runId}-EV-${stage}`,
        run_id: snapshot.runId,
        stage,
        started_at: snapshot.startedAt,
        ended_at: snapshot.endedAt,
        result: 'succeeded',
        error_code: null,
      });
      count();
    }

    /* 冲销明细（按快照固化，只允许追加） */
    for (const detail of run.details) {
      insertIgnore(connection, 'offset_detail', {
        detail_id: detail.detailId,
        run_id: detail.runId,
        order_line_id: detail.orderLineId,
        forecast_line_id: detail.forecastLineId,
        qty: detail.qty,
        sequence: detail.sequence,
        offset_at: detail.offsetAt,
      });
      count();
    }

    /* 计划订单
     *
     * docs/93 · PRD 10.3③ 排除规则：建议量 ≤ 0 不出计划行 —— 与 `runMrp.ts` 的
     * `if (item.suggestedQty <= 0) continue;` **同口径**（此前两条实算路径在这里漂移：
     * 内核跳过、示例播种照写，会留下一条建议量 0 的哑行）。
     * 跳过的物料**不进 `planIdOf`**，于是下游三处（最晚下单日 / 计划来源 / 展开路径 +
     * 需求池构成）都靠各自的 `if (!planId) continue` 自动跳过 → 不留指向空计划行的孤儿行
     * （PRD 10.2「无孤儿行」）。演示库当前 7 个物料在 4 个快照下净需求都 > 0，本条不改任何数字。
     */
    const planIdOf = new Map<string, string>();
    for (const material of run.exploded) {
      const entity = materialsById.get(material.materialId);
      if (!entity || material.suggestedQty <= 0) continue;
      const planId = `PL-${String(snapshot.seq).padStart(3, '0')}-${entity.code}`;
      planIdOf.set(material.materialId, planId);
    }

    const latestOrderDateOf = new Map<string, string>();
    for (const material of run.exploded) {
      const entity = materialsById.get(material.materialId);
      const demandDate = run.demandDateOf.get(material.materialId);
      const planId = planIdOf.get(material.materialId);
      if (!entity || !demandDate || !planId) continue;

      const latestOrderDate = backwardSchedule({
        demandDate,
        leadTimeDays: leadTimeOf(entity),
        calendar,
      });
      latestOrderDateOf.set(material.materialId, latestOrderDate);

      const planType =
        entity.materialType === 'finished' && material.level === 0
          ? 'mps'
          : entity.acquisition === 'self-made'
            ? 'self-made'
            : entity.acquisition === 'subcontract'
              ? 'subcontract'
              : 'purchase';

      const risks: string[] = [];
      if (entity.acquisition === 'purchase' && entity.defaultSupplierId === null) risks.push('缺少供应商');
      if (latestOrderDate < snapshot.snapshotDate) risks.push('已逾期');

      upsert(connection, 'plan_order', ['plan_id'], {
        plan_id: planId,
        run_id: snapshot.runId,
        organization_id: SAMPLE_ORG_ID,
        material_id: material.materialId,
        plan_type: planType,
        plan_level: material.level,
        gross_requirement: material.grossRequirement,
        on_hand: material.onHand,
        expected_receipt: material.inTransit,
        allocated: material.allocated,
        net_requirement: material.netRequirement,
        safety_stock: material.safetyStock,
        suggested_qty: material.suggestedQty,
        rounding_basis: material.roundingBasis,
        demand_date: demandDate,
        latest_order_date: latestOrderDate,
        suggested_supplier_id: entity.acquisition === 'purchase' ? entity.defaultSupplierId : null,
        risk_code: risks.length > 0 ? risks.join(',') : null,
        status: 'suggested',
        version: 1,
      });
      count();

      /* 问题（PRD 5.7.5：只展示，不提供审批或忽略） */
      for (const risk of risks) {
        upsert(connection, 'issue', ['issue_id'], {
          issue_id: `${snapshot.runId}-ISS-${material.materialId}-${risk}`,
          run_id: snapshot.runId,
          issue_code: risk,
          severity: risk === '已逾期' ? 'high' : 'medium',
          material_id: material.materialId,
          demand_qty: material.suggestedQty,
          path: planId,
          message: `${entity.code}（${entity.name}）${risk}：需求日 ${demandDate}，最晚下单日 ${latestOrderDate}。`,
        });
        count();
      }
    }

    /* 计划来源 + 展开路径 + 需求池构成明细 */
    for (const material of run.exploded) {
      const planId = planIdOf.get(material.materialId);
      if (!planId) continue;
      let sourceSeq = 0;

      for (const line of run.orders) {
        if (line.materialId !== material.materialId || line.status !== 'approved' || line.remainingQty <= 0) continue;
        sourceSeq += 1;
        // 计划来源按快照固化（只追加）：重跑用 INSERT OR IGNORE，不产生 UPDATE
        insertIgnore(connection, 'plan_source', {
          source_id: `${planId}-S${String(sourceSeq).padStart(3, '0')}`,
          plan_id: planId,
          source_type: 'independent-demand',
          source_doc_no: line.orderNo,
          parent_plan_id: null,
          usage: null,
          contribution: line.remainingQty,
        });
        count();
        insertIgnore(connection, 'demand_pool_component', {
          component_id: `${planId}-C${String(sourceSeq).padStart(3, '0')}`,
          organization_id: SAMPLE_ORG_ID,
          run_id: snapshot.runId,
          material_id: material.materialId,
          component_type: 'independent-demand',
          source_doc_no: line.orderNo,
          parent_plan_id: null,
          usage: null,
          contribution: line.remainingQty,
          period: line.deliveryDate,
          created_at: snapshot.startedAt,
        });
        count();
      }

      for (const line of run.forecasts) {
        if (line.materialId !== material.materialId || line.remainingQty <= 0) continue;
        sourceSeq += 1;
        const batchNo = batchNoById.get(line.batchId) ?? line.batchId;
        insertIgnore(connection, 'plan_source', {
          source_id: `${planId}-S${String(sourceSeq).padStart(3, '0')}`,
          plan_id: planId,
          source_type: 'independent-demand',
          source_doc_no: batchNo,
          parent_plan_id: null,
          usage: null,
          contribution: line.remainingQty,
        });
        count();
        insertIgnore(connection, 'demand_pool_component', {
          component_id: `${planId}-C${String(sourceSeq).padStart(3, '0')}`,
          organization_id: SAMPLE_ORG_ID,
          run_id: snapshot.runId,
          material_id: material.materialId,
          component_type: 'independent-demand',
          source_doc_no: batchNo,
          parent_plan_id: null,
          usage: null,
          contribution: line.remainingQty,
          period: line.weekBucketStart,
          created_at: snapshot.startedAt,
        });
        count();
      }

      for (const contribution of material.contributions) {
        const parentPlanId = planIdOf.get(contribution.parentMaterialId);
        if (!parentPlanId) continue;
        sourceSeq += 1;
        insertIgnore(connection, 'plan_source', {
          source_id: `${planId}-S${String(sourceSeq).padStart(3, '0')}`,
          plan_id: planId,
          source_type: 'upstream-explosion',
          source_doc_no: null,
          parent_plan_id: parentPlanId,
          usage: contribution.usage,
          contribution: contribution.contribution,
        });
        count();

        insertIgnore(connection, 'explosion_path', {
          path_id: `${planId}-X${String(sourceSeq).padStart(3, '0')}`,
          run_id: snapshot.runId,
          parent_plan_id: parentPlanId,
          child_plan_id: planId,
          level: material.level,
          usage: contribution.usage,
          scrap_rate: contribution.scrapRate,
          contribution: contribution.contribution,
          bom_version_no: contribution.bomVersionNo,
        });
        count();

        insertIgnore(connection, 'demand_pool_component', {
          component_id: `${planId}-C${String(sourceSeq).padStart(3, '0')}`,
          organization_id: SAMPLE_ORG_ID,
          run_id: snapshot.runId,
          material_id: material.materialId,
          component_type: 'upstream-explosion',
          source_doc_no: null,
          parent_plan_id: parentPlanId,
          usage: contribution.usage,
          contribution: contribution.contribution,
          period: run.demandDateOf.get(contribution.parentMaterialId) ?? null,
          created_at: snapshot.startedAt,
        });
        count();
      }
    }

    /* 齐套结果 */
    const kittingRows = run.exploded.map((material) => ({
      materialId: material.materialId,
      demandQty: material.suggestedQty,
      supply: {
        onHand: material.onHand,
        purchaseInTransit: material.inTransit,
        productionWip: 0,
        internalConfirmedPlan: 0,
      },
    }));
    const parentsOf = new Map<string, { parentMaterialId: string; usage: number }[]>();
    for (const material of run.exploded) {
      for (const contribution of material.contributions) {
        const list = parentsOf.get(material.materialId) ?? [];
        list.push({ parentMaterialId: contribution.parentMaterialId, usage: contribution.usage });
        parentsOf.set(material.materialId, list);
      }
    }
    for (const row of rollUpShortages(kittingRows, parentsOf, run.demandDateOf)) {
      insertIgnore(connection, 'kitting_result', {
        kitting_id: `${snapshot.runId}-KIT-${row.materialId}`,
        run_id: snapshot.runId,
        material_id: row.materialId,
        demand_qty: row.demandQty,
        supply_qty: row.supplyQty,
        shortage_qty: row.shortageQty,
        shortage_demand_date: row.shortageDemandDate,
        affected_parent_material_id: row.affectedParentMaterialId,
      });
      count();
    }
  }

  /* 引导进度：示例数据已载入，但不自动触发运算（PRD 5.1.4 / `08` 章 §6.2 ⑩） */
  let progress = createProgress(SAMPLE_ORG_ID, PRODUCT_LINE, SAMPLE_IMPORTED_AT, SAMPLE_OPERATOR);
  for (const stepId of ['setup-progress', 'org-init', 'masterdata-source', 'sample-data-load']) {
    progress = completeStep(progress, PRODUCT_LINE, stepId, '示例数据集已载入。', [], SAMPLE_IMPORTED_AT, SAMPLE_OPERATOR);
  }
  const stepStatus: Record<string, { status: string; criteriaSummary: string | null }> = {};
  for (const [stepId, state] of progress.steps) {
    stepStatus[stepId] = { status: state.status, criteriaSummary: state.criteriaSummary };
  }
  upsert(connection, 'setup_progress', ['organization_id'], {
    organization_id: SAMPLE_ORG_ID,
    setup_version: SETUP_VERSION,
    phase: progress.phase,
    current_step: progress.currentStep,
    step_status: JSON.stringify(stepStatus),
    sample_data_loaded: true,
    started_at: progress.startedAt,
    updated_at: progress.updatedAt,
    completed_at: progress.completedAt,
    operator: progress.operator,
  });
  count();

  /* 引导任务：示例数据载入（按幂等键去重） */
  upsert(connection, 'setup_task', ['task_id'], {
    task_id: 'TASK-SAMPLE-LOAD-ORG-HZ',
    organization_id: SAMPLE_ORG_ID,
    task_type: 'sample-data-load',
    related_step: 'sample-data-load',
    status: 'succeeded',
    progress: 100,
    total_count: rowCount,
    done_count: rowCount,
    idempotency_key: 'sample-data-load:ORG-HZ',
    error_code: null,
    error_detail: null,
    started_at: SAMPLE_IMPORTED_AT,
    ended_at: SAMPLE_IMPORTED_AT,
  });
  count();

  /* 审计：示例数据载入留痕（操作人显式标注为示例种子，不冒充真实账号） */
  insertIgnore(connection, 'audit_log', {
    audit_id: 'AUDIT-SAMPLE-LOAD-ORG-HZ',
    organization_id: SAMPLE_ORG_ID,
    operator: SAMPLE_OPERATOR,
    object_type: 'sample_dataset',
    object_id: SAMPLE_ORG_ID,
    before_value: null,
    after_value: '示例数据集载入（全部行 is_sample = 1）',
    operated_at: SAMPLE_IMPORTED_AT,
  });
  count();

  return { rowCount };
}
