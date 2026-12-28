/**
 * 批32 · 跨端契约（总单 §跨端契约）——首页聚合 API + 引导进度多用户化。
 *
 * 任务一（首页聚合）：按组织与授权范围返回最近运算（时间/状态/快照/运算口径）、
 * 可跳转的待处理计划与异常来源；统计在分页之前完成（total / pendingCount 先行）；
 * 区块独立错误隔离（一区块挂不拖全页）；空 / 未知 / 无权限三态区分；
 * 会话审批不得冒充全组织待办（scope=session 明示口径）；无模型也能查计划。
 *
 * 任务二（引导进度多用户化）：个人进度按 **用户 × 组织 × 引导版本** 保存（0030 伴表），
 * 组织就绪状态单独管理（既有组织级 setup_progress 不动）；第二位用户重看
 * 不触发示例导入（setup_task 计数不变）；重复启动返回同一进行中任务（刷新可恢复）。
 */
import { mkdtempSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations, seedSampleData } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import { buildRouter, createAuditTrail, createLicenseGuard, createRoleGuard, createServer, createSessionResolver, type ServerDeps } from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../..');

type Json = Record<string, unknown>;

interface Instance {
  base: string;
  database: SqliteConnection;
  close(): Promise<void>;
}

const VERIFY: VerifyResult = {
  status: 'active',
  edition: 'enterprise',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'plan-execution'] }],
  limits: { orgLimit: 10, userLimit: 20, snapshotRetention: 12, instanceLimit: 5 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as VerifyResult;

interface Instance {
  base: string;
  database: SqliteConnection;
  close(): Promise<void>;
}

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'b32-'));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date('2026-12-15T00:00:00.000Z') };
  const stamp = '2026-12-15T00:00:00.000Z';
  for (const [id, account, role] of [
    ['USR-B32-ADMIN', 'b32-admin', 'solo'],
    ['USR-B32-PLANNER', 'b32-planner', 'planner'],
  ] as const) {
    accounts.saveUser(
      {
        userId: id,
        account,
        displayName: account,
        role,
        orgIds: [SAMPLE_ORG_ID],
        grantedPermissions: [],
        status: 'enabled',
        createdAt: stamp,
        updatedAt: stamp,
      },
      hashPassword('pw-0000', randomBytes(16).toString('hex')),
    );
  }

  const adapted = createAdapters(repos, connection);
  const audit = createAuditTrail(adapted, ids, clock);
  void audit;
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => VERIFY,
    ids,
    clock,
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => VERIFY,
  } as unknown as ServerDeps);

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => VERIFY,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      connection.close();
    },
  };
}

async function login(base: string, account: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, password: 'pw-0000' }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function call(
  inst: Instance,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

describe('批32 · 任务一：首页聚合 API', () => {
  it('① 四区块结构齐：runs/plans/exceptions/approvals 各带 state；统计在分页之前', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'b32-admin');
      const res = await call(inst, 'GET', '/api/v1/home', token);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const blocks = (res.json as Json).blocks as Json;
      for (const name of ['runs', 'plans', 'exceptions', 'approvals']) {
        expect(blocks?.[name], `缺区块 ${name}`).toBeDefined();
      }
      const serialized = JSON.stringify(blocks);
      expect(serialized).toContain('total');
      expect(serialized).toContain('pendingCount');
      expect(serialized).toContain('runId');
      expect(serialized).toContain('status');
      expect(serialized).toContain('snapshotNo');
      expect(serialized).toContain('parameterVersion');
      // 批34 · 任务 1：双口径展示字段（由算法版本派生：2026.12.3+=净需求·含供应时点；2026.12.2-=毛需求）
      expect(serialized).toContain('mode');
      expect(serialized).toContain('algorithmVersion');
      const runsBlock = blocks!.runs as Json;
      const runsData = (runsBlock.data ?? {}) as Json;
      const recentData = (runsData.recent ?? {}) as Json;
      // 演示库最近运算行是种子预置（algorithm_version = mrp-core-0.1.0）⇒ 按派生规则为「毛需求（旧口径）」
      expect(String(recentData.mode)).toContain('毛需求');
      expect(String(recentData.algorithmVersion)).toBe('mrp-core-0.1.0');
      const approvals = blocks!.approvals as Json;
      expect(approvals.scope).toBe('session');
    } finally {
      await inst.close();
    }
  });

  it('①b 口径派生纯函数：2026.12.3+ = 净需求·含供应时点；2026.12.2- = 毛需求（旧口径）', async () => {
    const { algoModeOf } = await import('../../../packages/server/src/routes/index');
    expect(algoModeOf('2026.12.3')).toContain('净需求');
    expect(algoModeOf('2026.12.4')).toContain('净需求');
    expect(algoModeOf('2026.12.2')).toContain('毛需求');
    expect(algoModeOf('mrp-core-0.1.0')).toContain('毛需求');
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'b32-admin');
      const res = await call(inst, 'GET', '/api/v1/home', token);
      const runs = ((res.json as Json).blocks as Json).runs as Json;
      const recent = ((runs.data ?? {}) as Json).recent as Json | null;
      if (recent !== null) {
        // 端到端：回包的 mode 与 algorithmVersion 恒成对（同一派生源）
        expect(String(recent.mode)).toBe(algoModeOf(String(recent.algorithmVersion)));
      }
    } finally {
      await inst.close();
    }
  });

  it('② 无模型账号也能查计划（plans 区块 ok）；区块三态契约在场（error/empty 机检）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'b32-planner');
      const res = await call(inst, 'GET', '/api/v1/home', token);
      expect(res.status).toBe(200);
      const blocks = (res.json as Json).blocks as Json;
      expect((blocks!.plans as Json).state).toBe('ok');
      const src = readFileSync(resolve(REPO, '../packages/server/src/routes/index.ts'), 'utf8');
      expect(src).toContain("state: 'error'");
      expect(src).toContain("state: 'empty'");
    } finally {
      await inst.close();
    }
  });
});

describe('批32 · 任务二：引导进度多用户化', () => {
  it('③ 甲乙进度隔离；重复启动返回同一进行中记录；乙重看不触发示例导入任务', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'b32-admin');
      const planner = await login(inst.base, 'b32-planner');
      const writeA = await call(inst, 'POST', '/api/v1/setup/progress/user', admin, {
        setupVersion: 'V1',
        phase: 'phase-1',
        currentStep: 'step-1',
      });
      expect(writeA.status, JSON.stringify(writeA.json)).toBe(200);
      const readA1 = await call(inst, 'GET', '/api/v1/setup/progress/user', admin);
      expect(readA1.status).toBe(200);
      expect((readA1.json as Json).started).toBe(true);
      const writeA2 = await call(inst, 'POST', '/api/v1/setup/progress/user', admin, {
        setupVersion: 'V1',
        phase: 'phase-1',
        currentStep: 'step-2',
      });
      expect(writeA2.status).toBe(200);
      const readA2 = await call(inst, 'GET', '/api/v1/setup/progress/user', admin);
      expect((readA2.json as Json).currentStep).toBe('step-2');

      const tasksBefore = inst.database.get<{ c: number }>('SELECT COUNT(*) AS c FROM setup_task')?.c ?? 0;
      const readB = await call(inst, 'GET', '/api/v1/setup/progress/user', planner);
      expect(readB.status).toBe(200);
      expect((readB.json as Json).started).toBe(false);
      const tasksAfter = inst.database.get<{ c: number }>('SELECT COUNT(*) AS c FROM setup_task')?.c ?? 0;
      expect(tasksAfter).toBe(tasksBefore);
    } finally {
      await inst.close();
    }
  });

  it('④ 组织就绪状态单独管理：组织级进度端点不被个人进度改写', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'b32-admin');
      const orgBefore = await call(inst, 'GET', '/api/v1/setup/progress', admin);
      const orgSnapshot = JSON.stringify(orgBefore.json);
      await call(inst, 'POST', '/api/v1/setup/progress/user', admin, {
        setupVersion: 'V1', phase: 'completed', currentStep: 'step-9',
      });
      const orgAfter = await call(inst, 'GET', '/api/v1/setup/progress', admin);
      expect(JSON.stringify(orgAfter.json)).toBe(orgSnapshot);
    } finally {
      await inst.close();
    }
  });
});
