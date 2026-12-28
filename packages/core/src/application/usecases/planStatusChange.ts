/**
 * 计划状态流转的唯一实现（PRD 6.1 / 6.4 / 09）—— docs/97 · M3（T-2 / A-11）。
 *
 * 为什么单独成文件：改造前「状态流转 + 版本递增 + 审计」散在三处 ——
 * `packages/data/src/unitOfWork.ts` 的 `changePlanStatus`（全仓零调用 = 死代码）、
 * `planLifecycle.ts` 的 `updateOrderStatus` + `appendLifecycleAudit`、
 * `routes/index.ts` 手写的 `:force-close`。M3 把这三处收敛到本函数的两个落点：
 *  - `UnitOfWork.changePlanStatus`（`apps/personal/server/adapters.ts` 与
 *    `packages/data/src/unitOfWork.ts` 都调本模块的 `applyPlanStatusChange`）；
 *  - `executePlanAction()` 的所有**状态流转类**动作（submit / approve / reject /
 *    release / force-close）一律经 `UnitOfWork.changePlanStatus` 落库与留痕。
 *
 * 版本自增口径只有一处：`packages/data/src/repositories/plan.ts` 的
 * `PlanOrderRepository.changeStatus()` 的 `version = version + 1`。
 * `createPlanOrderRevision()` 的版本号属于「变更生成新版本」的**新行**版本（PRD 6.4
 * 不同机制），不是状态流转的版本自增；不得另写第二条状态流转 SQL。
 */
import type { AuditRecord, PlanOrderRecord, PlanStatusChangeInput } from '../ports/repositories';

/** 同步 IO 契约（真实 SQLite 仓储 / 数据层 UnitOfWork）：审计写入同步完成 */
export interface PlanStatusChangeSyncIo {
  find(planId: string): PlanOrderRecord | null | undefined;
  changeStatus(planId: string, status: PlanOrderRecord['status'], expectVersion?: number): void;
  appendAudit(record: AuditRecord): void;
}

/** 异步 IO 契约（测试假件 / 需要异步审计的适配器） */
export interface PlanStatusChangeIo {
  find(planId: string): PlanOrderRecord | null | undefined;
  changeStatus(planId: string, status: PlanOrderRecord['status'], expectVersion?: number): void;
  appendAudit(record: AuditRecord): void | Promise<void>;
}

/**
 * 按实际读到的前后行组装审计记录：
 *  - `beforeValue` / `afterValue` 至少含 `status` / `version` / `voided`（真实值）；
 *  - 动作专属字段走 `beforeExtra` / `afterExtra`（`reason` / `confirmedQty` / `change` 等）；
 *  - 字段缺省不编造：调用方没给的 extra 不出现。
 */
export function buildPlanStatusAuditRecord(
  input: PlanStatusChangeInput,
  before: PlanOrderRecord,
  after: PlanOrderRecord,
): AuditRecord {
  return {
    auditId: input.auditId,
    orgId: input.orgId !== '' ? input.orgId : before.orgId,
    operator: input.operator,
    objectType: input.objectType,
    objectId: input.planId,
    beforeValue: JSON.stringify({
      status: before.status,
      version: before.version,
      voided: before.voided === true,
      ...(input.beforeExtra ?? {}),
    }),
    afterValue: JSON.stringify({
      status: after.status,
      version: after.version,
      voided: after.voided === true,
      ...(input.afterExtra ?? {}),
    }),
    occurredAt: input.occurredAt,
  };
}

/**
 * 同步版（真实 SQLite 仓储与 `data/unitOfWork.ts` 用）：读前值 → 状态流转 → 读后值 → 审计。
 * 任一步抛错都由调用方的事务回滚 —— 状态不会单独落下去（PRD 09 一致性）。
 */
export function applyPlanStatusChange(io: PlanStatusChangeSyncIo, input: PlanStatusChangeInput): void {
  const before = io.find(input.planId);
  if (!before) throw new Error(`计划订单不存在：${input.planId}`);
  io.changeStatus(input.planId, input.status, input.expectVersion);
  const after = io.find(input.planId) ?? { ...before, status: input.status, version: before.version + 1 };
  io.appendAudit(buildPlanStatusAuditRecord(input, before, after));
}

/**
 * 异步单事务入口（测试假件与需要异步审计的适配器用）。
 * 实现须把本函数的取消/抛错包进同一事务（见 `UnitOfWork.changePlanStatus` 契约）。
 */
export async function applyPlanStatusChangeAsync(
  io: PlanStatusChangeIo,
  input: PlanStatusChangeInput,
): Promise<void> {
  const before = io.find(input.planId);
  if (!before) throw new Error(`计划订单不存在：${input.planId}`);
  io.changeStatus(input.planId, input.status, input.expectVersion);
  const after = io.find(input.planId) ?? { ...before, status: input.status, version: before.version + 1 };
  await io.appendAudit(buildPlanStatusAuditRecord(input, before, after));
}
