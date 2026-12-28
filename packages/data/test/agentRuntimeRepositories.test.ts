/**
 * item 46 · 迁移 0018（Agent 运行时四表）与四个仓储单测。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  BUSINESS_TABLE_NAMES,
  SqliteConnection,
  createBusinessRepositories,
  dialectOf,
  migration0018,
  renderMigrationStatements,
  runMigrations,
} from '../src/index';
import type {
  AgentApprovalRecord,
  AgentMessageRecord,
  AgentSessionRecord,
  AgentToolCallRecord,
} from '@mrp/core';

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(join(mkdtempSync(join(tmpdir(), 'mrp-agent-data-')), 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

const session = (overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord => ({
  sessionId: 'AGSESS-1',
  orgId: 'ORG-HZ',
  userId: 'USR-1',
  title: '新会话',
  status: 'active',
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});

const message = (overrides: Partial<AgentMessageRecord> = {}): AgentMessageRecord => ({
  messageId: 'AGMSG-1',
  sessionId: 'AGSESS-1',
  orgId: 'ORG-HZ',
  userId: 'USR-1',
  sequence: 1,
  role: 'user',
  content: '本周缺料影响交期',
  intent: 'shortage_impact',
  status: 'completed',
  metadataJson: null,
  createdAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});

const toolCall = (overrides: Partial<AgentToolCallRecord> = {}): AgentToolCallRecord => ({
  callId: 'AGTC-1',
  sessionId: 'AGSESS-1',
  messageId: 'AGMSG-2',
  orgId: 'ORG-HZ',
  userId: 'USR-1',
  toolName: 'query_kitting',
  toolKind: 'read',
  paramsJson: '{"runId":"RUN-1"}',
  resultSummary: '查询到 7 条记录',
  resultRef: 'RUN-1',
  resultJson: '{"rows":7}',
  status: 'success',
  durationMs: 3,
  errorMessage: null,
  createdAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});

const approval = (overrides: Partial<AgentApprovalRecord> = {}): AgentApprovalRecord => ({
  approvalId: 'AGAP-1',
  sessionId: 'AGSESS-1',
  messageId: 'AGMSG-2',
  orgId: 'ORG-HZ',
  userId: 'USR-1',
  action: 'trigger_run',
  toolName: 'trigger_run',
  paramsJson: '{}',
  previewJson: '{"title":"重新运算"}',
  status: 'pending',
  decisionBy: null,
  decidedAt: null,
  decisionIdempotencyKey: null,
  decisionReason: null,
  executionResultJson: null,
  errorMessage: null,
  expiresAt: '2026-12-17T00:10:00.000Z',
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});

describe('item 46 · 迁移 0018 四表与索引（只增不改）', () => {
  it('业务库 46 张表（0027 起），四张 Agent 表在列；0018 仍在链上（链尾已到 0020，版本号严格递增）', () => {
    const connection = openBusiness();
    const tables = connection.listTables();
    expect(tables.length).toBe(46);
    expect(tables).toEqual([...BUSINESS_TABLE_NAMES].sort());
    for (const name of ['agent_session', 'agent_message', 'agent_tool_call', 'agent_approval']) {
      expect(tables).toContain(name);
      expect(BUSINESS_TABLE_NAMES).toContain(name);
    }
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    /**
     * doc 36 · A-1/A-4：0019（bom_line.offset_days）与 0020（run_parameter 冲销窗口两列）
     * 都是 statements 通道补列、**不增表**，所以本批之前 42 张表的断言不变（0025 起为 46 张，见 doc 53）。
     * 这里从「链尾恰为 0018」改成「链尾 ≥ 0020 且 0018 仍在链上」——
     * 钉住的是「本迁移没被后加的迁移挤掉 / 版本号仍严格递增」，而不是「它必须是最后一支」
     * （后者每次追加迁移都要来改一次，是噪声断言；同口径见 defaultWorkingDaysMigration.test.ts）。
     */
    expect(versions).toContain(18);
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(20);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(migration0018.target).toBe('business');
    connection.close();
  });

  it('索引落地：org+user+updated、session+created、审批状态/过期；消息会话序号唯一', () => {
    const connection = openBusiness();
    const indexes = connection.listIndexes();
    for (const name of [
      'idx_agent_session_org_user_updated',
      'idx_agent_message_session_created',
      'idx_agent_tool_call_session_created',
      'idx_agent_approval_session_created',
      'idx_agent_approval_org_status',
      'idx_agent_approval_expires',
    ]) {
      expect(indexes.find((i) => i.name === name), `缺索引 ${name}`).toBeDefined();
    }
    expect(indexes.find((i) => i.name === 'uq_agent_message_session_seq')).toMatchObject({
      table: 'agent_message',
      unique: true,
      columns: ['session_id', 'sequence'],
    });
    connection.close();
  });

  it('两方言均渲染四表 DDL（mssql 非空跑）', () => {
    for (const name of ['sqlite', 'mssql'] as const) {
      const joined = renderMigrationStatements(dialectOf(name), migration0018).join('\n');
      for (const table of ['agent_session', 'agent_message', 'agent_tool_call', 'agent_approval']) {
        expect(joined).toContain(table);
      }
    }
    expect(renderMigrationStatements(dialectOf('mssql'), migration0018).join('\n')).toContain('nvarchar');
  });
});

describe('item 46 · Agent 四仓储（组织 + 用户隔离、幂等状态机）', () => {
  it('会话：创建 / 查询 / 按最近更新倒序 / 仅本人 + 本组织可见 / touch 带归属条件', () => {
    const connection = openBusiness();
    const repo = createBusinessRepositories(connection).agentSession;
    repo.create(session({ sessionId: 'AGSESS-1', title: '会话一', updatedAt: '2026-12-17T00:00:00.000Z' }));
    repo.create(session({ sessionId: 'AGSESS-2', title: '会话二', updatedAt: '2026-12-17T01:00:00.000Z' }));
    repo.create(session({ sessionId: 'AGSESS-3', userId: 'USR-2', title: '别人的' }));
    repo.create(session({ sessionId: 'AGSESS-4', orgId: 'ORG-OTHER', title: '别组织' }));
    expect(repo.listByUser('ORG-HZ', 'USR-1').map((s) => s.sessionId)).toEqual(['AGSESS-2', 'AGSESS-1']);
    expect(repo.listByUser('ORG-HZ', 'USR-2').map((s) => s.sessionId)).toEqual(['AGSESS-3']);
    expect(repo.findById('AGSESS-1')?.title).toBe('会话一');
    expect(repo.touch('ORG-HZ', 'USR-2', 'AGSESS-1', '2026-12-17T02:00:00.000Z')).toBe(0);
    expect(repo.touch('ORG-HZ', 'USR-1', 'AGSESS-1', '2026-12-17T02:00:00.000Z')).toBe(1);
    expect(repo.findById('AGSESS-1')?.updatedAt).toBe('2026-12-17T02:00:00.000Z');
    connection.close();
  });

  it('消息：会话内序号递增且唯一；finalize 只更新正文/状态/意图/元数据', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    repos.agentSession.create(session());
    expect(repos.agentMessage.nextSequence('AGSESS-1')).toBe(1);
    repos.agentMessage.append(message({ messageId: 'M1', sequence: 1, content: '问' }));
    repos.agentMessage.append(message({ messageId: 'M2', sequence: 2, role: 'assistant', content: '' }));
    expect(repos.agentMessage.nextSequence('AGSESS-1')).toBe(3);
    expect(() => repos.agentMessage.append(message({ messageId: 'M3', sequence: 2 }))).toThrow();
    expect(repos.agentMessage.finalizeMessage({
      messageId: 'M2',
      sessionId: 'AGSESS-1',
      orgId: 'ORG-HZ',
      content: '答',
      status: 'error',
      intent: 'unknown',
      metadataJson: '{"sources":[]}',
    })).toBe(1);
    const list = repos.agentMessage.listBySession('AGSESS-1');
    expect(list.map((m) => m.sequence)).toEqual([1, 2]);
    expect(list[1]).toMatchObject({ content: '答', status: 'error', intent: 'unknown' });
    // 跨组织 finalize 不生效
    expect(repos.agentMessage.finalizeMessage({
      messageId: 'M2',
      sessionId: 'AGSESS-1',
      orgId: 'ORG-OTHER',
      content: 'x',
      status: 'completed',
      intent: null,
      metadataJson: null,
    })).toBe(0);
    connection.close();
  });

  it('工具调用：落库与按会话顺序读取；状态枚举含 pending-approval', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    repos.agentSession.create(session());
    repos.agentToolCall.append(toolCall({ callId: 'T1' }));
    repos.agentToolCall.append(toolCall({ callId: 'T2', status: 'pending-approval', toolName: 'trigger_run' }));
    const rows = repos.agentToolCall.listBySession('AGSESS-1');
    expect(rows.map((r) => r.callId)).toEqual(['T1', 'T2']);
    expect(rows[1]?.status).toBe('pending-approval');
    connection.close();
  });

  it('审批：按 org+user+session 隔离；decidePending 仅从 pending 生效；拒绝/过期零业务写入语义由条件更新保证', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    repos.agentSession.create(session());
    repos.agentApproval.insert(approval());
    expect(repos.agentApproval.findById('ORG-HZ', 'USR-1', 'AGSESS-1', 'AGAP-1')?.status).toBe('pending');
    expect(repos.agentApproval.findById('ORG-HZ', 'USR-2', 'AGSESS-1', 'AGAP-1')).toBeUndefined();
    expect(repos.agentApproval.findById('ORG-HZ', 'USR-1', 'AGSESS-OTHER', 'AGAP-1')).toBeUndefined();
    expect(repos.agentApproval.findById('ORG-OTHER', 'USR-1', 'AGSESS-1', 'AGAP-1')).toBeUndefined();

    const decide = (status: AgentApprovalRecord['status']) =>
      repos.agentApproval.decidePending({
        orgId: 'ORG-HZ',
        userId: 'USR-1',
        sessionId: 'AGSESS-1',
        approvalId: 'AGAP-1',
        status,
        decisionBy: 'solo',
        decidedAt: '2026-12-17T00:01:00.000Z',
        idempotencyKey: 'key-1',
        reason: '拒绝原因',
        errorMessage: null,
        updatedAt: '2026-12-17T00:01:00.000Z',
      });
    // 跨用户 decide 影响 0 行
    expect(
      repos.agentApproval.decidePending({
        orgId: 'ORG-HZ',
        userId: 'USR-2',
        sessionId: 'AGSESS-1',
        approvalId: 'AGAP-1',
        status: 'approved',
        decisionBy: 'other',
        decidedAt: '2026-12-17T00:01:00.000Z',
        idempotencyKey: null,
        reason: null,
        errorMessage: null,
        updatedAt: '2026-12-17T00:01:00.000Z',
      }),
    ).toBe(0);
    expect(decide('rejected')).toBe(1);
    expect(decide('approved')).toBe(0);
    expect(decide('expired')).toBe(0);
    const after = repos.agentApproval.findById('ORG-HZ', 'USR-1', 'AGSESS-1', 'AGAP-1')!;
    expect(after).toMatchObject({
      status: 'rejected',
      decisionBy: 'solo',
      decisionIdempotencyKey: 'key-1',
      decisionReason: '拒绝原因',
      executionResultJson: null,
    });
    expect(
      repos.agentApproval.updateExecution({
        orgId: 'ORG-HZ',
        userId: 'USR-1',
        sessionId: 'AGSESS-1',
        approvalId: 'AGAP-1',
        status: 'approved',
        executionResultJson: '{"runId":"RUN-1"}',
        errorMessage: null,
        updatedAt: '2026-12-17T00:02:00.000Z',
      }),
    ).toBe(1);
    expect(repos.agentApproval.findById('ORG-HZ', 'USR-1', 'AGSESS-1', 'AGAP-1')?.executionResultJson).toBe(
      '{"runId":"RUN-1"}',
    );
    connection.close();
  });
});
