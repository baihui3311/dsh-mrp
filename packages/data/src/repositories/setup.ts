/**
 * 引导与治理仓储 —— 引导进度 / 引导任务 / 清除记录 / 审计日志。
 */
import type { SetupPhase, StepState, StepStatus } from '@mrp/core';
import { BaseRepository, toBool, toNullableString, toNumber } from './base';

export interface SetupProgressRecord {
  readonly orgId: string;
  readonly setupVersion: string;
  readonly phase: SetupPhase;
  readonly currentStep: string;
  readonly steps: ReadonlyMap<string, StepState>;
  readonly sampleDataLoaded: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly operator: string;
}

export class SetupProgressRepository extends BaseRepository {
  findByOrg(orgId: string): SetupProgressRecord | undefined {
    const row = this.selectOne(`SELECT * FROM setup_progress WHERE organization_id = ?`, [orgId]);
    return row ? mapSetupProgress(row) : undefined;
  }

  save(record: SetupProgressRecord): void {
    const stepStatus: Record<string, { status: string; criteriaSummary: string | null }> = {};
    for (const [stepId, state] of record.steps) {
      stepStatus[stepId] = { status: state.status, criteriaSummary: state.criteriaSummary };
    }
    this.upsert('setup_progress', ['organization_id'], {
      organization_id: record.orgId,
      setup_version: record.setupVersion,
      phase: record.phase,
      current_step: record.currentStep,
      step_status: JSON.stringify(stepStatus),
      sample_data_loaded: record.sampleDataLoaded,
      started_at: record.startedAt,
      updated_at: record.updatedAt,
      completed_at: record.completedAt,
      operator: record.operator,
    });
  }
}

function mapSetupProgress(row: Record<string, unknown>): SetupProgressRecord {
  const raw = String(row.step_status);
  let parsed: Record<string, { status?: string; criteriaSummary?: string | null }> = {};
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    parsed = {};
  }
  const steps = new Map<string, StepState>();
  for (const [stepId, state] of Object.entries(parsed)) {
    steps.set(stepId, {
      status: (state.status ?? 'not-started') as StepStatus,
      criteriaSummary: state.criteriaSummary ?? null,
    });
  }
  return {
    orgId: String(row.organization_id),
    setupVersion: String(row.setup_version),
    phase: String(row.phase) as SetupPhase,
    currentStep: String(row.current_step),
    steps,
    sampleDataLoaded: toBool(row.sample_data_loaded),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    completedAt: toNullableString(row.completed_at),
    operator: String(row.operator),
  };
}

/* ───────────── 引导任务 ───────────── */

export type SetupTaskType = 'sample-data-load' | 'erp-sync' | 'run';
export type SetupTaskStatus = 'queued' | 'running' | 'succeeded' | 'partially-succeeded' | 'failed';

export interface SetupTaskRecord {
  readonly taskId: string;
  readonly orgId: string;
  readonly taskType: SetupTaskType;
  readonly relatedStep: string | null;
  readonly status: SetupTaskStatus;
  readonly progress: number;
  readonly totalCount: number;
  readonly doneCount: number;
  readonly idempotencyKey: string | null;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export class SetupTaskRepository extends BaseRepository {
  findById(taskId: string): SetupTaskRecord | undefined {
    const row = this.selectOne(`SELECT * FROM setup_task WHERE task_id = ?`, [taskId]);
    return row ? mapSetupTask(row) : undefined;
  }

  /** 幂等键命中视为同一任务（PRD 5.1.4「按编码去重保证重试幂等」） */
  findByIdempotencyKey(orgId: string, idempotencyKey: string): SetupTaskRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM setup_task WHERE organization_id = ? AND idempotency_key = ?`,
      [orgId, idempotencyKey],
    );
    return row ? mapSetupTask(row) : undefined;
  }

  listByOrg(orgId: string): SetupTaskRecord[] {
    return this.selectAll(`SELECT * FROM setup_task WHERE organization_id = ? ORDER BY started_at DESC`, [orgId]).map(
      mapSetupTask,
    );
  }

  save(record: SetupTaskRecord): void {
    this.upsert('setup_task', ['task_id'], {
      task_id: record.taskId,
      organization_id: record.orgId,
      task_type: record.taskType,
      related_step: record.relatedStep,
      status: record.status,
      progress: record.progress,
      total_count: record.totalCount,
      done_count: record.doneCount,
      idempotency_key: record.idempotencyKey,
      error_code: record.errorCode,
      error_detail: record.errorDetail,
      started_at: record.startedAt,
      ended_at: record.endedAt,
    });
  }
}

function mapSetupTask(row: Record<string, unknown>): SetupTaskRecord {
  return {
    taskId: String(row.task_id),
    orgId: String(row.organization_id),
    taskType: String(row.task_type) as SetupTaskType,
    relatedStep: toNullableString(row.related_step),
    status: String(row.status) as SetupTaskStatus,
    progress: toNumber(row.progress),
    totalCount: toNumber(row.total_count),
    doneCount: toNumber(row.done_count),
    idempotencyKey: toNullableString(row.idempotency_key),
    errorCode: toNullableString(row.error_code),
    errorDetail: toNullableString(row.error_detail),
    startedAt: String(row.started_at),
    endedAt: toNullableString(row.ended_at),
  };
}

/* ───────────── 清除记录 ───────────── */

export type PurgeObjectType = 'attribution' | 'plan-order' | 'run-and-snapshot' | 'document' | 'masterdata';

export interface PurgeRecordRecord {
  readonly purgeId: string;
  readonly orgId: string;
  readonly objectType: PurgeObjectType;
  readonly previewCount: number;
  readonly deletedCount: number;
  readonly relatedRunIds: string | null;
  readonly purgedAt: string;
  readonly operator: string;
}

export class PurgeRecordRepository extends BaseRepository {
  listByOrg(orgId: string): PurgeRecordRecord[] {
    return this.selectAll(`SELECT * FROM purge_record WHERE organization_id = ? ORDER BY purged_at DESC`, [orgId]).map(
      mapPurgeRecord,
    );
  }

  save(record: PurgeRecordRecord): void {
    this.upsert('purge_record', ['purge_id'], {
      purge_id: record.purgeId,
      organization_id: record.orgId,
      object_type: record.objectType,
      preview_count: record.previewCount,
      deleted_count: record.deletedCount,
      related_run_ids: record.relatedRunIds,
      purged_at: record.purgedAt,
      operator: record.operator,
    });
  }
}

function mapPurgeRecord(row: Record<string, unknown>): PurgeRecordRecord {
  return {
    purgeId: String(row.purge_id),
    orgId: String(row.organization_id),
    objectType: String(row.object_type) as PurgeObjectType,
    previewCount: toNumber(row.preview_count),
    deletedCount: toNumber(row.deleted_count),
    relatedRunIds: toNullableString(row.related_run_ids),
    purgedAt: String(row.purged_at),
    operator: String(row.operator),
  };
}

/* ───────────── 审计日志 ───────────── */

export interface AuditLogRecord {
  readonly auditId: string;
  readonly orgId: string;
  readonly operator: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly beforeValue: string | null;
  readonly afterValue: string | null;
  readonly operatedAt: string;
}

export class AuditLogRepository extends BaseRepository {
  listByOrg(orgId: string, limit = 200): AuditLogRecord[] {
    return this.selectAll(
      `SELECT * FROM audit_log WHERE organization_id = ? ORDER BY operated_at DESC LIMIT ?`,
      [orgId, limit],
    ).map(mapAuditLog);
  }

  /**
   * P-05：按条件查询审计日志（筛选 + 分页，返回 total）。
   * 审计日志**只读**：本类不提供 update / delete。
   */
  query(filter: {
    orgId: string;
    operator?: string;
    objectType?: string;
    from?: string;
    to?: string;
    page: number;
    pageSize: number;
  }): { items: AuditLogRecord[]; total: number; page: number; pageSize: number } {
    const where: string[] = ['organization_id = ?'];
    const params: (string | number)[] = [filter.orgId];
    if (filter.operator !== undefined && filter.operator !== '') {
      where.push('operator = ?');
      params.push(filter.operator);
    }
    if (filter.objectType !== undefined && filter.objectType !== '') {
      where.push('object_type = ?');
      params.push(filter.objectType);
    }
    if (filter.from !== undefined && filter.from !== '') {
      where.push('operated_at >= ?');
      params.push(filter.from);
    }
    if (filter.to !== undefined && filter.to !== '') {
      where.push('operated_at <= ?');
      params.push(filter.to);
    }
    const clause = where.join(' AND ');
    const total = Number(
      this.selectOne<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE ${clause}`, params)?.n ?? 0,
    );
    const offset = (filter.page - 1) * filter.pageSize;
    const items = this.selectAll(
      `SELECT * FROM audit_log WHERE ${clause} ORDER BY operated_at DESC LIMIT ? OFFSET ?`,
      [...params, filter.pageSize, offset],
    ).map(mapAuditLog);
    return { items, total, page: filter.page, pageSize: filter.pageSize };
  }

  append(record: AuditLogRecord): void {
    this.insertIgnore('audit_log', {
      audit_id: record.auditId,
      organization_id: record.orgId,
      operator: record.operator,
      object_type: record.objectType,
      object_id: record.objectId,
      before_value: record.beforeValue,
      after_value: record.afterValue,
      operated_at: record.operatedAt,
    });
  }
}

function mapAuditLog(row: Record<string, unknown>): AuditLogRecord {
  return {
    auditId: String(row.audit_id),
    orgId: String(row.organization_id),
    operator: String(row.operator),
    objectType: String(row.object_type),
    objectId: String(row.object_id),
    beforeValue: toNullableString(row.before_value),
    afterValue: toNullableString(row.after_value),
    operatedAt: String(row.operated_at),
  };
}


/**
 * 批32 · 跨端契约：引导**个人进度**（用户 × 组织维度；0030 伴表）。
 * 与组织就绪状态（`setup_progress`，0001）分离：示例导入 / 组织级校验归组织态，
 * 「看到哪一步」归用户态——第二位用户重看不继承甲的进度、不触发示例导入。
 */
export interface SetupUserProgressRecord {
  readonly orgId: string;
  readonly userId: string;
  readonly setupVersion: string;
  readonly phase: string;
  readonly currentStep: string;
  readonly updatedAt: string;
}

/** 批32：SetupRepo 的个人进度两方法（供 adapters 的 setupRepo 聚合实现） */
export function setupUserProgressIo(repo: SetupUserProgressRepository): {
  getUserProgress(orgId: string, userId: string): SetupUserProgressRecord | undefined;
  saveUserProgress(record: SetupUserProgressRecord): void;
} {
  return {
    getUserProgress: (orgId, userId) => repo.findByOrgUser(orgId, userId),
    saveUserProgress: (record) => repo.save(record),
  };
}

export class SetupUserProgressRepository extends BaseRepository {
  findByOrgUser(orgId: string, userId: string): SetupUserProgressRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM setup_user_progress WHERE organization_id = ? AND user_id = ?`,
      [orgId, userId],
    );
    return row
      ? {
          orgId: String(row.organization_id),
          userId: String(row.user_id),
          setupVersion: String(row.setup_version),
          phase: String(row.phase),
          currentStep: String(row.current_step),
          updatedAt: String(row.updated_at),
        }
      : undefined;
  }

  save(record: SetupUserProgressRecord): void {
    this.upsert('setup_user_progress', ['organization_id', 'user_id'], {
      organization_id: record.orgId,
      user_id: record.userId,
      setup_version: record.setupVersion,
      phase: record.phase,
      current_step: record.currentStep,
      updated_at: record.updatedAt,
    });
  }
}
