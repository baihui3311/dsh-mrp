/**
 * AI 建议 / 证据链 / MCP 调用日志仓储 —— 迁移 0015（docs/96）。
 *
 * - `AiSuggestionRepository`：幂等插入（`INSERT OR IGNORE` + 唯一索引
 *   `uq_ai_suggestion_org_run_key`）、按优先级/类型/物料稳定排序的列表、证据链、处置状态更新。
 *   处置更新带 `adopt_status = 'pending'` 条件：只有待处理可被采纳/驳回，并发下也返回 0 行由用例回滚。
 * - `McpCallLogRepository`：每次 MCP 调用落一行；按组织 + 工具/结果/调用方/时间筛选，时间倒序。
 *
 * 所有查询/写入都带组织范围（`organization_id = ?`）—— 鉴权不信任前端传入的组织标识（PRD 2.6）。
 */
import type {
  AiSuggestionEvidenceRecord,
  AiSuggestionFilters,
  AiSuggestionRecord,
  McpCallLogFilters,
  McpCallLogRecord,
} from '@mrp/core';
import { BaseRepository, toNullableNumber, toNullableString, toNumber } from './base';
import type { SqlParam } from '../connection';
import type { AiSuggestionAdoptionMode, AiSuggestionPriority, AiSuggestionStatus, AiSuggestionType } from '@mrp/core';
import type { McpResult, McpToolKind } from '@mrp/core';

/* ───────────── AI 建议 ───────────── */

export class AiSuggestionRepository extends BaseRepository {
  list(orgId: string, filters: AiSuggestionFilters = {}): AiSuggestionRecord[] {
    const where: string[] = ['organization_id = ?'];
    const params: SqlParam[] = [orgId];
    if (filters.runId !== undefined) {
      where.push('run_id = ?');
      params.push(filters.runId);
    }
    if (filters.status !== undefined) {
      where.push('adopt_status = ?');
      params.push(filters.status);
    }
    if (filters.type !== undefined) {
      where.push('suggestion_type = ?');
      params.push(filters.type);
    }
    if (filters.priority !== undefined) {
      where.push('priority = ?');
      params.push(filters.priority);
    }
    if (filters.materialId !== undefined) {
      where.push('material_id = ?');
      params.push(filters.materialId);
    }
    if (filters.materialCode !== undefined) {
      where.push('material_code = ?');
      params.push(filters.materialCode);
    }
    const rows = this.selectAll(
      `SELECT * FROM ai_suggestion WHERE ${where.join(' AND ')}
       ORDER BY
         CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
         CASE suggestion_type WHEN 'order' THEN 0 WHEN 'expedite' THEN 1 WHEN 'parameter-adjust' THEN 2 ELSE 3 END,
         material_code, suggestion_key, suggestion_id`,
      params,
    );
    return rows.map(mapSuggestion);
  }

  findById(orgId: string, suggestionId: string): AiSuggestionRecord | undefined {
    const row = this.selectOne(`SELECT * FROM ai_suggestion WHERE organization_id = ? AND suggestion_id = ?`, [
      orgId,
      suggestionId,
    ]);
    return row ? mapSuggestion(row) : undefined;
  }

  findByKey(orgId: string, runId: string, suggestionKey: string): AiSuggestionRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM ai_suggestion WHERE organization_id = ? AND run_id = ? AND suggestion_key = ?`,
      [orgId, runId, suggestionKey],
    );
    return row ? mapSuggestion(row) : undefined;
  }

  /**
   * 幂等插入：唯一约束 `uq_ai_suggestion_org_run_key` 命中时 `INSERT OR IGNORE` 影响 0 行
   * → 返回 false（含已驳回建议：保持原行，不复活、不覆盖处置留痕）。
   */
  insert(record: AiSuggestionRecord): boolean {
    const result = this.connection.run(
      `INSERT OR IGNORE INTO ai_suggestion
         (suggestion_id, suggestion_key, organization_id, run_id, suggestion_type, priority,
          material_id, material_code, material_name, suggested_qty, suggested_order_date,
          source_doc_no, calculation_process, evidence_text, adopt_status, linked_plan_id,
          adoption_mode, disposition_by, disposition_at, disposition_reason, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.suggestionId,
        record.suggestionKey,
        record.orgId,
        record.runId,
        record.suggestionType,
        record.priority,
        record.materialId,
        record.materialCode,
        record.materialName,
        record.suggestedQty,
        record.suggestedOrderDate,
        record.sourceDocNo,
        record.calculationProcess,
        record.evidenceText,
        record.adoptStatus,
        record.linkedPlanId,
        record.adoptionMode,
        record.dispositionBy,
        record.dispositionAt,
        record.dispositionReason,
        record.createdAt,
        record.updatedAt,
      ],
    );
    return result.changes > 0;
  }

  appendEvidence(rows: readonly AiSuggestionEvidenceRecord[]): void {
    for (const row of rows) {
      this.execute(
        `INSERT OR IGNORE INTO ai_suggestion_evidence
           (evidence_id, suggestion_id, organization_id, run_id, sequence, evidence_type,
            title, content, source_ref, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [
          row.evidenceId,
          row.suggestionId,
          row.orgId,
          row.runId,
          row.sequence,
          row.evidenceType,
          row.title,
          row.content,
          row.sourceRef,
          row.createdAt,
        ],
      );
    }
  }

  listEvidence(suggestionId: string): AiSuggestionEvidenceRecord[] {
    return this.selectAll(
      `SELECT * FROM ai_suggestion_evidence WHERE suggestion_id = ? ORDER BY sequence, evidence_id`,
      [suggestionId],
    ).map(mapEvidence);
  }

  updateDisposition(
    orgId: string,
    suggestionId: string,
    patch: {
      readonly adoptStatus: AiSuggestionStatus;
      readonly adoptionMode: AiSuggestionAdoptionMode | null;
      readonly dispositionBy: string;
      readonly dispositionAt: string;
      readonly dispositionReason: string | null;
    },
  ): number {
    const result = this.connection.run(
      `UPDATE ai_suggestion
          SET adopt_status = ?, adoption_mode = ?, disposition_by = ?, disposition_at = ?,
              disposition_reason = ?, updated_at = ?
        WHERE organization_id = ? AND suggestion_id = ? AND adopt_status = 'pending'`,
      [
        patch.adoptStatus,
        patch.adoptionMode,
        patch.dispositionBy,
        patch.dispositionAt,
        patch.dispositionReason,
        patch.dispositionAt,
        orgId,
        suggestionId,
      ],
    );
    return result.changes;
  }
}

function mapSuggestion(row: Record<string, unknown>): AiSuggestionRecord {
  return {
    suggestionId: String(row.suggestion_id),
    suggestionKey: String(row.suggestion_key),
    orgId: String(row.organization_id),
    runId: String(row.run_id),
    suggestionType: String(row.suggestion_type) as AiSuggestionType,
    priority: String(row.priority) as AiSuggestionPriority,
    materialId: String(row.material_id),
    materialCode: String(row.material_code),
    materialName: String(row.material_name),
    suggestedQty: toNullableNumber(row.suggested_qty),
    suggestedOrderDate: toNullableString(row.suggested_order_date),
    sourceDocNo: String(row.source_doc_no),
    calculationProcess: String(row.calculation_process),
    evidenceText: String(row.evidence_text),
    adoptStatus: String(row.adopt_status) as AiSuggestionStatus,
    linkedPlanId: toNullableString(row.linked_plan_id),
    adoptionMode: toNullableString(row.adoption_mode) as AiSuggestionAdoptionMode | null,
    dispositionBy: toNullableString(row.disposition_by),
    dispositionAt: toNullableString(row.disposition_at),
    dispositionReason: toNullableString(row.disposition_reason),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapEvidence(row: Record<string, unknown>): AiSuggestionEvidenceRecord {
  return {
    evidenceId: String(row.evidence_id),
    suggestionId: String(row.suggestion_id),
    orgId: String(row.organization_id),
    runId: String(row.run_id),
    sequence: toNumber(row.sequence),
    evidenceType: String(row.evidence_type),
    title: String(row.title),
    content: String(row.content),
    sourceRef: toNullableString(row.source_ref),
    createdAt: String(row.created_at),
  };
}

/* ───────────── MCP 调用日志 ───────────── */

export class McpCallLogRepository extends BaseRepository {
  insert(record: McpCallLogRecord): void {
    this.execute(
      `INSERT INTO mcp_call_log
         (log_id, organization_id, caller, operator, tool_name, tool_kind, params_json,
          result, row_count, duration_ms, error_code, error_message, occurred_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.logId,
        record.orgId,
        record.caller,
        record.operator,
        record.toolName,
        record.toolKind,
        record.paramsJson,
        record.result,
        record.rowCount,
        record.durationMs,
        record.errorCode,
        record.errorMessage,
        record.occurredAt,
      ],
    );
  }

  list(orgId: string, filters: McpCallLogFilters = {}): McpCallLogRecord[] {
    const where: string[] = ['organization_id = ?'];
    const params: SqlParam[] = [orgId];
    if (filters.toolName !== undefined) {
      where.push('tool_name = ?');
      params.push(filters.toolName);
    }
    if (filters.result !== undefined) {
      where.push('result = ?');
      params.push(filters.result);
    }
    if (filters.caller !== undefined) {
      where.push('caller = ?');
      params.push(filters.caller);
    }
    if (filters.from !== undefined) {
      where.push('occurred_at >= ?');
      params.push(filters.from);
    }
    if (filters.to !== undefined) {
      where.push('occurred_at <= ?');
      params.push(filters.to);
    }
    return this.selectAll(
      `SELECT * FROM mcp_call_log WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC, log_id DESC`,
      params,
    ).map(mapCallLog);
  }

  /** 保留期裁剪：删除本组织早于 cutoff 的日志，返回删除条数（不是无条件清空） */
  deleteBefore(orgId: string, cutoffIso: string): number {
    const result = this.connection.run(
      `DELETE FROM mcp_call_log WHERE organization_id = ? AND occurred_at < ?`,
      [orgId, cutoffIso],
    );
    return result.changes;
  }

  countAll(orgId: string): number {
    const row = this.selectOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM mcp_call_log WHERE organization_id = ?`,
      [orgId],
    );
    return toNumber(row?.n);
  }
}

function mapCallLog(row: Record<string, unknown>): McpCallLogRecord {
  return {
    logId: String(row.log_id),
    orgId: String(row.organization_id),
    caller: String(row.caller),
    operator: String(row.operator),
    toolName: String(row.tool_name),
    toolKind: String(row.tool_kind) as McpToolKind,
    paramsJson: toNullableString(row.params_json),
    result: String(row.result) as McpResult,
    rowCount: toNumber(row.row_count),
    durationMs: toNumber(row.duration_ms),
    errorCode: toNullableString(row.error_code),
    errorMessage: toNullableString(row.error_message),
    occurredAt: String(row.occurred_at),
  };
}
