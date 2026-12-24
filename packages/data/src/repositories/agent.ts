/**
 * Agent 会话运行时仓储 —— item 46 · AI 原生 R1（迁移 0018）。
 *
 * 四张表各自一个仓储：`agent_session` / `agent_message` / `agent_tool_call` / `agent_approval`。
 * 隔离口径：
 *  - 会话查询一律带 `organization_id = ? AND user_id = ?`；
 *  - 审批读取 / 状态流转带组织 + 用户 + 会话 + 审批号，跨用户 / 跨组织 / 跨会话影响 0 行；
 *  - 消息 / 工具调用 / 审批按 `session_id` 读取（会话归属已在接入层校验）。
 */
import type {
  AgentApprovalRecord,
  AgentApprovalStatus,
  AgentMessageRecord,
  AgentMessageRole,
  AgentMessageStatus,
  AgentSessionRecord,
  AgentSessionStatus,
  AgentToolCallRecord,
  AgentToolCallStatus,
  AgentToolKind,
  AgentApprovalAction,
} from '@mrp/core';
import { BaseRepository, toNullableString, toNumber } from './base';

/* ───────────── 会话 ───────────── */

export class AgentSessionRepository extends BaseRepository {
  create(record: AgentSessionRecord): void {
    this.execute(
      `INSERT INTO agent_session
         (session_id, organization_id, user_id, title, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?)`,
      [
        record.sessionId,
        record.orgId,
        record.userId,
        record.title,
        record.status,
        record.createdAt,
        record.updatedAt,
      ],
    );
  }

  findById(sessionId: string): AgentSessionRecord | undefined {
    const row = this.selectOne(`SELECT * FROM agent_session WHERE session_id = ?`, [sessionId]);
    return row ? mapSession(row) : undefined;
  }

  listByUser(orgId: string, userId: string): AgentSessionRecord[] {
    return this.selectAll(
      `SELECT * FROM agent_session WHERE organization_id = ? AND user_id = ? ORDER BY updated_at DESC, created_at DESC, session_id DESC`,
      [orgId, userId],
    ).map(mapSession);
  }

  touch(orgId: string, userId: string, sessionId: string, updatedAt: string): number {
    const result = this.connection.run(
      `UPDATE agent_session SET updated_at = ? WHERE organization_id = ? AND user_id = ? AND session_id = ?`,
      [updatedAt, orgId, userId, sessionId],
    );
    return result.changes;
  }
}

function mapSession(row: Record<string, unknown>): AgentSessionRecord {
  return {
    sessionId: String(row.session_id),
    orgId: String(row.organization_id),
    userId: String(row.user_id),
    title: String(row.title),
    status: String(row.status) as AgentSessionStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/* ───────────── 消息 ───────────── */

export class AgentMessageRepository extends BaseRepository {
  append(record: AgentMessageRecord): void {
    this.execute(
      `INSERT INTO agent_message
         (message_id, session_id, organization_id, user_id, sequence, role, content, intent, status, metadata_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.messageId,
        record.sessionId,
        record.orgId,
        record.userId,
        record.sequence,
        record.role,
        record.content,
        record.intent,
        record.status,
        record.metadataJson,
        record.createdAt,
      ],
    );
  }

  finalizeMessage(input: {
    readonly messageId: string;
    readonly sessionId: string;
    readonly orgId: string;
    readonly content: string;
    readonly status: AgentMessageStatus;
    readonly intent: string | null;
    readonly metadataJson: string | null;
  }): number {
    const result = this.connection.run(
      `UPDATE agent_message
          SET content = ?, status = ?, intent = ?, metadata_json = ?
        WHERE message_id = ? AND session_id = ? AND organization_id = ?`,
      [input.content, input.status, input.intent, input.metadataJson, input.messageId, input.sessionId, input.orgId],
    );
    return result.changes;
  }

  listBySession(sessionId: string): AgentMessageRecord[] {
    return this.selectAll(`SELECT * FROM agent_message WHERE session_id = ? ORDER BY sequence ASC, message_id ASC`, [
      sessionId,
    ]).map(mapMessage);
  }

  nextSequence(sessionId: string): number {
    const row = this.selectOne<{ n: number }>(
      `SELECT COALESCE(MAX(sequence), 0) AS n FROM agent_message WHERE session_id = ?`,
      [sessionId],
    );
    return toNumber(row?.n) + 1;
  }
}

function mapMessage(row: Record<string, unknown>): AgentMessageRecord {
  return {
    messageId: String(row.message_id),
    sessionId: String(row.session_id),
    orgId: String(row.organization_id),
    userId: String(row.user_id),
    sequence: toNumber(row.sequence),
    role: String(row.role) as AgentMessageRole,
    content: String(row.content),
    intent: toNullableString(row.intent),
    status: String(row.status) as AgentMessageStatus,
    metadataJson: toNullableString(row.metadata_json),
    createdAt: String(row.created_at),
  };
}

/* ───────────── 工具调用 ───────────── */

export class AgentToolCallRepository extends BaseRepository {
  append(record: AgentToolCallRecord): void {
    this.execute(
      `INSERT INTO agent_tool_call
         (call_id, session_id, message_id, organization_id, user_id, tool_name, tool_kind, params_json,
          result_summary, result_ref, result_json, status, duration_ms, error_message, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.callId,
        record.sessionId,
        record.messageId,
        record.orgId,
        record.userId,
        record.toolName,
        record.toolKind,
        record.paramsJson,
        record.resultSummary,
        record.resultRef,
        record.resultJson,
        record.status,
        record.durationMs,
        record.errorMessage,
        record.createdAt,
      ],
    );
  }

  listBySession(sessionId: string): AgentToolCallRecord[] {
    return this.selectAll(
      `SELECT * FROM agent_tool_call WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
      [sessionId],
    ).map(mapToolCall);
  }
}

function mapToolCall(row: Record<string, unknown>): AgentToolCallRecord {
  return {
    callId: String(row.call_id),
    sessionId: String(row.session_id),
    messageId: toNullableString(row.message_id),
    orgId: String(row.organization_id),
    userId: String(row.user_id),
    toolName: String(row.tool_name),
    toolKind: String(row.tool_kind) as AgentToolKind,
    paramsJson: toNullableString(row.params_json),
    resultSummary: toNullableString(row.result_summary),
    resultRef: toNullableString(row.result_ref),
    resultJson: toNullableString(row.result_json),
    status: String(row.status) as AgentToolCallStatus,
    durationMs: toNumber(row.duration_ms),
    errorMessage: toNullableString(row.error_message),
    createdAt: String(row.created_at),
  };
}

/* ───────────── 审批 ───────────── */

export class AgentApprovalRepository extends BaseRepository {
  insert(record: AgentApprovalRecord): void {
    this.execute(
      `INSERT INTO agent_approval
         (approval_id, session_id, message_id, organization_id, user_id, action, tool_name, params_json,
          preview_json, status, decision_by, decided_at, decision_idempotency_key, decision_reason,
          execution_result_json, error_message, expires_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.approvalId,
        record.sessionId,
        record.messageId,
        record.orgId,
        record.userId,
        record.action,
        record.toolName,
        record.paramsJson,
        record.previewJson,
        record.status,
        record.decisionBy,
        record.decidedAt,
        record.decisionIdempotencyKey,
        record.decisionReason,
        record.executionResultJson,
        record.errorMessage,
        record.expiresAt,
        record.createdAt,
        record.updatedAt,
      ],
    );
  }

  findById(orgId: string, userId: string, sessionId: string, approvalId: string): AgentApprovalRecord | undefined {
    const row = this.selectOne(
      `SELECT * FROM agent_approval
        WHERE organization_id = ? AND user_id = ? AND session_id = ? AND approval_id = ?`,
      [orgId, userId, sessionId, approvalId],
    );
    return row ? mapApproval(row) : undefined;
  }

  listBySession(sessionId: string): AgentApprovalRecord[] {
    return this.selectAll(
      `SELECT * FROM agent_approval WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
      [sessionId],
    ).map(mapApproval);
  }

  decidePending(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly approvalId: string;
    readonly status: AgentApprovalStatus;
    readonly decisionBy: string;
    readonly decidedAt: string;
    readonly idempotencyKey: string | null;
    readonly reason: string | null;
    readonly errorMessage: string | null;
    readonly updatedAt: string;
  }): number {
    const result = this.connection.run(
      `UPDATE agent_approval
          SET status = ?, decision_by = ?, decided_at = ?, decision_idempotency_key = ?,
              decision_reason = ?, error_message = ?, updated_at = ?
        WHERE organization_id = ? AND user_id = ? AND session_id = ? AND approval_id = ? AND status = 'pending'`,
      [
        input.status,
        input.decisionBy,
        input.decidedAt,
        input.idempotencyKey,
        input.reason,
        input.errorMessage,
        input.updatedAt,
        input.orgId,
        input.userId,
        input.sessionId,
        input.approvalId,
      ],
    );
    return result.changes;
  }

  updateExecution(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly approvalId: string;
    readonly status: AgentApprovalStatus;
    readonly executionResultJson: string | null;
    readonly errorMessage: string | null;
    readonly updatedAt: string;
  }): number {
    const result = this.connection.run(
      `UPDATE agent_approval
          SET status = ?, execution_result_json = ?, error_message = ?, updated_at = ?
        WHERE organization_id = ? AND user_id = ? AND session_id = ? AND approval_id = ?`,
      [
        input.status,
        input.executionResultJson,
        input.errorMessage,
        input.updatedAt,
        input.orgId,
        input.userId,
        input.sessionId,
        input.approvalId,
      ],
    );
    return result.changes;
  }
}

function mapApproval(row: Record<string, unknown>): AgentApprovalRecord {
  return {
    approvalId: String(row.approval_id),
    sessionId: String(row.session_id),
    messageId: toNullableString(row.message_id),
    orgId: String(row.organization_id),
    userId: String(row.user_id),
    action: String(row.action) as AgentApprovalAction,
    toolName: String(row.tool_name),
    paramsJson: toNullableString(row.params_json),
    previewJson: String(row.preview_json),
    status: String(row.status) as AgentApprovalStatus,
    decisionBy: toNullableString(row.decision_by),
    decidedAt: toNullableString(row.decided_at),
    decisionIdempotencyKey: toNullableString(row.decision_idempotency_key),
    decisionReason: toNullableString(row.decision_reason),
    executionResultJson: toNullableString(row.execution_result_json),
    errorMessage: toNullableString(row.error_message),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
