/**
 * 运算仓储 —— 运算任务 / 阶段事件 / 运算参数。
 * 阶段取值与 `@mrp/api-client` 的 `RunStage` 一致。
 */
import { BaseRepository, toBool, toNullableString, toNumber } from './base';

export type RunStage =
  | 'queued'
  | 'snapshot'
  | 'offset'
  | 'explode'
  | 'net-requirement'
  | 'kitting'
  | 'completed'
  | 'failed';

export const RUN_STAGES: readonly RunStage[] = [
  'queued',
  'snapshot',
  'offset',
  'explode',
  'net-requirement',
  'kitting',
  'completed',
  'failed',
];

export interface RunTaskRecord {
  readonly runId: string;
  readonly orgId: string;
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  readonly inputHash: string;
  readonly algorithmVersion: string;
  readonly parameterVersion: string;
  readonly stage: RunStage;
  readonly progress: number;
  readonly errorMessage: string | null;
  readonly inputContainsSampleData: boolean;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export class RunTaskRepository extends BaseRepository {
  findById(runId: string): RunTaskRecord | undefined {
    const row = this.selectOne(`SELECT * FROM run_task WHERE run_id = ?`, [runId]);
    return row ? mapRunTask(row) : undefined;
  }

  listByOrg(orgId: string): RunTaskRecord[] {
    return this.selectAll(`SELECT * FROM run_task WHERE organization_id = ? ORDER BY started_at DESC`, [orgId]).map(
      mapRunTask,
    );
  }

  /** 同一组织同一时刻只允许一个运算在跑（PRD 09 并发） */
  findActive(orgId: string): RunTaskRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM run_task WHERE organization_id = ? AND stage NOT IN ('completed', 'failed') ORDER BY started_at LIMIT 1`,
      [orgId],
    );
    return row ? mapRunTask(row) : undefined;
  }

  save(record: RunTaskRecord): void {
    this.upsert('run_task', ['run_id'], {
      run_id: record.runId,
      organization_id: record.orgId,
      snapshot_no: record.snapshotNo,
      snapshot_date: record.snapshotDate,
      input_hash: record.inputHash,
      algorithm_version: record.algorithmVersion,
      parameter_version: record.parameterVersion,
      stage: record.stage,
      progress: record.progress,
      error_message: record.errorMessage,
      input_contains_sample_data: record.inputContainsSampleData,
      started_at: record.startedAt,
      ended_at: record.endedAt,
    });
  }

  /** 阶段推进（运算按阶段提交，见 `unitOfWork`） */
  updateStage(runId: string, stage: RunStage, progress: number, endedAt: string | null = null): void {
    this.execute(`UPDATE run_task SET stage = ?, progress = ?, ended_at = COALESCE(?, ended_at) WHERE run_id = ?`, [
      stage,
      progress,
      endedAt,
      runId,
    ]);
  }

  fail(runId: string, errorMessage: string, endedAt: string): void {
    this.execute(`UPDATE run_task SET stage = 'failed', error_message = ?, ended_at = ? WHERE run_id = ?`, [
      errorMessage,
      endedAt,
      runId,
    ]);
  }
}

function mapRunTask(row: Record<string, unknown>): RunTaskRecord {
  return {
    runId: String(row.run_id),
    orgId: String(row.organization_id),
    snapshotNo: String(row.snapshot_no),
    snapshotDate: String(row.snapshot_date),
    inputHash: String(row.input_hash),
    algorithmVersion: String(row.algorithm_version),
    parameterVersion: String(row.parameter_version),
    stage: String(row.stage) as RunStage,
    progress: toNumber(row.progress),
    errorMessage: toNullableString(row.error_message),
    inputContainsSampleData: toBool(row.input_contains_sample_data),
    startedAt: String(row.started_at),
    endedAt: toNullableString(row.ended_at),
  };
}

/* ───────────── 阶段事件 ───────────── */

export interface StageEventRecord {
  readonly eventId: string;
  readonly runId: string;
  readonly stage: RunStage;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly result: 'running' | 'succeeded' | 'failed';
  readonly errorCode: string | null;
  /** 阶段执行明细留痕（迁移 0023，可空；本轮记期间批量回灌的轮次与收敛结论） */
  readonly detail?: string | null;
}

export class StageEventRepository extends BaseRepository {
  listByRun(runId: string): StageEventRecord[] {
    return this.selectAll(`SELECT * FROM stage_event WHERE run_id = ? ORDER BY started_at, event_id`, [runId]).map(
      mapStageEvent,
    );
  }

  save(record: StageEventRecord): void {
    this.upsert('stage_event', ['event_id'], {
      event_id: record.eventId,
      run_id: record.runId,
      stage: record.stage,
      started_at: record.startedAt,
      ended_at: record.endedAt,
      result: record.result,
      error_code: record.errorCode,
      // 携带才写（0013 `voided` 的同一坑）：不带该字段的第二次写入
      // 不得把已写入的留痕抹成 NULL——阶段事件是 begin→end 两次写同一主键。
      ...(record.detail === undefined ? {} : { detail: record.detail }),
    });
  }

  close(eventId: string, result: StageEventRecord['result'], endedAt: string, errorCode: string | null = null): void {
    this.execute(`UPDATE stage_event SET result = ?, ended_at = ?, error_code = ? WHERE event_id = ?`, [
      result,
      endedAt,
      errorCode,
      eventId,
    ]);
  }
}

function mapStageEvent(row: Record<string, unknown>): StageEventRecord {
  return {
    eventId: String(row.event_id),
    runId: String(row.run_id),
    stage: String(row.stage) as RunStage,
    startedAt: String(row.started_at),
    endedAt: toNullableString(row.ended_at),
    result: String(row.result) as StageEventRecord['result'],
    errorCode: toNullableString(row.error_code),
    // 0023 之前的库 / 未写留痕的行：缺列与空串都读回 null，界面标「未记录」而不是伪造
    detail: toNullableString(row.detail),
  };
}

/* ───────────── 运算参数（参数随快照落库） ───────────── */

export interface RunParametersRecord {
  readonly parameterId: string;
  readonly organizationId: string;
  readonly parameterVersion: string;
  readonly horizon: number;
  readonly planLevels: number;
  readonly lotSizingRule: string;
  readonly substituteStrategy: string;
  readonly includeScrap: boolean;
  readonly calendarId: string;
  /** 冲销窗口（天，0020 补列；缺列的旧行读成 0） */
  readonly offsetBackwardDays?: number;
  readonly offsetForwardDays?: number;
  /** 期间批量基准（0021 补列；缺列的旧行读成 'off'） */
  readonly periodLotBasis?: string;
  readonly createdAt: string;
}

export class RunParametersRepository extends BaseRepository {
  findByVersion(orgId: string, parameterVersion: string): RunParametersRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM run_parameter WHERE organization_id = ? AND parameter_version = ?`,
      [orgId, parameterVersion],
    );
    return row ? mapRunParameters(row) : undefined;
  }

  listByOrg(orgId: string): RunParametersRecord[] {
    return this.selectAll(
      `SELECT * FROM run_parameter WHERE organization_id = ? ORDER BY parameter_version DESC`,
      [orgId],
    ).map(mapRunParameters);
  }

  save(record: RunParametersRecord): void {
    this.upsert('run_parameter', ['parameter_id'], {
      parameter_id: record.parameterId,
      organization_id: record.organizationId,
      parameter_version: record.parameterVersion,
      horizon: record.horizon,
      plan_levels: record.planLevels,
      lot_sizing_rule: record.lotSizingRule,
      substitute_strategy: record.substituteStrategy,
      include_scrap: record.includeScrap,
      calendar_id: record.calendarId,
      offset_backward_days: record.offsetBackwardDays ?? 0,
      offset_forward_days: record.offsetForwardDays ?? 0,
      period_lot_basis: record.periodLotBasis ?? 'off',
      created_at: record.createdAt,
    });
  }
}

function mapRunParameters(row: Record<string, unknown>): RunParametersRecord {
  return {
    parameterId: String(row.parameter_id),
    organizationId: String(row.organization_id),
    parameterVersion: String(row.parameter_version),
    horizon: toNumber(row.horizon),
    planLevels: toNumber(row.plan_levels),
    lotSizingRule: String(row.lot_sizing_rule),
    substituteStrategy: String(row.substitute_strategy),
    includeScrap: toBool(row.include_scrap),
    calendarId: String(row.calendar_id),
    // 旧库 / 只读挂载时列可能不存在（0020 之前）→ 按「窗口关闭」读成 0，与迁移默认值同义
    offsetBackwardDays: row.offset_backward_days === null || row.offset_backward_days === undefined ? 0 : Math.trunc(toNumber(row.offset_backward_days)),
    offsetForwardDays: row.offset_forward_days === null || row.offset_forward_days === undefined ? 0 : Math.trunc(toNumber(row.offset_forward_days)),
    periodLotBasis:
      row.period_lot_basis === null || row.period_lot_basis === undefined || String(row.period_lot_basis).trim() === ''
        ? 'off'
        : String(row.period_lot_basis).trim(),
    createdAt: String(row.created_at),
  };
}
