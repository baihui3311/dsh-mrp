/**
 * 运算例外队列的取数装配 —— PRD 5.7.5 例外信息 / 5.7.6 计划员处置队列（doc 40 · A-3，
 * doc 41 · A-5 起含 EX-09）。
 *
 * **为什么单独成文件**：这份装配同时被两处用——
 *  ① `GET /api/v1/runs/{runId}/exceptions`（例外工作台的取数口）；
 *  ② `GET /api/v1/export/view?view=exceptions`（按视图导出 xlsx，PRD 5.7 / A-8）。
 * 判定逻辑本来就只在 `@mrp/core` 的 `classifyRunExceptions()` 一份，
 * 但「取哪几张表、基准怎么选、说明怎么写」如果两处各抄一遍，
 * 导出文件和界面上的队列迟早会出现「同一运算两种条数」。
 */
import {
  classifyRunExceptions,
  countExceptionRowsByCode,
  dispositionPermission,
  dispositionPermissions,
  EXCEPTION_CODE_IDS,
  EXCEPTION_CODE_TABLE,
  findTransition,
  lifecycleOf,
  type ExceptionPlanFact,
  type PlanOrderRecord,
  type PlanRepo,
  type RunRepo,
  type SupplierRepo,
} from '@mrp/core';
import { DomainError, selectPriorRunFrom } from '@mrp/core';

export interface RunExceptionDeps {
  readonly runRepo: RunRepo;
  readonly planRepo: PlanRepo;
  readonly supplierRepo: SupplierRepo;
}

export interface RunExceptionDisposition {
  readonly action: string;
  readonly label: string;
  readonly permission: string | null;
  readonly requiresReason: boolean;
}

export interface RunExceptionRowView {
  readonly code: string;
  readonly key: string;
  readonly label: string;
  readonly severity: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly planId: string | null;
  readonly status: string | null;
  readonly statusLabel: string;
  readonly qty: number | null;
  readonly basis: string;
  readonly message: string;
  readonly action: string;
  readonly screen: string;
  readonly locked?: boolean;
  readonly dispositions: readonly RunExceptionDisposition[];
}

export interface RunExceptionReport {
  readonly runId: string;
  readonly snapshotDate: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly codes: readonly string[];
  readonly codeTable: readonly {
    code: string;
    label: string;
    severity: string;
    trigger: string;
    action: string;
    screen: string;
    active: boolean;
  }[];
  readonly reservedCodes: readonly string[];
  readonly previousRun: { runId: string; snapshotDate: string } | null;
  readonly notes: readonly string[];
  readonly rows: readonly RunExceptionRowView[];
}

const toFact = (order: PlanOrderRecord): ExceptionPlanFact => ({
  planId: order.planId,
  materialId: order.materialId,
  materialCode: order.materialCode,
  planType: order.planType,
  grossRequirement: order.grossRequirement,
  onHand: order.onHand,
  inTransit: order.inTransit,
  allocated: order.allocated,
  netRequirement: order.netRequirement,
  suggestedQty: order.suggestedQty,
  demandDate: order.demandDate,
  latestOrderDate: order.latestOrderDate,
  // 作废行走 `lifecycleOf()` 换算（与计划清单同一口径），被取代的旧版不进队列
  status: lifecycleOf(order),
  superseded: order.supersededBy !== undefined && order.supersededBy !== null,
  suggestedSupplierId: order.suggestedSupplierId,
});

/**
 * 装配一次运算的例外队列。
 *
 * 三条口径：
 *  - **组织范围**取自服务端会话（PRD 2.6）：别的组织的运算按不存在处理，不泄露存在性；
 *  - **「提前 / 延后」的基准**是本组织最近一次已完成运算（早于本次的），取不到就
 *    明确写进 `notes`——不把「无基准」当成「无变化」；
 *  - **判定不在这里**：九码的触发条件只在 `@mrp/core` 一份，本文件只装配取数与响应形状。
 */
export async function collectRunExceptions(
  deps: RunExceptionDeps,
  input: { readonly orgId: string; readonly runId: string },
): Promise<RunExceptionReport> {
  const run = await deps.runRepo.findById(input.runId);
  if (run === null || run.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `运算 ${input.runId} 不存在或不属于当前组织。`);
  }
  const [orders, issues, kitting, suppliers, runs] = await Promise.all([
    deps.planRepo.listOrders(run.runId),
    deps.planRepo.listIssues(run.runId),
    deps.planRepo.listKitting(run.runId),
    deps.supplierRepo.listByOrg(input.orgId),
    deps.runRepo.listByOrg(input.orgId),
  ]);

  // 基准选法与两个运算用例**同一条规则**（`selectPriorRun`），否则会出现
  // 「重算按 A 轮做锁定保护、界面按 B 轮算延后」这种查不出来的分叉
  const baseline = selectPriorRunFrom(runs, { runId: run.runId, startedAt: run.startedAt });
  const previousPlans = baseline ? await deps.planRepo.listOrders(baseline.runId) : [];

  const rows = classifyRunExceptions({
    plans: orders.map(toFact),
    issues: issues.map((issue) => ({
      issueCode: issue.issueCode,
      materialId: issue.materialId,
      message: issue.message,
    })),
    shortages: kitting.map((row) => ({ materialId: row.materialId, shortageQty: row.shortageQty })),
    suppliers: suppliers.map((supplier) => ({
      supplierId: supplier.supplierId,
      status: supplier.status,
      code: supplier.code,
      name: supplier.name,
    })),
    previousPlans: previousPlans.map(toFact),
    snapshotDate: run.snapshotDate,
  });

  const lockedPlanIds = new Set(orders.filter((order) => order.locked === true).map((order) => order.planId));

  return {
    runId: run.runId,
    snapshotDate: run.snapshotDate,
    counts: countExceptionRowsByCode(rows),
    codes: EXCEPTION_CODE_IDS,
    // 码表随响应下发：界面顶部的「触发条件 / 建议动作 / 落点屏」直接读这份，
    // 不在屏侧再抄一遍例外码说明（两处抄写迟早和 PRD 对不上）
    codeTable: EXCEPTION_CODE_TABLE.map((definition) => ({
      code: definition.code,
      label: definition.label,
      severity: definition.severity,
      trigger: definition.trigger,
      action: definition.action,
      screen: definition.screen,
      active: definition.active,
    })),
    reservedCodes: EXCEPTION_CODE_TABLE.filter((definition) => !definition.active).map((definition) => definition.code),
    previousRun: baseline === undefined ? null : { runId: baseline.runId, snapshotDate: baseline.snapshotDate },
    notes:
      baseline === undefined
        ? [
            `本组织在快照 ${run.snapshotDate} 之前没有已完成的运算，` +
              '「提前 / 延后」两条例外没有对比基准，因此不产出行（不是没有变化）。',
          ]
        : [],
    rows: rows.map((row) => ({
      ...row,
      // 锁定标记直接取落库值（A-5）：工作台的「解除锁定」按钮只在 EX-09 行上出现，
      // 而哪些行锁着是可核对的数据，不是界面推断
      ...(row.planId !== null && lockedPlanIds.has(row.planId) ? { locked: true } : {}),
      dispositions: row.dispositions.map((action) => ({
        action,
        label: findTransition(action)?.label ?? action,
        // 权限位与「要不要填原因」都取自 6.1 状态机表（`planOrderStatus` 唯一一份），
        // 界面据此 can() 门 + 原因框启用，不在屏侧另写一份动作清单
        permission: dispositionPermission(action),
        // doc 45 · O4c：处置两条按「任一即可」下发（主位 + 替代位），界面不得只核主位
        permissions: dispositionPermissions(action),
        requiresReason: findTransition(action)?.requiresReason ?? false,
      })),
    })),
  };
}
