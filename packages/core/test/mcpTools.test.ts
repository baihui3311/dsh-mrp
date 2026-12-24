/**
 * M3 · MCP 六工具领域口径单测（docs/96；PRD 5.8.2 + 18 号 §2 / §3.4 案 (c)）。
 */
import { describe, expect, it } from 'vitest';
import {
  MCP_LOG_DEFAULT_RETENTION_DAYS,
  MCP_RESULTS,
  MRP_MCP_TOOLS,
  classifyMcpFailure,
  findMcpTool,
  mcpLogCutoff,
  missingMcpParams,
} from '../src/index';

describe('M3 · MCP 六工具注册表', () => {
  it('恰好六个工具，名称 / 类型 / 权限位逐项对齐 PRD 与平台权限矩阵', () => {
    expect(MRP_MCP_TOOLS.map((tool) => tool.name)).toEqual([
      'query_materials',
      'query_plans',
      'query_kitting',
      'explain_attribution',
      'trigger_run',
      'export_results',
    ]);
    expect(MRP_MCP_TOOLS.map((tool) => `${tool.name}:${tool.kind}:${tool.permission}`)).toEqual([
      'query_materials:read:read',
      'query_plans:read:read',
      'query_kitting:read:read',
      'explain_attribution:read:read',
      'trigger_run:write:trigger-run',
      'export_results:write:export',
    ]);
    // 只有触发运算与导出是写工具（PRD 1.4 说明列）
    expect(MRP_MCP_TOOLS.filter((tool) => tool.kind === 'write').map((tool) => tool.name)).toEqual([
      'trigger_run',
      'export_results',
    ]);
    // 不自创权限位：全部落在平台 13 位词表内
    for (const tool of MRP_MCP_TOOLS) {
      expect(['read', 'export', 'trigger-run']).toContain(tool.permission);
      expect(tool.label.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  it('requiredParams 显式声明（runId 必填；trigger_run 复用既有 POST /runs 无客户端必填入参）', () => {
    expect(findMcpTool('query_plans')?.requiredParams).toEqual(['runId']);
    expect(findMcpTool('query_kitting')?.requiredParams).toEqual(['runId']);
    expect(findMcpTool('explain_attribution')?.requiredParams).toEqual(['runId']);
    expect(findMcpTool('export_results')?.requiredParams).toEqual(['runId']);
    expect(findMcpTool('trigger_run')?.requiredParams).toEqual([]);
    expect(findMcpTool('query_materials')?.requiredParams).toEqual([]);
    expect(findMcpTool('not_exists')).toBeNull();
  });

  it('missingMcpParams 把缺参 / 空串都判为缺失（不猜默认值）', () => {
    const tool = findMcpTool('query_plans')!;
    expect(missingMcpParams(tool, {})).toEqual(['runId']);
    expect(missingMcpParams(tool, { runId: '' })).toEqual(['runId']);
    expect(missingMcpParams(tool, { runId: '  ' })).toEqual(['runId']);
    expect(missingMcpParams(tool, { runId: null })).toEqual(['runId']);
    expect(missingMcpParams(tool, { runId: 'RUN-1' })).toEqual([]);
  });

  it('保留期裁剪：默认 90 天；cutoff 早于 now；非正整数拒绝（不是无条件清空）', () => {
    expect(MCP_LOG_DEFAULT_RETENTION_DAYS).toBe(90);
    const now = '2026-12-16T00:00:00.000Z';
    expect(mcpLogCutoff(now, 90)).toBe('2026-09-17T00:00:00.000Z');
    expect(mcpLogCutoff(now, 1)).toBe('2026-12-15T00:00:00.000Z');
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => mcpLogCutoff(now, bad)).toThrow();
    }
  });

  it('调用结果四值逐字对齐 PRD，失败归类不把权限错误吞成空结果', () => {
    expect(MCP_RESULTS).toEqual(['success', 'no-permission', 'param-error', 'exec-failed']);
    expect(classifyMcpFailure({ code: 'FORBIDDEN' })).toBe('no-permission');
    expect(classifyMcpFailure({ code: 'NO_PERMISSION' })).toBe('no-permission');
    expect(classifyMcpFailure({ code: 'FEATURE_NOT_ENTITLED' })).toBe('no-permission');
    expect(classifyMcpFailure({ code: 'LICENSE_READ_ONLY' })).toBe('no-permission');
    expect(classifyMcpFailure({ code: 'VALIDATION_FAILED' })).toBe('param-error');
    expect(classifyMcpFailure({ code: 'NOT_FOUND' })).toBe('param-error');
    expect(classifyMcpFailure({ code: 'UNKNOWN_TOOL' })).toBe('param-error');
    expect(classifyMcpFailure({ code: 'MISSING_PARAM' })).toBe('param-error');
    expect(classifyMcpFailure({ code: 'RUN_ALREADY_RUNNING' })).toBe('exec-failed');
    expect(classifyMcpFailure(new Error('boom'))).toBe('exec-failed');
  });
});
