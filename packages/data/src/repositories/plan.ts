/**
 * 计划结果仓储 —— 计划订单 / 计划来源 / 展开路径 / 齐套结果 / 问题。
 *
 * 计划订单的返回形状与 `@mrp/api-client` 的 `PlanOrder` 结构兼容
 * （`inTransit` 对应表里的「预计入库」，`roundingBasis` / `riskCode` 为可空文本）。
 * 计划来源 / 展开路径 / 齐套结果按快照固化，**只允许追加**。
 *
 * docs/91 · M2（迁移 0013）：`plan_order` 多了 5 个生命周期列，本仓储负责三件事 ——
 *  ① 读出来（`voided` / `void_reason` / `voided_by` / `voided_at` / `superseded_by`）；
 *  ② 「当前版」口径：清单类查询一律排除被取代的历史版（`superseded_by IS NULL`），
 *     历史版经 `listRevisions()` 显式取（PRD 6.4「保留旧版本」不是「混在清单里」）；
 *  ③ 写留痕：`voidOrder()`（作废，不可恢复）与 `markSuperseded()`（旧版被取代）。
 *     新版本行的落库复用既有 `insert()` / `save()`，**不新增写通道**。
 */
import { BaseRepository, toBool, toNullableNumber, toNullableString, toNumber } from './base';
import { DomainError } from '@mrp/core';

export type PlanType = 'mps' | 'self-made' | 'purchase' | 'subcontract';
export type PlanStatus = 'suggested' | 'pending-review' | 'confirmed' | 'released' | 'closed';

export interface PlanOrderRecord {
  readonly planId: string;
  readonly runId: string;
  readonly orgId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly planType: PlanType;
  readonly planLevel: number;
  readonly grossRequirement: number;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  readonly netRequirement: number;
  readonly safetyStock: number;
  readonly suggestedQty: number;
  readonly roundingBasis: string;
  /** 本行提前期依据（0022 补列，doc 38 §3）；历史行为 null，不回填推断值 */
  readonly schedulingBasis?: string | null;
  /** 建议锁定标记（0024）：`true` = 重算不覆盖本行的量与日期 */
  readonly locked?: boolean;
  /** 0029（批30 · A-03）：审批确认数量；NULL / 缺省 = 未走部分确认（语义同整条确认） */
  readonly confirmedQty?: number | null;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly suggestedSupplierId: string | null;
  readonly riskCode: string | null;
  readonly status: PlanStatus;
  readonly version: number;
  /* ── 0013 补列（全部可选：运算与种子数据不产出它们，落库走列默认值） ── */
  /** 作废标记（PRD 6.4：终态且不可恢复）；旧行默认 false */
  readonly voided?: boolean;
  readonly voidReason?: string | null;
  readonly voidedBy?: string | null;
  readonly voidedAt?: string | null;
  /** 被哪一行的新版本取代；`null` = 当前版（PRD 6.4：生成新版本，保留旧版本） */
  readonly supersededBy?: string | null;
}

const PLAN_SELECT = `
  SELECT p.*, m.material_code AS material_code, m.material_name AS material_name
    FROM plan_order p
    LEFT JOIN material m ON m.material_id = p.material_id`;

/** 「当前版」谓词：历史版（被取代）不进清单（0013 起 `superseded_by` 恒存在） */
const CURRENT_VERSION = 'p.superseded_by IS NULL';

export class PlanOrderRepository extends BaseRepository {
  findById(planId: string): PlanOrderRecord | undefined {
    const row = this.selectOne(`${PLAN_SELECT} WHERE p.plan_id = ?`, [planId]);
    return row ? mapPlanOrder(row) : undefined;
  }

  /** 清单：只回当前版（历史版走 `listRevisions`） */
  listByRun(runId: string): PlanOrderRecord[] {
    return this.selectAll(
      `${PLAN_SELECT} WHERE p.run_id = ? AND ${CURRENT_VERSION} ORDER BY p.plan_level, p.plan_id`,
      [runId],
    ).map(mapPlanOrder);
  }

  /** 某运算某物料的**当前版**计划行（0013 起同运算同物料可以有多版，故必须限定当前版） */
  listByRunMaterial(runId: string, materialId: string): PlanOrderRecord | undefined {
    const row = this.selectOne(
      `${PLAN_SELECT} WHERE p.run_id = ? AND p.material_id = ? AND ${CURRENT_VERSION}`,
      [runId, materialId],
    );
    return row ? mapPlanOrder(row) : undefined;
  }

  /**
   * 版本链（PRD 6.4「保留旧版本」的读取入口）：同运算同物料的全部版本，旧版在前。
   * 旧版行由 `superseded_by` 指向它的下一版，故按 `version` 升序即是时间序。
   */
  listRevisions(runId: string, materialId: string): PlanOrderRecord[] {
    return this.selectAll(
      `${PLAN_SELECT} WHERE p.run_id = ? AND p.material_id = ? ORDER BY p.version, p.plan_id`,
      [runId, materialId],
    ).map(mapPlanOrder);
  }

  insert(record: PlanOrderRecord): void {
    this.insertIgnore('plan_order', toPlanOrderRow(record));
  }

  save(record: PlanOrderRecord): void {
    this.upsert('plan_order', ['plan_id'], toPlanOrderRow(record));
  }

  /**
   * 状态流转（PRD 6.1）：版本号递增。
   * 批30 · A-03：给出 `expectVersion` 时按**原子 CAS**（`AND version = 期望值`）流转——
   * 并发两个动作读同一前值，仅一个匹配成功；未命中（0 行）抛 CONFLICT，状态不前进。
   */
  changeStatus(planId: string, status: PlanStatus, expectVersion?: number): void {
    if (expectVersion === undefined) {
      this.execute(`UPDATE plan_order SET status = ?, version = version + 1 WHERE plan_id = ?`, [status, planId]);
      return;
    }
    const result = this.connection.run(
      `UPDATE plan_order SET status = ?, version = version + 1 WHERE plan_id = ? AND version = ?`,
      [status, planId, expectVersion],
    );
    if (result.changes === 0) {
      throw new DomainError(
        'CONFLICT',
        `计划订单 ${planId} 已被并发操作（期望版本 ${expectVersion} 不在库）；请刷新后重试，避免覆盖他人结果。`,
        { planId, expectVersion },
      );
    }
  }

  /**
   * 批30 · A-03：审批确认数量持久化（随计划版本；在状态流转同一事务内调用——
   * 状态流转的版本 CAS 已拦住并发，本写入不再重复判版本）。
   */
  saveConfirmedQty(planId: string, confirmedQty: number | null): void {
    this.execute(`UPDATE plan_order SET confirmed_qty = ? WHERE plan_id = ?`, [confirmedQty, planId]);
  }

  /**
   * 作废落库（PRD 6.4「仅建议与待审核可作废，**不可恢复**；记录作废原因与操作人」）。
   *
   * **不提供撤销方法** —— 「不可恢复」是 PRD 原词，写一个 `unvoid` 就是开后门。
   * 进入边判定（只认建议 / 待审核）在领域层 `assertPlanOrderTransition`，本方法只负责落库。
   */
  voidOrder(planId: string, patch: { reason: string; operator: string; at: string }): void {
    this.execute(
      `UPDATE plan_order SET voided = 1, void_reason = ?, voided_by = ?, voided_at = ? WHERE plan_id = ?`,
      [patch.reason, patch.operator, patch.at, planId],
    );
  }

  /**
   * 标记旧版被新版本取代（PRD 6.4：旧版**保留不删**，只打标记）。
   * 已是历史版（`superseded_by` 非空）时**不覆盖**：一行的下一版只有一个，
   * 覆盖会抹掉版本链，故用 `WHERE superseded_by IS NULL` 收口，重复调用幂等。
   */
  /**
   * 锁定 / 解锁落库（doc 41 · A-5 / PRD 6.4）：**只改 `locked` 一个布尔**，
   * 不碰 `status` 与 `version`——锁定不是状态迁移（裁决 C-1：不进 6.1 状态机）。
   * 带 `organization_id` 谓词（PRD 2.6 数据范围，跨组织不得改到别人的行），
   * 返回受影响行数，0 行由用例如实报「未变更」而不是假装成功。
   */
  setLock(planId: string, orgId: string, locked: boolean): number {
    const result = this.connection.run(
      `UPDATE plan_order SET locked = ? WHERE plan_id = ? AND organization_id = ?`,
      [locked ? 1 : 0, planId, orgId],
    );
    return result.changes;
  }

  markSuperseded(planId: string, newPlanId: string): void {
    this.execute(
      `UPDATE plan_order SET superseded_by = ? WHERE plan_id = ? AND superseded_by IS NULL`,
      [newPlanId, planId],
    );
  }
}

function toPlanOrderRow(record: PlanOrderRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    plan_id: record.planId,
    run_id: record.runId,
    organization_id: record.orgId,
    material_id: record.materialId,
    plan_type: record.planType,
    plan_level: record.planLevel,
    gross_requirement: record.grossRequirement,
    on_hand: record.onHand,
    expected_receipt: record.inTransit,
    allocated: record.allocated,
    net_requirement: record.netRequirement,
    safety_stock: record.safetyStock,
    suggested_qty: record.suggestedQty,
    rounding_basis: record.roundingBasis,
    demand_date: record.demandDate,
    latest_order_date: record.latestOrderDate,
    suggested_supplier_id: record.suggestedSupplierId,
    risk_code: record.riskCode,
    status: record.status,
    version: record.version,
  };
  // 0013 补列：**只在记录携带时写入**。
  // 无条件写入会把 `undefined` 经 `toParam` 变成 NULL，`save()` 的 DO UPDATE 就会
  // 把既有的作废留痕与版本链**抹掉**（静默数据丢失），故这里必须按「携带才写」收口。
  if (record.voided !== undefined) row['voided'] = record.voided;
  if (record.voidReason !== undefined) row['void_reason'] = record.voidReason;
  if (record.voidedBy !== undefined) row['voided_by'] = record.voidedBy;
  if (record.voidedAt !== undefined) row['voided_at'] = record.voidedAt;
  if (record.supersededBy !== undefined) row['superseded_by'] = record.supersededBy;
  // 0022 补列：**携带才写**（同上方 0013 的口径，避免 DO UPDATE 抹掉既有值）
  if (record.schedulingBasis !== undefined) row['scheduling_basis'] = record.schedulingBasis;
  // 0024 补列：同样**携带才写**——锁定是计划员的显式动作，
  // 后续任何一次不带该字段的写入（如变更生成新版的复制行）都不得把锁定状态悄悄清掉
  if (record.locked !== undefined) row['locked'] = record.locked ? 1 : 0;
  // 0029 补列（批30 · A-03）：确认数量随计划版本持久化，同样**携带才写**
  if (record.confirmedQty !== undefined) row['confirmed_qty'] = record.confirmedQty;
  return row;
}

function mapPlanOrder(row: Record<string, unknown>): PlanOrderRecord {
  return {
    planId: String(row.plan_id),
    runId: String(row.run_id),
    orgId: String(row.organization_id),
    materialId: String(row.material_id),
    materialCode: String(row.material_code ?? ''),
    materialName: String(row.material_name ?? ''),
    planType: String(row.plan_type) as PlanType,
    planLevel: toNumber(row.plan_level),
    grossRequirement: toNumber(row.gross_requirement),
    onHand: toNumber(row.on_hand),
    inTransit: toNumber(row.expected_receipt),
    allocated: toNumber(row.allocated),
    netRequirement: toNumber(row.net_requirement),
    safetyStock: toNumber(row.safety_stock),
    suggestedQty: toNumber(row.suggested_qty),
    roundingBasis: String(row.rounding_basis ?? ''),
    // 历史行 / 只读挂载旧库：列不存在或为 NULL → null（不伪造依据）
    schedulingBasis:
      row.scheduling_basis === null || row.scheduling_basis === undefined || String(row.scheduling_basis) === ''
        ? null
        : String(row.scheduling_basis),
    demandDate: String(row.demand_date),
    latestOrderDate: String(row.latest_order_date),
    suggestedSupplierId: toNullableString(row.suggested_supplier_id),
    riskCode: toNullableString(row.risk_code),
    status: String(row.status) as PlanStatus,
    version: toNumber(row.version),
    voided: toBool(row.voided),
    voidReason: toNullableString(row.void_reason),
    voidedBy: toNullableString(row.voided_by),
    voidedAt: toNullableString(row.voided_at),
    supersededBy: toNullableString(row.superseded_by),
    // 0024 之前的库 / 未写该列的行：读回 false（未锁定），不因为缺列报错
    locked: toBool(row.locked),
    // 0029（批30 · A-03）：确认数量；0029 之前的库缺列 / NULL → undefined（未走部分确认语义）
    ...(row.confirmed_qty === null || row.confirmed_qty === undefined ? {} : { confirmedQty: toNumber(row.confirmed_qty) }),
  };
}

/* ───────────── 计划来源（只追加） ───────────── */

export interface PlanSourceRecord {
  readonly sourceId: string;
  readonly planId: string;
  readonly sourceType: 'independent-demand' | 'upstream-explosion';
  readonly sourceDocNo: string | null;
  readonly parentPlanId: string | null;
  readonly usage: number | null;
  readonly contribution: number;
}

export class PlanSourceRepository extends BaseRepository {
  listByPlan(planId: string): PlanSourceRecord[] {
    return this.selectAll(`SELECT * FROM plan_source WHERE plan_id = ? ORDER BY source_id`, [planId]).map(
      mapPlanSource,
    );
  }

  append(record: PlanSourceRecord): void {
    this.insertIgnore('plan_source', {
      source_id: record.sourceId,
      plan_id: record.planId,
      source_type: record.sourceType,
      source_doc_no: record.sourceDocNo,
      parent_plan_id: record.parentPlanId,
      usage: record.usage,
      contribution: record.contribution,
    });
  }

  archiveByPlan(planId: string, archiveFile: string): { archived: number; deleted: number } {
    return this.archive('plan_source', 'plan_id = ?', [planId], archiveFile);
  }
}

function mapPlanSource(row: Record<string, unknown>): PlanSourceRecord {
  return {
    sourceId: String(row.source_id),
    planId: String(row.plan_id),
    sourceType: String(row.source_type) as PlanSourceRecord['sourceType'],
    sourceDocNo: toNullableString(row.source_doc_no),
    parentPlanId: toNullableString(row.parent_plan_id),
    usage: toNullableNumber(row.usage),
    contribution: toNumber(row.contribution),
  };
}

/* ───────────── 逐单占用登记（0025，只追加） ───────────── */

/**
 * `plan_allocation_source` 的记录形状（迁移 0025 / PRD 5.7.3 · doc 53 · O7b）。
 * 与 core 端口 `PlanAllocationSourceRecord` 同字段；本层不引端口类型是既有约定
 * （数据层自带记录定义，端口在装配处对齐）。
 */
export interface PlanAllocationSourceRecord {
  readonly allocationId: string;
  readonly orgId: string;
  readonly materialId: string;
  readonly runId: string;
  readonly snapshotNo: string;
  readonly planId: string | null;
  readonly occupationKind: 'inventory-allocation';
  readonly docType: 'sales-order' | 'forecast' | 'unknown';
  readonly docNo: string;
  /** 空串 = 无行号（预测批次）；不用 null，唯一索引在两版方言对 NULL 的处理不一致 */
  readonly docLineNo: string;
  readonly occupiedQty: number;
  readonly needDate: string | null;
  readonly ruleId: string;
  readonly basis: string;
  readonly occupiedAt: string;
}

export class PlanAllocationSourceRepository extends BaseRepository {
  /**
   * 登记落库。
   * 这里**故意不用 `insertIgnore`**：同一轮同一张单同一行登记两次就是程序 bug，
   * 撞唯一索引必须当场失败（宁可报错也不要库里躺着两份占用数）。
   * 只追加由 `APPEND_ONLY_TABLE_NAMES` 守卫兜住 UPDATE / DELETE（与 `plan_source` 同形）。
   */
  append(record: PlanAllocationSourceRecord): void {
    this.execute(
      `INSERT INTO plan_allocation_source
        (allocation_id, organization_id, material_id, run_id, snapshot_no, plan_id,
         occupation_kind, doc_type, doc_no, doc_line_no, occupied_qty, need_date,
         rule_id, basis, occupied_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.allocationId,
        record.orgId,
        record.materialId,
        record.runId,
        record.snapshotNo,
        record.planId,
        record.occupationKind,
        record.docType,
        record.docNo,
        record.docLineNo,
        record.occupiedQty,
        record.needDate,
        record.ruleId,
        record.basis,
        record.occupiedAt,
      ],
    );
  }

  /** 按计划行回读（A-8 视图入口）；无登记返回空数组，由视图判定回退摊分 */
  listByPlan(planId: string): PlanAllocationSourceRecord[] {
    return this.selectAll(
      `SELECT * FROM plan_allocation_source WHERE plan_id = ? ORDER BY occupied_qty DESC, doc_no, doc_line_no`,
      [planId],
    ).map(mapPlanAllocationSource);
  }

  /** 按运算 + 物料回读（同一物料的多个计划行共用同一份登记，重放比对用） */
  listByRunMaterial(runId: string, materialId: string): PlanAllocationSourceRecord[] {
    return this.selectAll(
      `SELECT * FROM plan_allocation_source WHERE run_id = ? AND material_id = ?
        ORDER BY occupied_qty DESC, doc_no, doc_line_no`,
      [runId, materialId],
    ).map(mapPlanAllocationSource);
  }

  countByRun(runId: string): number {
    return this.countOf('plan_allocation_source', 'run_id = ?', [runId]);
  }

  archiveByPlan(planId: string, archiveFile: string): { archived: number; deleted: number } {
    return this.archive('plan_allocation_source', 'plan_id = ?', [planId], archiveFile);
  }
}

function mapPlanAllocationSource(row: Record<string, unknown>): PlanAllocationSourceRecord {
  return {
    allocationId: String(row.allocation_id),
    orgId: String(row.organization_id),
    materialId: String(row.material_id),
    runId: String(row.run_id),
    snapshotNo: String(row.snapshot_no),
    planId: toNullableString(row.plan_id),
    occupationKind: String(row.occupation_kind) as PlanAllocationSourceRecord['occupationKind'],
    docType: String(row.doc_type) as PlanAllocationSourceRecord['docType'],
    docNo: String(row.doc_no),
    // 空串原样读回（不要 `toNullableString`：无行号就是空串，NULL 是脏数据）
    docLineNo: String(row.doc_line_no ?? ''),
    occupiedQty: toNumber(row.occupied_qty),
    needDate: toNullableString(row.need_date),
    ruleId: String(row.rule_id),
    basis: String(row.basis),
    occupiedAt: String(row.occupied_at),
  };
}

/* ───────────── 展开路径（只追加） ───────────── */

export interface ExplosionPathRecord {
  readonly pathId: string;
  readonly runId: string;
  readonly parentPlanId: string;
  readonly childPlanId: string;
  readonly level: number;
  readonly usage: number;
  readonly scrapRate: number;
  readonly contribution: number;
  readonly bomVersionNo: string;
}

export class ExplosionPathRepository extends BaseRepository {
  listByRun(runId: string): ExplosionPathRecord[] {
    return this.selectAll(`SELECT * FROM explosion_path WHERE run_id = ? ORDER BY level, path_id`, [runId]).map(
      mapExplosionPath,
    );
  }

  append(record: ExplosionPathRecord): void {
    this.insertIgnore('explosion_path', {
      path_id: record.pathId,
      run_id: record.runId,
      parent_plan_id: record.parentPlanId,
      child_plan_id: record.childPlanId,
      level: record.level,
      usage: record.usage,
      scrap_rate: record.scrapRate,
      contribution: record.contribution,
      bom_version_no: record.bomVersionNo,
    });
  }

  archiveRun(runId: string, archiveFile: string): { archived: number; deleted: number } {
    return this.archive('explosion_path', 'run_id = ?', [runId], archiveFile);
  }
}

function mapExplosionPath(row: Record<string, unknown>): ExplosionPathRecord {
  return {
    pathId: String(row.path_id),
    runId: String(row.run_id),
    parentPlanId: String(row.parent_plan_id),
    childPlanId: String(row.child_plan_id),
    level: toNumber(row.level),
    usage: toNumber(row.usage),
    scrapRate: toNumber(row.scrap_rate),
    contribution: toNumber(row.contribution),
    bomVersionNo: String(row.bom_version_no),
  };
}

/* ───────────── 齐套结果（只追加） ───────────── */

export interface KittingResultRecord {
  readonly kittingId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly demandQty: number;
  readonly supplyQty: number;
  readonly shortageQty: number;
  readonly shortageDemandDate: string | null;
  readonly affectedParentMaterialId: string | null;
}

export class KittingResultRepository extends BaseRepository {
  listByRun(runId: string): KittingResultRecord[] {
    return this.selectAll(`SELECT * FROM kitting_result WHERE run_id = ? ORDER BY material_id`, [runId]).map(
      mapKitting,
    );
  }

  listShortages(runId: string): KittingResultRecord[] {
    return this.selectAll(
      `SELECT * FROM kitting_result WHERE run_id = ? AND shortage_qty > 0 ORDER BY material_id`,
      [runId],
    ).map(mapKitting);
  }

  append(record: KittingResultRecord): void {
    this.insertIgnore('kitting_result', {
      kitting_id: record.kittingId,
      run_id: record.runId,
      material_id: record.materialId,
      demand_qty: record.demandQty,
      supply_qty: record.supplyQty,
      shortage_qty: record.shortageQty,
      shortage_demand_date: record.shortageDemandDate,
      affected_parent_material_id: record.affectedParentMaterialId,
    });
  }

  archiveRun(runId: string, archiveFile: string): { archived: number; deleted: number } {
    return this.archive('kitting_result', 'run_id = ?', [runId], archiveFile);
  }
}

function mapKitting(row: Record<string, unknown>): KittingResultRecord {
  return {
    kittingId: String(row.kitting_id),
    runId: String(row.run_id),
    materialId: String(row.material_id),
    demandQty: toNumber(row.demand_qty),
    supplyQty: toNumber(row.supply_qty),
    shortageQty: toNumber(row.shortage_qty),
    shortageDemandDate: toNullableString(row.shortage_demand_date),
    affectedParentMaterialId: toNullableString(row.affected_parent_material_id),
  };
}

/* ───────────── 问题 ───────────── */

export interface IssueRecord {
  readonly issueId: string;
  readonly runId: string;
  readonly issueCode: string;
  readonly severity: 'high' | 'medium' | 'low';
  readonly materialId: string | null;
  readonly demandQty: number | null;
  readonly path: string | null;
  readonly message: string;
}

export class IssueRepository extends BaseRepository {
  listByRun(runId: string): IssueRecord[] {
    return this.selectAll(`SELECT * FROM issue WHERE run_id = ? ORDER BY severity, issue_id`, [runId]).map(mapIssue);
  }

  save(record: IssueRecord): void {
    this.upsert('issue', ['issue_id'], {
      issue_id: record.issueId,
      run_id: record.runId,
      issue_code: record.issueCode,
      severity: record.severity,
      material_id: record.materialId,
      demand_qty: record.demandQty,
      path: record.path,
      message: record.message,
    });
  }
}

function mapIssue(row: Record<string, unknown>): IssueRecord {
  return {
    issueId: String(row.issue_id),
    runId: String(row.run_id),
    issueCode: String(row.issue_code),
    severity: String(row.severity) as IssueRecord['severity'],
    materialId: toNullableString(row.material_id),
    demandQty: toNullableNumber(row.demand_qty),
    path: toNullableString(row.path),
    message: String(row.message),
  };
}
