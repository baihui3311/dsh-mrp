/**
 * M3 · 迁移 0015 与 AI 建议 / MCP 日志仓储单测（docs/96）。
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
  mssqlDialect,
  migration0015,
  renderMigrationStatements,
  runMigrations,
  sqliteDialect,
} from '../src/index';
import type { AiSuggestionRecord, McpCallLogRecord } from '@mrp/core';

function tempPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'mrp-ai-data-')), name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

function suggestion(overrides: Partial<AiSuggestionRecord> = {}): AiSuggestionRecord {
  return {
    suggestionId: 'AIS-1',
    suggestionKey: 'order:PL-1',
    orgId: 'ORG-HZ',
    runId: 'RUN-1',
    suggestionType: 'order',
    priority: 'high',
    materialId: 'RM-1',
    materialCode: 'RM-1',
    materialName: '原料一',
    suggestedQty: 100,
    suggestedOrderDate: '2026-12-16',
    sourceDocNo: 'XSDD000001',
    calculationProcess: '1) 毛需求 ... 2) 冲销 ... 3) 净需求 ...',
    evidenceText: '来源单据：XSDD000001',
    adoptStatus: 'pending',
    linkedPlanId: 'PL-1',
    adoptionMode: null,
    dispositionBy: null,
    dispositionAt: null,
    dispositionReason: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function log(overrides: Partial<McpCallLogRecord> = {}): McpCallLogRecord {
  return {
    logId: 'MCP-1',
    orgId: 'ORG-HZ',
    caller: 'agent-1',
    operator: 'solo',
    toolName: 'query_plans',
    toolKind: 'read',
    paramsJson: '{"runId":"RUN-1"}',
    result: 'success',
    rowCount: 7,
    durationMs: 3,
    errorCode: null,
    errorMessage: null,
    occurredAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

describe('M3 · 迁移 0015 三张新表', () => {
  it('三张表进入业务库（45 张，0025 起）且 0015 仍在迁移链上、版本号不重复不倒退', () => {
    const connection = openBusiness();
    expect(connection.listTables().length).toBe(45);
    for (const table of ['ai_suggestion', 'ai_suggestion_evidence', 'mcp_call_log']) {
      expect(connection.listTables()).toContain(table);
      expect(BUSINESS_TABLE_NAMES).toContain(table);
    }
    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    /*
      item 6 · Q4 合法迁移（原因登记在 docs/101）：
      原断言 `versions[versions.length - 1] === 15` 钉的是「0015 是迁移链末尾」；
      本项按「迁移只增不改」追加 0016（日历例外仅活动行过滤唯一索引），0015 不再是链尾。
      迁移为：0015 仍在链上、链尾 >= 15（后续只增迁移不会假红）、版本号仍唯一且严格递增。
    */
    expect(versions).toContain(15);
    expect(versions[versions.length - 1]).toBeGreaterThanOrEqual(15);
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(migration0015.version).toBe(15);
    expect(migration0015.target).toBe('business');
    connection.close();
  });

  it('幂等键与索引落地：建议唯一键（组织+运算+键）、证据顺序唯一、日志按组织+时间/结果/工具', () => {
    const connection = openBusiness();
    const indexes = connection.listIndexes();
    expect(indexes.find((i) => i.name === 'uq_ai_suggestion_org_run_key')).toMatchObject({
      table: 'ai_suggestion',
      unique: true,
      columns: ['organization_id', 'run_id', 'suggestion_key'],
    });
    expect(indexes.find((i) => i.name === 'uq_ai_suggestion_evidence_seq')).toMatchObject({
      table: 'ai_suggestion_evidence',
      unique: true,
      columns: ['suggestion_id', 'sequence'],
    });
    for (const name of [
      'idx_ai_suggestion_org_run',
      'idx_ai_suggestion_org_status',
      'idx_mcp_call_log_org_occurred',
      'idx_mcp_call_log_org_result',
      'idx_mcp_call_log_org_tool',
    ]) {
      expect(indexes.find((i) => i.name === name), `缺索引 ${name}`).toBeDefined();
    }
    connection.close();
  });

  it('两方言都渲染出 DDL（mssql 侧不是空跑）；sqlite/mssql 列类型形状不同', () => {
    for (const name of ['sqlite', 'mssql'] as const) {
      const statements = renderMigrationStatements(dialectOf(name), migration0015);
      expect(statements.length).toBeGreaterThan(3);
      const joined = statements.join('\n');
      expect(joined).toContain('ai_suggestion');
      expect(joined).toContain('ai_suggestion_evidence');
      expect(joined).toContain('mcp_call_log');
    }
    const lite = renderMigrationStatements(sqliteDialect, migration0015).join('\n');
    const ms = renderMigrationStatements(mssqlDialect, migration0015).join('\n');
    expect(lite).toContain('REAL');
    expect(ms).toContain('decimal(18,4)');
    expect(ms).toContain('nvarchar');
    expect(ms).not.toBe(lite);
  });
});

describe('M3 · AiSuggestionRepository', () => {
  it('幂等插入：同 org+run+key 重复插入返回 false 且不覆盖已驳回终态', () => {
    const connection = openBusiness();
    const repo = createBusinessRepositories(connection).aiSuggestion;
    expect(repo.insert(suggestion())).toBe(true);
    expect(repo.insert(suggestion({ suggestionId: 'AIS-DUP' }))).toBe(false);
    expect(repo.list('ORG-HZ')).toHaveLength(1);

    // 驳回后重复生成（同 key 插入）不复活、不覆盖处置留痕
    expect(
      repo.updateDisposition('ORG-HZ', 'AIS-1', {
        adoptStatus: 'rejected',
        adoptionMode: null,
        dispositionBy: 'solo',
        dispositionAt: '2026-12-16T01:00:00.000Z',
        dispositionReason: '不需要',
      }),
    ).toBe(1);
    expect(repo.insert(suggestion({ suggestionId: 'AIS-REVIVE' }))).toBe(false);
    const after = repo.findById('ORG-HZ', 'AIS-1')!;
    expect(after.adoptStatus).toBe('rejected');
    expect(after.dispositionReason).toBe('不需要');
    expect(repo.list('ORG-HZ')).toHaveLength(1);
    connection.close();
  });

  it('处置更新只从 pending 生效（二次更新返回 0）；证据按 sequence 读取；组织范围隔离', () => {
    const connection = openBusiness();
    const repo = createBusinessRepositories(connection).aiSuggestion;
    repo.insert(suggestion({ suggestionId: 'AIS-1', suggestionKey: 'order:PL-1' }));
    repo.insert(
      suggestion({
        suggestionId: 'AIS-2',
        suggestionKey: 'parameter-adjust:RM-1:PL-1',
        suggestionType: 'parameter-adjust',
        priority: 'medium',
        suggestedQty: null,
        suggestedOrderDate: null,
      }),
    );
    repo.insert(suggestion({ suggestionId: 'AIS-3', orgId: 'ORG-OTHER', suggestionKey: 'order:PL-1' }));

    expect(repo.findById('ORG-OTHER', 'AIS-1')).toBeUndefined();
    expect(repo.list('ORG-OTHER').map((row) => row.suggestionId)).toEqual(['AIS-3']);
    expect(repo.list('ORG-HZ', { type: 'parameter-adjust' }).map((row) => row.suggestionId)).toEqual(['AIS-2']);
    expect(repo.list('ORG-HZ', { priority: 'high' }).map((row) => row.suggestionId)).toEqual(['AIS-1']);
    // 优先级高→中→低排序
    expect(repo.list('ORG-HZ').map((row) => row.suggestionId)).toEqual(['AIS-1', 'AIS-2']);

    repo.appendEvidence([
      {
        evidenceId: 'EV-2',
        suggestionId: 'AIS-1',
        orgId: 'ORG-HZ',
        runId: 'RUN-1',
        sequence: 2,
        evidenceType: 'schedule',
        title: '倒排',
        content: '倒排日期 2026-12-16',
        sourceRef: 'PL-1',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
      {
        evidenceId: 'EV-1',
        suggestionId: 'AIS-1',
        orgId: 'ORG-HZ',
        runId: 'RUN-1',
        sequence: 1,
        evidenceType: 'source-document',
        title: '来源单据',
        content: 'XSDD000001',
        sourceRef: 'PL-1',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    ]);
    expect(repo.listEvidence('AIS-1').map((row) => row.evidenceId)).toEqual(['EV-1', 'EV-2']);
    // 重复 evidence 顺序被 INSERT OR IGNORE 幂等忽略
    repo.appendEvidence([
      {
        evidenceId: 'EV-DUP',
        suggestionId: 'AIS-1',
        orgId: 'ORG-HZ',
        runId: 'RUN-1',
        sequence: 1,
        evidenceType: 'calculation',
        title: '重复',
        content: 'x',
        sourceRef: null,
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    ]);
    expect(repo.listEvidence('AIS-1')).toHaveLength(2);

    const patch = {
      adoptStatus: 'adopted' as const,
      adoptionMode: 'shallow' as const,
      dispositionBy: 'solo',
      dispositionAt: '2026-12-16T02:00:00.000Z',
      dispositionReason: null,
    };
    expect(repo.updateDisposition('ORG-HZ', 'AIS-1', patch)).toBe(1);
    expect(repo.updateDisposition('ORG-HZ', 'AIS-1', patch)).toBe(0);
    // 组织范围不匹配也影响 0 行
    expect(repo.updateDisposition('ORG-OTHER', 'AIS-2', patch)).toBe(0);
    connection.close();
  });
});

describe('M3 · McpCallLogRepository', () => {
  it('写入并按发生时间倒序读取；工具/结果/调用方/时间/组织筛选生效', () => {
    const connection = openBusiness();
    const repo = createBusinessRepositories(connection).mcpCallLog;
    repo.insert(log({ logId: 'MCP-1', occurredAt: '2026-12-16T00:00:01.000Z' }));
    repo.insert(
      log({
        logId: 'MCP-2',
        toolName: 'trigger_run',
        toolKind: 'write',
        result: 'no-permission',
        rowCount: 0,
        caller: 'ro-agent',
        errorCode: 'NO_PERMISSION',
        errorMessage: '缺少 trigger-run 权限',
        occurredAt: '2026-12-16T00:00:03.000Z',
      }),
    );
    repo.insert(
      log({
        logId: 'MCP-3',
        toolName: 'query_plans',
        result: 'param-error',
        rowCount: 0,
        errorCode: 'MISSING_PARAM',
        errorMessage: '缺少入参 runId',
        occurredAt: '2026-12-16T00:00:02.000Z',
      }),
    );
    repo.insert(log({ logId: 'MCP-4', orgId: 'ORG-OTHER' }));

    expect(repo.list('ORG-HZ').map((row) => row.logId)).toEqual(['MCP-2', 'MCP-3', 'MCP-1']);
    expect(repo.list('ORG-HZ', { toolName: 'query_plans' }).map((row) => row.logId)).toEqual(['MCP-3', 'MCP-1']);
    expect(repo.list('ORG-HZ', { result: 'no-permission' }).map((row) => row.logId)).toEqual(['MCP-2']);
    expect(repo.list('ORG-HZ', { caller: 'ro-agent' }).map((row) => row.logId)).toEqual(['MCP-2']);
    expect(repo.list('ORG-HZ', { from: '2026-12-16T00:00:02.000Z' }).map((row) => row.logId)).toEqual(['MCP-2', 'MCP-3']);
    expect(repo.list('ORG-HZ', { to: '2026-12-16T00:00:02.000Z' }).map((row) => row.logId)).toEqual(['MCP-3', 'MCP-1']);
    expect(repo.list('ORG-OTHER').map((row) => row.logId)).toEqual(['MCP-4']);
    connection.close();
  });

  it('保留期裁剪 deleteBefore 只删本组织早于 cutoff 的日志，countAll 只数本组织', () => {
    const connection = openBusiness();
    const repo = createBusinessRepositories(connection).mcpCallLog;
    repo.insert(log({ logId: 'OLD-HZ', occurredAt: '2000-01-01T00:00:00.000Z' }));
    repo.insert(log({ logId: 'NEW-HZ', occurredAt: '2026-12-16T00:00:00.000Z' }));
    repo.insert(log({ logId: 'OLD-OTHER', orgId: 'ORG-OTHER', occurredAt: '2000-01-01T00:00:00.000Z' }));
    expect(repo.countAll('ORG-HZ')).toBe(2);
    expect(repo.countAll('ORG-OTHER')).toBe(1);
    expect(repo.deleteBefore('ORG-HZ', '2026-01-01T00:00:00.000Z')).toBe(1);
    expect(repo.list('ORG-HZ').map((row) => row.logId)).toEqual(['NEW-HZ']);
    expect(repo.list('ORG-OTHER').map((row) => row.logId)).toEqual(['OLD-OTHER']);
    expect(repo.countAll('ORG-HZ')).toBe(1);
    connection.close();
  });
});
