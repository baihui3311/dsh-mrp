/**
 * 计划订单生命周期编排 —— docs/91 · M2 主体（A-4 / A-5 / A-6）。
 *
 * PRD 依据：6.1（单据状态机 · 图 7）、6.2（下推与选单关系）、6.3（审批与权限矩阵）、
 * 6.4（变更、版本与审计）、09（一致性：计划确认与状态流转在同一事务内）、3.6（出向两行）。
 *
 * 本模块把 M1 收成纯函数的三件东西**接上落库**，并补上 M1 明令留到 M2 的两条支线：
 *
 * | 动作 | 进入边（PRD 6.1） | 落库口 | 审计 objectType |
 * |---|---|---|---|
 * | 提交确认 submit | 建议 → 待审核 | `updateOrderStatus` | `plan-submit` |
 * | 审批通过 approve | 待审核 → 已确认 | `updateOrderStatus` | `plan-approve` |
 * | 驳回 reject | 待审核 → 建议 | `updateOrderStatus` | `plan-reject` |
 * | 作废 void | 建议/待审核 → 已作废 | `voidOrder`（**不可恢复**） | `plan-void` |
 * | 投放 release | 已确认 → 已投放 | `updateOrderStatus` + 下推 + 出向队列 | `plan-release` |
 * | 变更 change | 已确认 → 新版本 | `markSuperseded` + `appendOrders` | `plan-change` |
| 强制关闭 force-close | 已投放 → 已关闭 | `UnitOfWork.changePlanStatus`（唯一状态流转实现） | `plan-force-close` |
 *
 * 六条硬口径（都是本轮验收点，改动前请先读 docs/91）：
 *
 * ① **进入边判定只有一份**：一律走 `domain/plan/planOrderStatus.ts` 的
 *    `assertPlanOrderTransition()`，本文件不写任何 `status === 'x'` 的字面量进入边判定。
 *    `:confirm` 改造前是裸 `updateOrderStatus(id, 'confirmed')`（不做进入边判定），
 *    现已收成 `approve` 动作 —— 6.1 里进入「已确认」的唯一一条边是「待审核 → 审批通过」，
 *    所以确认必须是**两段**：计划员提交（建议 → 待审核）+ 审批人审批通过（待审核 → 已确认）。
 *
 * ② **状态流转与留痕同事务**（PRD 09 / A-5）：写库与审计都包在
 *    `UnitOfWork.transaction()` 里，任一步抛错整体回滚 —— 状态不会被单独落下去。
 *    事务体内**不得做外部 IO**（真实 ERP 外呼属 M4 适配器）：适配器里的仓储方法
 *    内部全是同步 SQL，`await` 只让出微任务，不会在 BEGIN 期间被别的请求插入。
 *
 * ③ **不创建采购订单**（PRD 3.6 出向两行 + 验收③硬口径）：出向队列的 `sourceType`
 *    只有 `plan-order` 与 `purchase-requisition` 两值（领域枚举写死，没有第三值），
 *    本文件不产生任何「采购订单」对象；采购层的下推终点是**请购建议**，不是采购订单。
 *
 * ④ **下推数量控制在领域层收口**（PRD 6.2）：拆分经 `buildDischargeRows()` 校验，
 *    合计超过建议量一律拒绝，不截断、不静默少下推；本文件只负责编号、落库与出向登记。
 *
 * ⑤ **变更保留旧版本**（PRD 6.4）：新版**新增一行**，旧版不更新不删除、只打
 *    `superseded_by` 标记。落库顺序是硬约束 —— **先标记旧版、再插新版**，
 *    否则 0013 的「当前版唯一」过滤索引会让新版插不进去。
 *
 * ⑥ **缺件不假装**：`dischargeRepo` / `erpOutboundRepo` 未注入时，投放**只流转状态**，
 *    并在返回值 `warnings` 里显式写明「未生成下游单据 / 未生成待回写记录」。
 *
 * 「强制关闭」自 docs/97 · M3（T-2）起也收进本用例：路由只做接入层的参数读取与只读守卫，
 * 进入边 / 原因必填 / 状态 + 版本 + 审计 / 事务回滚全部走 `executePlanAction`，
 * 与其余六个动作共用一份实现。既有 `p04ForceClose.test.ts` 的假件形状随之为
 * `unitOfWork` 补上 `changePlanStatus`（断言一条未改）。
 */
import { DomainError } from '../../domain/errors/codes';
import {
  PLAN_ORDER_ACTION_LABELS,
  PLAN_ORDER_VOIDED,
  assertPlanOrderTransition,
  createPlanOrderRevision,
  findTransition,
  type PlanOrderAction,
  type PlanOrderChangeRecord,
  type PlanOrderLifecycle,
  type PlanOrderTransition,
} from '../../domain/plan/planOrderStatus';
/* A-6：下推关系与数量控制的唯一一份在领域层（PRD 6.2），本文件不抄字面量映射 */
import {
  buildDischargeRows,
  planDischargeType,
  type DischargeRowDraft,
  type DischargeSplit,
} from '../../domain/plan/discharge';
import type {
  AuditRepo,
  DischargeDocRepo,
  DischargeRepo,
  ErpOutboundQueueRecord,
  ErpOutboundRepo,
  IdGenerator,
  PlanDischargeRecord,
  PlanOrderRecord,
  ProductionOrderRecord,
  PurchaseRequisitionRecord,
  PlanRepo,
  RunRepo,
  UnitOfWork,
} from '../ports/repositories';
/* doc 44 · O5 必须修 #2：「这把锁会不会生效」的判定与基准选取都复用领域层那一份，不在写入侧另写条件 */
import { lockBaselineRejection } from '../../domain/plan/planLock';
import { selectLatestCompletedRunFrom } from '../../domain/plan/priorRun';

/* ───────────── 依赖 ───────────── */

export interface PlanLifecycleDeps {
  readonly planRepo: PlanRepo;
  readonly auditRepo: AuditRepo;
  /** A-5：状态流转 + 落库 + 留痕的事务边界 */
  readonly unitOfWork: UnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: { now(): Date };
  /**
   * doc 44 · O5 必须修 #2：锁定要核对「该行是否属于本组织最近一轮已完成运算」，
   * 故给 `setPlanOrderLock` 一条**只读**运算清单通道。可选口径与下面两条仓储一致：
   * 缺省时**不静默跳过**，而是在 `warnings` 里明说这条没核对过
   * （装配层 `packages/server/src/routes/index.ts` 的 `planLifecycle()` 两条入口都传）。
   */
  readonly runRepo?: RunRepo;
  /** A-6 下推落库；缺省时投放只流转状态并显式告警 */
  readonly dischargeRepo?: DischargeRepo;
  /**
   * doc 88 · 投放生成链（个人版单据化）：两新表仓储。未注入时投放**只写 plan_discharge**
   * （企业版回写语义不变），`warnings` 如实写明「未单据化」；个人版装配必须注入。
   */
  readonly docRepo?: DischargeDocRepo;
  /** A-6 ERP 出向回写队列；缺省时同上 */
  readonly erpOutboundRepo?: ErpOutboundRepo;
}

/* ───────────── 入参与出参 ───────────── */

export interface PlanActionInput {
  readonly orgId: string;
  readonly planId: string;
  readonly action: PlanOrderAction;
  readonly operator: string;
  /** 原因；`requiresReason` 为真时必填（驳回 / 作废 / 变更 / 强制关闭） */
  readonly reason?: string | null;
  /**
   * 审批确认数量（PRD 6.2「人工确认 → 计划订单状态：确认数量不超过建议量」）。
   * 缺省 = 建议量整条确认。PRD 8.4.13 的字段表里没有「确认数量」，故只校验 + 进审计留痕，
   * **不臆造列**。
   */
  readonly qty?: number | null;
  /** 变更支线的字段变更（PRD 6.4）；只给要改的字段 */
  readonly changes?: Readonly<Record<string, unknown>>;
  /** 投放支线的拆分（PRD 6.2 一对多）；缺省 = 按建议量整条下达一条 */
  readonly splits?: readonly DischargeSplit[];
}

export interface PlanActionResult {
  readonly planId: string;
  readonly action: PlanOrderAction;
  readonly actionLabel: string;
  readonly from: PlanOrderLifecycle;
  readonly to: PlanOrderLifecycle;
  /** 动作完成后的行（变更支线是**旧版**行，新版见 `revision`） */
  readonly order: PlanOrderRecord;
  /** 变更支线：新版本行（旧版保留，只被打标记） */
  readonly revision?: PlanOrderRecord;
  /** 变更支线：变更记录（变更字段逐项前后值 + 原因 + 操作人 + 时间） */
  readonly change?: PlanOrderChangeRecord;
  /** 投放支线：已落库的下推行 */
  readonly discharges?: readonly PlanDischargeRecord[];
  /** 投放支线：已入队的 ERP 出向回写记录（本轮只有 `pending`） */
  readonly erpOutbound?: readonly ErpOutboundQueueRecord[];
  /** 显式告警（缺件、无下推关系、部分确认等），**不静默** */
  readonly warnings: readonly string[];
}

/* ───────────── 生命周期态换算 ───────────── */

/**
 * 落库行 → 状态机生命周期态。
 * `voided` 标记（0013 补列）优先于 `status`：作废是终态且不可恢复（PRD 6.4），
 * 而 `plan_order.status` 的五值枚举里没有它的位置（不得改 PRD 6.1 原词）。
 */
export function lifecycleOf(order: PlanOrderRecord): PlanOrderLifecycle {
  return order.voided === true ? PLAN_ORDER_VOIDED : order.status;
}

/* ───────────── 变更支线的禁改字段 ───────────── */

/**
 * 变更时**不允许**改的字段：标识、归属、版本与生命周期留痕。
 * 放任的话「变更」就能把一行改成另一行（改 `planId` / `runId` 等于换对象），
 * 而版本与作废标记被改写会让版本链与审计失去意义。
 */
const CHANGE_FORBIDDEN_FIELDS: readonly string[] = [
  'planId',
  'runId',
  'orgId',
  'version',
  'status',
  'voided',
  'voidReason',
  'voidedBy',
  'voidedAt',
  'supersededBy',
];

/* ───────────── 主入口 ───────────── */

/**
 * 执行一条状态机动作。
 *
 * 抛错口径（与既有 `:force-close` 路由完全一致，历史断言不受影响）：
 *  - 行不存在 → `NOT_FOUND`（404）；
 *  - 进入边不合法 / 缺原因 / 确认数量超建议量 / 变更没有实际字段 → `VALIDATION_FAILED`（400）；
 *  - 目标已是终态（重复动作）→ `CONFLICT`（409）；
 *  - 新版本行写不进去 → `CONFLICT`（409，事务回滚）。
 *
 * **全部写在 `unitOfWork.transaction()` 内**：任一步失败整体回滚，状态不会被单独落下去（A-5）。
 */
export async function executePlanAction(
  deps: PlanLifecycleDeps,
  input: PlanActionInput,
): Promise<PlanActionResult> {
  const transition = requireTransition(input.action);
  const reason = input.reason === undefined || input.reason === null ? '' : String(input.reason).trim();
  /*
   * 强制关闭的**原因必填**先于取件与进入边判定（与 M1 既有 `:force-close` 路由逐字同序同文案：
   * 缺原因一律 VALIDATION_FAILED + field=reason，即使当前状态不是已投放 / 行不存在；p04ForceClose
   * 与既有接口返回口径不弱化）。其余动作仍由状态机在进入边校验后检查原因。
   */
  if (input.action === 'force-close' && reason === '') {
    throw new DomainError('VALIDATION_FAILED', '强制关闭必须填写原因。', {
      planId: input.planId,
      field: 'reason',
      action: 'force-close',
    });
  }
  const order = await requireOrder(deps, input.planId);
  const from = lifecycleOf(order);
  // 进入边判定 —— 领域层唯一一份（PRD 6.1）
  assertPlanOrderTransition({
    planId: input.planId,
    from,
    action: input.action,
    reason: input.reason,
  });

  const at = deps.clock.now().toISOString();
  const warnings: string[] = [];

  /* ── 动作专属前置校验（都在事务外做：失败就不必开事务，也不必回滚） ── */
  let confirmedQty: number | null = null;
  if (input.action === 'approve') {
    confirmedQty = assertConfirmedQty(order, input.qty, warnings);
  }

  let revision: PlanOrderRecord | null = null;
  let change: PlanOrderChangeRecord | null = null;
  /** doc 88 · 投放生成链的单据行（release 时填充；审计 afterExtra 与事务落库共用） */
  let releasedDocuments: readonly (PurchaseRequisitionRecord | ProductionOrderRecord)[] = [];
  if (input.action === 'change') {
    const prepared = prepareRevision(deps, order, input, reason, at);
    revision = prepared.revision;
    change = prepared.change;
  }

  let dischargeRows: readonly PlanDischargeRecord[] = [];
  let outboundRows: readonly ErpOutboundQueueRecord[] = [];
  if (input.action === 'release') {
    const planned = await planRelease(deps, order, input.operator, at, warnings, input.splits);
    releasedDocuments = planned.documents;
    dischargeRows = planned.discharges;
    outboundRows = planned.outbound;
  }

  /* ── 事务：状态流转 + 下推落库 + 出向入队 + 留痕，同一事务（PRD 09 / A-5） ── */
  await deps.unitOfWork.transaction(async () => {
    if (input.action === 'void') {
      // 作废走独立落库口：**不可恢复**，故仓储侧不提供撤销方法（PRD 6.4）
      await deps.planRepo.voidOrder(input.planId, { reason, operator: input.operator, at });
    } else if (revision !== null) {
      await writeRevision(deps, order, revision);
    }

    if (dischargeRows.length > 0) {
      await requireDischargeRepo(deps, '下推').append(dischargeRows);
    }
    /*
     * doc 88 · 投放生成链：单据行与下推行**同事务**落库（一对一挂链；
     * plan_discharge.req_id/mo_id 反向快链由仓储 updateDocLinks 写——单事务内完成）。
     */
    if (releasedDocuments.length > 0 && deps.docRepo !== undefined) {
      const links: { dischargeId: string; reqId?: string; moId?: string }[] = [];
      for (const doc of releasedDocuments) {
        if ('reqNo' in doc) {
          deps.docRepo.requisitions.append(doc as PurchaseRequisitionRecord);
          links.push({ dischargeId: doc.dischargeId, reqId: doc.reqId });
        } else {
          deps.docRepo.productionOrders.append(doc as ProductionOrderRecord);
          links.push({ dischargeId: doc.dischargeId, moId: doc.moId });
        }
      }
      deps.docRepo.linkDischarges(links);
    }
    for (const row of outboundRows) {
      await requireErpOutboundRepo(deps, 'ERP 出向').enqueue(row);
    }

    // 批30 · A-03：审批确认数量**随计划版本持久化**（交接单第 10 项）——
    // 只留审计会让确认量在刷新 / 重启后丢失，投放默认回到建议量造成超额投放。
    // 与状态流转同一事务：写失败即整体回滚。并发由 changePlanStatus 的版本 CAS 拦截。
    if (input.action === 'approve' && confirmedQty !== null) {
      await deps.planRepo.saveConfirmedQty(input.planId, confirmedQty);
    }

    if (input.action === 'void' || revision !== null) {
      /*
       * 作废 / 变更是**独立生命周期落库口**（voidOrder 只打标记、change 新增一行），
       * 不是 `plan_order.status` 的状态流转，故不走 `changePlanStatus`；
       * 留痕仍与状态流转同一审计口径（见 `appendLifecycleAudit`）。
       */
      await appendLifecycleAudit(deps, {
        orgId: input.orgId,
        operator: input.operator,
        action: input.action,
        planId: input.planId,
        before: { status: order.status, voided: order.voided === true, version: order.version },
        after: {
          status: transition.to,
          action: input.action,
          ...(reason === '' ? {} : { reason }),
          ...(confirmedQty === null ? {} : { confirmedQty }),
          ...(change === null ? {} : { change }),
          ...(dischargeRows.length === 0 ? {} : { dischargeCount: dischargeRows.length }),
          ...(outboundRows.length === 0 ? {} : { erpOutboundCount: outboundRows.length }),
          ...(releasedDocuments.length === 0
            ? {}
            : {
                docsCreated: releasedDocuments.map((d) =>
                  'reqNo' in d ? { type: 'purchase-requisition', id: d.reqId, no: d.reqNo } : { type: 'production-order', id: d.moId, no: d.moNo },
                ),
              }),
        },
        occurredAt: at,
      });
    } else {
      /*
       * docs/97 · M3（T-2 / A-11）：submit / approve / reject / release / force-close
       * 一律走 `UnitOfWork.changePlanStatus` —— 全仓唯一的「状态流转 + 版本递增 + 审计」
       * 实现；`changeStatus` 是唯一做 `version = version + 1` 的 SQL。
       * 失败（含审计写失败）由本事务整体回滚，状态不会单独落下去。
       */
      await deps.unitOfWork.changePlanStatus({
        planId: input.planId,
        orgId: input.orgId,
        status: transition.to as PlanOrderRecord['status'],
        // 批30 · A-03 验收④：乐观锁——并发两个动作读同一前值，仅一个成功（CAS 未命中抛 CONFLICT）
        expectVersion: order.version,
        operator: input.operator,
        auditId: deps.ids.next('AUD'),
        objectType: `plan-${input.action}`,
        occurredAt: at,
        afterExtra: {
          action: input.action,
          ...(reason === '' ? {} : { reason }),
          ...(confirmedQty === null ? {} : { confirmedQty }),
          ...(change === null ? {} : { change }),
          ...(dischargeRows.length === 0 ? {} : { dischargeCount: dischargeRows.length }),
          ...(outboundRows.length === 0 ? {} : { erpOutboundCount: outboundRows.length }),
          ...(releasedDocuments.length === 0
            ? {}
            : {
                docsCreated: releasedDocuments.map((d) =>
                  'reqNo' in d ? { type: 'purchase-requisition', id: d.reqId, no: d.reqNo } : { type: 'production-order', id: d.moId, no: d.moNo },
                ),
              }),
        },
      });
    }
  });

  const after = await requireOrder(deps, input.planId);

  return {
    planId: input.planId,
    action: input.action,
    actionLabel: PLAN_ORDER_ACTION_LABELS[input.action],
    from,
    to: transition.to,
    order: after,
    ...(revision === null ? {} : { revision }),
    ...(change === null ? {} : { change }),
    ...(dischargeRows.length === 0 ? {} : { discharges: dischargeRows }),
    ...(outboundRows.length === 0 ? {} : { erpOutbound: outboundRows }),
    warnings,
  };
}

/* ───────────── 内部：前置取件 ───────────── */

function requireTransition(action: PlanOrderAction): PlanOrderTransition {
  const transition = findTransition(action);
  if (transition === null) {
    throw new DomainError('VALIDATION_FAILED', `计划订单动作 ${action} 不在状态机内（PRD 6.1）。`, { action });
  }
  return transition;
}

async function requireOrder(deps: PlanLifecycleDeps, planId: string): Promise<PlanOrderRecord> {
  const order = await deps.planRepo.findOrder(planId);
  if (order === null) {
    throw new DomainError('NOT_FOUND', `计划行不存在：${planId}`, { planId });
  }
  return order;
}

function requireDischargeRepo(deps: PlanLifecycleDeps, what: string): DischargeRepo {
  if (deps.dischargeRepo === undefined) {
    throw new DomainError('NOT_IMPLEMENTED', `未注入下推仓储，无法${what}（PRD 6.2）。`, { what });
  }
  return deps.dischargeRepo;
}

function requireErpOutboundRepo(deps: PlanLifecycleDeps, what: string): ErpOutboundRepo {
  if (deps.erpOutboundRepo === undefined) {
    throw new DomainError('NOT_IMPLEMENTED', `未注入 ERP 出向仓储，无法${what}（PRD 3.6）。`, { what });
  }
  return deps.erpOutboundRepo;
}

/* ───────────── 内部：审批确认数量（PRD 6.2） ───────────── */

/** 「确认数量不超过建议量」；缺省 = 建议量整条确认 */
function assertConfirmedQty(
  order: PlanOrderRecord,
  qty: number | null | undefined,
  warnings: string[],
): number | null {
  if (qty === undefined || qty === null) {
    return order.suggestedQty;
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new DomainError('VALIDATION_FAILED', '确认数量必须为正数（PRD 6.2：确认数量不超过建议量）。', {
      planId: order.planId,
      qty,
    });
  }
  if (qty > order.suggestedQty) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `确认数量 ${qty} 超过建议量 ${order.suggestedQty}（PRD 6.2 数量控制）。`,
      { planId: order.planId, qty, suggestedQty: order.suggestedQty },
    );
  }
  if (qty < order.suggestedQty) {
    warnings.push(
      `部分确认：确认数量 ${qty} 小于建议量 ${order.suggestedQty}（PRD 6.2 允许；差额本轮不下推、不回写 ERP）。`,
    );
  }
  return qty;
}

/* ───────────── 内部：变更支线（PRD 6.4） ───────────── */

/**
 * 生成新版本行。纯函数在领域层（`createPlanOrderRevision`），这里只做两件接入层的事：
 *  ① 禁改字段校验；② 分配新版本行的计划标识。
 * 旧版**保留不删**，只被打 `superseded_by` 标记。
 */
function prepareRevision(
  deps: PlanLifecycleDeps,
  order: PlanOrderRecord,
  input: PlanActionInput,
  reason: string,
  at: string,
): { readonly revision: PlanOrderRecord; readonly change: PlanOrderChangeRecord } {
  const changes = input.changes ?? {};
  const supplied = Object.keys(changes);
  if (supplied.length === 0) {
    throw new DomainError('VALIDATION_FAILED', '计划订单变更必须给出变更字段（PRD 6.4）。', {
      planId: order.planId,
    });
  }
  const forbidden = supplied.filter((field) => CHANGE_FORBIDDEN_FIELDS.includes(field));
  if (forbidden.length > 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `计划订单变更不允许修改字段：${forbidden.join('、')}（标识 / 归属 / 版本 / 生命周期留痕不可改）。`,
      { planId: order.planId, forbidden },
    );
  }

  type Revisionable = PlanOrderRecord & Record<string, unknown>;
  const result = createPlanOrderRevision<Revisionable>({
    previous: order as unknown as Revisionable & {
      readonly planId: string;
      readonly runId: string;
      readonly version: number;
    },
    changes: changes as Partial<Revisionable>,
    reason,
    operator: input.operator,
    occurredAt: at,
  });

  const newPlanId = deps.ids.next('PLN');
  return {
    change: result.change,
    revision: {
      ...(result.revision as Revisionable),
      planId: newPlanId,
      // 新版本回到建议态重新走审批链路（6.1）；新版行不是旧版的延续，作废标记归零
      status: 'suggested',
      voided: false,
      supersededBy: null,
    },
  };
}

/**
 * 变更落库：**先标记旧版被取代，再插新版** —— 顺序是硬约束。
 * 0013 的「当前版唯一」过滤索引（`run_id + material_id WHERE superseded_by IS NULL`）
 * 要求同一运算同一物料只剩一个当前版；先插新版会直接撞索引。
 */
async function writeRevision(
  deps: PlanLifecycleDeps,
  order: PlanOrderRecord,
  revision: PlanOrderRecord,
): Promise<void> {
  await deps.planRepo.markSuperseded(order.planId, revision.planId);
  await deps.planRepo.appendOrders([revision]);
  const written = await deps.planRepo.findOrder(revision.planId);
  if (written === null) {
    // `appendOrders` 走 INSERT OR IGNORE：插不进去就必须回滚，
    // 否则旧版已被标记取代而新版不存在 = 计划行凭空消失（比报错严重得多）
    throw new DomainError('CONFLICT', `计划订单新版本写入失败：${revision.planId}（已回滚，旧版未被取代）。`, {
      planId: order.planId,
      newPlanId: revision.planId,
    });
  }
}

/* ───────────── 内部：投放支线的下推与出向（PRD 6.2 / 3.6） ───────────── */

/**
 * 投放时生成下游单据与 ERP 待回写记录。
 *
 * 三条下推关系（6.2）由领域层 `planDischargeType()` 给出，本函数不抄字面量映射；
 * **主生产计划不下推**（6.2 的三行里没有它）—— 不自创第四条关系，只给显式告警。
 *
 * 出向两行（3.6）：计划订单 + 请购建议。**不含采购订单**（验收③硬口径）。
 * 本轮只产生 `pending` 队列行：真实外呼属 M4 适配器，不得假装「已回写 ERP」。
 */
async function planRelease(
  deps: PlanLifecycleDeps,
  order: PlanOrderRecord,
  operator: string,
  at: string,
  warnings: string[],
  splits: readonly DischargeSplit[] | undefined,
): Promise<{
  readonly discharges: readonly PlanDischargeRecord[];
  readonly outbound: readonly ErpOutboundQueueRecord[];
  /** doc 88 · 单据行（个人版单据化；未注入 docRepo 时为空） */
  readonly documents: readonly (PurchaseRequisitionRecord | ProductionOrderRecord)[];
}> {
  const dischargeType = planDischargeType(order.planType);
  const discharges: PlanDischargeRecord[] = [];
  const outbound: ErpOutboundQueueRecord[] = [];
  const documents: (PurchaseRequisitionRecord | ProductionOrderRecord)[] = [];

  if (dischargeType === null) {
    warnings.push(
      `计划类型 ${order.planType} 没有下推关系（PRD 6.2 只定义采购→请购建议、自制→生产计划、委外→委外计划三条），本轮只流转状态、不生成下游单据。`,
    );
  } else if (deps.dischargeRepo === undefined) {
    warnings.push('未注入下推仓储：本轮只流转状态，**未生成**请购建议 / 生产计划 / 委外计划（PRD 6.2）。');
  } else {
    // 拆分缺省口径：运算已按批量规则取整到建议量，故「整条下达」就是批量规则拆分的一特例；
    // 供应商配额数值属供应商档案（PRD 5.3.3），本轮供应商表没有该列，**不发明配额分配算法**
    // 批30 · A-03：默认投放量 = **确认量**（持久化值）；未走部分确认（NULL / 旧行）回落建议量——
    // 确认量只留审计时这里会回到建议量，造成「建议 100 / 确认 60 投放 100」的超额投放
    const dischargeCap = order.confirmedQty ?? order.suggestedQty;
    const effective: readonly DischargeSplit[] =
      splits ??
      [
        {
          qty: dischargeCap,
          supplierId: order.suggestedSupplierId,
          basis:
            order.confirmedQty === undefined || order.confirmedQty === null
              ? '按建议量整条下达（运算已按批量规则取整；本轮未配置供应商配额拆分）'
              : `按确认数量整条下达（确认 ${order.confirmedQty} / 建议 ${order.suggestedQty}）`,
        },
      ];
    const drafts: readonly DischargeRowDraft[] = buildDischargeRows({ plan: order, splits: effective });
    for (const draft of drafts) {
      discharges.push({
        dischargeId: deps.ids.next('DSC'),
        orgId: order.orgId,
        runId: order.runId,
        sourcePlanId: order.planId,
        dischargeType: draft.dischargeType,
        splitNo: draft.splitNo,
        materialId: draft.materialId,
        qty: draft.qty,
        suggestedQty: draft.suggestedQty,
        supplierId: draft.supplierId,
        demandDate: draft.demandDate,
        latestOrderDate: draft.latestOrderDate,
        splitBasis: draft.splitBasis,
        status: 'pending',
        createdBy: operator,
        createdAt: at,
      });
    }
    // 请购建议也是出向对象（PRD 3.6 出向两行之一）
    if (dischargeType === 'purchase-requisition') {
      for (const row of discharges) {
        outbound.push(outboundRow(deps, order, 'purchase-requisition', row.dischargeId, row.qty, 'ERP请购建议', operator, at));
      }
    }

    /*
     * doc 88 · 投放生成链单据化（个人版）：purchase → 采购申请 / self-made → 生产订单，
     * 与下推行**一对一**（uq discharge_id）；编号 = CGSQ / MO + YYYYMMDD + 当日流水
     * （max+1 推导，存量手工单号不含前缀不参与；批1 全局编号机制的新前缀复用）。
     * `docRepo` 未注入（企业版装配）⇒ 不生成单据，warnings 如实写明（企业版回写语义不变）。
     */
    if (deps.docRepo !== undefined) {
      const day = at.slice(0, 10).replace(/-/g, '');
      if (dischargeType === 'purchase-requisition') {
        const existing = await deps.docRepo.requisitions.listByOrg(order.orgId);
        const prefix = `CGSQ${day}-`;
        let maxSeq = 0;
        for (const r of existing) {
          if (!r.reqNo.startsWith(prefix)) continue;
          const tail = Number.parseInt(r.reqNo.slice(prefix.length), 10);
          if (Number.isInteger(tail) && tail > maxSeq) maxSeq = tail;
        }
        for (const row of discharges) {
          maxSeq += 1;
          documents.push({
            reqId: deps.ids.next('REQ'),
            orgId: order.orgId,
            reqNo: `${prefix}${String(maxSeq).padStart(4, '0')}`,
            dischargeId: row.dischargeId,
            supplierId: row.supplierId,
            materialId: row.materialId,
            qty: row.qty,
            unit: '',
            demandDate: row.demandDate,
            sourcePlanId: order.planId,
            status: 'open',
            confirmedQty: null,
            createdBy: operator,
            createdAt: at,
            note: null,
          });
        }
      } else if (dischargeType === 'production-plan') {
        const existing = await deps.docRepo.productionOrders.listByOrg(order.orgId);
        const prefix = `MO${day}-`;
        let maxSeq = 0;
        for (const r of existing) {
          if (!r.moNo.startsWith(prefix)) continue;
          const tail = Number.parseInt(r.moNo.slice(prefix.length), 10);
          if (Number.isInteger(tail) && tail > maxSeq) maxSeq = tail;
        }
        for (const row of discharges) {
          maxSeq += 1;
          documents.push({
            moId: deps.ids.next('MO'),
            orgId: order.orgId,
            moNo: `${prefix}${String(maxSeq).padStart(4, '0')}`,
            dischargeId: row.dischargeId,
            materialId: row.materialId,
            qty: row.qty,
            unit: '',
            demandDate: row.demandDate,
            sourcePlanId: order.planId,
            status: 'open',
            completedQty: null,
            createdBy: operator,
            createdAt: at,
            note: null,
          });
        }
      }
      // subcontract：维持「只生成下推行」既有裁决（doc 88 §1），不单据化
    } else {
      warnings.push('未注入单据仓储：下推照写（企业版回写语义），**未生成采购申请 / 生产订单单据**（doc 88）。');
    }
  }

  // 6.2 第五条：计划订单（已投放）→ ERP 计划订单，**一对一**，回写数量等于投放数量
  if (deps.erpOutboundRepo === undefined) {
    warnings.push('未注入 ERP 出向仓储：本轮**未生成**待回写记录（真实外呼属 M4 适配器）。');
  } else {
    const releasedQty =
      discharges.length > 0 ? discharges.reduce((sum, row) => sum + row.qty, 0) : order.suggestedQty;
    outbound.unshift(
      outboundRow(deps, order, 'plan-order', order.planId, releasedQty, 'ERP计划订单', operator, at),
    );
  }

  return { discharges, outbound, documents };
}

function outboundRow(
  deps: PlanLifecycleDeps,
  order: PlanOrderRecord,
  sourceType: ErpOutboundQueueRecord['sourceType'],
  sourceId: string,
  qty: number,
  erpObject: string,
  operator: string,
  at: string,
): ErpOutboundQueueRecord {
  return {
    recordId: deps.ids.next('ERPOB'),
    orgId: order.orgId,
    runId: order.runId,
    sourceType,
    sourceId,
    materialId: order.materialId,
    qty,
    erpObject,
    // 本轮只产生 pending：`written-back` / `failed` 与 `writtenBackAt` / `errorCode` 留给 M4 适配器
    status: 'pending',
    errorCode: null,
    writtenBackAt: null,
    createdBy: operator,
    createdAt: at,
  };
}

/* ───────────── 内部：留痕（M2 验收②） ───────────── */

interface AuditInput {
  readonly orgId: string;
  readonly operator: string;
  readonly action: PlanOrderAction;
  readonly planId: string;
  readonly before: Readonly<Record<string, unknown>>;
  readonly after: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

/** 五条写路径各自留痕；objectType 沿用既有 `plan-force-close` 的 `plan-<动作>` 命名先例 */
async function appendLifecycleAudit(deps: PlanLifecycleDeps, input: AuditInput): Promise<void> {
  await deps.auditRepo.append({
    auditId: deps.ids.next('AUD'),
    orgId: input.orgId,
    operator: input.operator,
    objectType: `plan-${input.action}`,
    objectId: input.planId,
    beforeValue: JSON.stringify(input.before),
    afterValue: JSON.stringify(input.after),
    occurredAt: input.occurredAt,
  });
}

/* ───────────── doc 41 · A-5：建议锁定 / 解锁（PRD 6.4 / 5.7.1） ───────────── */

export interface PlanLockInput {
  readonly orgId: string;
  readonly planId: string;
  readonly locked: boolean;
  readonly operator: string;
  /** 可选原因（写进审计 `afterValue`；锁定不触发执行动作，故不强制填） */
  readonly reason?: string | null;
}

export interface PlanLockResult {
  readonly planId: string;
  readonly locked: boolean;
  /** 处置后的行（`status` / `version` 与处置前一致——锁定不是状态迁移） */
  readonly order: PlanOrderRecord;
  /** 未变更时如实说明（例如重复锁定同一行），不假装成功 */
  readonly warnings: readonly string[];
}

/**
 * 锁定 / 解锁一条计划行（A-5 最小切片）。
 *
 * 三条硬口径：
 *  1. **不碰状态机**（裁决 C-1）：不改 `status`、不递增 `version`——锁定是与「走到哪一步」
 *     正交的布尔属性。走 `planRepo.setLock()` 这个独立落库口，
 *     **不走** `unitOfWork.changePlanStatus`（那是全仓唯一的状态流转 + 版本递增实现，
 *     用它就等于把锁定塞成第 8 个状态迁移动作）。
 *  2. **只改一行、带组织谓词**：跨组织的计划行按不存在处理（PRD 2.6 数据范围），
 *     受影响行数 0 时如实报「未变更」，不返回一个假的 200。
 *  3. **状态与留痕同事务**（PRD 09）：`setLock` 与审计包在同一事务里，
 *     审计写失败则锁定不落库。审计 `objectType` 沿用既有 `plan-<动作>` 命名
 *     （`plan-lock` / `plan-unlock`），锁定人与时间走审计而不补列（本批按裁决只落一个布尔）。
 *
 * 幂等性：对已锁定的行再锁一次 → 值不变、仍写一条审计（与「谁在何时确认过」同一留痕立场），
 * 并在 `warnings` 里写明本次未产生变化。
 *
 * **doc 44 · O5 必须修 #2：新增「这把锁到底会不会生效」的三条核对**。
 * 生效侧一直只认「最近一轮已完成运算的当前版活行」（`collectLockedLines` + `selectPriorRun`），
 * 但写入侧此前照锁不误也不吭声：计划员对一条已作废 / 已被取代 / 属于更早一轮的行点锁定 →
 * 拿到 200、库里 `locked=1`、审计落一条、界面显示「建议 · 已锁定」，
 * 而下一轮重算既不读它也不会产 EX-09（锁定行没进基准集合，`applyLock` 根本拿不到它）
 * → **静默失效，用户以为建议值被钉住了**。本批用既有 `warnings` 通道把这三条说出来：
 * 动作照旧落库 + 留痕（锁定是合法属性编辑，不擅自拒），只补「不会生效」的实话。
 * 判定与读取侧共用 `lockBaselineRejection()`，两侧不可能各说一套。
 */
export async function setPlanOrderLock(
  deps: PlanLifecycleDeps,
  input: PlanLockInput,
): Promise<PlanLockResult> {
  const order = await deps.planRepo.findOrder(input.planId);
  if (order === null || order.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `计划行 ${input.planId} 不存在或不属于当前组织。`);
  }
  const wasLocked = order.locked === true;
  const at = deps.clock.now().toISOString();
  const warnings: string[] = [];

  /**
   * 只有**加锁**才核对生效范围：解锁是「清掉一个可能不会生效的标记」，
   * 任何态（含终态）都必须允许，否则界面上那颗按钮会把用户锁死在自己的标记上。
   * 三条按「离本行最近」排：本行终态 → 本行已被取代 → 本行不在基准那一轮。
   */
  if (input.locked) {
    const rejection = lockBaselineRejection(order);
    if (rejection !== null) {
      warnings.push(`${rejection}作为锁定基准；本次锁定只是留标，不会约束下一轮运算。`);
    } else if (deps.runRepo === undefined) {
      warnings.push('未注入运算清单：本次没有核对「该行是否属于最近一轮已完成运算」，跨轮锁定同样可能不生效。');
    } else {
      const latest = selectLatestCompletedRunFrom(await deps.runRepo.listByOrg(input.orgId));
      if (latest !== undefined && latest.runId !== order.runId) {
        warnings.push(
          `锁定基准只取最近一轮已完成运算（当前是 ${latest.runId}）的同物料活行，` +
            `而行 ${input.planId} 属于 ${order.runId}；本次锁定不会约束下一轮运算。`,
        );
      }
    }
  }

  if (wasLocked === input.locked) {
    warnings.push(
      input.locked
        ? '该行原本就已锁定，本次未产生数值变化（留痕仍写入，便于追溯谁在何时点过）。'
        : '该行原本未锁定，本次未产生数值变化（留痕仍写入）。',
    );
  }

  await deps.unitOfWork.transaction(async () => {
    await deps.planRepo.setLock(input.planId, input.orgId, input.locked);
    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: input.locked ? 'plan-lock' : 'plan-unlock',
      objectId: input.planId,
      beforeValue: JSON.stringify({ locked: wasLocked, status: order.status, version: order.version }),
      afterValue: JSON.stringify({
        locked: input.locked,
        status: order.status,
        version: order.version,
        ...(input.reason === undefined || input.reason === null || input.reason === ''
          ? {}
          : { reason: input.reason }),
      }),
      occurredAt: at,
    });
  });

  const after = await deps.planRepo.findOrder(input.planId);
  return {
    planId: input.planId,
    locked: after?.locked === true,
    order: after ?? order,
    warnings,
  };
}
