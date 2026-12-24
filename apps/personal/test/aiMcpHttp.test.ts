/**
 * M3 · AI 建议与 MCP 六工具真实 HTTP 验收（docs/96；临时库 + listen(0)，不碰在跑端口）。
 *
 * 最新口径（2026-12-16 协调者三封邮件）：
 *  - AI 建议由**运算完成路径自动生成**（无手动生成端点；同快照幂等、不复活已驳回）；
 *  - 采纳：下单/催交浅采纳「仅标记」（两版可用，不改计划、不建采购订单）；
 *    参数调整类采纳 = **写入运算参数**（`save-parameters` 权限位门禁，不进入计划确认流程）；
 *    进入计划确认流程（企业版 `plan-execution`，标准版 403 FEATURE_NOT_ENTITLED，事务内 submit → 待审核）；
 *  - MRP-16 数据源 = `GET /api/v1/mcp/logs`；`/api/v1/ai/mcp` 旧桩已删除；
 *    新增 `POST /api/v1/mcp/logs:purge`（仅 `manage-orgs`；按 retentionDays 清理过期日志并写审计）；
 *  - 解释归因与 AI 建议证据链共用 `calculateRequirementExplanation` 一份计算实现；
 *  - MCP 六工具真实执行、四值日志、查询类零业务写入、权限门禁与功能位 handler 断言。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redactUnexpectedErrorMessage } from '@mrp/server';
import {
  BUSINESS_MIGRATIONS,
  BUSINESS_TABLE_NAMES,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  runMigrations,
  seedSampleData,
} from '@mrp/data';
import { generateAiSuggestions, type VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  matchLicenseRoute,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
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

const NO_AI_VERIFY: VerifyResult = {
  ...STANDARD_VERIFY,
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
} as VerifyResult;

const NO_MCP_VERIFY: VerifyResult = {
  ...STANDARD_VERIFY,
  entitlements: [{ line: 'mrp', enabled: true, features: ['ai-suggestion'] }],
} as VerifyResult;

interface Instance {
  readonly name: string;
  readonly base: string;
  readonly connection: SqliteConnection;
  readonly verify: VerifyResult;
  readonly tokens: Map<string, string>;
  readonly accounts: ReturnType<typeof createAccountStore>;
  close(): Promise<void>;
}

async function startInstance(name: string, verify: VerifyResult, seed: boolean): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), `m3-${name}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  if (seed) seedSampleData(connection);
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const stamp = '2026-12-16T00:00:00.000Z';
  for (const [account, role] of [
    ['solo', 'solo'],
    ['admin', 'admin'],
    ['planner', 'planner'],
    ['approver', 'approver'],
    ['readonly', 'readonly'],
    ['api-caller', 'api-caller'],
  ] as const) {
    accounts.saveUser(
      {
        userId: `USR-${account}`,
        account,
        displayName: account,
        role,
        orgIds: [SAMPLE_ORG_ID],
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
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const tokens = new Map<string, string>();
  for (const account of ['solo', 'admin', 'planner', 'approver', 'readonly', 'api-caller']) {
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ account, password: 'pw-0000' }),
    });
    expect(res.status, `login ${account}`).toBe(200);
    tokens.set(account, ((await res.json()) as { token: string }).token);
  }
  return {
    name,
    base,
    connection,
    verify,
    tokens,
    accounts,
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

interface CallResult {
  status: number;
  json: any;
  text: string;
}

async function call(
  inst: Instance,
  method: 'GET' | 'POST',
  path: string,
  account: string,
  body?: unknown,
): Promise<CallResult> {
  const token = inst.tokens.get(account);
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
      connection: 'close',
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text), text };
}

function countOf(inst: Instance, table: string, where = '1 = 1', params: (string | number)[] = []): number {
  return Number(inst.connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`, params)?.n ?? 0);
}

function tableCounts(inst: Instance): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of BUSINESS_TABLE_NAMES) {
    if (table === 'mcp_call_log') continue; // 日志允许每次调用 +1
    out[table] = countOf(inst, table);
  }
  return out;
}

function mcpLogCount(inst: Instance): number {
  return countOf(inst, 'mcp_call_log', 'organization_id = ?', [SAMPLE_ORG_ID]);
}

async function listSuggestions(inst: Instance, query = '') {
  return call(inst, 'GET', `/api/v1/ai/suggestions${query}`, 'solo');
}

/** 运算完成路径自动生成 AI 建议：通过真实 POST /api/v1/runs 触发一次运算并返回 runId */
const triggeredRuns = new Map<string, string>();
async function ensureAutoRun(inst: Instance, account = 'solo'): Promise<string> {
  const cached = triggeredRuns.get(inst.name);
  if (cached !== undefined) return cached;
  const res = await call(inst, 'POST', '/api/v1/runs', account, {});
  expect(res.status, `触发运算失败：${JSON.stringify(res.json)}`).toBe(200);
  const runId = String(res.json.runId);
  triggeredRuns.set(inst.name, runId);
  return runId;
}

/** 直接调用应用层用例验证「同一快照再生成幂等 / 不复活已驳回」（无手动 HTTP 生成端点） */
async function generateAgain(inst: Instance, runId: string) {
  const repos = createBusinessRepositories(inst.connection);
  const adapted = createAdapters(repos, inst.connection);
  return generateAiSuggestions(
    {
      aiSuggestionRepo: adapted.aiSuggestionRepo,
      materialRepo: adapted.materialRepo,
      demandRepo: adapted.demandRepo,
      paramsRepo: adapted.paramsRepo,
      planRepo: adapted.planRepo,
      runRepo: adapted.runRepo,
      auditRepo: adapted.auditRepo,
      unitOfWork: adapted.unitOfWork,
      ids: createIdGenerator(),
      clock: { now: () => new Date() },
    },
    { orgId: SAMPLE_ORG_ID, runId, operator: 'probe-regenerate' },
  );
}

let standard: Instance;
let enterprise: Instance;
let noAi: Instance;
let noMcp: Instance;

beforeAll(async () => {
  standard = await startInstance('standard', STANDARD_VERIFY, true);
  enterprise = await startInstance('enterprise', ENTERPRISE_VERIFY, true);
  noAi = await startInstance('no-ai', NO_AI_VERIFY, false);
  noMcp = await startInstance('no-mcp', NO_MCP_VERIFY, false);
}, 60_000);

afterAll(async () => {
  await standard?.close();
  await enterprise?.close();
  await noAi?.close();
  await noMcp?.close();
});

/* ───────────── AI 建议 ───────────── */

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('M3 · AI 建议（标准版）：运算完成自动生成 / 证据链 / 无手动生成端点 / 详情', { timeout: 20_000 }, () => {
  it('初始为空 → 触发运算后自动生成三类建议（替代料不生成）→ 证据链完整 → 无手动生成端点', async () => {
    const empty = await listSuggestions(standard);
    expect(empty.status).toBe(200);
    expect(empty.json.items).toEqual([]);
    expect(empty.json.total).toBe(0);

    const runId = await ensureAutoRun(standard);
    const listed = await listSuggestions(standard, `?runId=${runId}`);
    console.log('AI 自动生成 ->', JSON.stringify({ runId, total: listed.json.total }));
    expect(listed.status).toBe(200);
    const items: any[] = listed.json.items;
    expect(listed.json.total).toBe(items.length);
    expect(listed.json.total).toBeGreaterThan(0);
    const types = new Set(items.map((item) => item.type));
    expect(types.has('order')).toBe(true);
    expect(types.has('expedite')).toBe(true);
    expect(types.has('parameter-adjust')).toBe(true);
    expect(types.has('substitute')).toBe(false);
    // 每个快照只生成抬高高最大的一条参数调整建议
    expect(items.filter((item) => item.type === 'parameter-adjust')).toHaveLength(1);
    for (const item of items) {
      expect(item.evidenceChain.length).toBeGreaterThanOrEqual(1);
      expect(item.evidence.length).toBeGreaterThan(0);
      expect(item.sourceDocNo.length).toBeGreaterThan(0);
      for (const keyword of ['毛需求', '冲销', '净需求', '安全库存', '批量规则', '建议量', '倒排']) {
        expect(item.calculationProcess).toContain(keyword);
      }
      expect(item.evidenceChain.some((e: any) => e.evidenceType === 'source-document')).toBe(true);
      expect(item.evidenceChain.some((e: any) => e.evidenceType === 'calculation')).toBe(true);
      expect(item.evidenceChain.some((e: any) => e.evidenceType === 'schedule')).toBe(true);
      expect(item.status).toBe('pending');
      expect(item.adoptStatus).toBe('pending');
      expect(item.availableActions.requiredEnterConfirmFeature).toBe('plan-execution');
      expect(item.availableActions.planExecutionEntitled).toBe(false);
      expect(item.availableActions).not.toHaveProperty('requiredGeneratePermission');
      expect(item.availableActions.requiredAdoptPermission).toBe(
        item.type === 'parameter-adjust' ? 'save-parameters' : 'write-demand',
      );
    }
    const order = items.find((item) => item.type === 'order');
    expect(order.suggestedOrderDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(order.suggestedQty).toBeGreaterThan(0);

    // 元信息：自动生成触发点 + 无手动生成端点 + 不再 expose generate 权限
    expect(listed.json.meta.generation).toMatchObject({ trigger: 'run-completed', manualEndpoint: null });
    expect(listed.json.meta.permissions).not.toHaveProperty('generate');
    expect(listed.json.meta.adoptionModes).toContain('parameter-write');

    // 数据库落库与证据链
    const dbCount = countOf(standard, 'ai_suggestion', 'organization_id = ? AND run_id = ?', [SAMPLE_ORG_ID, runId]);
    const evCount = countOf(standard, 'ai_suggestion_evidence', 'organization_id = ? AND run_id = ?', [SAMPLE_ORG_ID, runId]);
    expect(dbCount).toBe(listed.json.total);
    expect(evCount).toBeGreaterThanOrEqual(dbCount);

    // 手动生成端点已移除（路由未注册 → 404）
    const removed = await call(standard, 'POST', '/api/v1/ai/suggestions:generate', 'solo', { runId });
    expect(removed.status).toBe(404);

    // 列表筛选与详情
    const filtered = await listSuggestions(standard, `?runId=${runId}&type=parameter-adjust&status=pending`);
    expect(filtered.status).toBe(200);
    expect(filtered.json.items).toHaveLength(1);
    expect(filtered.json.items[0].type).toBe('parameter-adjust');
    const detail = await call(standard, 'GET', `/api/v1/ai/suggestions/${order.suggestionId}`, 'solo');
    expect(detail.status).toBe(200);
    expect(detail.json.suggestionId).toBe(order.suggestionId);
    expect(detail.json.evidenceChain.length).toBe(order.evidenceChain.length);
    expect(detail.json.sourceDocNo).toBe(order.sourceDocNo);
  });

  it('驳回 = 终态（原因选填可空）；再处置 409；同快照再次生成不重复、不复活驳回', async () => {
    const runId = await ensureAutoRun(standard);
    const list = await listSuggestions(standard, `?runId=${runId}&status=pending`);
    const target = list.json.items.find((item: any) => item.type === 'order' && item.materialCode === 'FG-HEADLAMP-L');
    expect(target).toBeDefined();
    const rejected = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:reject`, 'solo', {
      reason: '人工判断本单不需要',
    });
    console.log('AI 驳回 ->', JSON.stringify({ status: rejected.status, adoptStatus: rejected.json.adoptStatus, by: rejected.json.dispositionBy }));
    expect(rejected.status).toBe(200);
    expect(rejected.json.adoptStatus).toBe('rejected');
    expect(rejected.json.statusLabel).toBe('已驳回');
    expect(rejected.json.dispositionBy).toBe('solo');
    expect(rejected.json.dispositionAt).toBeTruthy();
    expect(rejected.json.dispositionReason).toBe('人工判断本单不需要');
    expect(rejected.json.availableActions.canShallowAdopt).toBe(false);
    expect(rejected.json.availableActions.canReject).toBe(false);

    // 驳回原因选填（可空）：另一条催交建议不带 reason
    const expedite = list.json.items.find((item: any) => item.type === 'expedite');
    expect(expedite).toBeDefined();
    const noReason = await call(standard, 'POST', `/api/v1/ai/suggestions/${expedite.suggestionId}:reject`, 'solo');
    expect(noReason.status).toBe(200);
    expect(noReason.json.adoptStatus).toBe('rejected');
    expect(noReason.json.dispositionReason).toBeNull();

    const againReject = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:reject`, 'solo', { reason: 'x' });
    expect(againReject.status).toBe(409);
    expect(againReject.json.error.code).toBe('CONFLICT');
    const adoptRejected = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'solo');
    expect(adoptRejected.status).toBe(409);
    expect(adoptRejected.json.error.code).toBe('CONFLICT');

    // 同快照再次触发规则引擎：幂等跳过、不复活已驳回
    const regen = await generateAgain(standard, runId);
    expect(regen.created).toBe(0);
    expect(regen.skipped).toBe(list.json.total);
    expect(regen.total).toBe(list.json.total);
    const detail = await call(standard, 'GET', `/api/v1/ai/suggestions/${target.suggestionId}`, 'solo');
    expect(detail.json.adoptStatus).toBe('rejected');
    expect(detail.json.dispositionReason).toBe('人工判断本单不需要');
    expect(countOf(standard, 'ai_suggestion', 'organization_id = ? AND run_id = ?', [SAMPLE_ORG_ID, runId])).toBe(list.json.total);
  });

  it('下单/催交浅采纳（仅标记，两版可用）：只记状态 + 留痕/审计，不改计划、不建采购订单', async () => {
    const runId = await ensureAutoRun(standard);
    const list = await listSuggestions(standard, `?runId=${runId}&type=order&status=pending`);
    const target = list.json.items.find((item: any) => item.materialCode === 'RM-CAP-0805');
    expect(target).toBeDefined();
    const planBefore = standard.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    const countsBefore = tableCounts(standard);

    const adopted = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'solo', {
      reason: '浅采纳测试',
    });
    console.log('AI 浅采纳 ->', JSON.stringify({ status: adopted.status, adoptStatus: adopted.json.adoptStatus, mode: adopted.json.adoptionMode }));
    expect(adopted.status).toBe(200);
    expect(adopted.json.adoptStatus).toBe('adopted');
    expect(adopted.json.adoptionMode).toBe('shallow');
    expect(adopted.json.adoptionModeLabel).toBe('浅采纳（仅标记）');
    expect(adopted.json.dispositionBy).toBe('solo');
    expect(adopted.json.dispositionAt).toBeTruthy();
    expect(adopted.json).not.toHaveProperty('parameterChange');

    // 计划状态未变、无下推/ERP 出向/采购订单；只追加一条审计留痕
    const planAfter = standard.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    expect(planAfter).toEqual(planBefore);
    const countsAfter = tableCounts(standard);
    for (const table of Object.keys(countsBefore)) {
      if (table === 'audit_log') {
        expect(countsAfter[table], '浅采纳应追加一条审计留痕').toBe((countsBefore[table] ?? 0) + 1);
      } else {
        expect(countsAfter[table], `${table} 行数不应变化`).toBe(countsBefore[table]);
      }
    }
    expect(standard.connection.listTables()).not.toContain('purchase_order');
    const audit = standard.connection.get<{ object_type: string }>(
      'SELECT object_type FROM audit_log ORDER BY rowid DESC LIMIT 1',
    );
    expect(audit?.object_type).toBe('ai-suggestion-adopt-shallow');

    const repeat = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'solo');
    expect(repeat.status).toBe(409);
    expect(repeat.json.error.code).toBe('CONFLICT');
  });

  it('参数调整类采纳 = 写入运算参数（save-parameters 门禁）：planner/admin 403，solo 可写参数/审计，不进入计划确认流程', async () => {
    const runId = await ensureAutoRun(standard);
    const list = await listSuggestions(standard, `?runId=${runId}&type=parameter-adjust&status=pending`);
    const target = list.json.items[0];
    expect(target).toBeDefined();
    expect(target.availableActions.requiredAdoptPermission).toBe('save-parameters');

    // 无 save-parameters 权限的角色：只展示 + 403；admin 也没有该位（PRD 6.3 反向约束）
    for (const account of ['planner', 'admin', 'readonly', 'api-caller']) {
      const denied = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, account, {
        reason: '尝试采纳参数调整',
      });
      expect(denied.status, `${account} 不应能采纳参数调整`).toBe(403);
      expect(denied.json.error.code).toBe('FORBIDDEN');
      expect(denied.json.error.details.requiredPermission).toBe('save-parameters');
    }
    const stillPending = await call(standard, 'GET', `/api/v1/ai/suggestions/${target.suggestionId}`, 'solo');
    expect(stillPending.json.adoptStatus).toBe('pending');

    const paramsBefore = await call(standard, 'GET', '/api/v1/runs/parameters', 'solo');
    expect(paramsBefore.status).toBe(200);
    const planBefore = standard.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    const auditBefore = countOf(standard, 'audit_log');
    const dischargeBefore = countOf(standard, 'plan_discharge');
    const outboundBefore = countOf(standard, 'erp_outbound_record');

    const adopted = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'solo', {
      reason: '同意调整批量规则',
    });
    console.log('AI 参数调整采纳(solo) ->', JSON.stringify({
      status: adopted.status,
      adoptStatus: adopted.json.adoptStatus,
      mode: adopted.json.adoptionMode,
      parameterChange: adopted.json.parameterChange,
    }));
    expect(adopted.status).toBe(200);
    expect(adopted.json.adoptStatus).toBe('adopted');
    expect(adopted.json.adoptionMode).toBe('parameter-write');
    expect(adopted.json.adoptionModeLabel).toBe('写入运算参数');
    expect(adopted.json.dispositionBy).toBe('solo');
    expect(adopted.json.parameterChange).toMatchObject({
      lotSizingRule: 'lot-for-lot',
      planTouched: false,
    });
    expect(adopted.json.parameterChange.parameterVersionAfter).not.toBe(paramsBefore.json.parameterVersion);
    expect(adopted.json.parameterChange.changes.some((change: any) => change.field === 'lotSizingRule')).toBe(true);

    // 运算参数真的写入新版本（GET /runs/parameters 与 run_parameter 表都可核对）
    const paramsAfter = await call(standard, 'GET', '/api/v1/runs/parameters', 'solo');
    expect(paramsAfter.status).toBe(200);
    expect(paramsAfter.json.parameterVersion).toBe(adopted.json.parameterChange.parameterVersionAfter);
    expect(paramsAfter.json.lotSizingRule).toBe('lot-for-lot');
    const newParamRow = standard.connection.get<{ lot_sizing_rule: string; parameter_version: string }>(
      'SELECT lot_sizing_rule, parameter_version FROM run_parameter WHERE parameter_version = ?',
      [paramsAfter.json.parameterVersion],
    );
    expect(newParamRow).toMatchObject({ lot_sizing_rule: 'lot-for-lot' });

    // 留痕/审计：新增审计且是参数采纳类型；不触发计划状态流转
    expect(countOf(standard, 'audit_log')).toBe(auditBefore + 1);
    const audit = standard.connection.get<{ object_type: string; after_value: string }>(
      'SELECT object_type, after_value FROM audit_log ORDER BY rowid DESC LIMIT 1',
    )!;
    expect(audit.object_type).toBe('ai-suggestion-adopt-parameter');
    expect(audit.after_value).toContain('planTouched');
    expect(audit.after_value).toContain('"planTouched":false');
    const planAfter = standard.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    expect(planAfter).toEqual(planBefore);
    expect(countOf(standard, 'plan_discharge')).toBe(dischargeBefore);
    expect(countOf(standard, 'erp_outbound_record')).toBe(outboundBefore);
    expect(countOf(standard, 'audit_log', "object_type = 'plan-submit' AND object_id = ?", [target.linkedPlanId])).toBe(0);

    const repeat = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'solo');
    expect(repeat.status).toBe(409);
  });

  it('进入确认流程在标准版许可（无 plan-execution）→ 403 FEATURE_NOT_ENTITLED，计划与建议均不变', async () => {
    const runId = await ensureAutoRun(standard);
    const list = await listSuggestions(standard, `?runId=${runId}&type=order&status=pending`);
    const target = list.json.items.find((item: any) => item.materialCode === 'RM-LED-3030');
    expect(target).toBeDefined();
    const planBefore = standard.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    const auditBefore = countOf(standard, 'audit_log');

    const denied = await call(standard, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:enter-confirm`, 'solo');
    console.log('AI 进入确认流程(标准版) ->', JSON.stringify({ status: denied.status, error: denied.json.error }));
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('FEATURE_NOT_ENTITLED');
    expect(denied.json.error.details).toMatchObject({
      feature: 'plan-execution',
      productLine: 'mrp',
      edition: 'personal',
    });
    const planAfter = standard.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    expect(planAfter).toEqual(planBefore);
    const suggestionAfter = await call(standard, 'GET', `/api/v1/ai/suggestions/${target.suggestionId}`, 'solo');
    expect(suggestionAfter.json.adoptStatus).toBe('pending');
    expect(countOf(standard, 'audit_log')).toBe(auditBefore);
  });
});

describe('M3 · AI 建议（企业版）：参数调整 approver 可采纳但不进确认流程；下单/催交进入确认流程', { timeout: 20_000 }, () => {
  it('approver 采纳参数调整 → 写参数/审计、计划状态不变（不进入计划确认流程）', async () => {
    const runId = await ensureAutoRun(enterprise);
    const list = await listSuggestions(enterprise, `?runId=${runId}&type=parameter-adjust&status=pending`);
    const target = list.json.items[0];
    expect(target).toBeDefined();
    const planBefore = enterprise.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    const paramsBefore = await call(enterprise, 'GET', '/api/v1/runs/parameters', 'solo');
    const adopted = await call(enterprise, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'approver', {
      reason: '审批人同意调整批量规则',
    });
    console.log('AI 参数调整采纳(approver) ->', JSON.stringify({
      status: adopted.status,
      adoptStatus: adopted.json.adoptStatus,
      mode: adopted.json.adoptionMode,
      by: adopted.json.dispositionBy,
    }));
    expect(adopted.status).toBe(200);
    expect(adopted.json.adoptStatus).toBe('adopted');
    expect(adopted.json.adoptionMode).toBe('parameter-write');
    expect(adopted.json.dispositionBy).toBe('approver');
    expect(adopted.json.parameterChange.parameterVersionAfter).not.toBe(paramsBefore.json.parameterVersion);
    const paramsAfter = await call(enterprise, 'GET', '/api/v1/runs/parameters', 'solo');
    expect(paramsAfter.json.lotSizingRule).toBe('lot-for-lot');
    const planAfter = enterprise.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    expect(planAfter).toEqual(planBefore);
    expect(countOf(enterprise, 'audit_log', "object_type = 'plan-submit' AND object_id = ?", [target.linkedPlanId])).toBe(0);
    expect(
      countOf(enterprise, 'audit_log', "object_type = 'ai-suggestion-adopt-parameter' AND object_id = ?", [target.suggestionId]),
    ).toBe(1);
  });

  it('企业版进入确认流程：事务内 submit → 待审核 + 审计；不直接创建采购订单；重复处置 409', async () => {
    const runId = await ensureAutoRun(enterprise);
    const list = await listSuggestions(enterprise, `?runId=${runId}&type=order&status=pending`);
    const target = list.json.items.find((item: any) => item.materialCode === 'FG-HEADLAMP-L');
    expect(target).toBeDefined();
    const planBefore = enterprise.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    expect(planBefore.status).toBe('suggested');
    const auditBefore = countOf(enterprise, 'audit_log');
    const outboundBefore = countOf(enterprise, 'erp_outbound_record');
    const dischargeBefore = countOf(enterprise, 'plan_discharge');

    const entered = await call(enterprise, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:enter-confirm`, 'solo', {
      reason: '进入确认流程测试',
    });
    console.log('AI 进入确认流程(企业版) ->', JSON.stringify({
      status: entered.status,
      adoptStatus: entered.json.suggestion?.adoptStatus,
      adoptionMode: entered.json.suggestion?.adoptionMode,
      planStatus: entered.json.plan?.status,
      planAction: entered.json.planAction,
    }));
    expect(entered.status).toBe(200);
    expect(entered.json.suggestion.adoptStatus).toBe('adopted');
    expect(entered.json.suggestion.adoptionMode).toBe('confirm-flow');
    expect(entered.json.suggestion.dispositionBy).toBe('solo');
    expect(entered.json.plan.status).toBe('pending-review');
    expect(entered.json.planAction).toMatchObject({
      action: 'submit',
      label: '提交确认',
      from: 'suggested',
      to: 'pending-review',
    });
    const planAfter = enterprise.connection.get<{ status: string; version: number }>(
      'SELECT status, version FROM plan_order WHERE plan_id = ?',
      [target.linkedPlanId],
    )!;
    expect(planAfter.status).toBe('pending-review');
    expect(planAfter.version).toBeGreaterThan(planBefore.version);

    const audits = enterprise.connection.all<{ object_type: string; object_id: string }>(
      'SELECT object_type, object_id FROM audit_log ORDER BY rowid',
    );
    const newAudits = audits.slice(auditBefore);
    expect(newAudits.some((a) => a.object_type === 'plan-submit' && a.object_id === target.linkedPlanId)).toBe(true);
    expect(newAudits.some((a) => a.object_type === 'ai-suggestion-enter-confirm' && a.object_id === target.suggestionId)).toBe(true);
    expect(enterprise.connection.listTables()).not.toContain('purchase_order');
    expect(countOf(enterprise, 'erp_outbound_record')).toBe(outboundBefore);
    expect(countOf(enterprise, 'plan_discharge')).toBe(dischargeBefore);

    const repeat = await call(enterprise, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:enter-confirm`, 'solo');
    expect(repeat.status).toBe(409);
    expect(repeat.json.error.code).toBe('CONFLICT');
    const adoptAfter = await call(enterprise, 'POST', `/api/v1/ai/suggestions/${target.suggestionId}:adopt`, 'solo');
    expect(adoptAfter.status).toBe(409);
  });

  it('功能位 ai-suggestion 缺位 → 403 FEATURE_NOT_ENTITLED（读写都拦）', async () => {
    const denied = await call(noAi, 'GET', '/api/v1/ai/suggestions', 'solo');
    console.log('AI 缺功能位 ->', JSON.stringify({ status: denied.status, error: denied.json.error }));
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('FEATURE_NOT_ENTITLED');
    expect(denied.json.error.details.feature).toBe('ai-suggestion');
    const deniedReject = await call(noAi, 'POST', '/api/v1/ai/suggestions/AIS-X:reject', 'solo', { reason: 'x' });
    expect(deniedReject.status).toBe(403);
    expect(deniedReject.json.error.code).toBe('FEATURE_NOT_ENTITLED');
    expect(deniedReject.json.error.details.feature).toBe('ai-suggestion');
  });
});

/* ───────────── MCP 六工具 ───────────── */

describe('M3 · MCP 六工具（标准版）：/api/v1/mcp/logs 数据源 + 六工具真实执行 + 查询只读', { timeout: 20_000 }, () => {
  it('工具清单恰好六个；/api/v1/mcp/logs 为 MRP-16 数据源；/api/v1/ai/mcp 旧桩已删除（404）', async () => {
    const toolsRes = await call(standard, 'GET', '/api/v1/mcp/tools', 'solo');
    expect(toolsRes.status).toBe(200);
    expect(toolsRes.json.tools).toHaveLength(6);
    expect(toolsRes.json.tools.map((tool: any) => tool.name)).toEqual([
      'query_materials',
      'query_plans',
      'query_kitting',
      'explain_attribution',
      'trigger_run',
      'export_results',
    ]);
    for (const tool of toolsRes.json.tools) {
      expect(tool).toHaveProperty('kind');
      expect(tool).toHaveProperty('permission');
      expect(tool).toHaveProperty('description');
      expect(Array.isArray(tool.requiredParams)).toBe(true);
    }
    expect(mcpLogCount(standard)).toBe(0);
    const logs = await call(standard, 'GET', '/api/v1/mcp/logs', 'solo');
    expect(logs.status).toBe(200);
    expect(logs.json).toMatchObject({ items: [], total: 0, page: 1, pageSize: 20 });
    expect(logs.json.results).toEqual(['success', 'no-permission', 'param-error', 'exec-failed']);
    const removed = await call(standard, 'GET', '/api/v1/ai/mcp', 'solo');
    expect(removed.status).toBe(404);
  });

  it('query_materials / query_plans / query_kitting：真实数据 + 不写业务表（只增日志）', async () => {
    const runId = await ensureAutoRun(standard);
    const before = tableCounts(standard);
    const logsBefore = mcpLogCount(standard);

    const materials = await call(standard, 'POST', '/api/v1/mcp/tools/query_materials:invoke', 'solo', {
      caller: 'agent-query',
      params: {},
    });
    expect(materials.status).toBe(200);
    expect(materials.json.tool).toBe('query_materials');
    expect(materials.json.summary.rowCount).toBeGreaterThanOrEqual(7);
    expect(materials.json.data.some((m: any) => m.code === 'RM-DRV-IC-7080')).toBe(true);
    expect(materials.json.data).toHaveLength(materials.json.summary.rowCount);

    const materialsFiltered = await call(standard, 'POST', '/api/v1/mcp/tools/query_materials:invoke', 'solo', {
      params: { materialCode: 'RM-DRV-IC-7080' },
    });
    expect(materialsFiltered.status).toBe(200);
    expect(materialsFiltered.json.data).toHaveLength(1);
    expect(materialsFiltered.json.data[0].code).toBe('RM-DRV-IC-7080');

    const plans = await call(standard, 'POST', '/api/v1/mcp/tools/query_plans:invoke', 'solo', {
      caller: 'agent-query',
      params: { runId },
    });
    expect(plans.status).toBe(200);
    expect(plans.json.summary.rowCount).toBeGreaterThan(0);
    expect(plans.json.data.some((row: any) => row.materialCode === 'FG-HEADLAMP-L')).toBe(true);

    const kitting = await call(standard, 'POST', '/api/v1/mcp/tools/query_kitting:invoke', 'solo', {
      params: { runId },
    });
    expect(kitting.status).toBe(200);
    expect(kitting.json.summary.rowCount).toBeGreaterThan(0);
    expect(kitting.json.data.every((row: any) => row.shortageQty >= 0 && row.materialCode !== undefined)).toBe(true);

    // 查询类工具不产生任何业务数据写入（业务表行数完全不变，只增 mcp_call_log）
    expect(tableCounts(standard)).toEqual(before);
    expect(mcpLogCount(standard)).toBe(logsBefore + 4);
    const logRows = standard.connection.all<{ tool_name: string; result: string; caller: string; row_count: number }>(
      `SELECT tool_name, result, caller, row_count FROM mcp_call_log ORDER BY rowid`,
    );
    expect(logRows.slice(-4).every((row) => row.result === 'success')).toBe(true);
    expect(logRows[0]!.caller).toBe('agent-query');
    expect(logRows[0]!.tool_name).toBe('query_materials');
    expect(logRows[0]!.row_count).toBeGreaterThanOrEqual(7);
    console.log('MCP 查询工具 ->', JSON.stringify({
      materials: materials.json.summary,
      plans: plans.json.summary,
      kitting: kitting.json.summary,
    }));
  });

  it('explain_attribution 与 AI 建议证据链共用同一份计算实现（单一来源）；不写业务表', async () => {
    const runId = await ensureAutoRun(standard);
    const before = tableCounts(standard);
    const res = await call(standard, 'POST', '/api/v1/mcp/tools/explain_attribution:invoke', 'solo', {
      params: { runId },
    });
    expect(res.status).toBe(200);
    expect(res.json.summary.rowCount).toBeGreaterThan(0);
    for (const row of res.json.data) {
      expect(row.steps).toHaveLength(5);
      expect(row.steps.map((step: any) => step.step)).toEqual(['gross', 'offset', 'safety', 'lot-sizing', 'schedule']);
      for (const keyword of ['毛需求', '冲销', '净需求', '安全库存', '批量规则', '建议量', '倒排']) {
        expect(row.calculationProcess).toContain(keyword);
      }
      expect(row.latestOrderDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(row.conclusion).toContain(row.latestOrderDate);
      expect(row).not.toHaveProperty('diff'); // 不是滚动线差异归因
    }
    const one = await call(standard, 'POST', '/api/v1/mcp/tools/explain_attribution:invoke', 'solo', {
      params: { runId, materialId: 'RM-DRV-IC-7080' },
    });
    expect(one.status).toBe(200);
    expect(one.json.data).toHaveLength(1);
    expect(one.json.data[0].netRequirement).toBeGreaterThan(0);
    // 与 AI 建议证据链同口径：AI 建议的 calculationProcess 以同一份基础计算过程开头
    const suggestions = await listSuggestions(standard, `?runId=${runId}&type=order`);
    const suggestion = suggestions.json.items.find((item: any) => item.materialCode === 'RM-DRV-IC-7080');
    expect(suggestion).toBeDefined();
    expect(String(suggestion.calculationProcess).startsWith(one.json.data[0].calculationProcess)).toBe(true);
    expect(tableCounts(standard)).toEqual(before);
    console.log('MCP 解释归因样本 ->', JSON.stringify({
      material: one.json.data[0].materialCode,
      net: one.json.data[0].netRequirement,
      suggested: one.json.data[0].suggestedQty,
      latestOrderDate: one.json.data[0].latestOrderDate,
    }));
  });

  it('export_results：返回可核对 CSV/JSON 文件内容；不写业务表；不算数据接口（两版可用）', async () => {
    const runId = await ensureAutoRun(standard);
    const before = tableCounts(standard);
    const csv = await call(standard, 'POST', '/api/v1/mcp/tools/export_results:invoke', 'solo', {
      params: { runId },
    });
    expect(csv.status).toBe(200);
    expect(csv.json.summary.rowCount).toBeGreaterThan(0);
    expect(csv.json.data).toMatchObject({ runId, format: 'csv' });
    expect(csv.json.data.fileName).toMatch(/\.csv$/);
    expect(csv.json.data.content).toContain('materialCode');
    expect(csv.json.data.content).toContain('FG-HEADLAMP-L');

    const jsonRes = await call(standard, 'POST', '/api/v1/mcp/tools/export_results:invoke', 'solo', {
      params: { runId, format: 'json' },
    });
    expect(jsonRes.status).toBe(200);
    expect(JSON.parse(jsonRes.json.data.content).length).toBe(jsonRes.json.summary.rowCount);
    expect(jsonRes.json.data.fileName).toMatch(/\.json$/);
    expect(tableCounts(standard)).toEqual(before);
    console.log('MCP 导出 ->', JSON.stringify({ csv: { fileName: csv.json.data.fileName, rows: csv.json.summary.rowCount } }));
  });

  it('trigger_run：真实产生 run（复用 POST /runs 契约）并自动生成该快照 AI 建议', async () => {
    const beforeRuns = countOf(standard, 'run_task');
    const beforePlans = countOf(standard, 'plan_order');
    const beforeLogs = mcpLogCount(standard);
    const res = await call(standard, 'POST', '/api/v1/mcp/tools/trigger_run:invoke', 'solo', {
      caller: 'agent-write',
      params: {},
    });
    console.log('MCP trigger_run ->', JSON.stringify({ status: res.status, runId: res.json.data?.runId, stage: res.json.data?.stage }));
    expect(res.status).toBe(200);
    expect(res.json.tool).toBe('trigger_run');
    expect(res.json.data.runId).toBeTruthy();
    expect(res.json.data.stage).toBe('completed');
    expect(countOf(standard, 'run_task')).toBe(beforeRuns + 1);
    expect(countOf(standard, 'plan_order')).toBeGreaterThan(beforePlans);
    expect(mcpLogCount(standard)).toBe(beforeLogs + 1);
    // 运算完成路径自动生成该 run 的 AI 建议
    expect(countOf(standard, 'ai_suggestion', 'organization_id = ? AND run_id = ?', [SAMPLE_ORG_ID, res.json.data.runId])).toBeGreaterThan(0);
    const lastLog = standard.connection.get<{ tool_name: string; result: string; tool_kind: string }>(
      'SELECT tool_name, result, tool_kind FROM mcp_call_log WHERE tool_name = ? ORDER BY rowid DESC LIMIT 1',
      ['trigger_run'],
    );
    expect(lastLog).toMatchObject({ tool_name: 'trigger_run', result: 'success', tool_kind: 'write' });
  });

  it('日志读取 /api/v1/mcp/logs：读真实 mcp_call_log，支持分页/筛选', async () => {
    const total = mcpLogCount(standard);
    const viaMcp = await call(standard, 'GET', '/api/v1/mcp/logs', 'solo');
    expect(viaMcp.status).toBe(200);
    expect(viaMcp.json.total).toBe(total);
    expect(viaMcp.json.items).toHaveLength(Math.min(20, total));
    expect(viaMcp.json.page).toBe(1);
    expect(viaMcp.json.pageSize).toBe(20);
    expect(viaMcp.json.items[0]).toHaveProperty('toolName');
    expect(viaMcp.json.items[0]).toHaveProperty('result');
    expect(viaMcp.json.items[0]).toHaveProperty('durationMs');
    expect(viaMcp.json.items[0]).toHaveProperty('paramsJson');
    expect(viaMcp.json.items[0]).toHaveProperty('occurredAt');

    const paged = await call(standard, 'GET', '/api/v1/mcp/logs?pageSize=2', 'solo');
    expect(paged.status).toBe(200);
    expect(paged.json.total).toBe(total);
    expect(paged.json.items).toHaveLength(2);

    const byTool = await call(standard, 'GET', '/api/v1/mcp/logs?tool=query_plans', 'solo');
    expect(byTool.status).toBe(200);
    expect(byTool.json.items.length).toBeGreaterThan(0);
    expect(byTool.json.items.every((item: any) => item.toolName === 'query_plans')).toBe(true);
  });
});

describe('M3 · MCP 权限门禁与四值日志', { timeout: 20_000 }, () => {
  it('无 trigger-run 权限（readonly）→ 403 NO_PERMISSION + requiredPermission + 日志 no-permission；不产生 run', async () => {
    const beforeRuns = countOf(standard, 'run_task');
    const beforeLogs = mcpLogCount(standard);
    const denied = await call(standard, 'POST', '/api/v1/mcp/tools/trigger_run:invoke', 'readonly', {
      caller: 'ro-agent',
      params: {},
    });
    console.log('MCP 无权限 trigger_run ->', JSON.stringify({ status: denied.status, error: denied.json.error }));
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('NO_PERMISSION');
    expect(denied.json.error.details).toMatchObject({
      tool: 'trigger_run',
      requiredPermission: 'trigger-run',
      caller: 'ro-agent',
      role: 'readonly',
    });
    expect(countOf(standard, 'run_task')).toBe(beforeRuns);
    expect(mcpLogCount(standard)).toBe(beforeLogs + 1);
    const log = standard.connection.get<{ result: string; error_code: string; tool_name: string; caller: string }>(
      'SELECT result, error_code, tool_name, caller FROM mcp_call_log ORDER BY rowid DESC LIMIT 1',
    );
    expect(log).toMatchObject({ result: 'no-permission', error_code: 'NO_PERMISSION', tool_name: 'trigger_run', caller: 'ro-agent' });
  });

  it('无 export 权限（api-caller，仅 read）→ export_results 403 NO_PERMISSION + 日志 no-permission', async () => {
    const runId = await ensureAutoRun(standard);
    const beforeLogs = mcpLogCount(standard);
    const denied = await call(standard, 'POST', '/api/v1/mcp/tools/export_results:invoke', 'api-caller', {
      params: { runId },
    });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('NO_PERMISSION');
    expect(denied.json.error.details).toMatchObject({
      tool: 'export_results',
      requiredPermission: 'export',
      role: 'api-caller',
    });
    expect(mcpLogCount(standard)).toBe(beforeLogs + 1);
    const log = standard.connection.get<{ result: string; error_code: string; tool_name: string }>(
      'SELECT result, error_code, tool_name FROM mcp_call_log ORDER BY rowid DESC LIMIT 1',
    );
    expect(log).toMatchObject({ result: 'no-permission', error_code: 'NO_PERMISSION', tool_name: 'export_results' });
    const allowed = await call(standard, 'POST', '/api/v1/mcp/tools/query_plans:invoke', 'api-caller', {
      params: { runId },
    });
    expect(allowed.status).toBe(200);
  });

  it('参数错误：缺参 / 未知工具 / 非法 runId / 非法 format → 日志 param-error', async () => {
    const beforeLogs = mcpLogCount(standard);
    const missing = await call(standard, 'POST', '/api/v1/mcp/tools/query_plans:invoke', 'solo', { params: {} });
    expect(missing.status).toBe(400);
    expect(missing.json.error.code).toBe('MISSING_PARAM');
    expect(missing.json.error.details).toMatchObject({ tool: 'query_plans', missing: ['runId'] });

    const unknown = await call(standard, 'POST', '/api/v1/mcp/tools/not_a_tool:invoke', 'solo', { params: {} });
    expect(unknown.status).toBe(400);
    expect(unknown.json.error.code).toBe('UNKNOWN_TOOL');
    expect(unknown.json.error.details.available).toHaveLength(6);

    const badRun = await call(standard, 'POST', '/api/v1/mcp/tools/query_plans:invoke', 'solo', {
      params: { runId: 'RUN-NOT-EXIST' },
    });
    expect(badRun.status).toBe(404);
    expect(badRun.json.error.code).toBe('NOT_FOUND');

    const badFormat = await call(standard, 'POST', '/api/v1/mcp/tools/export_results:invoke', 'solo', {
      params: { runId: await ensureAutoRun(standard), format: 'xml' },
    });
    expect(badFormat.status).toBe(400);
    expect(badFormat.json.error.code).toBe('VALIDATION_FAILED');

    expect(mcpLogCount(standard)).toBe(beforeLogs + 4);
    const recent = standard.connection.all<{ result: string; tool_name: string; error_code: string }>(
      'SELECT result, tool_name, error_code FROM mcp_call_log ORDER BY rowid DESC LIMIT 4',
    );
    expect(recent.every((row) => row.result === 'param-error')).toBe(true);
    expect(recent.map((row) => row.error_code).sort()).toEqual([
      'MISSING_PARAM',
      'NOT_FOUND',
      'UNKNOWN_TOOL',
      'VALIDATION_FAILED',
    ]);
  });

  it('执行失败：已有运算在跑时 trigger_run → 日志 exec-failed + 明确错误', async () => {
    const beforeLogs = mcpLogCount(standard);
    standard.connection.run(
      `INSERT INTO run_task
         (run_id, organization_id, snapshot_no, snapshot_date, input_hash, algorithm_version,
          parameter_version, stage, progress, error_message, input_contains_sample_data, started_at, ended_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['RUN-IN-PROGRESS-PROBE', SAMPLE_ORG_ID, 'SNAP-PROBE', '2026-12-16', 'hash', '2026.12.1', 'PV-1', 'offset', 30, null, 0, '2026-12-16T00:00:00.000Z', null],
    );
    try {
      const failed = await call(standard, 'POST', '/api/v1/mcp/tools/trigger_run:invoke', 'solo', { params: {} });
      console.log('MCP 执行失败 ->', JSON.stringify({ status: failed.status, error: failed.json.error }));
      expect(failed.status).toBe(409);
      expect(failed.json.error.code).toBe('RUN_ALREADY_RUNNING');
      expect(mcpLogCount(standard)).toBe(beforeLogs + 1);
      const log = standard.connection.get<{ result: string; error_code: string; tool_name: string }>(
        'SELECT result, error_code, tool_name FROM mcp_call_log ORDER BY rowid DESC LIMIT 1',
      );
      expect(log).toMatchObject({ result: 'exec-failed', error_code: 'RUN_ALREADY_RUNNING', tool_name: 'trigger_run' });
    } finally {
      standard.connection.run('DELETE FROM run_task WHERE run_id = ?', ['RUN-IN-PROGRESS-PROBE']);
    }
  });

  it('功能位 mcp 缺位：工具清单 / 日志 / 调用 / 清理均 403 FEATURE_NOT_ENTITLED（调用仍留 no-permission 日志）', async () => {
    for (const [method, path, body] of [
      ['GET', '/api/v1/mcp/tools', undefined],
      ['GET', '/api/v1/mcp/logs', undefined],
      ['POST', '/api/v1/mcp/logs:purge', { retentionDays: 30 }],
      ['POST', '/api/v1/mcp/tools/query_plans:invoke', { params: { runId: 'RUN-X' } }],
    ] as const) {
      const res = await call(noMcp, method, path, 'solo', body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json.error.code).toBe('FEATURE_NOT_ENTITLED');
      expect(res.json.error.details.feature).toBe('mcp');
    }
    expect(countOf(noMcp, 'mcp_call_log')).toBe(1);
    const log = noMcp.connection.get<{ result: string; error_code: string; tool_name: string }>(
      'SELECT result, error_code, tool_name FROM mcp_call_log LIMIT 1',
    );
    expect(log).toMatchObject({ result: 'no-permission', error_code: 'FEATURE_NOT_ENTITLED', tool_name: 'query_plans' });
  });
});

/* ───────────── MCP 日志保留期清理 ───────────── */

describe('M3 · MCP 日志保留期清理（POST /api/v1/mcp/logs:purge）', { timeout: 20_000 }, () => {
  function insertLog(logId: string, occurredAt: string, toolName: string): void {
    standard.connection.run(
      `INSERT INTO mcp_call_log
         (log_id, organization_id, caller, operator, tool_name, tool_kind, params_json,
          result, row_count, duration_ms, error_code, error_message, occurred_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [logId, SAMPLE_ORG_ID, 'purge-probe', 'solo', toolName, 'read', '{}', 'success', 1, 1, null, null, occurredAt],
    );
  }

  it('仅 manage-orgs 可调：planner/readonly 403；且不写审计、不删日志', async () => {
    const beforeLogs = mcpLogCount(standard);
    const beforeAudit = countOf(standard, 'audit_log');
    for (const account of ['planner', 'readonly', 'approver', 'api-caller']) {
      const denied = await call(standard, 'POST', '/api/v1/mcp/logs:purge', account, { retentionDays: 1 });
      expect(denied.status, `${account} 不应能清理 MCP 日志`).toBe(403);
      expect(denied.json.error.code).toBe('FORBIDDEN');
      expect(denied.json.error.details.requiredPermission).toBe('manage-orgs');
    }
    expect(mcpLogCount(standard)).toBe(beforeLogs);
    expect(countOf(standard, 'audit_log')).toBe(beforeAudit);
  });

  it('按 retentionDays 清理过期日志（不是无条件清空）：旧日志删除、近期/未来日志保留、写审计留痕', async () => {
    insertLog('MCP-OLD-PURGE', '2000-01-01T00:00:00.000Z', 'old-tool');
    insertLog('MCP-FUTURE-PURGE', '2099-01-01T00:00:00.000Z', 'future-tool');
    const beforeLogs = mcpLogCount(standard);
    const beforeAudit = countOf(standard, 'audit_log');
    const audit = await call(standard, 'POST', '/api/v1/mcp/logs:purge', 'solo', { retentionDays: 30 });
    console.log('MCP 日志清理 ->', JSON.stringify({
      status: audit.status,
      retentionDays: audit.json.retentionDays,
      deletedLogs: audit.json.deletedLogs,
      remaining: audit.json.remaining,
      cutoff: audit.json.cutoff,
    }));
    expect(audit.status).toBe(200);
    expect(audit.json.retentionDays).toBe(30);
    expect(audit.json.deletedLogs).toBe(1);
    expect(audit.json.cutoff).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(audit.json.remaining).toBe(mcpLogCount(standard));
    expect(mcpLogCount(standard)).toBe(beforeLogs - 1);
    expect(countOf(standard, 'mcp_call_log', 'log_id = ?', ['MCP-OLD-PURGE'])).toBe(0);
    expect(countOf(standard, 'mcp_call_log', 'log_id = ?', ['MCP-FUTURE-PURGE'])).toBe(1);
    expect(countOf(standard, 'audit_log')).toBe(beforeAudit + 1);
    const purgeAudit = standard.connection.get<{ object_type: string; operator: string; after_value: string }>(
      'SELECT object_type, operator, after_value FROM audit_log ORDER BY rowid DESC LIMIT 1',
    )!;
    expect(purgeAudit.object_type).toBe('mcp-log-purge');
    expect(purgeAudit.operator).toBe('solo');
    expect(purgeAudit.after_value).toContain('deletedLogs');
    expect(purgeAudit.after_value).toContain('retentionDays');
    // 审计本身不在 mcp_call_log 中（不是工具调用）
    expect(countOf(standard, 'mcp_call_log', "tool_name = 'mcp-log-purge'")).toBe(0);
  });

  it('retentionDays 非法（0 / 负数 / 非数字）→ 400 VALIDATION_FAILED；缺省默认 90 天', async () => {
    const beforeAudit = countOf(standard, 'audit_log');
    for (const bad of [0, -1, 'abc', 1.5]) {
      const res = await call(standard, 'POST', '/api/v1/mcp/logs:purge', 'solo', { retentionDays: bad });
      expect(res.status, `retentionDays=${String(bad)}`).toBe(400);
      expect(res.json.error.code).toBe('VALIDATION_FAILED');
    }
    expect(countOf(standard, 'audit_log')).toBe(beforeAudit);
    const defaulted = await call(standard, 'POST', '/api/v1/mcp/logs:purge', 'solo', {});
    expect(defaulted.status).toBe(200);
    expect(defaulted.json.retentionDays).toBe(90);
    expect(defaulted.json.deletedLogs).toBe(0);
  });
});

/* ───────────── 机检 ───────────── */

describe('M3 · 机检：功能位不进 MRP_LICENSE_RULES；业务代码无 edition 分档；单一计算来源；路由/权限口径', { timeout: 20_000 }, () => {
  function stripComments(source: string): string {
    const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
    return blockRemoved
      .split('\n')
      .map((line) => {
        const t = line.trim();
        if (t.startsWith('//') || t.startsWith('*')) return '';
        const at = line.indexOf('//');
        if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
        return line;
      })
      .join('\n');
  }

  it('MRP_LICENSE_RULES 保持 9 条（doc 42 拆 gate 前是 11 条），且 mcp / ai-suggestion 永不进规则表', () => {
    // doc 42 · O4b：`:reject` / `:void` 两条处置动作移出功能位表 → 11 变 9
    expect(MRP_LICENSE_RULES).toHaveLength(9);
    expect(MRP_LICENSE_RULES.some((rule) => rule.feature === 'mcp' || rule.feature === 'ai-suggestion')).toBe(false);
    const source = readFileSync(join(REPO, 'apps/personal/server/licenseRules.ts'), 'utf8');
    // 从源码正则抠 feature 字面量（含注释里的引用会虚高，故先去注释）
    const features = [...stripComments(source).matchAll(/feature:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(features).toHaveLength(9);
    expect(features).not.toContain('mcp');
    expect(features).not.toContain('ai-suggestion');
    expect(
      matchLicenseRoute([...MRP_LICENSE_RULES, { path: '/api/v1/mcp/tools/{toolName}:invoke', method: 'POST', feature: 'mcp' }], 'POST', '/api/v1/mcp/tools/query_plans:invoke'),
    ).toMatchObject({ feature: 'mcp' });
  });

  it('roleGuard 规则：新增 purge 仅 manage-orgs；无手动 generate 规则；无 /api/v1/ai/mcp 路由', () => {
    expect(MRP_ROLE_RULES).toContainEqual({ path: '/api/v1/mcp/logs:purge', method: 'POST', permission: 'manage-orgs' });
    expect(MRP_ROLE_RULES.some((rule) => rule.path.includes('ai/suggestions:generate'))).toBe(false);
    const mcpRoute = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/mcp.ts'), 'utf8'));
    expect(mcpRoute).not.toContain("router.get('/api/v1/ai/mcp'");
    expect(mcpRoute).toContain("router.get('/api/v1/mcp/logs'");
    expect(mcpRoute).toContain("router.post('/api/v1/mcp/logs:purge'");
    const aiRoute = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/aiSuggestions.ts'), 'utf8'));
    expect(aiRoute).not.toContain('ai/suggestions:generate');
    expect(aiRoute).toContain('adoptAiSuggestionParameterAdjust');
  });

  it('AI 建议运算完成自动生成（runMrp 内触发）；无手动生成端点；参数调整采纳写参数 + 审计', () => {
    const runMrpSource = stripComments(readFileSync(join(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8'));
    expect(runMrpSource).toContain('generateAiSuggestions');
    expect(runMrpSource).toContain('deps.aiSuggestionRepo');
    const usecase = stripComments(readFileSync(join(REPO, 'packages/core/src/application/usecases/aiSuggestions.ts'), 'utf8'));
    expect(usecase).toContain('paramsRepo.save');
    expect(usecase).toContain('ai-suggestion-adopt-parameter');
    expect(usecase).toContain("adoptionMode: 'parameter-write'");
    expect(usecase).toContain('unitOfWork.transaction');
    expect(usecase).toContain("action: 'submit'");
    const aiRouteSource = readFileSync(join(REPO, 'packages/server/src/routes/aiSuggestions.ts'), 'utf8');
    expect(aiRouteSource).not.toContain('/api/v1/ai/suggestions:generate');
  });

  it('解释归因与 AI 证据链共用 calculateRequirementExplanation 单一来源（无第二套公式文案）', () => {
    const attribution = stripComments(readFileSync(join(REPO, 'packages/core/src/domain/ai/attribution.ts'), 'utf8'));
    const suggestions = stripComments(readFileSync(join(REPO, 'packages/core/src/domain/ai/suggestions.ts'), 'utf8'));
    const mcpRoute = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/mcp.ts'), 'utf8'));
    // item 46：explain_attribution 执行体从 mcp.ts 抽到 mcpToolExecutor.ts（MCP 入口与 Agent 共用同一实现），
    // 单一来源断言随实现落点迁移，判定不弱化。
    const mcpExecutor = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/mcpToolExecutor.ts'), 'utf8'));
    expect(attribution).toContain('export function calculateRequirementExplanation');
    expect(attribution).toContain('净需求 = max(0, 毛需求 − 即时库存 − 预计入库 + 已分配)');
    expect(suggestions).toContain('calculateRequirementExplanation');
    expect(mcpRoute).toContain('executeMcpTool');
    expect(mcpExecutor).toContain('calculateRequirementExplanation');
    // 另外两处不得再出现公式字面量（防「又写一套」）
    for (const code of [suggestions, mcpRoute, mcpExecutor]) {
      expect(code).not.toContain('净需求 = max(0, 毛需求 − 即时库存 − 预计入库 + 已分配)');
      expect(code).not.toContain("formula: '毛需求 = 独立需求（冲销后剩余） + 上游展开贡献'");
    }
  });

  it('新增业务源码无 edition === personal/enterprise 分档分支；功能位与权限判定均在 handler 内显式存在', () => {
    const files = [
      'packages/core/src/domain/ai/suggestions.ts',
      'packages/core/src/domain/ai/attribution.ts',
      'packages/core/src/domain/mcp/tools.ts',
      'packages/core/src/application/usecases/aiSuggestions.ts',
      'packages/server/src/routes/featureGate.ts',
      'packages/server/src/routes/aiSuggestions.ts',
      'packages/server/src/routes/mcp.ts',
    ];
    for (const file of files) {
      const code = stripComments(readFileSync(join(REPO, file), 'utf8'));
      expect(code, `${file} 不应出现 edition 分档分支`).not.toMatch(/edition\s*===\s*['"](?:personal|enterprise)['"]/);
      expect(code, `${file} 不应出现 edition 三元分档`).not.toMatch(/edition\s*\?\s*['"](?:personal|enterprise)['"]/);
    }
    const aiRoute = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/aiSuggestions.ts'), 'utf8'));
    expect(aiRoute).toContain("requireFeatureForHandler(deps, 'ai-suggestion')");
    expect(aiRoute).toContain('requireFeatureForHandler(deps, ENTER_CONFIRM_FEATURE)');
    expect(aiRoute).toContain('save-parameters');
    expect(aiRoute).toContain('trigger-run');
    const mcpRoute = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/mcp.ts'), 'utf8'));
    expect(mcpRoute).toContain("requireFeatureForHandler(deps, 'mcp')");
    expect(mcpRoute).toContain('userCan(user, tool.permission)');
    expect(mcpRoute).toContain('manage-orgs');
    expect(mcpRoute).toContain("result: 'no-permission'");
    expect(mcpRoute).toContain("result: 'param-error'");
    expect(mcpRoute).toContain("result: 'success'");
    expect(mcpRoute).toContain('classifyMcpFailure(error)');
    expect(stripComments(readFileSync(join(REPO, 'packages/core/src/domain/mcp/tools.ts'), 'utf8'))).toContain("'exec-failed'");
  });
});

/* ═════════════ doc 61 · 必须修① —— MCP 未预期错误的文本外泄（响应体 + 可回读日志字段） ═════════════ */

describe('doc 61 · MCP 错误文本脱敏两条通道', { timeout: 20_000 }, () => {
  it('真库驱动错误（含表名）既不进响应体，也不进可回读的调用日志字段', async () => {
    const inst = await startInstance('redaction', STANDARD_VERIFY, true);
    try {
      const runId = String(inst.connection.get<{ run_id: string }>('SELECT run_id FROM run_task LIMIT 1')!.run_id);
      // 真触发而不是手搓字符串：删掉工具要读的表 ⇒ 驱动抛 `no such table: plan_order`
      inst.connection.run('DROP TABLE plan_order');

      const res = await call(inst, 'POST', '/api/v1/mcp/tools/query_plans:invoke', 'solo', {
        caller: 'agent-redaction',
        params: { runId },
      });
      expect(res.status, res.text.slice(0, 240)).toBe(500);
      expect(res.json.error.code).toBe('MCP_EXEC_FAILED');
      // 正面证据：不是「错误没发生」，而是原文被换成了固定文本（响应里能看到那句）
      expect(String(res.json.error.message)).toContain('服务内部错误');
      for (const needle of ['plan_order', 'no such table', 'SQLITE', 'Sqlite', 'run_task']) {
        expect(JSON.stringify(res.json), `响应体仍含 ${needle}`).not.toContain(needle);
      }

      /**
       * 第二条通道才是本条的重点：`mcp_call_log.error_message` 会被
       * `GET /api/v1/mcp/logs` 原样读回 ⇒ **落库即等于外泄**，只修响应体是不够的。
       */
      const logs = await call(inst, 'GET', '/api/v1/mcp/logs?pageSize=20', 'solo');
      expect(logs.status).toBe(200);
      const rows = (logs.json.items ?? logs.json) as { toolName?: string; error_message?: string; errorMessage?: string }[];
      const hit = rows.filter((r) => (r.toolName ?? '') === 'query_plans');
      expect(hit.length).toBeGreaterThan(0);
      for (const row of hit) {
        const text = String(row.error_message ?? row.errorMessage ?? '');
        for (const needle of ['plan_order', 'no such table', 'SQLITE']) {
          expect(text, `日志字段仍含 ${needle}`).not.toContain(needle);
        }
      }
      // 反空转：闸门确实改写了文本（原文一定含表名，脱敏后不含 ⇒ 不是「错误根本没被记录」）
      const rawContainsTable = 'UNIQUE constraint failed: plan_order.plan_id';
      expect(redactUnexpectedErrorMessage(rawContainsTable)).not.toContain('plan_order');

      // 领域码错误（参数不合法等）文本仍原样透出，闸门没有顺手吞掉诚实说明
      const badParams = await call(inst, 'POST', '/api/v1/mcp/tools/query_plans:invoke', 'solo', {
        caller: 'agent-redaction',
        params: {},
      });
      expect(badParams.status).toBeLessThan(500);
    } finally {
      await inst.close();
    }
  });
});
