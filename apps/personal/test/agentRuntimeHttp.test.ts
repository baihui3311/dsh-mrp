/**
 * item 46 · AI 原生 R1 · Agent 会话后端与审批/审计/SSE 真实 HTTP 集成测试。
 *
 * 隔离临时 SQLite + 真实 HTTP/SSE listen(0) + 真实路由/守卫/仓储；不触碰 .dev-data、5089、4318。
 * 模型配置在本文件统一强制 null 或指向本地 mock（绝不读取真实 .secrets.local）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  runMigrations,
  seedSampleData,
} from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  type AgentModelConfig,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const STANDARD_VERIFY: VerifyResult = {
  status: 'active',
  edition: 'personal',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'ai-suggestion'] }],
  limits: { orgLimit: 1, userLimit: 10, snapshotRetention: 12, instanceLimit: 1 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as VerifyResult;

const ENTERPRISE_VERIFY: VerifyResult = {
  status: 'active',
  edition: 'enterprise',
  entitlements: [
    {
      line: 'mrp',
      enabled: true,
      features: ['mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution'],
    },
  ],
  limits: { orgLimit: 50, userLimit: 200, snapshotRetention: 36, instanceLimit: 5 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as VerifyResult;

const NO_MCP_VERIFY: VerifyResult = {
  ...STANDARD_VERIFY,
  entitlements: [{ line: 'mrp', enabled: true, features: ['ai-suggestion'] }],
} as VerifyResult;

const READONLY_VERIFY: VerifyResult = {
  ...STANDARD_VERIFY,
  status: 'revoked',
  readOnly: true,
  reasonCode: 'LICENSE_REVOKED',
  reasonMessage: '许可已吊销。当前为只读模式：可查看、可导出、可备份。',
} as VerifyResult;

const ACCOUNTS: readonly (readonly [string, string, readonly string[]])[] = [
  ['solo', 'solo', [SAMPLE_ORG_ID]],
  ['admin', 'admin', [SAMPLE_ORG_ID]],
  ['planner', 'planner', [SAMPLE_ORG_ID]],
  ['approver', 'approver', [SAMPLE_ORG_ID]],
  ['readonly', 'readonly', [SAMPLE_ORG_ID]],
  ['api-caller', 'api-caller', [SAMPLE_ORG_ID]],
  ['other', 'planner', [SAMPLE_ORG_ID]],
  ['other-org', 'planner', [SAMPLE_ORG_ID, 'ORG-OTHER']],
];

interface InstanceOptions {
  readonly seed: boolean;
  readonly modelConfig?: AgentModelConfig | null;
  readonly approvalTtlMs?: number;
  readonly sseTimeoutMs?: number;
}

interface Instance {
  readonly name: string;
  readonly base: string;
  readonly connection: SqliteConnection;
  readonly verify: VerifyResult;
  readonly tokens: Map<string, string>;
  readonly accounts: ReturnType<typeof createAccountStore>;
  count(table: string, where?: string, params?: (string | number)[]): number;
  close(): Promise<void>;
}

async function startInstance(name: string, verify: VerifyResult, options: InstanceOptions): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), `agent-${name}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  if (options.seed) seedSampleData(connection);
  connection.run(
    `INSERT OR IGNORE INTO organization (organization_id, org_code, org_name, timezone, default_calendar_id) VALUES (?,?,?,?,?)`,
    ['ORG-OTHER', 'OTHER', '另一个组织', 'Asia/Shanghai', 'CAL-STD'],
  );
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const stamp = '2026-12-17T00:00:00.000Z';
  for (const [account, role, orgIds] of ACCOUNTS) {
    accounts.saveUser(
      {
        userId: `USR-${account}`,
        account,
        displayName: account,
        role: role as never,
        orgIds: [...orgIds],
        grantedPermissions: [],
        status: 'enabled',
        createdAt: stamp,
        updatedAt: stamp,
      },
      hashPassword('pw-0000', 'salt-' + randomBytes(8).toString('hex')),
    );
  }
  const router = buildRouter({
    ...createAdapters(repos, connection),
    resolveVerify: () => verify,
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => verify,
    agentRuntimeOptions: {
      modelConfig: options.modelConfig === undefined ? null : options.modelConfig,
      ...(options.approvalTtlMs === undefined ? {} : { approvalTtlMs: options.approvalTtlMs }),
      ...(options.sseTimeoutMs === undefined ? {} : { sseTimeoutMs: options.sseTimeoutMs }),
      sseHeartbeatMs: 60_000,
    },
  } as never);
  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => verify,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const tokens = new Map<string, string>();
  for (const [account] of ACCOUNTS) {
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ account, password: 'pw-0000' }),
    });
    expect(res.status, `login ${account}`).toBe(200);
    tokens.set(account, ((await res.json()) as { token: string }).token);
  }
  // 跨组织账号切换到 ORG-OTHER（会话组织取服务端会话，不信任前端传参）
  connection.run(`UPDATE app_session SET org_id = ? WHERE token = ?`, ['ORG-OTHER', tokens.get('other-org')!]);
  return {
    name,
    base,
    connection,
    verify,
    tokens,
    accounts,
    count(table, where = '1 = 1', params = []) {
      return Number(connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`, params)?.n ?? 0);
    },
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
      connection.close();
    },
  };
}

interface JsonResult {
  status: number;
  json: any;
  text: string;
}

async function call(
  inst: Instance,
  method: 'GET' | 'POST',
  path: string,
  account: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  const token = account === null ? undefined : inst.tokens.get(account);
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
      ...headers,
      connection: 'close',
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text), text };
}

interface SseEvent {
  event: string;
  data: any;
}

interface SseResult {
  status: number;
  contentType: string;
  events: SseEvent[];
  raw: string;
  chunks: { at: number; text: string }[];
  json: any;
}

function parseSseText(raw: string): SseEvent[] {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block !== '' && !block.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((line) => line.startsWith('event: '))?.slice(7) ?? '';
      const dataLine = lines.find((line) => line.startsWith('data: '))?.slice(6) ?? 'null';
      return { event, data: JSON.parse(dataLine) };
    });
}

async function sseCall(
  inst: Instance,
  sessionId: string,
  account: string,
  body: unknown,
): Promise<SseResult> {
  const startedAt = Date.now();
  const res = await fetch(`${inst.base}/api/v1/agent/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-session': inst.tokens.get(account)!,
      connection: 'close',
    },
    body: JSON.stringify(body),
  });
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    const text = await res.text();
    return {
      status: res.status,
      contentType,
      events: [],
      raw: text,
      chunks: [],
      json: text === '' ? null : JSON.parse(text),
    };
  }
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: { at: number; text: string }[] = [];
  let raw = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const text = decoder.decode(next.value, { stream: true });
    chunks.push({ at: Date.now() - startedAt, text });
    raw += text;
  }
  return { status: res.status, contentType, events: parseSseText(raw), raw, chunks, json: null };
}

async function createSession(inst: Instance, account: string, title?: string): Promise<string> {
  const res = await call(inst, 'POST', '/api/v1/agent/sessions', account, title === undefined ? {} : { title });
  expect(res.status, `create session: ${res.text}`).toBe(200);
  return String(res.json.sessionId);
}

function businessSnapshot(inst: Instance, orgId = SAMPLE_ORG_ID): Record<string, number> {
  const tables = [
    'run_task',
    'stage_event',
    'snapshot_header',
    'plan_order',
    'plan_source',
    'explosion_path',
    'kitting_result',
    'issue',
    'offset_detail',
    'demand_pool_component',
    'ai_suggestion',
    'ai_suggestion_evidence',
    'mcp_call_log',
    'audit_log',
  ];
  void orgId;
  const out: Record<string, number> = {};
  for (const table of tables) {
    out[table] = inst.count(table);
  }
  return out;
}

let standard: Instance;
let enterprise: Instance;
let noMcp: Instance;
let readOnly: Instance;

beforeAll(async () => {
  standard = await startInstance('standard', STANDARD_VERIFY, { seed: true, modelConfig: null });
  enterprise = await startInstance('enterprise', ENTERPRISE_VERIFY, { seed: true, modelConfig: null });
  noMcp = await startInstance('no-mcp', NO_MCP_VERIFY, { seed: false, modelConfig: null });
  readOnly = await startInstance('readonly', READONLY_VERIFY, { seed: false, modelConfig: null });
}, 60_000);

afterAll(async () => {
  await standard?.close();
  await enterprise?.close();
  await noMcp?.close();
  await readOnly?.close();
});

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('item 46 · 会话 CRUD / 组织+用户隔离 / 校验 / 未装配 501', { timeout: 20_000 }, () => {
  it('创建（缺省标题与自定义标题）、列表倒序分页、详情历史形状', async () => {
    const s1 = await call(standard, 'POST', '/api/v1/agent/sessions', 'other', {});
    expect(s1.status).toBe(200);
    expect(s1.json).toMatchObject({ title: '新会话', status: 'active', organizationId: SAMPLE_ORG_ID });
    expect(s1.json.sessionId).toMatch(/^AGSESS-/);

    const s2 = await call(standard, 'POST', '/api/v1/agent/sessions', 'other', { title: 'RM-LED-3030 为什么缺料' });
    expect(s2.status).toBe(200);
    expect(s2.json.title).toBe('RM-LED-3030 为什么缺料');
    // 两次创建时间可能同毫秒：用 touch 明确把 s1 更新到更晚，验证按最近更新倒序
    standard.connection.run(`UPDATE agent_session SET updated_at = ? WHERE session_id = ?`, [
      '2099-01-01T00:00:00.000Z',
      s1.json.sessionId,
    ]);
    const list = await call(standard, 'GET', '/api/v1/agent/sessions?page=1&pageSize=1', 'other');
    expect(list.status).toBe(200);
    expect(list.json.total).toBeGreaterThanOrEqual(2);
    expect(list.json.items).toHaveLength(1);
    expect(list.json.items[0].sessionId).toBe(s1.json.sessionId);

    const detail = await call(standard, 'GET', `/api/v1/agent/sessions/${s1.json.sessionId}`, 'other');
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({ sessionId: s1.json.sessionId, messages: [], toolCalls: [], approvals: [] });
    expect(detail.json.session.sessionId).toBe(s1.json.sessionId);
  });

  it('严格隔离：他人 / 他组织 404（不泄露存在性）；列表只返回本人本组织；未登录 401', async () => {
    const mine = await createSession(standard, 'solo', 'solo 的会话');
    const otherAccess = await call(standard, 'GET', `/api/v1/agent/sessions/${mine}`, 'other');
    expect(otherAccess.status).toBe(404);
    const otherOrgAccess = await call(standard, 'GET', `/api/v1/agent/sessions/${mine}`, 'other-org');
    expect(otherOrgAccess.status).toBe(404);
    const otherList = await call(standard, 'GET', '/api/v1/agent/sessions', 'other');
    expect(otherList.json.items.some((s: any) => s.sessionId === mine)).toBe(false);
    const otherMsg = await sseCall(standard, mine, 'other', { content: '本周缺料影响交期' });
    expect(otherMsg.status).toBe(404);
    expect(otherMsg.contentType).toContain('application/json');

    // 他组织用户自己的会话在 solo 视角也不可见
    const orgOtherSession = await createSession(standard, 'other-org', 'ORG-OTHER 会话');
    const soloSee = await call(standard, 'GET', `/api/v1/agent/sessions/${orgOtherSession}`, 'solo');
    expect(soloSee.status).toBe(404);
    const orgOtherDetail = await call(standard, 'GET', `/api/v1/agent/sessions/${orgOtherSession}`, 'other-org');
    expect(orgOtherDetail.status).toBe(200);
    expect(orgOtherDetail.json.organizationId).toBe('ORG-OTHER');

    const anonymous = await call(standard, 'GET', '/api/v1/agent/sessions', null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.json.error.code).toBe('UNAUTHORIZED');
  });

  it('消息校验：空内容 / 超长 / 非法 intent / 标题非法 → 400 JSON（流开始前）；不存在会话 404', async () => {
    const sid = await createSession(standard, 'solo', '校验');
    for (const body of [
      { content: '' },
      { content: '   ' },
      { content: 'x'.repeat(4001) },
      { content: '正常问题', intent: 'run_sql' },
      { content: 123 },
    ]) {
      const res = await sseCall(standard, sid, 'solo', body);
      expect(res.status).toBe(400);
      expect(res.contentType).toContain('application/json');
      expect(res.json.error.code).toBe('VALIDATION_FAILED');
    }
    const missing = await sseCall(standard, 'AGSESS-NOT-EXIST', 'solo', { content: '你好' });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe('NOT_FOUND');

    const badTitle = await call(standard, 'POST', '/api/v1/agent/sessions', 'solo', { title: 'x'.repeat(201) });
    expect(badTitle.status).toBe(400);
    const badBody = await call(standard, 'POST', '/api/v1/agent/sessions', 'solo', { title: 123 });
    expect(badBody.status).toBe(400);
  });

  it('只读许可：POST 会话/消息/审批统一 403 LICENSE_READ_ONLY；GET 能力目录仍可用', async () => {
    const blocked = await call(readOnly, 'POST', '/api/v1/agent/sessions', 'solo', {});
    expect(blocked.status).toBe(403);
    expect(blocked.json.error.code).toBe('LICENSE_READ_ONLY');
    const tools = await call(readOnly, 'GET', '/api/v1/agent/tools', 'solo');
    expect(tools.status).toBe(200);
  });

  it('Agent 仓储缺省时路由 501（不伪造数据）', async () => {
    const repos = createBusinessRepositories(standard.connection);
    const router = buildRouter({
      ...createAdapters(repos, standard.connection),
      agentSessionRepo: undefined,
      agentMessageRepo: undefined,
      agentToolCallRepo: undefined,
      agentApprovalRepo: undefined,
      resolveVerify: () => standard.verify,
      ids: createIdGenerator(),
      clock: { now: () => new Date() },
      orgTimeZone: 'Asia/Shanghai',
      hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
      accounts: standard.accounts,
      licenseStatus: async () => standard.verify,
    } as never);
    const matched = router.match('POST', '/api/v1/agent/sessions');
    expect(matched).not.toBeNull();
    await expect(
      matched!.handler({
        method: 'POST',
        path: '/api/v1/agent/sessions',
        query: new URLSearchParams(),
        params: {},
        headers: {},
        body: {},
        orgId: SAMPLE_ORG_ID,
        operator: 'solo',
        user: standard.accounts.findUser('solo'),
        idempotencyKey: null,
      }),
    ).rejects.toMatchObject({ status: 501, code: 'NOT_IMPLEMENTED' });
  });
});

describe('item 46 · 能力目录（按角色/许可过滤；业务语言无内部码）', { timeout: 20_000 }, () => {
  it('标准版 vs 企业版 vs 无 mcp 许可 vs 各角色：可用性按真实判定', async () => {
    const soloStd = await call(standard, 'GET', '/api/v1/agent/tools', 'solo');
    expect(soloStd.status).toBe(200);
    expect(soloStd.json.assistantAvailable).toBe(true);
    const byName = (res: JsonResult) =>
      Object.fromEntries((res.json.capabilities as any[]).map((c) => [c.name, c]));
    const stdCaps = byName(soloStd);
    for (const name of ['query_materials', 'query_plans', 'query_kitting', 'explain_attribution', 'trigger_run', 'export_results']) {
      expect(stdCaps[name], `缺能力 ${name}`).toBeDefined();
      expect(stdCaps[name].available).toBe(true);
    }
    expect(stdCaps.plan_execution.available).toBe(false);
    expect(stdCaps.plan_execution.unavailableReason).toContain('计划执行');
    for (const name of ['plan_submit', 'plan_confirm', 'plan_release', 'plan_change']) {
      expect(stdCaps[name], `缺能力 ${name}`).toBeDefined();
      expect(stdCaps[name].available).toBe(false);
      expect(stdCaps[name].requiresApproval).toBe(true);
    }
    expect(stdCaps.trigger_run.requiresApproval).toBe(true);
    expect(stdCaps.query_kitting.requiresApproval).toBe(false);
    expect(soloStd.json.assistantMode).toBe('rules');
    expect(soloStd.json.modelNotice).toContain('规则助手');

    const soloEnt = await call(enterprise, 'GET', '/api/v1/agent/tools', 'solo');
    expect(byName(soloEnt).plan_execution.available).toBe(true);
    for (const name of ['plan_submit', 'plan_confirm', 'plan_release', 'plan_change']) {
      expect(byName(soloEnt)[name].available).toBe(true);
    }

    const readonlyCaps = byName(await call(standard, 'GET', '/api/v1/agent/tools', 'readonly'));
    expect(readonlyCaps.query_materials.available).toBe(true);
    expect(readonlyCaps.export_results.available).toBe(true);
    expect(readonlyCaps.trigger_run.available).toBe(false);
    expect(readonlyCaps.trigger_run.unavailableReason).toContain('无权');

    const apiCaps = byName(await call(standard, 'GET', '/api/v1/agent/tools', 'api-caller'));
    expect(apiCaps.query_materials.available).toBe(true);
    expect(apiCaps.export_results.available).toBe(false);
    expect(apiCaps.export_shortage_list.available).toBe(false);
    expect(apiCaps.trigger_run.available).toBe(false);

    const noMcpRes = await call(noMcp, 'GET', '/api/v1/agent/tools', 'solo');
    expect(noMcpRes.status).toBe(200);
    expect(noMcpRes.json.assistantAvailable).toBe(false);
    expect(noMcpRes.json.availabilityMessage).toContain('智能助手');
    for (const cap of noMcpRes.json.capabilities as any[]) {
      expect(cap.available).toBe(false);
      expect(cap.unavailableReason.length).toBeGreaterThan(0);
    }
  });

  it('响应只用业务语言：不出现功能位 / 权限码 / 原因码 / 原始终端字段名', async () => {
    for (const [inst, account] of [
      [standard, 'solo'],
      [standard, 'readonly'],
      [enterprise, 'solo'],
      [noMcp, 'solo'],
    ] as const) {
      const res = await call(inst, 'GET', '/api/v1/agent/tools', account);
      for (const forbidden of [
        'trigger-run',
        'plan-execution',
        'confirm-plan',
        'FEATURE_NOT_ENTITLED',
        'NO_PERMISSION',
        'reasonCode',
        '"feature"',
        '"permission"',
        'mcp',
      ]) {
        expect(res.text, `响应泄漏内部码 ${forbidden}`).not.toContain(forbidden);
      }
    }
  });
});

describe('item 46 · 确定性四意图（真实数据 + 来源；无模型配置发送）', { timeout: 20_000 }, () => {
  it('① 本周缺料影响交期：SSE 事件顺序 / 流式读取 / 真实缺口与来源 / 不写业务表', async () => {
    const sid = await createSession(standard, 'solo', '缺料影响');
    const before = businessSnapshot(standard);
    const res = await sseCall(standard, sid, 'solo', { content: '本周缺料影响交期' });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/event-stream');
    const names = res.events.map((e) => e.event);
    expect(names[0]).toBe('thinking');
    expect(names).toContain('tool_call');
    expect(names).toContain('tool_result');
    expect(names).toContain('answer_delta');
    expect(names[names.length - 1]).toBe('done');
    // 顺序：thinking → tool_call → tool_result → answer_delta* → done
    const firstIndex = (name: string) => names.indexOf(name);
    expect(firstIndex('thinking')).toBeLessThan(firstIndex('tool_call'));
    expect(firstIndex('tool_call')).toBeLessThan(firstIndex('tool_result'));
    expect(firstIndex('tool_result')).toBeLessThan(firstIndex('answer_delta'));
    expect(firstIndex('answer_delta')).toBeLessThan(firstIndex('done'));
    const answer = res.events
      .filter((e) => e.event === 'answer_delta')
      .map((e) => e.data.delta)
      .join('');
    expect(answer).toContain('结论：');
    expect(answer).toContain('缺口');
    expect(answer).toMatch(/(PL-|PLN-)/);
    expect(answer).toContain('来源');
    const done = res.events[res.events.length - 1]!;
    expect(done.data.sources.length).toBeGreaterThan(0);
    expect(done.data.intent).toBe('shortage_impact');
    // 消息 / 工具调用 / 审批持久化（assistant 回答落库）
    const detail = await call(standard, 'GET', `/api/v1/agent/sessions/${sid}`, 'solo');
    expect(detail.json.messages.length).toBe(2);
    expect(detail.json.messages[0]).toMatchObject({ role: 'user', content: '本周缺料影响交期' });
    expect(detail.json.messages[1]).toMatchObject({ role: 'assistant', intent: 'shortage_impact', status: 'completed' });
    expect(detail.json.messages[1].content).toContain('缺口');
    expect(detail.json.toolCalls.length).toBeGreaterThanOrEqual(2);
    expect(detail.json.toolCalls.some((c: any) => c.toolName === 'query_kitting' && c.status === 'success')).toBe(true);
    // 纯读问答零业务写入（含 audit_log：不写假业务审计）
    const after = businessSnapshot(standard);
    for (const table of [
      'run_task',
      'plan_order',
      'plan_source',
      'kitting_result',
      'issue',
      'stage_event',
      'ai_suggestion',
      'mcp_call_log',
      'audit_log',
    ]) {
      expect(after[table], `${table} 不应被只读问答改动`).toBe(before[table]);
    }
  });

  it('② 某料为什么缺料：按物料编码查缺口/归因/库存/在途/需求/来源；缺参数追问；未知物料诚实', async () => {
    const sid = await createSession(standard, 'solo', '为什么缺料');
    const res = await sseCall(standard, sid, 'solo', { content: 'RM-LED-3030 为什么缺料' });
    expect(res.status).toBe(200);
    const names = res.events.map((e) => e.event);
    expect(names[0]).toBe('thinking');
    expect(names).toContain('tool_call');
    expect(names[names.length - 1]).toBe('done');
    const toolCalls = res.events.filter((e) => e.event === 'tool_call').map((e) => e.data.toolName);
    expect(toolCalls).toContain('query_materials');
    expect(toolCalls).toContain('query_kitting');
    expect(toolCalls).toContain('explain_attribution');
    const answer = res.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(answer).toContain('RM-LED-3030');
    expect(answer).toContain('结论：');
    expect(answer).toContain('缺口');
    expect(answer).toContain('毛需求');
    expect(answer).toContain('净需求');
    expect(answer).toContain('安全库存');
    expect(answer).toContain('建议量');
    expect(answer).toContain('计算过程');
    expect(answer).toContain('来源');

    // 缺参数：诚实追问并给出真实可选物料，不编造缺口数字
    const clarifySid = await createSession(standard, 'solo', '缺参数');
    const clarify = await sseCall(standard, clarifySid, 'solo', { content: '某料为什么缺料' });
    expect(clarify.status).toBe(200);
    const clarifyAnswer = clarify.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(clarifyAnswer).toContain('物料编码或名称');
    expect(clarifyAnswer).toContain('RM-LED-3030');
    expect(clarifyAnswer).not.toContain('缺口数量');
    expect(clarify.events.filter((e) => e.event === 'tool_call').map((e) => e.data.toolName)).not.toContain('query_kitting');

    // 未知物料：诚实未找到
    const unknown = await sseCall(standard, clarifySid, 'solo', { content: 'NOPE-9999 为什么缺料' });
    const unknownAnswer = unknown.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(unknownAnswer).toContain('未找到物料');
    expect(unknownAnswer).toContain('NOPE-9999');
  });

  it('②b 停用物料：诚实提示「停用」状态，仍只核对真实历史运算数据', async () => {
    standard.connection.run(`UPDATE material SET status = 'disabled' WHERE organization_id = ? AND material_code = ?`, [
      SAMPLE_ORG_ID,
      'RM-LED-3030',
    ]);
    try {
      const sid = await createSession(standard, 'solo', '停用物料');
      const res = await sseCall(standard, sid, 'solo', { content: 'RM-LED-3030 为什么缺料' });
      expect(res.status).toBe(200);
      const answer = res.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
      expect(answer).toContain('停用');
      expect(answer).toContain('RM-LED-3030');
      expect(answer).toContain('来源');
    } finally {
      standard.connection.run(`UPDATE material SET status = 'enabled' WHERE organization_id = ? AND material_code = ?`, [
        SAMPLE_ORG_ID,
        'RM-LED-3030',
      ]);
    }
  });

  it('未匹配意图：诚实回复支持范围与建议问题，不编造', async () => {
    const sid = await createSession(standard, 'solo', '未知意图');
    const res = await sseCall(standard, sid, 'solo', { content: '帮我写一首诗' });
    expect(res.status).toBe(200);
    expect(res.events.map((e) => e.event)).toEqual(
      expect.arrayContaining(['thinking', 'answer_delta', 'done']),
    );
    expect(res.events.some((e) => e.event === 'tool_call')).toBe(false);
    const answer = res.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(answer).toContain('我目前可以帮你做这些事');
    expect(res.events[res.events.length - 1]!.data.intent).toBe('unknown');
  });

  it('无 mcp 许可：SSE error 事件业务语言、不暴露功能位、不产工具调用/审批', async () => {
    const created = await call(noMcp, 'POST', '/api/v1/agent/sessions', 'solo', {});
    const sid = created.json.sessionId;
    const res = await sseCall(noMcp, sid, 'solo', { content: '本周缺料影响交期' });
    expect(res.status).toBe(200);
    expect(res.events.map((e) => e.event)).toEqual(['thinking', 'error']);
    const message = res.events[1]!.data.message as string;
    expect(message).toContain('智能助手');
    expect(message).not.toMatch(/FEATURE_NOT_ENTITLED|mcp|plan-execution/i);
    expect(res.raw).not.toContain('FEATURE_NOT_ENTITLED');
    expect(noMcp.count('agent_approval')).toBe(0);
  });

  it('无已完成运算的组织：诚实空态引导先运算，不造数', async () => {
    // 用 ORG-OTHER 会话（该组织没有任何运算/物料）
    const sid = await createSession(standard, 'other-org', '空态');
    const res = await sseCall(standard, sid, 'other-org', { content: '本周缺料影响交期' });
    expect(res.status).toBe(200);
    const answer = res.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(answer).toContain('还没有已完成的运算');
    expect(answer).toContain('重新运算');
    expect(res.events.filter((e) => e.event === 'tool_call')).toHaveLength(0);
  });
});

describe('item 46 · 写操作审批：approval_request → 拒绝零写入 → 批准真实执行 → 幂等/冲突/过期', { timeout: 20_000 }, () => {
  it('③ 重新运算：先发审批请求（待审批、零业务写入、业务化预览）；批准后真实创建 run/计划/审计并幂等', async () => {
    const sid = await createSession(standard, 'planner', '重新运算');
    const before = businessSnapshot(standard);
    const res = await sseCall(standard, sid, 'planner', { content: '重新运算看变化' });
    expect(res.status).toBe(200);
    const names = res.events.map((e) => e.event);
    expect(names[0]).toBe('thinking');
    expect(names).toContain('tool_call');
    expect(names).toContain('tool_result');
    expect(names).toContain('answer_delta');
    expect(names).toContain('approval_request');
    expect(names[names.length - 1]).toBe('done');
    const approvalEvent = res.events.find((e) => e.event === 'approval_request')!;
    const approvalId = String(approvalEvent.data.approvalId);
    expect(approvalId).toMatch(/^AGAP-/);
    const preview = approvalEvent.data.preview;
    expect(preview.title).toContain('重新运算');
    expect(preview.whatWillChange.length).toBeGreaterThan(5);
    expect(preview.impact.length).toBeGreaterThan(5);
    expect(preview.actor.operator).toBe('planner');
    expect(preview.auditTrail).toContain('审计');
    expect(preview.paramsSummary.parameterVersion).toBeTruthy();
    expect(JSON.stringify(preview)).not.toMatch(/FEATURE_|trigger-run|mcp|apiKey/i);

    // 待审批阶段：业务数据表零写入（会话消息审计仅记 agent-message，不写业务变更审计）
    const pending = businessSnapshot(standard);
    for (const table of ['run_task', 'plan_order', 'plan_source', 'kitting_result', 'issue', 'stage_event', 'ai_suggestion', 'mcp_call_log']) {
      expect(pending[table], `${table} 待审批阶段不应变化`).toBe(before[table]);
    }
    const pendingApprovedAudit = standard.count(
      'audit_log',
      "object_type IN ('agent-approval-approved','运算任务') AND object_id = ?",
      [approvalId],
    );
    expect(pendingApprovedAudit).toBe(0);
    const detailPending = await call(standard, 'GET', `/api/v1/agent/sessions/${sid}`, 'planner');
    expect(detailPending.json.approvals).toHaveLength(1);
    expect(detailPending.json.approvals[0]).toMatchObject({ approvalId, status: 'pending', action: 'trigger_run' });
    expect(detailPending.json.toolCalls.some((c: any) => c.status === 'pending-approval')).toBe(true);

    // 批准：真实创建 run + 计划 + 审计；幂等重复提交不重复执行
    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'planner',
      { decision: 'approve', reason: '确认重新运算' },
      { 'x-idempotency-key': 'idem-approve-1' },
    );
    expect(approved.status, approved.text).toBe(200);
    expect(approved.json.status).toBe('approved');
    expect(approved.json.idempotent).toBe(false);
    const runId = approved.json.executionResult.runId as string;
    expect(runId).toMatch(/^RUN-/);
    const afterApprove = businessSnapshot(standard);
    expect(afterApprove.run_task).toBe(before.run_task + 1);
    expect(afterApprove.plan_order).toBeGreaterThan(before.plan_order);
    expect(afterApprove.audit_log).toBeGreaterThan(before.audit_log);
    const auditRows = standard.connection.all<{ object_type: string; operator: string; object_id: string }>(
      `SELECT object_type, operator, object_id FROM audit_log WHERE organization_id = ? ORDER BY operated_at DESC, rowid DESC LIMIT 20`,
      [SAMPLE_ORG_ID],
    );
    expect(auditRows.some((r) => r.object_type === 'agent-approval-approved' && r.object_id === approvalId && r.operator === 'planner')).toBe(true);
    expect(auditRows.some((r) => r.object_type === '运算任务' && r.operator === 'planner')).toBe(true);

    const repeat = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'planner',
      { decision: 'approve', reason: '重复提交' },
      { 'x-idempotency-key': 'idem-approve-1' },
    );
    expect(repeat.status).toBe(200);
    expect(repeat.json.idempotent).toBe(true);
    expect(repeat.json.executionResult.runId).toBe(runId);
    expect(standard.count('run_task', 'organization_id = ?', [SAMPLE_ORG_ID])).toBe(before.run_task + 1);

    // 冲突决策：已批准后再拒绝 → 409
    const conflict = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'planner',
      { decision: 'reject' },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('APPROVAL_CONFLICT');

    // 详情可查：审批 approved + 执行结果 + 工具调用成功记录
    const detailAfter = await call(standard, 'GET', `/api/v1/agent/sessions/${sid}`, 'planner');
    expect(detailAfter.json.approvals[0].status).toBe('approved');
    expect(detailAfter.json.approvals[0].executionResult.runId).toBe(runId);
    expect(detailAfter.json.toolCalls.some((c: any) => c.toolName === 'trigger_run' && c.status === 'success' && c.resultRef === runId)).toBe(true);
  });

  it('③b 拒绝 / 过期 / 权限丧失：零业务写入、不写审计；重复拒绝幂等；冲突 409', async () => {
    // 拒绝
    const sid = await createSession(standard, 'solo', '拒绝审批');
    const sse = await sseCall(standard, sid, 'solo', { content: '重新运算并告诉我变了什么' });
    const approvalId = String(sse.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    const beforeReject = businessSnapshot(standard);
    const rejected = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'reject', reason: '暂不重新运算' },
      { 'x-idempotency-key': 'idem-reject-1' },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.json.status).toBe('rejected');
    expect(rejected.json.approval.decisionReason).toBe('暂不重新运算');
    expect(rejected.json.executionResult).toBeNull();
    const afterReject = businessSnapshot(standard);
    expect(afterReject).toEqual(beforeReject);
    // 重复拒绝幂等
    const rejectedAgain = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'reject' },
    );
    expect(rejectedAgain.status).toBe(200);
    expect(rejectedAgain.json.idempotent).toBe(true);
    expect(businessSnapshot(standard)).toEqual(beforeReject);
    // 已拒绝后批准 → 409
    const conflict = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('APPROVAL_CONFLICT');
    expect(businessSnapshot(standard)).toEqual(beforeReject);

    // 过期：直接改过期时间模拟超时，批准 → 409 APPROVAL_EXPIRED，零写入
    const sidExpired = await createSession(standard, 'solo', '过期审批');
    const sseExpired = await sseCall(standard, sidExpired, 'solo', { content: '重新运算看变化' });
    const expiredId = String(sseExpired.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    standard.connection.run(`UPDATE agent_approval SET expires_at = ? WHERE approval_id = ?`, [
      '2000-01-01T00:00:00.000Z',
      expiredId,
    ]);
    const beforeExpired = businessSnapshot(standard);
    const expired = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sidExpired}/approvals/${expiredId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(expired.status).toBe(409);
    expect(expired.json.error.code).toBe('APPROVAL_EXPIRED');
    expect(businessSnapshot(standard)).toEqual(beforeExpired);
    expect(standard.connection.get<{ status: string }>(`SELECT status FROM agent_approval WHERE approval_id = ?`, [expiredId])?.status).toBe('expired');

    // 权限丧失：planner 创建审批后角色被改为 readonly → 批准 403 且零写入、审批 failed
    const sidPerm = await createSession(standard, 'planner', '权限丧失');
    const ssePerm = await sseCall(standard, sidPerm, 'planner', { content: '重新运算看变化' });
    const permApprovalId = String(ssePerm.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    const plannerUser = standard.accounts.findUser('planner')!;
    standard.accounts.saveUser({ ...plannerUser, role: 'readonly', updatedAt: new Date().toISOString() });
    const beforePerm = businessSnapshot(standard);
    const denied = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sidPerm}/approvals/${permApprovalId}`,
      'planner',
      { decision: 'approve' },
    );
    expect(denied.status).toBe(403);
    expect(businessSnapshot(standard)).toEqual(beforePerm);
    expect(
      standard.connection.get<{ status: string }>(`SELECT status FROM agent_approval WHERE approval_id = ?`, [permApprovalId])?.status,
    ).toBe('failed');
    // 恢复 planner 角色，避免影响其它用例
    standard.accounts.saveUser(plannerUser);
  });

  it('④ 导出缺料清单：审批后批准生成真实 CSV 产物并留审计；待审批/拒绝零业务写入', async () => {
    const sid = await createSession(standard, 'solo', '导出缺料清单');
    const before = businessSnapshot(standard);
    const sse = await sseCall(standard, sid, 'solo', { content: '导出缺料清单 csv' });
    expect(sse.status).toBe(200);
    const names = sse.events.map((e) => e.event);
    expect(names).toContain('approval_request');
    expect(names[names.length - 1]).toBe('done');
    const pendingSnapshot = businessSnapshot(standard);
    for (const table of ['run_task', 'plan_order', 'plan_source', 'kitting_result', 'issue', 'stage_event', 'mcp_call_log']) {
      expect(pendingSnapshot[table], `${table} 待审批阶段不应变化`).toBe(before[table]);
    }
    const approvalEvent = sse.events.find((e) => e.event === 'approval_request')!;
    const approvalId = String(approvalEvent.data.approvalId);
    expect(approvalEvent.data.action).toBe('export_shortage_list');
    expect(approvalEvent.data.preview.whatWillChange).toContain('缺料清单');
    expect(approvalEvent.data.preview.paramsSummary.format).toBe('csv');

    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(approved.status, approved.text).toBe(200);
    expect(approved.json.status).toBe('approved');
    const result = approved.json.executionResult;
    expect(result.fileName).toMatch(/-shortage-list-.*\.csv$/);
    expect(result.format).toBe('csv');
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.content).toContain('materialCode');
    expect(result.content).toContain('shortageQty');
    expect(result.content).toMatch(/RM-|FG-/);
    // 导出不写业务表（仅会话/审批/ToolCall/审计）
    const after = businessSnapshot(standard);
    for (const table of ['run_task', 'plan_order', 'plan_source', 'kitting_result', 'issue', 'stage_event']) {
      expect(after[table], `${table} 不应被导出改动`).toBe(before[table]);
    }
    expect(after.audit_log).toBeGreaterThanOrEqual(before.audit_log + 1);
  });

  it('④b 导出缺料清单 JSON：批准后返回可解析的真实 JSON 产物（内容完整不被摘要截断）', async () => {
    const sid = await createSession(standard, 'solo', '导出缺料清单 JSON');
    const sse = await sseCall(standard, sid, 'solo', { content: '导出缺料清单 json' });
    const approvalEvent = sse.events.find((e) => e.event === 'approval_request')!;
    expect(approvalEvent.data.preview.paramsSummary.format).toBe('json');
    const approvalId = String(approvalEvent.data.approvalId);
    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(approved.status, approved.text).toBe(200);
    const result = approved.json.executionResult;
    expect(result.format).toBe('json');
    expect(result.fileName).toMatch(/-shortage-list-.*\.json$/);
    const parsed = JSON.parse(result.content);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(result.rowCount);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]).toHaveProperty('materialCode');
    expect(parsed[0]).toHaveProperty('shortageQty');
    expect(parsed[0]).toHaveProperty('sourceDocNo');
  });

  it('审批隔离：不存在 / 非本人 / 非本组织 404；只读/无权限角色先出审批请求，批准二次校验 403 失败且零写入', async () => {
    const sid = await createSession(standard, 'solo', '审批隔离');
    const sse = await sseCall(standard, sid, 'solo', { content: '重新运算看变化' });
    const approvalId = String(sse.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    for (const [account, path] of [
      ['other', `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`],
      ['other-org', `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`],
      ['solo', `/api/v1/agent/sessions/${sid}/approvals/AGAP-NOT-EXIST`],
    ] as const) {
      const res = await call(standard, 'POST', path, account, { decision: 'approve' });
      expect(res.status, `${account} ${path}`).toBe(404);
    }
    // 只读角色：先按统一写操作审批流程生成 approval_request（预览以谁身份/权限提示）；批准时二次校验权限 → 403 失败、零写入
    const readonlySid = await createSession(standard, 'readonly', '只读重新运算');
    const before = businessSnapshot(standard);
    const res = await sseCall(standard, readonlySid, 'readonly', { content: '重新运算看变化' });
    expect(res.status).toBe(200);
    const approvalEvent = res.events.find((e) => e.event === 'approval_request');
    expect(approvalEvent).toBeDefined();
    expect(approvalEvent!.data.preview.actor.operator).toBe('readonly');
    const answer = res.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(answer).toContain('审批请求');
    expect(answer).not.toMatch(/trigger-run|NO_PERMISSION|FORBIDDEN/);
    const readonlyApprovalId = String(approvalEvent!.data.approvalId);
    const denied = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${readonlySid}/approvals/${readonlyApprovalId}`,
      'readonly',
      { decision: 'approve' },
    );
    expect(denied.status).toBe(403);
    expect(denied.json.error.message).toContain('无权');
    expect(denied.json.error.message).not.toMatch(/trigger-run|NO_PERMISSION/);
    expect(businessSnapshot(standard)).toEqual(before);
    expect(
      standard.connection.get<{ status: string }>(`SELECT status FROM agent_approval WHERE approval_id = ?`, [readonlyApprovalId])?.status,
    ).toBe('failed');

    // api-caller 无 export：同样先审批请求，批准时 403 失败、不生成产物、零写入
    const apiSid = await createSession(standard, 'api-caller', '接口角色导出');
    const apiBefore = businessSnapshot(standard);
    const apiRes = await sseCall(standard, apiSid, 'api-caller', { content: '导出缺料清单' });
    const apiApproval = apiRes.events.find((e) => e.event === 'approval_request');
    expect(apiApproval).toBeDefined();
    const apiApprovalId = String(apiApproval!.data.approvalId);
    const apiDenied = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${apiSid}/approvals/${apiApprovalId}`,
      'api-caller',
      { decision: 'approve' },
    );
    expect(apiDenied.status).toBe(403);
    expect(businessSnapshot(standard)).toEqual(apiBefore);
    expect(
      standard.connection.get<{ status: string; execution_result_json: string | null }>(
        `SELECT status, execution_result_json FROM agent_approval WHERE approval_id = ?`,
        [apiApprovalId],
      ),
    ).toMatchObject({ status: 'failed', execution_result_json: null });
  });

  it('工具失败诚实呈现：齐套查询异常时业务化说明原因，不编造数字、不误报审批', async () => {
    const repo = createBusinessRepositories(standard.connection);
    const adapted = createAdapters(repo, standard.connection);
    const brokenPlanRepo = {
      ...adapted.planRepo,
      listKitting: async () => {
        throw new Error('simulated kitting failure');
      },
    };
    const router = buildRouter({
      ...adapted,
      planRepo: brokenPlanRepo,
      resolveVerify: () => standard.verify,
      ids: createIdGenerator(),
      clock: { now: () => new Date() },
      orgTimeZone: 'Asia/Shanghai',
      hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
      accounts: standard.accounts,
      licenseStatus: async () => standard.verify,
      agentRuntimeOptions: { modelConfig: null, sseHeartbeatMs: 60_000 },
    } as never);
    const { createServer: createProbeServer, createSessionResolver: createProbeResolver, createLicenseGuard: createProbeLicense, createRoleGuard: createProbeRole } =
      await import('@mrp/server');
    const server = createProbeServer(router, {
      resolveSession: createProbeResolver({
        findSession: (token) => standard.accounts.findSession(token),
        publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
        anonymousOrgId: SAMPLE_ORG_ID,
      }),
      roleGuard: createProbeRole({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
      licenseGuard: createProbeLicense({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
      resolveVerify: () => standard.verify,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const token = standard.tokens.get('solo')!;
      const created = await fetch(`${base}/api/v1/agent/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session': token },
        body: JSON.stringify({ title: '工具失败' }),
      });
      const sid = ((await created.json()) as { sessionId: string }).sessionId;
      const res = await fetch(`${base}/api/v1/agent/sessions/${sid}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session': token },
        body: JSON.stringify({ content: '本周缺料影响交期' }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      const events = parseSseText(raw);
      expect(events.map((e) => e.event)).toContain('tool_result');
      const failedTool = events.find((e) => e.event === 'tool_result' && e.data.status === 'exec-failed');
      expect(failedTool).toBeDefined();
      expect(failedTool!.data.error).toContain('查询未成功');
      expect(String(failedTool!.data.error)).not.toContain('simulated kitting failure');
      const answer = events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
      expect(answer).toContain('暂时无法读取齐套缺口结果');
      expect(answer).not.toMatch(/\d{3,}/);
      expect(events.some((e) => e.event === 'approval_request')).toBe(false);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('export_results（MCP 写类工具）审批动作也走同一执行器：批准后复用既有导出实现并留审计', async () => {
    const sid = await createSession(standard, 'solo', '导出计划结果审批');
    const runId = standard.connection.get<{ run_id: string }>(
      `SELECT run_id FROM run_task WHERE organization_id = ? AND stage = 'completed' ORDER BY started_at DESC LIMIT 1`,
      [SAMPLE_ORG_ID],
    )!.run_id;
    const now = new Date();
    const approvalId = 'AGAP-EXPORT-RESULTS-1';
    standard.connection.run(
      `INSERT INTO agent_approval
         (approval_id, session_id, message_id, organization_id, user_id, action, tool_name, params_json,
          preview_json, status, decision_by, decided_at, decision_idempotency_key, decision_reason,
          execution_result_json, error_message, expires_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        approvalId,
        sid,
        null,
        SAMPLE_ORG_ID,
        'USR-solo',
        'export_results',
        'export_results',
        JSON.stringify({ runId, format: 'json' }),
        JSON.stringify({ title: '导出计划结果', whatWillChange: '导出计划结果 JSON', impact: '仅生成产物' }),
        'pending',
        null,
        null,
        null,
        null,
        null,
        null,
        new Date(now.getTime() + 600000).toISOString(),
        now.toISOString(),
        now.toISOString(),
      ],
    );
    const res = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(res.status, res.text).toBe(200);
    expect(res.json.status).toBe('approved');
    const result = res.json.executionResult;
    expect(result.action).toBe('export_results');
    expect(result.fileName).toMatch(/-plan-results-.*\.json$/);
    expect(Array.isArray(JSON.parse(result.content))).toBe(true);
    expect(JSON.parse(result.content).length).toBeGreaterThan(0);
    expect(
      standard.count('audit_log', "object_type = 'agent-approval-approved' AND object_id = ?", [approvalId]),
    ).toBe(1);
  });

});


describe('item 46 · R1 口径调整：rerun 对比 / xlsx 真实导出 / 计划写操作审批 / 门禁与二次校验', { timeout: 20_000 }, () => {
  it('③ 重新运算批准后给出与上一版已完成运算的真实变化摘要，并写入会话历史', async () => {
    const sid = await createSession(standard, 'solo', '重新运算对比');
    const sse = await sseCall(standard, sid, 'solo', { content: '重新运算并告诉我变了什么' });
    expect(sse.events.some((e) => e.event === 'approval_request')).toBe(true);
    const approvalId = String(sse.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(approved.status, approved.text).toBe(200);
    const result = approved.json.executionResult;
    expect(result.runId).toMatch(/^RUN-/);
    const comparison = result.comparison;
    expect(comparison).toBeTruthy();
    expect(comparison.hasBaseline).toBe(true);
    expect(comparison.baselineRunId).toBeTruthy();
    expect(comparison.baselineRunId).not.toBe(result.runId);
    expect(comparison.currentRunId).toBe(result.runId);
    expect(comparison.summary).toMatchObject({
      added: expect.any(Number),
      removed: expect.any(Number),
      changed: expect.any(Number),
      unchanged: expect.any(Number),
    });
    expect(comparison.summary.currentPlanCount).toBeGreaterThan(0);
    expect(comparison.text).toContain('与上一版已完成运算');
    expect(typeof result.changeSummary).toBe('string');
    expect(result.changeSummary).toBe(comparison.text);
    expect(approved.json.changeSummary).toBe(comparison.text);
    // 审批结果持久化可查
    const detail = await call(standard, 'GET', `/api/v1/agent/sessions/${sid}`, 'solo');
    expect(detail.json.approvals[0].status).toBe('approved');
    expect(detail.json.approvals[0].executionResult.comparison.baselineRunId).toBe(comparison.baselineRunId);
    // 变化摘要写入会话历史（新的 assistant 消息）
    const summaryMessage = [...detail.json.messages].reverse().find((m: any) => String(m.content).includes('重新运算已完成'));
    expect(summaryMessage).toBeDefined();
    expect(summaryMessage.intent).toBe('rerun_changes');
    expect(summaryMessage.metadata).toMatchObject({ runId: result.runId, baselineRunId: comparison.baselineRunId });
  });

  it('③b 无上一版已完成运算时诚实说明首次/无可比，不编造变化', async () => {
    // ORG-OTHER 没有任何历史运算（示例数据与迁移种子都在 ORG-HZ），首次触发运算 → 无可比基线
    const sid = await createSession(standard, 'other-org', '首次运算');
    const sse = await sseCall(standard, sid, 'other-org', { content: '重新运算并告诉我变了什么' });
    const approvalId = String(sse.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'other-org',
      { decision: 'approve' },
    );
    expect(approved.status, approved.text).toBe(200);
    const comparison = approved.json.executionResult.comparison;
    expect(comparison.hasBaseline).toBe(false);
    expect(comparison.baselineRunId).toBeNull();
    expect(comparison.changes).toEqual([]);
    expect(comparison.summary.added).toBe(0);
    expect(comparison.summary.removed).toBe(0);
    expect(comparison.summary.changed).toBe(0);
    expect(comparison.text).toContain('暂无可比基线');
    const detail = await call(standard, 'GET', `/api/v1/agent/sessions/${sid}`, 'other-org');
    const summaryMessage = detail.json.messages.find((m: any) => String(m.content).includes('重新运算已完成'));
    expect(summaryMessage).toBeDefined();
    expect(summaryMessage.content).toContain('暂无可比基线');
  });

  it('④c 导出缺料清单 xlsx：默认格式生成真实工作簿 base64（可解析、含缺口数据；拒绝零写入）', async () => {
    const sid = await createSession(standard, 'solo', '导出缺料清单 xlsx');
    const before = businessSnapshot(standard);
    const sse = await sseCall(standard, sid, 'solo', { content: '导出缺料清单' });
    const approvalEvent = sse.events.find((e) => e.event === 'approval_request')!;
    expect(approvalEvent.data.action).toBe('export_shortage_list');
    expect(approvalEvent.data.preview.paramsSummary.format).toBe('xlsx');
    const approvalId = String(approvalEvent.data.approvalId);
    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(approved.status, approved.text).toBe(200);
    const result = approved.json.executionResult;
    expect(result.format).toBe('xlsx');
    expect(result.fileName).toMatch(/-shortage-list-.*\.xlsx$/);
    expect(result.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(result.contentBase64.length).toBeGreaterThan(1000);
    expect(result.sizeBytes).toBeGreaterThan(0);
    const book = XLSX.read(Buffer.from(result.contentBase64, 'base64'), { type: 'buffer' });
    expect(book.SheetNames).toContain('缺料清单');
    const sheet = book.Sheets[book.SheetNames[0]!]!;
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1 });
    expect(aoa[0]).toContain('materialCode');
    expect(aoa[0]).toContain('shortageQty');
    expect(aoa[0]).toContain('sourceDocNo');
    expect(aoa.length).toBe(result.rowCount + 1);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(JSON.stringify(aoa)).toMatch(/RM-|FG-/);
    // 导出不写业务表；审批结果持久化
    const after = businessSnapshot(standard);
    for (const table of ['run_task', 'plan_order', 'plan_source', 'kitting_result', 'issue', 'stage_event']) {
      expect(after[table], `${table} 不应被导出改动`).toBe(before[table]);
    }
    expect(after.audit_log).toBe(before.audit_log + 1);
    const detail = await call(standard, 'GET', `/api/v1/agent/sessions/${sid}`, 'solo');
    expect(detail.json.approvals[0].executionResult.contentBase64).toBe(result.contentBase64);
  });

  it('④d 导出计划结果 xlsx：Agent 审批后复用 export_results；MCP 直调同样返回可解析真实工作簿', async () => {
    const runId = standard.connection.get<{ run_id: string }>(
      `SELECT run_id FROM run_task WHERE organization_id = ? AND stage = 'completed' ORDER BY started_at DESC LIMIT 1`,
      [SAMPLE_ORG_ID],
    )!.run_id;
    const sid = await createSession(standard, 'solo', '导出计划结果 xlsx');
    const sse = await sseCall(standard, sid, 'solo', { content: '导出计划结果 xlsx' });
    const approvalEvent = sse.events.find((e) => e.event === 'approval_request')!;
    expect(approvalEvent.data.action).toBe('export_results');
    expect(approvalEvent.data.preview.paramsSummary.format).toBe('xlsx');
    const approved = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${String(approvalEvent.data.approvalId)}`,
      'solo',
      { decision: 'approve' },
    );
    expect(approved.status, approved.text).toBe(200);
    const result = approved.json.executionResult;
    expect(result.format).toBe('xlsx');
    expect(result.fileName).toMatch(/-plan-results-.*\.xlsx$/);
    expect(result.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const book = XLSX.read(Buffer.from(result.contentBase64, 'base64'), { type: 'buffer' });
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[book.SheetNames[0]!]!, { header: 1 });
    expect(aoa[0]).toContain('planId');
    expect(aoa[0]).toContain('materialCode');
    expect(aoa.length).toBe(result.rowCount + 1);
    expect(JSON.stringify(aoa)).toContain('FG-HEADLAMP-L');

    // MCP 统一入口直调 export_results xlsx（真实文件 base64，不写业务表）
    const mcpBefore = businessSnapshot(standard);
    const mcp = await call(standard, 'POST', '/api/v1/mcp/tools/export_results:invoke', 'solo', {
      params: { runId, format: 'xlsx' },
    });
    expect(mcp.status, mcp.text).toBe(200);
    expect(mcp.json.data.format).toBe('xlsx');
    expect(mcp.json.data.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const mcpBook = XLSX.read(Buffer.from(mcp.json.data.contentBase64, 'base64'), { type: 'buffer' });
    const mcpAoa = XLSX.utils.sheet_to_json<unknown[]>(mcpBook.Sheets[mcpBook.SheetNames[0]!]!, { header: 1 });
    expect(mcpAoa[0]).toContain('planId');
    expect(mcpAoa.length).toBe(mcp.json.data.rowCount + 1);
    const mcpAfter = businessSnapshot(standard);
    for (const table of ['run_task', 'plan_order', 'plan_source', 'kitting_result', 'issue', 'stage_event', 'audit_log']) {
      expect(mcpAfter[table], `${table} 不应被导出改动`).toBe(mcpBefore[table]);
    }
  });

  it('⑤ 计划写操作审批（企业版）：提交审核 → 确认 → 投放生成下推建议 → 改期变更，真实写入并留审计', async () => {
    const runId = enterprise.connection.get<{ run_id: string }>(
      `SELECT run_id FROM run_task WHERE organization_id = ? AND stage = 'completed' ORDER BY started_at DESC LIMIT 1`,
      [SAMPLE_ORG_ID],
    )!.run_id;
    const plans = enterprise.connection.all<{
      plan_id: string;
      plan_type: string;
      status: string;
      suggested_qty: number;
    }>(
      `SELECT plan_id, plan_type, status, suggested_qty FROM plan_order
        WHERE run_id = ? AND voided = 0 AND superseded_by IS NULL ORDER BY plan_id`,
      [runId],
    );
    expect(plans.length).toBeGreaterThanOrEqual(2);
    const purchasePlan = plans.find((plan) => plan.plan_type === 'purchase') ?? plans[0]!;
    const secondPlan = plans.find((plan) => plan.plan_id !== purchasePlan.plan_id)!;

    const requestAndApprove = async (content: string, expectedAction: string) => {
      const sid = await createSession(enterprise, 'solo', expectedAction);
      const sse = await sseCall(enterprise, sid, 'solo', { content });
      const approvalEvent = sse.events.find((e) => e.event === 'approval_request');
      expect(approvalEvent, `应生成审批请求：${content}`).toBeDefined();
      expect(approvalEvent!.data.action).toBe(expectedAction);
      const approvalId = String(approvalEvent!.data.approvalId);
      const approved = await call(
        enterprise,
        'POST',
        `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
        'solo',
        { decision: 'approve' },
      );
      expect(approved.status, approved.text).toBe(200);
      expect(approved.json.status).toBe('approved');
      return { sid, approvalId, approved, approvalEvent };
    };

    // 提交审核（建议 → 待审核）
    const submit = await requestAndApprove(`提交计划订单 ${purchasePlan.plan_id}`, 'plan_submit');
    expect(submit.approved.json.executionResult).toMatchObject({
      planId: purchasePlan.plan_id,
      from: 'suggested',
      to: 'pending-review',
    });
    expect(
      enterprise.connection.get<{ status: string }>(`SELECT status FROM plan_order WHERE plan_id = ?`, [purchasePlan.plan_id])?.status,
    ).toBe('pending-review');

    // 确认（待审核 → 已确认）
    const confirm = await requestAndApprove(`确认计划订单 ${purchasePlan.plan_id}`, 'plan_confirm');
    expect(confirm.approved.json.executionResult).toMatchObject({
      planId: purchasePlan.plan_id,
      planAction: 'approve',
      from: 'pending-review',
      to: 'confirmed',
    });
    expect(
      enterprise.connection.get<{ status: string }>(`SELECT status FROM plan_order WHERE plan_id = ?`, [purchasePlan.plan_id])?.status,
    ).toBe('confirmed');

    // 投放（已确认 → 已投放 + 下推建议 + ERP 待回写）
    const release = await requestAndApprove(`投放计划订单 ${purchasePlan.plan_id}`, 'plan_release');
    const releaseResult = release.approved.json.executionResult;
    expect(releaseResult).toMatchObject({
      planId: purchasePlan.plan_id,
      planAction: 'release',
      from: 'confirmed',
      to: 'released',
    });
    expect(releaseResult.dischargeCount).toBeGreaterThanOrEqual(1);
    expect(releaseResult.discharges[0]).toMatchObject({ dischargeType: 'purchase-requisition', status: 'pending' });
    expect(releaseResult.erpOutboundCount).toBeGreaterThanOrEqual(1);
    expect(
      enterprise.connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_discharge WHERE source_plan_id = ?`, [purchasePlan.plan_id])?.n,
    ).toBeGreaterThanOrEqual(1);
    expect(
      enterprise.connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM erp_outbound_record WHERE source_id = ? OR source_id = ?`, [purchasePlan.plan_id, releaseResult.discharges[0].dischargeId])?.n,
    ).toBeGreaterThanOrEqual(1);
    expect(
      enterprise.connection.get<{ status: string }>(`SELECT status FROM plan_order WHERE plan_id = ?`, [purchasePlan.plan_id])?.status,
    ).toBe('released');

    // 第二个计划：提交 → 确认 → 改期变更（新版本保留旧版）
    await requestAndApprove(`提交计划订单 ${secondPlan.plan_id}`, 'plan_submit');
    await requestAndApprove(`确认计划订单 ${secondPlan.plan_id}`, 'plan_confirm');
    const changed = await requestAndApprove(`把 ${secondPlan.plan_id} 改期到 2026-12-30`, 'plan_change');
    const changeResult = changed.approved.json.executionResult;
    expect(changeResult).toMatchObject({
      planId: secondPlan.plan_id,
      planAction: 'change',
      from: 'confirmed',
      to: 'suggested',
    });
    expect(changeResult.revision.planId).toBeTruthy();
    expect(changeResult.revision.planId).not.toBe(secondPlan.plan_id);
    expect(changeResult.revision.demandDate).toBe('2026-12-30');
    const oldRow = enterprise.connection.get<{ superseded_by: string | null; status: string }>(
      `SELECT superseded_by, status FROM plan_order WHERE plan_id = ?`,
      [secondPlan.plan_id],
    )!;
    expect(oldRow.superseded_by).toBe(changeResult.revision.planId);
    const newRow = enterprise.connection.get<{ demand_date: string; status: string; version: number }>(
      `SELECT demand_date, status, version FROM plan_order WHERE plan_id = ?`,
      [changeResult.revision.planId],
    )!;
    expect(newRow.demand_date).toBe('2026-12-30');
    expect(newRow.status).toBe('suggested');

    // 审计：既有生命周期审计 + 审批通过审计
    const audits = enterprise.connection.all<{ object_type: string; object_id: string; operator: string }>(
      `SELECT object_type, object_id, operator FROM audit_log WHERE organization_id = ?`,
      [SAMPLE_ORG_ID],
    );
    const types = audits.map((a) => a.object_type);
    expect(types).toContain('plan-submit');
    expect(types).toContain('plan-approve');
    expect(types).toContain('plan-release');
    expect(types).toContain('plan-change');
    expect(audits.filter((a) => a.object_type === 'agent-approval-approved' && a.operator === 'solo').length).toBeGreaterThanOrEqual(5);
  });

  it('⑤b 标准版无计划执行能力：plan_confirm 批准二次校验 403 失败且零写入、不写审计', async () => {
    const plan = standard.connection.get<{ plan_id: string; run_id: string }>(
      `SELECT plan_id, run_id FROM plan_order WHERE organization_id = ? AND voided = 0 AND superseded_by IS NULL ORDER BY plan_id DESC LIMIT 1`,
      [SAMPLE_ORG_ID],
    )!;
    // 测试夹具：把该计划行置为待审核（验证标准版 plan-execution 门禁，不涉及其他用例）
    standard.connection.run(`UPDATE plan_order SET status = 'pending-review' WHERE plan_id = ?`, [plan.plan_id]);
    const sid = await createSession(standard, 'solo', '标准版确认计划');
    const sse = await sseCall(standard, sid, 'solo', { content: `确认计划订单 ${plan.plan_id}` });
    const approvalEvent = sse.events.find((e) => e.event === 'approval_request');
    expect(approvalEvent).toBeDefined();
    expect(approvalEvent!.data.action).toBe('plan_confirm');
    const approvalId = String(approvalEvent!.data.approvalId);
    const auditWhere = `(object_type = 'plan-approve' AND object_id = ?) OR (object_type = 'agent-approval-approved' AND object_id = ?)`;
    const beforeAudit = standard.count('audit_log', auditWhere, [plan.plan_id, approvalId]);
    const denied = await call(
      standard,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('AGENT_CAPABILITY_UNAVAILABLE');
    expect(denied.json.error.message).toContain('计划执行能力');
    expect(denied.text).not.toMatch(/plan-execution|FEATURE_NOT_ENTITLED/);
    expect(
      standard.connection.get<{ status: string }>(`SELECT status FROM agent_approval WHERE approval_id = ?`, [approvalId])?.status,
    ).toBe('failed');
    expect(
      standard.connection.get<{ status: string }>(`SELECT status FROM plan_order WHERE plan_id = ?`, [plan.plan_id])?.status,
    ).toBe('pending-review');
    expect(standard.count('audit_log', auditWhere, [plan.plan_id, approvalId])).toBe(0);
    expect(beforeAudit).toBe(0);
  });

  it('⑤c 批准前状态/权限变化触发二次校验失败：零写入、不写审计、审批 failed', async () => {
    // (a) 状态变化：审批请求创建后计划状态被改回建议态 → executePlanAction 拒绝（零写入）
    const plan = enterprise.connection.get<{ plan_id: string; run_id: string }>(
      `SELECT plan_id, run_id FROM plan_order WHERE organization_id = ? AND voided = 0 AND superseded_by IS NULL AND status = 'suggested' ORDER BY plan_id LIMIT 1`,
      [SAMPLE_ORG_ID],
    )!;
    enterprise.connection.run(`UPDATE plan_order SET status = 'pending-review' WHERE plan_id = ?`, [plan.plan_id]);
    const sid = await createSession(enterprise, 'solo', '二次校验状态');
    const sse = await sseCall(enterprise, sid, 'solo', { content: `确认计划订单 ${plan.plan_id}` });
    const approvalEvent = sse.events.find((e) => e.event === 'approval_request')!;
    const approvalId = String(approvalEvent.data.approvalId);
    const auditWhere = `(object_type = 'plan-approve' AND object_id = ?) OR (object_type = 'agent-approval-approved' AND object_id = ?)`;
    const auditBefore = enterprise.count('audit_log', auditWhere, [plan.plan_id, approvalId]);
    // 审批请求后状态回到建议（模拟并发/状态变化）
    enterprise.connection.run(`UPDATE plan_order SET status = 'suggested' WHERE plan_id = ?`, [plan.plan_id]);
    const failed = await call(
      enterprise,
      'POST',
      `/api/v1/agent/sessions/${sid}/approvals/${approvalId}`,
      'solo',
      { decision: 'approve' },
    );
    expect(failed.status).toBe(400);
    expect(failed.json.error.code).toBe('AGENT_ACTION_FAILED');
    expect(failed.json.error.message).not.toMatch(/plan-execution|FEATURE_NOT_ENTITLED/);
    expect(
      enterprise.connection.get<{ status: string }>(`SELECT status FROM agent_approval WHERE approval_id = ?`, [approvalId])?.status,
    ).toBe('failed');
    expect(
      enterprise.connection.get<{ status: string }>(`SELECT status FROM plan_order WHERE plan_id = ?`, [plan.plan_id])?.status,
    ).toBe('suggested');
    expect(enterprise.count('audit_log', auditWhere, [plan.plan_id, approvalId])).toBe(auditBefore);

    // (b) 权限丧失：审批请求创建后 solo 角色被改为只读 → 批准 403 失败零写入
    enterprise.connection.run(`UPDATE plan_order SET status = 'pending-review' WHERE plan_id = ?`, [plan.plan_id]);
    const sidPerm = await createSession(enterprise, 'solo', '二次校验权限');
    const ssePerm = await sseCall(enterprise, sidPerm, 'solo', { content: `确认计划订单 ${plan.plan_id}` });
    const permApprovalId = String(ssePerm.events.find((e) => e.event === 'approval_request')!.data.approvalId);
    const soloUser = enterprise.accounts.findUser('solo')!;
    enterprise.accounts.saveUser({ ...soloUser, role: 'readonly', updatedAt: new Date().toISOString() });
    try {
      const denied = await call(
        enterprise,
        'POST',
        `/api/v1/agent/sessions/${sidPerm}/approvals/${permApprovalId}`,
        'solo',
        { decision: 'approve' },
      );
      expect(denied.status).toBe(403);
      expect(denied.json.error.message).toContain('无权');
      expect(
        enterprise.connection.get<{ status: string }>(`SELECT status FROM agent_approval WHERE approval_id = ?`, [permApprovalId])?.status,
      ).toBe('failed');
      expect(
        enterprise.connection.get<{ status: string }>(`SELECT status FROM plan_order WHERE plan_id = ?`, [plan.plan_id])?.status,
      ).toBe('pending-review');
    } finally {
      enterprise.accounts.saveUser(soloUser);
      enterprise.connection.run(`UPDATE plan_order SET status = 'suggested' WHERE plan_id = ?`, [plan.plan_id]);
    }
  });

  it('⑤d 计划写操作缺参数/计划不存在时诚实说明，不建审批不写入', async () => {
    const before = enterprise.count('agent_approval');
    const sid = await createSession(enterprise, 'solo', '计划写操作诚实');
    const missingDate = await sseCall(enterprise, sid, 'solo', { content: '把计划订单改期' });
    expect(missingDate.events.some((e) => e.event === 'approval_request')).toBe(false);
    const missingDateAnswer = missingDate.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(missingDateAnswer).toContain('YYYY-MM-DD');
    const notFound = await sseCall(enterprise, sid, 'solo', { content: '确认计划订单 PL-NOPE-999' });
    expect(notFound.events.some((e) => e.event === 'approval_request')).toBe(false);
    const notFoundAnswer = notFound.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
    expect(notFoundAnswer).toContain('未找到计划订单');
    expect(enterprise.count('agent_approval')).toBe(before);
  });
});
