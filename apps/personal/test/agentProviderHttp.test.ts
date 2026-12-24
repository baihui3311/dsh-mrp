/**
 * item 46 · Agent 模型 Provider 配置解析 / 环境变量 / 临时 mock 网关（成功/失败/超时/胡编数字）。
 *
 * 安全口径：测试只用临时路径与临时假 key；**绝不读取真实 `.secrets.local`** 内容；
 * 扫描响应与全部数据库表，确认假 key 零泄漏。
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  BUSINESS_TABLE_NAMES,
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
  defaultAgentSecretsPath,
  resolveAgentProviderConfig,
  type AgentModelConfig,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const cleanup: (() => void)[] = [];
const tempDir = mkdtempSync(join(tmpdir(), 'agent-provider-'));
cleanup.push(() => rmSync(tempDir, { recursive: true, force: true }));
const FAKE_KEYS = new Set<string>();
const observedResponses: string[] = [];
const connections: SqliteConnection[] = [];

const ENV_KEYS = [
  'MRP_AGENT_PROVIDER',
  'MRP_AGENT_MODEL_BASE_URL',
  'MRP_AGENT_MODEL_API_KEY',
  'MRP_AGENT_MODEL',
  'MRP_AGENT_MODEL_TIMEOUT_MS',
  'MRP_AGENT_SECRETS_FILE',
  'MRP_AGENT_APPROVAL_TTL_MS',
  'MRP_AGENT_SSE_TIMEOUT_MS',
  'MRP_AGENT_SSE_HEARTBEAT_MS',
] as const;
const savedEnv: Record<string, string | undefined> = {};

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const connection of connections) {
    try {
      connection.close();
    } catch {
      /* 已关闭 */
    }
  }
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

function newFakeKey(label: string): string {
  const key = `sk-fake-${label}-${randomBytes(8).toString('hex')}`;
  FAKE_KEYS.add(key);
  return key;
}

function clearAgentEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.MRP_AGENT_SECRETS_FILE = join(tempDir, 'definitely-missing-secrets.json');
}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  clearAgentEnv();
});

/* ───────────── 本地 mock OpenAI 兼容网关 ───────────── */

interface GatewayRequest {
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: any;
}

interface Gateway {
  readonly baseUrl: string;
  readonly requests: GatewayRequest[];
  close(): Promise<void>;
}

async function startGateway(
  handler: (req: GatewayRequest, res: ServerResponse) => void | Promise<void>,
): Promise<Gateway> {
  const requests: GatewayRequest[] = [];
  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    let body: any = null;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    const record: GatewayRequest = { url: req.url ?? '', headers: req.headers, body };
    requests.push(record);
    await handler(record, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function sendCompletion(res: ServerResponse, content: string): void {
  const payload = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(payload);
}

/* ───────────── 临时实例 ───────────── */

interface AgentInstance {
  readonly base: string;
  readonly connection: SqliteConnection;
  readonly token: string;
  close(): Promise<void>;
}

async function startAgentInstance(options: {
  readonly modelConfig?: AgentModelConfig | null;
  readonly sseTimeoutMs?: number;
} = {}): Promise<AgentInstance> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-prov-http-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  connections.push(connection);
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const stamp = '2026-12-17T00:00:00.000Z';
  accounts.saveUser(
    {
      userId: 'USR-solo',
      account: 'solo',
      displayName: 'solo',
      role: 'solo',
      orgIds: [SAMPLE_ORG_ID],
      grantedPermissions: [],
      status: 'enabled',
      createdAt: stamp,
      updatedAt: stamp,
    },
    hashPassword('pw-0000', 'salt-' + randomBytes(8).toString('hex')),
  );
  const router = buildRouter({
    ...createAdapters(repos, connection),
    resolveVerify: () => STANDARD_VERIFY,
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => STANDARD_VERIFY,
    ...(options.modelConfig === undefined && options.sseTimeoutMs === undefined
      ? {}
      : {
          agentRuntimeOptions: {
            ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
            ...(options.sseTimeoutMs === undefined ? {} : { sseTimeoutMs: options.sseTimeoutMs }),
            sseHeartbeatMs: 60_000,
          },
        }),
  } as never);
  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => STANDARD_VERIFY,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ account: 'solo', password: 'pw-0000' }),
  });
  expect(login.status).toBe(200);
  const token = ((await login.json()) as { token: string }).token;
  return {
    base,
    connection,
    token,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}

async function createSession(inst: AgentInstance): Promise<string> {
  const res = await fetch(`${inst.base}/api/v1/agent/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session': inst.token, connection: 'close' },
    body: JSON.stringify({}),
  });
  const json = (await res.json()) as { sessionId: string };
  expect(res.status).toBe(200);
  return json.sessionId;
}

interface SseResult {
  status: number;
  contentType: string;
  events: { event: string; data: any }[];
  raw: string;
  json: any;
}

async function sse(inst: AgentInstance, sessionId: string, content: string): Promise<SseResult> {
  const res = await fetch(`${inst.base}/api/v1/agent/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session': inst.token, connection: 'close' },
    body: JSON.stringify({ content }),
  });
  const contentType = res.headers.get('content-type') ?? '';
  const raw = await res.text();
  observedResponses.push(raw);
  if (!contentType.includes('text/event-stream')) {
    return { status: res.status, contentType, events: [], raw, json: raw === '' ? null : JSON.parse(raw) };
  }
  const events = raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block !== '' && !block.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      return {
        event: lines.find((l) => l.startsWith('event: '))?.slice(7) ?? '',
        data: JSON.parse(lines.find((l) => l.startsWith('data: '))?.slice(6) ?? 'null'),
      };
    });
  return { status: res.status, contentType, events, raw, json: null };
}

function dumpDatabase(connection: SqliteConnection): string {
  const parts: string[] = [];
  for (const table of BUSINESS_TABLE_NAMES) {
    const rows = connection.all<Record<string, unknown>>(`SELECT * FROM "${table}"`);
    for (const row of rows) parts.push(JSON.stringify(row));
  }
  return parts.join('\n');
}

const modelConfig = (baseUrl: string, apiKey: string, overrides: Partial<AgentModelConfig> = {}): AgentModelConfig => ({
  provider: 'openai-compatible',
  baseUrl,
  apiKey,
  model: 'mock-model',
  timeoutMs: 2000,
  ...overrides,
});

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('item 46 · 模型配置解析（环境变量 / .secrets.local；不读真实文件）', { timeout: 20_000 }, () => {
  it('缺失 / 非 JSON / 不完整配置一律按未配置（返回 null，不崩溃、不发模型请求）', () => {
    expect(resolveAgentProviderConfig({}, { secretsFilePath: join(tempDir, 'nope.json') })).toBeNull();
    const broken = join(tempDir, 'broken.json');
    writeFileSync(broken, '{not-json');
    expect(resolveAgentProviderConfig({}, { secretsFilePath: broken })).toBeNull();
    const partial = join(tempDir, 'partial.json');
    writeFileSync(partial, JSON.stringify({ agent: { baseUrl: 'http://127.0.0.1:1/v1' } }));
    expect(resolveAgentProviderConfig({}, { secretsFilePath: partial })).toBeNull();
    // 默认路径只做字符串断言，不读取真实 .secrets.local 内容
    expect(defaultAgentSecretsPath().endsWith('.secrets.local')).toBe(true);
  });

  it('测试环境（NODE_ENV=test）不隐式读取默认 .secrets.local（避免误读真实密钥）；显式路径仍可读', () => {
    let readCalled = false;
    const spyRead = () => {
      readCalled = true;
      return '{"agent":{"baseUrl":"http://x","apiKey":"sk-should-not-be-used","model":"m"}}';
    };
    const config = resolveAgentProviderConfig({ NODE_ENV: 'test' }, { readFile: spyRead });
    expect(config).toBeNull();
    expect(readCalled).toBe(false);
    const explicitFile = join(tempDir, 'explicit-for-test.json');
    writeFileSync(explicitFile, '{"agent":{"baseUrl":"http://x/v1","apiKey":"sk-test-explicit","model":"m"}}');
    const explicit = resolveAgentProviderConfig({ NODE_ENV: 'test' }, { secretsFilePath: explicitFile });
    expect(explicit?.baseUrl).toBe('http://x/v1');
  });

  it('文件 agent 段解析 + 环境变量逐字段覆盖（密钥只保存在内存配置，不外泄）', () => {
    const fileKey = newFakeKey('file');
    const envKey = newFakeKey('env');
    const file = join(tempDir, 'secrets.json');
    writeFileSync(
      file,
      JSON.stringify({
        agent: {
          provider: 'deepseek',
          baseUrl: 'https://file.example/v1',
          apiKey: fileKey,
          model: 'file-model',
        },
        affectui: { token: newFakeKey('affectui') },
      }),
    );
    const fromFile = resolveAgentProviderConfig({}, { secretsFilePath: file });
    expect(fromFile).toMatchObject({
      provider: 'deepseek',
      baseUrl: 'https://file.example/v1',
      model: 'file-model',
    });
    expect(fromFile?.apiKey).toBe(fileKey);

    const fromEnv = resolveAgentProviderConfig(
      {
        MRP_AGENT_PROVIDER: 'openai',
        MRP_AGENT_MODEL_BASE_URL: 'https://env.example/v1',
        MRP_AGENT_MODEL_API_KEY: envKey,
        MRP_AGENT_MODEL: 'env-model',
        MRP_AGENT_MODEL_TIMEOUT_MS: '1234',
      },
      { secretsFilePath: file },
    );
    expect(fromEnv).toMatchObject({
      provider: 'openai',
      baseUrl: 'https://env.example/v1',
      apiKey: envKey,
      model: 'env-model',
      timeoutMs: 1234,
    });
    // 不完整环境变量不会把文件配置整体抹掉（逐字段回退）
    const mixed = resolveAgentProviderConfig(
      { MRP_AGENT_MODEL: 'override-model' },
      { secretsFilePath: file },
    );
    expect(mixed).toMatchObject({ apiKey: fileKey, model: 'override-model', baseUrl: 'https://file.example/v1' });
  });
});

describe('item 46 · 模型 provider：本地 mock 网关成功 / 失败 / 超时 / 胡编数字被拒绝', { timeout: 20_000 }, () => {
  it('成功：模型只输出意图计划（模糊问题靠模型选中导出），请求带 Bearer 假 key，密钥不入响应/库', async () => {
    const key = newFakeKey('success');
    const gateway = await startGateway((_req, res) => {
      sendCompletion(res, JSON.stringify({ intent: 'export_shortage_list', format: 'json' }));
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({ modelConfig: modelConfig(gateway.baseUrl, key) });
    try {
      const sid = await createSession(inst);
      const res = await sse(inst, sid, '帮我看看现在的情况');
      expect(res.status).toBe(200);
      expect(res.events.map((e) => e.event)).toContain('approval_request');
      const approval = res.events.find((e) => e.event === 'approval_request')!;
      expect(approval.data.action).toBe('export_shortage_list');
      expect(approval.data.preview.paramsSummary.format).toBe('json');
      expect(res.events[res.events.length - 1]!.event).toBe('done');

      expect(gateway.requests).toHaveLength(1);
      const req = gateway.requests[0]!;
      expect(req.url).toBe('/v1/chat/completions');
      expect(req.headers.authorization).toBe(`Bearer ${key}`);
      expect(req.body.model).toBe('mock-model');
      expect(req.body.messages[0].role).toBe('system');
      expect(req.body.messages[1]).toEqual({ role: 'user', content: '帮我看看现在的情况' });
      expect(res.raw).not.toContain(key);
      expect(dumpDatabase(inst.connection)).not.toContain(key);
      const toolsRes = await fetch(`${inst.base}/api/v1/agent/tools`, { headers: { 'x-session': inst.token } });
      const toolsJson = (await toolsRes.json()) as { assistantMode: string; modelNotice: string | null };
      expect(toolsJson.assistantMode).toBe('model');
      expect(toolsJson.modelNotice).toBeNull();
    } finally {
      await inst.close();
    }
  });

  it('模型胡编数字被拒绝：多余 answer/数字字段被丢弃，回答只来自工具真实数据', async () => {
    const key = newFakeKey('fabricate');
    const gateway = await startGateway((_req, res) => {
      sendCompletion(
        res,
        JSON.stringify({ intent: 'shortage_impact', answer: '本周缺料影响 99999 单', materialCode: null }),
      );
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({ modelConfig: modelConfig(gateway.baseUrl, key) });
    try {
      const sid = await createSession(inst);
      const res = await sse(inst, sid, '本周缺料影响交期');
      expect(res.status).toBe(200);
      expect(res.events.map((e) => e.event)).toContain('tool_call');
      expect(res.events[res.events.length - 1]!.event).toBe('done');
      const answer = res.events.filter((e) => e.event === 'answer_delta').map((e) => e.data.delta).join('');
      expect(answer).toContain('结论：');
      expect(answer).toContain('缺口');
      expect(answer).not.toContain('99999');
      expect(res.raw).not.toContain('99999');
      expect(dumpDatabase(inst.connection)).not.toContain('99999');
    } finally {
      await inst.close();
    }
  });

  it('模型返回非 JSON / 非法意图 → 诚实 error 事件（不伪造回答、不回显模型数字与密钥）', async () => {
    const key = newFakeKey('invalid');
    let mode: 'prose' | 'unknown-intent' = 'prose';
    const gateway = await startGateway((_req, res) => {
      sendCompletion(res, mode === 'prose' ? '本周缺料影响 99999 单' : JSON.stringify({ intent: 'run_sql' }));
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({ modelConfig: modelConfig(gateway.baseUrl, key) });
    try {
      const sid = await createSession(inst);
      const prose = await sse(inst, sid, '本周缺料影响交期');
      expect(prose.events.map((e) => e.event)).toEqual(['thinking', 'error']);
      expect(prose.raw).not.toContain('99999');
      const errorMessage = prose.events[1]!.data.message as string;
      expect(errorMessage).toContain('模型服务暂时不可用');
      expect(errorMessage).not.toContain(key);
      expect(prose.raw).not.toContain('answer_delta');

      mode = 'unknown-intent';
      const second = await sse(inst, sid, '本周缺料影响交期');
      expect(second.events.map((e) => e.event)).toEqual(['thinking', 'error']);
      // 会话历史保留诚实错误状态，不存模型伪造内容
      const detail = await fetch(`${inst.base}/api/v1/agent/sessions/${sid}`, {
        headers: { 'x-session': inst.token },
      });
      const detailText = await detail.text();
      observedResponses.push(detailText);
      expect(detailText).not.toContain('99999');
      expect(detailText).toContain('"status":"error"');
      expect(dumpDatabase(inst.connection)).not.toContain('99999');
      expect(dumpDatabase(inst.connection)).not.toContain(key);
    } finally {
      await inst.close();
    }
  });

  it('HTTP 401 / 500：诚实 error 事件（业务化提示、不回显上游响应体/密钥）', async () => {
    const key = newFakeKey('http-error');
    let status = 401;
    const gateway = await startGateway((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `upstream-secret-echo-${key}` }));
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({ modelConfig: modelConfig(gateway.baseUrl, key) });
    try {
      const sid = await createSession(inst);
      for (const nextStatus of [401, 500]) {
        status = nextStatus;
        const res = await sse(inst, sid, '本周缺料影响交期');
        expect(res.events.map((e) => e.event)).toEqual(['thinking', 'error']);
        const message = res.events[1]!.data.message as string;
        expect(message).toContain(`HTTP ${String(nextStatus)}`);
        expect(message).toContain('模型服务暂时不可用');
        expect(message).not.toContain(key);
        expect(res.raw).not.toContain(key);
        expect(res.raw).not.toContain('upstream-secret-echo');
      }
      expect(dumpDatabase(inst.connection)).not.toContain(key);
    } finally {
      await inst.close();
    }
  });

  it('provider 超时 → 诚实 error 事件（按配置 timeoutMs 中止，不发假回答）', async () => {
    const key = newFakeKey('timeout');
    const gateway = await startGateway((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) sendCompletion(res, JSON.stringify({ intent: 'shortage_impact' }));
      }, 600);
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({ modelConfig: modelConfig(gateway.baseUrl, key, { timeoutMs: 80 }) });
    try {
      const sid = await createSession(inst);
      const startedAt = Date.now();
      const res = await sse(inst, sid, '本周缺料影响交期');
      expect(Date.now() - startedAt).toBeLessThan(1200);
      expect(res.events.map((e) => e.event)).toEqual(['thinking', 'error']);
      expect(res.events[1]!.data.message as string).toContain('超时');
      expect(res.raw).not.toContain('answer_delta');
    } finally {
      await inst.close();
    }
  });

  it('SSE 总超时（模型慢于总时限）→ 发 error 事件并结束连接；不伪造回答', async () => {
    const key = newFakeKey('sse-timeout');
    const gateway = await startGateway((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) sendCompletion(res, JSON.stringify({ intent: 'shortage_impact' }));
      }, 500);
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({
      modelConfig: modelConfig(gateway.baseUrl, key, { timeoutMs: 5000 }),
      sseTimeoutMs: 80,
    });
    try {
      const sid = await createSession(inst);
      const startedAt = Date.now();
      const res = await sse(inst, sid, '本周缺料影响交期');
      expect(Date.now() - startedAt).toBeLessThan(1200);
      expect(res.events[0]!.event).toBe('thinking');
      expect(res.events[res.events.length - 1]!.event).toBe('error');
      expect(res.events[res.events.length - 1]!.data.message as string).toContain('超时');
      expect(res.events.some((e) => e.event === 'done')).toBe(false);
    } finally {
      await inst.close();
    }
  });

  it('客户端断开（AbortController）：中止模型请求、清理流并定稿错误消息（不留空占位/不崩溃）', async () => {
    const key = newFakeKey('disconnect');
    let calls = 0;
    const gateway = await startGateway((_req, res) => {
      const call = calls;
      calls += 1;
      if (call === 0) {
        setTimeout(() => {
          if (!res.writableEnded) sendCompletion(res, JSON.stringify({ intent: 'shortage_impact' }));
        }, 500);
        return;
      }
      sendCompletion(res, JSON.stringify({ intent: 'export_shortage_list', format: 'csv' }));
    });
    cleanup.push(() => void gateway.close());
    const inst = await startAgentInstance({ modelConfig: modelConfig(gateway.baseUrl, key, { timeoutMs: 2000 }) });
    try {
      const sid = await createSession(inst);
      const controller = new AbortController();
      const res = await fetch(`${inst.base}/api/v1/agent/sessions/${sid}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session': inst.token },
        body: JSON.stringify({ content: '本周缺料影响交期' }),
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('event: thinking');
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        /* 已中止 */
      }
      // 给服务端中止与清理留出时间，随后服务端仍可继续处理新请求（未崩溃/未挂死）
      await new Promise((r) => setTimeout(r, 250));
      const messages = inst.connection.all<{ role: string; status: string; content: string }>(
        `SELECT role, status, content FROM agent_message WHERE session_id = ? ORDER BY sequence`,
        [sid],
      );
      expect(messages[0]).toMatchObject({ role: 'user', status: 'completed' });
      expect(messages[1]).toMatchObject({ role: 'assistant', status: 'error' });
      expect(String(messages[1]!.content)).toContain('取消');
      const again = await sse(inst, sid, '导出缺料清单');
      expect(again.status).toBe(200);
      expect(again.events.some((e) => e.event === 'approval_request')).toBe(true);
    } finally {
      await inst.close();
    }
  });

  it('无模型配置（缺 apiKey/model 或文件缺失）→ 不发模型请求、确定性意图仍可用', async () => {
    const key = newFakeKey('partial');
    const gateway = await startGateway((_req, res) => {
      sendCompletion(res, JSON.stringify({ intent: 'shortage_impact' }));
    });
    cleanup.push(() => void gateway.close());
    // 只有 baseUrl，缺 apiKey/model → 视为未配置
    clearAgentEnv();
    process.env.MRP_AGENT_MODEL_BASE_URL = gateway.baseUrl;
    const inst = await startAgentInstance();
    try {
      const sid = await createSession(inst);
      const res = await sse(inst, sid, '导出缺料清单');
      expect(res.status).toBe(200);
      expect(res.events.map((e) => e.event)).toContain('approval_request');
      expect(res.events[res.events.length - 1]!.event).toBe('done');
      expect(res.events.some((e) => e.event === 'error')).toBe(false);
      expect(gateway.requests).toHaveLength(0);
      expect(dumpDatabase(inst.connection)).not.toContain(key);
      const toolsRes = await fetch(`${inst.base}/api/v1/agent/tools`, { headers: { 'x-session': inst.token } });
      const toolsJson = (await toolsRes.json()) as { assistantMode: string; modelNotice: string | null };
      expect(toolsJson.assistantMode).toBe('rules');
      expect(toolsJson.modelNotice).toContain('规则助手');
      expect(res.raw).not.toMatch(/API|密钥|model/i);
    } finally {
      await inst.close();
      clearAgentEnv();
    }
  });

  it('环境变量配置端到端：模糊问题交给 mock 网关选意图；请求带假 key，响应/库零泄漏', async () => {
    const key = newFakeKey('env-e2e');
    const gateway = await startGateway((_req, res) => {
      sendCompletion(res, JSON.stringify({ intent: 'shortage_impact' }));
    });
    cleanup.push(() => void gateway.close());
    clearAgentEnv();
    process.env.MRP_AGENT_PROVIDER = 'openai';
    process.env.MRP_AGENT_MODEL_BASE_URL = gateway.baseUrl;
    process.env.MRP_AGENT_MODEL_API_KEY = key;
    process.env.MRP_AGENT_MODEL = 'env-model';
    process.env.MRP_AGENT_SECRETS_FILE = join(tempDir, 'missing-e2e.json');
    const inst = await startAgentInstance();
    try {
      const sid = await createSession(inst);
      // 确定性路由会判 unknown；模型返回 shortage_impact 证明走的是模型意图
      const res = await sse(inst, sid, '帮我看看现在的情况');
      expect(res.status).toBe(200);
      expect(res.events.map((e) => e.event)).toContain('tool_call');
      expect(res.events[res.events.length - 1]!.event).toBe('done');
      expect(res.events[res.events.length - 1]!.data.intent).toBe('shortage_impact');
      expect(gateway.requests).toHaveLength(1);
      expect(gateway.requests[0]!.headers.authorization).toBe(`Bearer ${key}`);
      expect(gateway.requests[0]!.body.model).toBe('env-model');
      expect(res.raw).not.toContain(key);
      expect(dumpDatabase(inst.connection)).not.toContain(key);
    } finally {
      await inst.close();
      clearAgentEnv();
    }
  });

  it('临时 .secrets.local（MRP_AGENT_SECRETS_FILE 指向临时文件）：读取 agent 配置；缺失文件不崩溃', async () => {
    const key = newFakeKey('file-e2e');
    const gateway = await startGateway((_req, res) => {
      sendCompletion(res, JSON.stringify({ intent: 'rerun_changes' }));
    });
    cleanup.push(() => void gateway.close());
    const secretsFile = join(tempDir, 'temp-secrets.local');
    writeFileSync(
      secretsFile,
      JSON.stringify({
        agent: { provider: 'deepseek', baseUrl: gateway.baseUrl, apiKey: key, model: 'file-model' },
        affectui: { token: newFakeKey('affectui-e2e') },
      }),
    );
    clearAgentEnv();
    process.env.MRP_AGENT_SECRETS_FILE = secretsFile;
    const inst = await startAgentInstance();
    try {
      const sid = await createSession(inst);
      const res = await sse(inst, sid, '帮我看看现在的情况');
      expect(res.status).toBe(200);
      expect(res.events.map((e) => e.event)).toContain('approval_request');
      expect(res.events.find((e) => e.event === 'approval_request')!.data.action).toBe('trigger_run');
      expect(gateway.requests).toHaveLength(1);
      expect(gateway.requests[0]!.headers.authorization).toBe(`Bearer ${key}`);
      expect(gateway.requests[0]!.body.model).toBe('file-model');
      expect(res.raw).not.toContain(key);
      expect(dumpDatabase(inst.connection)).not.toContain(key);
    } finally {
      await inst.close();
      clearAgentEnv();
    }
  });

  it('凭据扫描：响应与全部业务表中零假 key 泄漏', async () => {
    // 所有测试用假 key 只存在于内存配置；扫描已累积的响应与当前临时库（各实例已关闭前已扫描）
    for (const response of observedResponses) {
      for (const key of FAKE_KEYS) {
        expect(response).not.toContain(key);
      }
    }
    for (const connection of connections) {
      const dump = dumpDatabase(connection);
      for (const key of FAKE_KEYS) {
        expect(dump).not.toContain(key);
      }
    }
  });
});
