/**
 * 工作单元 —— 事务边界。
 *
 * PRD 09 一致性：
 * - 「计划确认与状态流转在同一事务内」→ `run()` 把一组仓储调用包进一个事务。
 * - 「运算按阶段提交」→ `runStages()` 每个阶段一个事务，阶段之间各自提交。
 */
import type { SqliteConnection } from './connection';
import type { BusinessRepositories } from './repositories';
import type { RunStage, RunTaskRecord } from './repositories/run';
import { applyPlanStatusChange, type PlanStatusChangeInput } from '@mrp/core';

export interface StageDefinition<T> {
  readonly stage: RunStage;
  readonly progress: number;
  readonly execute: (repositories: BusinessRepositories) => T;
}

export interface StageOutcome<T> {
  readonly stage: RunStage;
  readonly result: T;
}

export class UnitOfWork {
  constructor(
    private readonly connection: SqliteConnection,
    readonly repositories: BusinessRepositories,
  ) {}

  get inTransaction(): boolean {
    return this.connection.inTransaction;
  }

  /** 单事务边界：确认与状态流转同事务 */
  run<T>(fn: (repositories: BusinessRepositories) => T): T {
    return this.connection.transaction(() => fn(this.repositories));
  }

  /**
   * 运算按阶段提交：每个阶段一个事务，阶段结束时提交。
   * 阶段失败时抛错，**已提交的阶段保留**（便于从失败阶段重试）。
   */
  runStages<T>(
    runId: string,
    stages: readonly StageDefinition<T>[],
    now: () => string = () => new Date().toISOString(),
  ): StageOutcome<T>[] {
    const outcomes: StageOutcome<T>[] = [];
    for (const stage of stages) {
      const result = this.run((repositories) => {
        repositories.runTask.updateStage(runId, stage.stage, stage.progress);
        return stage.execute(repositories);
      });
      outcomes.push({ stage: stage.stage, result });
      this.run((repositories) => {
        repositories.runTask.updateStage(runId, stage.stage, stage.progress, now());
      });
    }
    return outcomes;
  }

  /**
   * 计划状态流转：状态 + 版本递增 + 审计留痕，同一事务（PRD 6.1 / 6.4 / 09）。
   *
   * docs/97 · M3（T-2）：改造前这是全仓零调用的死代码，字段口径也和应用层不同
   * （objectType 固定成 `plan_order`、afterValue 不含 reason）。现与
   * `apps/personal/server/adapters.ts` 的 `UnitOfWork` 实现共用核心的
   * `applyPlanStatusChange()` 一份实现；动作专属字段走 `beforeExtra` / `afterExtra`。
   */
  changePlanStatus(input: PlanStatusChangeInput): void {
    this.run((repositories) => {
      applyPlanStatusChange(
        {
          find: (planId) => repositories.planOrder.findById(planId),
          changeStatus: (planId, status, expectVersion) => repositories.planOrder.changeStatus(planId, status, expectVersion),
          appendAudit: (record) =>
            repositories.auditLog.append({
              auditId: record.auditId,
              orgId: record.orgId,
              operator: record.operator,
              objectType: record.objectType,
              objectId: record.objectId,
              beforeValue: record.beforeValue,
              afterValue: record.afterValue,
              operatedAt: record.occurredAt,
            }),
        },
        input,
      );
    });
  }

  /** 排队中的运算任务（工作器用） */
  listQueuedRuns(orgId: string): RunTaskRecord[] {
    return this.repositories.runTask.listByOrg(orgId).filter((task) => task.stage === 'queued');
  }
}
