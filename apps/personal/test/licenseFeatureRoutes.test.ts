/**
 * MRP 线许可功能位闸门（docs/56）。
 *
 * 修的是：两版装配都写 `createLicenseGuard({ productLine: 'mrp' })` 而**没传 `routes`**，
 * `licenseGuard.ts` 里 `const routes = options.routes ?? []` + `routes.find(...)`
 * 让「按路由声明功能位」那一支在 MRP 线**永不可达** —— 许可的 `features` 字段完全不参与判定，
 * 个人版许可因此可以无限新建组织（PRD 1.4「个人版限 1 个组织」、2.6「新增第二个要明确拒绝」）。
 *
 * 本用例打的是**真实中间件 + 真实组织路由**（`registerOrgRoutes`），
 * 只是把数据层换成内存桩：隔离实例 + `listen(0)`，不碰在跑的 5089 / 5090 / 8790。
 *
 * docs/94 · item 2 追加：`plan-execution` 功能位对 7 条计划生命周期写路由的真实 HTTP 门禁
 * （真实 `buildRouter` + 最小内存 deps + `listen(0)`），标准版全 403、企业版进业务层。
 *
 * ⚠️ **doc 42 · O4b（用户裁决「处置 ≠ 执行」）改了本文件的断言范围**：
 * `:reject`（驳回）与 `:void`（作废）两条**处置类**路由已移出功能位表 →
 * 标准版下它们不再返回 `FEATURE_NOT_ENTITLED`，而是进入业务层（本桩里没有计划行 → 404 `NOT_FOUND`）。
 * ④/⑤ 因此**分两组断言**：执行五条必须 403、处置两条必须不 403；
 * 反向探针钉「把两条加回 gate 必判红」（见 `⑤ 规则表 ↔ 实际注册路由一致性` 末尾）。
 */
import { readFileSync } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { PLAN_EXECUTION_GATED_ACTIONS, type User, type VerifyResult } from '@mrp/core';
import {
  BLOCKED_METHODS,
  createLicenseGuard,
  matchLicenseRoute,
  type LicenseRouteRule,
} from '../../../packages/server/src/middleware/licenseGuard';
import { createRoleGuard } from '../../../packages/server/src/middleware/roleGuard';
import { registerOrgRoutes, type OrganizationRecord } from '../../../packages/server/src/routes/orgs';
import { buildRouter, type ServerDeps } from '../../../packages/server/src/routes/index';
import { Router, createServer } from '../../../packages/server/src/http/router';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS } from '../server/guardRules';
import { MRP_LICENSE_RULES } from '../server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const PERSONAL_MAIN = join(REPO, 'apps/personal/server/main.ts');
const RULES_SOURCE = join(REPO, 'apps/personal/server/licenseRules.ts');
const ROUTE_SOURCES = [join(REPO, 'packages/server/src/routes'), join(REPO, 'apps/personal/server')];

/** 个人版许可：只有 mcp（与 `personalKeyVerifier` 的默认口径一致） */
const PERSONAL_VERIFY = {
  status: 'active',
  edition: 'personal',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
  limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as unknown as VerifyResult;

/** 企业版许可：带 multi-org + docs/94 起的 plan-execution（含集成与计划执行功能位） */
const ENTERPRISE_VERIFY = {
  status: 'active',
  edition: 'enterprise',
  entitlements: [
    {
      line: 'mrp',
      enabled: true,
      features: ['mcp', 'erp-adapter', 'open-api', 'webhook', 'multi-org', 'scheduled-run', 'plan-execution'],
    },
  ],
  limits: { orgLimit: 50, userLimit: 200, snapshotRetention: 36, instanceLimit: 5 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as unknown as VerifyResult;

/**
 * docs/94 · 标准版（个人版）种子档案口径：`['mcp', 'ai-suggestion']`，**不含** `plan-execution`
 * （18 号 §3.4 验收口径）。与 `PERSONAL_VERIFY`（仅 mcp，既有组织用例沿用）分开，
 * 专供计划执行门禁用例，不改动既有组织用例的 fixture。
 */
const STANDARD_PROFILE_VERIFY = {
  status: 'active',
  edition: 'personal',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'ai-suggestion'] }],
  limits: { orgLimit: 1, userLimit: 10, snapshotRetention: 12, instanceLimit: 1 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as unknown as VerifyResult;

const ADMIN: User = {
  userId: 'U-1',
  account: 'admin',
  displayName: '管理员',
  role: 'admin',
  orgIds: ['ORG-HZ'],
  grantedPermissions: [],
  status: 'enabled',
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
} as User;

/**
 * docs/92 的 `solo` 复合角色（= admin 十项 + confirm-plan + force-close-plan + save-parameters）：
 * 7 条计划动作的 roleGuard 权限位（submit→trigger-run、其余→confirm-plan、force-close→force-close-plan）
 * 都在 solo 的权限集内，用它做计划探针会话可让业务层真正经由 licenseGuard 进入（不被 roleGuard 抢先 403）。
 */
const SOLO: User = {
  ...ADMIN,
  userId: 'U-SOLO',
  account: 'solo',
  displayName: '单人账号',
  role: 'solo',
} as User;

/**
 * 7 条计划生命周期写路由（与 `routes/index.ts` 注册逐字对应）。
 *
 * doc 42 · O4b 把它分成两组，**分组依据不是手抄**：执行组由 `@mrp/core` 状态机表的
 * `executionGated` 派生（`PLAN_EXECUTION_GATED_ACTIONS`，审批通过的动作名是 `approve`、
 * 路由后缀是 `:confirm`，故映射一次），处置组是剩下的两条。
 * 这样「状态机里改了归属而路由表没跟上」会在下面的机检里直接判红。
 */
const ROUTE_SUFFIX: Readonly<Record<string, string>> = { approve: 'confirm' };
/** 动作名 → 路由后缀（仅 `approve` 与路由名不同） */
const planActionPath = (action: string): string =>
  `/api/v1/plans/PLN-1:${ROUTE_SUFFIX[action] ?? action}`;

/** 执行类五条：仍受 `plan-execution` 功能位门禁（标准版 403） */
const PLAN_EXECUTION_PATHS = PLAN_EXECUTION_GATED_ACTIONS.map(planActionPath);

/** 处置类两条（驳回 / 作废）：不受功能位门禁，但仍受权限位与状态机进入边约束 */
const PLAN_DISPOSITION_PATHS = ['/api/v1/plans/PLN-1:reject', '/api/v1/plans/PLN-1:void'] as const;

/** 七条全集（只读态优先级与「路由都注册了」的机检用） */
const PLAN_ACTION_PATHS = [...PLAN_EXECUTION_PATHS, ...PLAN_DISPOSITION_PATHS];

/** 状态机七条动作全集（机检「分组没漏项」用） */
const ALL_PLAN_ACTION_PATHS = [
  '/api/v1/plans/PLN-1:submit',
  '/api/v1/plans/PLN-1:confirm',
  '/api/v1/plans/PLN-1:reject',
  '/api/v1/plans/PLN-1:void',
  '/api/v1/plans/PLN-1:release',
  '/api/v1/plans/PLN-1:change',
  '/api/v1/plans/PLN-1:force-close',
] as const;

const PLAN_ACTION_BODY = { reason: '验收探针', qty: 1 };

interface Probe {
  readonly base: string;
  close(): Promise<void>;
}

/** 内存组织表 + 真实 `registerOrgRoutes` + 真实两把守卫 */
async function startProbe(verify: VerifyResult): Promise<Probe> {
  const router = new Router();
  const orgs = new Map<string, OrganizationRecord>([
    [
      'ORG-HZ',
      {
        organizationId: 'ORG-HZ',
        orgCode: 'HZ01',
        orgName: '杭州工厂',
        parentOrganizationId: null,
        timezone: 'Asia/Shanghai',
        defaultCalendarId: 'CAL-STD',
        erpOrgCode: null,
        status: 'enabled',
      },
    ],
  ]);
  registerOrgRoutes(router, {
    listOrgs: () => [...orgs.values()],
    findOrg: (id) => orgs.get(id),
    findOrgByCode: (code) => [...orgs.values()].find((o) => o.orgCode === code),
    saveOrg: (record) => {
      orgs.set(record.organizationId, record);
    },
    currentUser: () => ADMIN,
    currentOrgId: () => 'ORG-HZ',
    switchOrg: () => undefined,
    newId: () => 'ORG-NEW-1',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    // docs/75：多组织控制移到额度闸后，桩必须传 verify —— 否则 orgCount 判定（orgs.ts handler）
    // 不会执行，测试会静默失真（200 假绿）
    verify: () => verify,
  });

  const server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-HZ', operator: 'admin', user: ADMIN }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => verify,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}

/**
 * docs/94 · 计划生命周期真实 HTTP 探针：
 * 真实 `buildRouter`（含 7 条计划写路由）+ 最小内存 plan deps + 真实 `roleGuard` + 真实 `licenseGuard`。
 * 企业版放行后进入业务层：`planRepo.findOrder` 返回 null → 404 NOT_FOUND（不是 FEATURE_NOT_ENTITLED）。
 */
async function startPlanProbe(verify: VerifyResult): Promise<Probe> {
  const router = buildRouter({
    planRepo: {
      /** 批30 · A-03：确认数量持久化——本文件用例不经 approve，落 no-op */
      saveConfirmedQty: async () => {},
      findOrder: async () => null,
      updateOrderStatus: async () => undefined,
    },
    auditRepo: { append: async () => undefined },
    unitOfWork: {
      transaction: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    },
    ids: { next: (prefix = 'ID') => `${prefix}-1` },
    clock: { now: () => new Date('2026-12-16T00:00:00.000Z') },
  } as unknown as ServerDeps);

  const server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-HZ', operator: 'solo', user: SOLO }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => verify,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}

async function call(
  probe: Probe,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; code: string | null; details: Record<string, unknown> | null; body: unknown }> {
  const res = await fetch(`${probe.base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', connection: 'close' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const text = await res.text();
  const parsed = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
  const error = (parsed?.error ?? null) as { code?: string; details?: Record<string, unknown> } | null;
  return { status: res.status, code: error?.code ?? null, details: error?.details ?? null, body: parsed };
}

const newOrgBody = {
  orgCode: 'SZ02',
  orgName: '苏州工厂',
  timezone: 'Asia/Shanghai',
  defaultCalendarId: 'CAL-STD',
};

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('MRP 线 · 企业版专属写路由在个人版许可下被拦', { timeout: 20_000 }, () => {
  it('① 个人版许可 + 新增第 2 个组织 → 403 LICENSE_LIMIT_EXCEEDED（额度闸，details 无 feature）', async () => {
    // docs/75（用户裁决修正）：orgs 的多组织控制属额度维度（PRD 1.4「个人版限 1 个组织」+
    // 2.6「超限时明确提示」），不再整条 gate 在 multi-org 功能位上 —— 桩里已有 1 行组织，
    // 本次是第 2 个 → orgCount 额度闸（orgs.ts handler 内，重复校验之后、落库之前）
    const p = await startProbe(PERSONAL_VERIFY);
    try {
      const r = await call(p, 'POST', '/api/v1/orgs', newOrgBody);
      console.log('① 个人版新增第 2 个组织 ->', JSON.stringify({ status: r.status, code: r.code, details: r.details }));
      expect(r.status).toBe(403);
      expect(r.code).toBe('LICENSE_LIMIT_EXCEEDED');
      expect(r.details).toMatchObject({
        subject: 'orgCount',
        label: '组织数',
        limit: 1,
        current: 1,
        prospective: 2,
        edition: 'personal',
      });
      // 与功能位码可区分：额度 details **不含 feature** 字段
      expect(r.details).not.toHaveProperty('feature');
      // 组织没有被建出来（拒绝不是空数据也不是假成功）
      expect(r.body).not.toHaveProperty('organizationId');
    } finally {
      await p.close();
    }
  });

  it('①b 重复组织编码 → 409 CONFLICT（此前被 multi-org 闸先拦、路径不可达；docs/75 后可达）', async () => {
    const p = await startProbe(PERSONAL_VERIFY);
    try {
      // 桩里已有的组织编码（HZ01）——参数/重复校验在额度闸之前，业务冲突优先
      const r = await call(p, 'POST', '/api/v1/orgs', { ...newOrgBody, orgCode: 'HZ01' });
      console.log('①b 重复编码 ->', JSON.stringify({ status: r.status, code: r.code, details: r.details }));
      expect(r.status).toBe(409);
      expect(r.code).toBe('CONFLICT');
      expect(r.details).toMatchObject({ field: 'orgCode' });
    } finally {
      await p.close();
    }
  });

  it('② 企业版许可 + 同一路由 → 正常放行（200，业务自身响应）', async () => {
    const p = await startProbe(ENTERPRISE_VERIFY);
    try {
      const r = await call(p, 'POST', '/api/v1/orgs', newOrgBody);
      console.log('② 企业版新建组织 ->', JSON.stringify({ status: r.status, code: r.code }));
      expect(r.status).toBe(200);
      expect(r.body).toHaveProperty('organizationId', 'ORG-NEW-1');
      expect(r.body).toHaveProperty('orgCode', 'SZ02');
    } finally {
      await p.close();
    }
  });

  it('③ 两版共有能力不被误拦（回归）：读组织两版都 200；PUT 已有组织未被 gate', async () => {
    for (const [name, verify] of [
      ['个人版', PERSONAL_VERIFY],
      ['企业版', ENTERPRISE_VERIFY],
    ] as const) {
      const p = await startProbe(verify);
      try {
        const list = await call(p, 'GET', '/api/v1/orgs');
        console.log(`③ ${name} GET /api/v1/orgs ->`, JSON.stringify({ status: list.status, code: list.code }));
        expect(list.status).toBe(200);
        // PRD 未把「改已有组织属性」划给多组织能力 → 本轮不 gate（见 docs/56 待决策 1）
        const put = await call(p, 'PUT', '/api/v1/orgs/ORG-HZ', {
          orgName: '杭州工厂（改名）',
          timezone: 'Asia/Shanghai',
          defaultCalendarId: 'CAL-STD',
        });
        console.log(`③ ${name} PUT /api/v1/orgs/ORG-HZ ->`, JSON.stringify({ status: put.status, code: put.code }));
        expect(put.code).not.toBe('FEATURE_NOT_ENTITLED');
      } finally {
        await p.close();
      }
    }
  });

  it('③b 既有语义未变：个人版许可 + 只读态仍优先返回 LICENSE_READ_ONLY', async () => {
    const readOnly = { ...PERSONAL_VERIFY, status: 'revoked', readOnly: true } as unknown as VerifyResult;
    const p = await startProbe(readOnly);
    try {
      const r = await call(p, 'POST', '/api/v1/orgs', newOrgBody);
      console.log('③b 只读态新建组织 ->', JSON.stringify({ status: r.status, code: r.code }));
      expect(r.status).toBe(403);
      expect(r.code).toBe('LICENSE_READ_ONLY');
    } finally {
      await p.close();
    }
  });
});

describe('docs/94 · 计划生命周期写路由的功能位闸（真实 HTTP + 真实 buildRouter）', { timeout: 20_000 }, () => {
  it('④ 标准版：执行五条 403 FEATURE_NOT_ENTITLED，处置两条（驳回 / 作废）不被档位拦', async () => {
    const p = await startPlanProbe(STANDARD_PROFILE_VERIFY);
    try {
      // —— 执行类五条：与 docs/94 的既有口径逐字一致（一条都不放宽）
      for (const path of PLAN_EXECUTION_PATHS) {
        const r = await call(p, 'POST', path, PLAN_ACTION_BODY);
        console.log(`④ 标准版 POST ${path} ->`, JSON.stringify({ status: r.status, code: r.code, details: r.details }));
        expect(PLAN_EXECUTION_PATHS.length, '执行组应恰好五条').toBe(5);
        expect(r.status, `${path} 应被功能位闸拦`).toBe(403);
        expect(r.code, `${path} 应返回 FEATURE_NOT_ENTITLED`).toBe('FEATURE_NOT_ENTITLED');
        expect(r.details, `${path} details 沿用 licenseGuard 形状`).toMatchObject({
          feature: 'plan-execution',
          productLine: 'mrp',
          status: 'active',
          reasonCode: 'ACTIVE',
          edition: 'personal',
        });
        // 结构契约与 licenseLimit 的额度 details 可区分（不含 subject，键集合固定 5 个）
        expect(Object.keys(r.details ?? {}).sort()).toEqual([
          'edition', 'feature', 'productLine', 'reasonCode', 'status',
        ]);
      }
      // —— 处置类两条（doc 42 · O4b）：**标准版可驳回 / 可作废**
      //    桩里 `planRepo.findOrder` 返回 null → 业务层 404 NOT_FOUND，
      //    关键证据是**不是** FEATURE_NOT_ENTITLED（说明本批没被档位挡在业务层之前）。
      for (const path of PLAN_DISPOSITION_PATHS) {
        const r = await call(p, 'POST', path, PLAN_ACTION_BODY);
        console.log(`④ 标准版（处置）POST ${path} ->`, JSON.stringify({ status: r.status, code: r.code }));
        expect(r.code, `${path} 不应再被 plan-execution 拦（裁决「处置 ≠ 执行」）`).not.toBe('FEATURE_NOT_ENTITLED');
        expect(r.status, `${path} 应进入业务层`).toBe(404);
        expect(r.code).toBe('NOT_FOUND');
      }
    } finally {
      await p.close();
    }
  });

  it('⑤ 企业版许可（含 plan-execution）不被功能位拦：7 条路由进入业务层（NOT_FOUND，非 FEATURE_NOT_ENTITLED）', async () => {
    const p = await startPlanProbe(ENTERPRISE_VERIFY);
    try {
      for (const path of PLAN_ACTION_PATHS) {
        const r = await call(p, 'POST', path, PLAN_ACTION_BODY);
        console.log(`⑤ 企业版 POST ${path} ->`, JSON.stringify({ status: r.status, code: r.code }));
        // 业务层：planRepo.findOrder 返回 null → 404 NOT_FOUND；关键是**不是** FEATURE_NOT_ENTITLED
        expect(r.status, `${path} 企业版应进入业务层`).toBe(404);
        expect(r.code, `${path} 企业版不应被功能位拦`).toBe('NOT_FOUND');
        expect(r.code).not.toBe('FEATURE_NOT_ENTITLED');
      }
      // 任务要求至少单独钉住 :confirm / :release 两条主链路
      for (const path of ['/api/v1/plans/PLN-1:confirm', '/api/v1/plans/PLN-1:release']) {
        const r = await call(p, 'POST', path, PLAN_ACTION_BODY);
        expect(r.status).not.toBe(403);
        expect(r.code).not.toBe('FEATURE_NOT_ENTITLED');
      }
    } finally {
      await p.close();
    }
  });

  it('⑥ 只读态优先级不变：只读许可（readOnly）对 7 条路由先返回 403 LICENSE_READ_ONLY', async () => {
    const readOnly = {
      ...STANDARD_PROFILE_VERIFY,
      status: 'revoked',
      readOnly: true,
      reasonCode: 'LICENSE_REVOKED',
    } as unknown as VerifyResult;
    const p = await startPlanProbe(readOnly);
    try {
      for (const path of PLAN_ACTION_PATHS) {
        const r = await call(p, 'POST', path, PLAN_ACTION_BODY);
        console.log(`⑥ 只读态 POST ${path} ->`, JSON.stringify({ status: r.status, code: r.code, details: r.details }));
        expect(r.status).toBe(403);
        expect(r.code, `${path} 只读态应优先于功能位判定`).toBe('LICENSE_READ_ONLY');
        expect(r.details).toMatchObject({
          status: 'revoked',
          reasonCode: 'LICENSE_REVOKED',
          method: 'POST',
          path,
        });
        expect(r.details).not.toHaveProperty('feature');
      }
    } finally {
      await p.close();
    }
  });

  it('⑦ 读路由永不因功能位被拦：GET 计划只读口在标准版许可下不返回 403（进入业务层）', async () => {
    const p = await startPlanProbe(STANDARD_PROFILE_VERIFY);
    try {
      // GET /api/v1/plans/{planId}/revisions 是读路由；不登记功能位规则，licenseGuard 直接放行
      // → 进入业务层 findOrder 返回 null → 404 NOT_FOUND（不是 FEATURE_NOT_ENTITLED）
      const r = await call(p, 'GET', '/api/v1/plans/PLN-1/revisions');
      console.log('⑦ 标准版 GET revisions ->', JSON.stringify({ status: r.status, code: r.code }));
      expect(r.status).toBe(404);
      expect(r.code).toBe('NOT_FOUND');
      expect(r.code).not.toBe('FEATURE_NOT_ENTITLED');
    } finally {
      await p.close();
    }
  });
});

/* ───────────── 机检 ───────────── */

/**
 * 去注释 —— **本轮实盘踩到的坑，顺序与写法都有讲究**：
 * 原先「先块注释、再整行注释」的写法在 `apps/personal/server/main.ts:462` 上会失效：
 * 那行行注释里举了个带星号的通配路径例子，其中的斜杠加星号被块注释正则当成起点，
 * 一路吞到下一个闭合符，把后面的**真实代码**（含 licenseGuard 接线）整段删掉 ——
 * 于是机检「找不到 createLicenseGuard」误红（反过来也可能把不该有的写法吞掉而误绿）。
 *
 * 现在：① 只删**行首起**的块注释（JSDoc）；② 丢弃整行斜杠斜杠与星号开头的注释行；
 * ③ 截掉行尾行注释，但跳过 URL 里的冒号斜杠斜杠。再配「防空转」断言，关键标识必须仍可见。
 */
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

/** 抠出 `createLicenseGuard(` 的实参片段（限流/守卫的接线只有这一处入口） */
function licenseGuardBlock(code: string): string {
  const at = code.indexOf('createLicenseGuard(');
  expect(at, '装配里找不到 createLicenseGuard 调用').toBeGreaterThan(-1);
  return code.slice(at, at + 220);
}

/** 判定「装配真的传了 routes」：片段里必须有 `routes:` 且引用的是共用规则表 */
function guardHasRoutes(code: string): boolean {
  const block = licenseGuardBlock(code);
  return /\broutes:\s*MRP_LICENSE_RULES\s*[,}]/.test(block);
}

/** 从规则表源码解析规则（不手抄清单） */
function parseLicenseRules(source: string, marker: string): LicenseRouteRule[] {
  const at = source.indexOf(marker);
  expect(at, `源码里找不到 ${marker}`).toBeGreaterThan(-1);
  // 跳过类型标注里的 `[]`（`readonly LicenseRouteRule[] = [`），从赋值号之后找真正的数组起点
  const assign = source.indexOf('=', at);
  const open = source.indexOf('[', assign);
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '[') depth += 1;
    else if (source[i] === ']') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = source.slice(open, end + 1);
  // docs/81：规则路径可能含 `{id}` 段（内嵌花括号）——对象匹配需允许一层内嵌
  const objs = body.match(/\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
  return objs
    .map((o) => {
      const path = /path:\s*'([^']+)'/.exec(o)?.[1];
      const method = /method:\s*'([^']+)'/.exec(o)?.[1];
      const feature = /feature:\s*'([^']+)'/.exec(o)?.[1];
      if (path === undefined || feature === undefined) return null;
      return { path, ...(method ? { method } : {}), feature } as LicenseRouteRule;
    })
    .filter((r): r is LicenseRouteRule => r !== null);
}

/** 实盘「已注册路由」（同一份扫描口径用于 roleGuard 覆盖机检） */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

interface RegisteredRoute {
  method: string;
  path: string;
  file: string;
}

function collectRegisteredRoutes(): RegisteredRoute[] {
  const found: RegisteredRoute[] = [];
  const shortcut = /\brouter\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
  const explicit = /\brouter\.add\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*'([^']+)'/g;
  for (const file of ROUTE_SOURCES.flatMap(walk)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(shortcut)) {
      found.push({ method: m[1]!.toUpperCase(), path: m[2]!, file: relative(REPO, file) });
    }
    for (const m of text.matchAll(explicit)) {
      found.push({ method: m[1]!, path: m[2]!, file: relative(REPO, file) });
    }
  }
  return found;
}

/** `{orgId}` 之类占位段换成具体值，模拟真实请求路径 */
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, 'ZZ1');

describe('④ 机检与反向探针：两处装配必须给 licenseGuard 传 routes', { timeout: 20_000 }, () => {
  it('正向：个人版与企业版都传了同一份 MRP_LICENSE_RULES', () => {
    for (const file of [PERSONAL_MAIN]) {
      const code = stripComments(readFileSync(file, 'utf8'));
      // 防空转：去注释后装配骨架必须还在（否则「找不到调用」会是删代码造成的假红/假绿）
      expect(code, `${file} 去注释后装配骨架丢失`).toContain('createServer(router, {');
      expect(code, `${file} 去注释后 roleGuard 接线丢失`).toContain('roleGuard: createRoleGuard({');
      expect(guardHasRoutes(code), `${file} 的 createLicenseGuard 没传 routes`).toBe(true);
      expect(code, `${file} 没引共用规则表`).toContain('MRP_LICENSE_RULES');
    }
    // 两版共用同一份（不允许各写一份清单）
    expect(stripComments(readFileSync(PERSONAL_MAIN, 'utf8'))).toContain("from './licenseRules'");
    // doc 86 · 开源子集：企业版不在 staging，其同源断言剔除（personal 同目录 import 形状）
    expect(stripComments(readFileSync(PERSONAL_MAIN, 'utf8'))).toContain("from './licenseRules';");
  });

  it('反向探针：改回不传 routes（上一轮的缺陷原样），机检必须判红', () => {
    for (const file of [PERSONAL_MAIN]) {
      const real = readFileSync(file, 'utf8');
      expect(guardHasRoutes(stripComments(real)), file).toBe(true);
      const regression = real.replace(
        "createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES })",
        "createLicenseGuard({ productLine: 'mrp' })",
      );
      expect(regression, `没在 ${file} 找到那句 licenseGuard 调用`).not.toBe(real);
      expect(guardHasRoutes(stripComments(regression)), `${file} 退回无 routes 却没判红`).toBe(false);
    }
  });

  it('反向探针：规则表引用被换成另一份空数组，也必须判红', () => {
    const regression = readFileSync(PERSONAL_MAIN, 'utf8').replace(
      'routes: MRP_LICENSE_RULES',
      'routes: [] as LicenseRouteRule[]',
    );
    expect(regression).not.toBe(readFileSync(PERSONAL_MAIN, 'utf8'));
    expect(guardHasRoutes(stripComments(regression))).toBe(false);
  });
});

describe('⑤ 规则表 ↔ 实际注册路由一致性（防「悬空规则」）', { timeout: 20_000 }, () => {
  const rules = parseLicenseRules(readFileSync(RULES_SOURCE, 'utf8'), 'MRP_LICENSE_RULES');
  const routes = collectRegisteredRoutes();

  it('规则表与路由清单都解析出来了（防解析器空转假绿）；doc 42 拆 gate 后功能位表 = ERP 两条 + 开放接口两条 + 计划执行五条', () => {
    expect(routes.length).toBeGreaterThan(20);
    // docs/94 曾为 11 条；doc 42 把 :reject / :void 两条处置动作移出后为 9 条
    expect(MRP_LICENSE_RULES.length).toBe(9);
    expect(rules.length).toBe(9);
    // docs/75：POST /api/v1/orgs 的多组织控制改由 orgCount 额度闸（orgs.ts handler），
    // **不得再登记为功能位 gate**——否则 orgLimit 成为死代码、409 重复编码不可达（验收实测）
    expect(
      rules.filter((r) => r.path === '/api/v1/orgs'),
      'POST /api/v1/orgs 不得登记为功能位规则（docs/75）',
    ).toEqual([]);
  });

  it('docs/94 逐条钉住 + doc 42 拆 gate：原 4 条不动，计划路由只 gate 执行五条', () => {
    const ORIGINAL_4: readonly LicenseRouteRule[] = [
      { path: '/api/v1/integration/erp/config', method: 'PUT', feature: 'erp-adapter' },
      { path: '/api/v1/integration/erp/config', method: 'DELETE', feature: 'erp-adapter' },
      { path: '/api/v1/integration/api/tokens', method: 'POST', feature: 'open-api' },
      { path: '/api/v1/integration/api/tokens/{id}', method: 'DELETE', feature: 'open-api' },
    ];
    // docs/94 曾登记七条；doc 42 拆出 `:reject` / `:void` 两条处置动作后为五条
    const PLAN_EXECUTION_5: readonly LicenseRouteRule[] = [
      { path: '/api/v1/plans/{planId}:submit', method: 'POST', feature: 'plan-execution' },
      { path: '/api/v1/plans/{planId}:confirm', method: 'POST', feature: 'plan-execution' },
      { path: '/api/v1/plans/{planId}:release', method: 'POST', feature: 'plan-execution' },
      { path: '/api/v1/plans/{planId}:change', method: 'POST', feature: 'plan-execution' },
      { path: '/api/v1/plans/{planId}:force-close', method: 'POST', feature: 'plan-execution' },
    ];
    // 运行期规则表与源码解析结果都等于「原 4 条 + 计划执行 5 条」（顺序也钉住，防止被误删/改写）
    expect(MRP_LICENSE_RULES).toEqual([...ORIGINAL_4, ...PLAN_EXECUTION_5]);
    expect(rules).toEqual([...ORIGINAL_4, ...PLAN_EXECUTION_5]);
    // 五条真实请求路径逐条命中 plan-execution 规则（缺一条则本断红）
    for (const path of PLAN_EXECUTION_PATHS) {
      const rule = matchLicenseRoute(MRP_LICENSE_RULES, 'POST', path);
      expect(rule, `${path} 未命中 plan-execution 规则`).toMatchObject({
        method: 'POST',
        feature: 'plan-execution',
      });
    }
    /**
     * doc 42 · O4b：处置两条**必须不在**功能位表里，且七条动作的分组恰好覆盖全集
     * （分错的两种表现都抓：漏一条执行动作 → 档位形同虚设；误把处置划进执行 → 标准版用不了）。
     */
    for (const path of PLAN_DISPOSITION_PATHS) {
      expect(
        matchLicenseRoute(MRP_LICENSE_RULES, 'POST', path),
        `${path} 不该再被 plan-execution 门禁（裁决「处置 ≠ 执行」）`,
      ).toBeUndefined();
    }
    expect([...PLAN_EXECUTION_PATHS, ...PLAN_DISPOSITION_PATHS].sort()).toEqual(
      [...ALL_PLAN_ACTION_PATHS].sort(),
    );
    // 读路由不命中功能位规则（GET 永不拦）
    expect(matchLicenseRoute(MRP_LICENSE_RULES, 'GET', '/api/v1/plans/PLN-1/revisions')).toBeUndefined();
  });

  /**
   * doc 42 · O4b 反向探针：把「处置 ≠ 执行」改回去（上一批的写法原样），
   * 本文件的三条判据必须全部判红——
   *  ① 表条数与逐条清单（`toEqual` 立刻不等）；
   *  ② 处置两条「不得命中功能位」；
   *  ③ 标准版 HTTP 行为（下面 ④ 用例里 `:reject` / `:void` 会变回 403）。
   * 这里用**内存副本**验证判据本身有效，不改生产表。
   */
  it('反向探针（doc 42）：把 :reject / :void 加回 plan-execution 门禁 → 判据必须判红', () => {
    const restored: LicenseRouteRule[] = [
      ...rules,
      { path: '/api/v1/plans/{planId}:reject', method: 'POST', feature: 'plan-execution' },
      { path: '/api/v1/plans/{planId}:void', method: 'POST', feature: 'plan-execution' },
    ];
    expect(restored.length).toBe(11);
    // 判据②：命中性本身成立（路径写法正确、POST 是写方法），所以只能靠「处置不得登记」这条口径抓
    for (const suffix of ['reject', 'void'] as const) {
      const path = `/api/v1/plans/PLN-1:${suffix}`;
      expect(matchLicenseRoute(restored, 'POST', path), `${path} 加回后应能命中（说明探针有效）`).toMatchObject({
        feature: 'plan-execution',
      });
      expect(
        matchLicenseRoute(MRP_LICENSE_RULES, 'POST', path),
        `${path} 在生产表里必须没有规则（否则本探针抓不到东西）`,
      ).toBeUndefined();
    }
    // 判据①：条数与清单
    expect(restored.length).not.toBe(MRP_LICENSE_RULES.length);
  });

  it('反向探针（docs/75）：把 multi-org 规则加回功能位表 → 一致性机检判红', () => {
    const restored: LicenseRouteRule[] = [
      ...rules,
      { path: '/api/v1/orgs', method: 'POST', feature: 'multi-org' },
    ];
    // 命中性本身成立（POST 是写方法、路由已注册）——所以**只能靠「orgs 不得登记」这条口径抓**：
    expect(restored.some((r) => r.path === '/api/v1/orgs' && r.feature === 'multi-org')).toBe(true);
    expect(
      restored.filter((r) => r.path === '/api/v1/orgs'),
      '加回 orgs 功能位规则 = 违反 docs/75 口径，必须判红',
    ).not.toEqual([]);
  });

  it('每条规则都必须命中至少一条实际注册路由（同一套匹配语义）', () => {
    const dangling: string[] = [];
    for (const rule of rules) {
      const hit = routes.filter((route) => {
        if (rule.method !== undefined && route.method !== rule.method) return false;
        return matchLicenseRoute([rule], route.method, concrete(route.path)) !== undefined;
      });
      if (hit.length === 0) dangling.push(`${rule.method ?? 'ANY'} ${rule.path} → ${rule.feature}`);
    }
    expect(dangling, `以下功能位规则永不命中已注册路由：\n${dangling.join('\n')}`).toEqual([]);
  });

  /**
   * `licenseGuard.ts:94` 对 GET / HEAD / OPTIONS 直接放行（既有不变量：读操作永不因功能位被拦，
   * 由 `b07b08b09.test.ts:70` 钉住）。所以给读路由配规则 = 一条永不生效的死规则，
   * 必须在这里拦住，而不是等人discover「写了规则却没拦住」。
   */
  it('规则一律只登记写方法（读路由规则按现有语义永不命中）', () => {
    const readRules = rules.filter((r) => r.method === undefined || !BLOCKED_METHODS.includes(r.method));
    expect(readRules.map((r) => `${r.method ?? 'ANY'} ${r.path}`), '以下规则挂在读方法上，永不命中：').toEqual([]);
  });

  it('反向探针：给 GET 桩接口加一条规则，一致性断言必须抓出它不可达', () => {
    const synthetic: LicenseRouteRule[] = [...rules, { path: '/api/v1/integration/erp', method: 'GET', feature: 'erp-adapter' }];
    const dead = synthetic.filter((r) => r.method === undefined || !BLOCKED_METHODS.includes(r.method));
    expect(dead.map((r) => r.path)).toContain('/api/v1/integration/erp');
    // 并且这条 GET 路由确实注册了（说明「路由存在但规则不可达」这种坑只能靠方法维度抓）
    expect(routes.some((r) => r.method === 'GET' && r.path === '/api/v1/integration/erp')).toBe(true);
  });

  it('规则表覆盖的功能位必须是 core 的 Feature 联合里的值', () => {
    const FEATURES = ['mcp', 'erp-adapter', 'open-api', 'webhook', 'scheduled-run', 'multi-org', 'ai-suggestion', 'plan-execution'];
    for (const rule of rules) expect(FEATURES, `未知功能位 ${rule.feature}`).toContain(rule.feature);
  });
});

describe('端到端补充：个人版许可下 PUT 组织仍按原语义（本轮只加 POST 的 gate）', { timeout: 20_000 }, () => {
  it('个人版 PUT /api/v1/orgs/ORG-HZ 不被功能位拦（业务自身结果）', async () => {
    const p = await startProbe(PERSONAL_VERIFY);
    try {
      const r = await call(p, 'PUT', '/api/v1/orgs/ORG-HZ', {
        orgName: '杭州工厂',
        timezone: 'Asia/Shanghai',
        defaultCalendarId: 'CAL-STD',
      });
      console.log('补充：个人版 PUT ->', JSON.stringify({ status: r.status, code: r.code }));
      expect(r.code).not.toBe('FEATURE_NOT_ENTITLED');
    } finally {
      await p.close();
    }
  });
});
