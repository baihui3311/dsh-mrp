/**
 * 许可数量上限接线（docs/59）。
 *
 * `withinLimits()` 此前全仓零调用 → PRD shared/mod_admin {{M}}.3「按许可校验版本、组织数与用户数上限」
 * 与 PRD 2.6「尝试新增第二个组织时给出明确提示并拒绝」都没人执行。
 * 本轮把它接到执行点：`POST /api/v1/orgs`（共享路由模块）与个人版 `POST /api/v1/users`。
 *
 * 组织用例打**真实路由 + 真实两把守卫**（数据层内存桩，`listen(0)`），不碰在跑的 5089 / 5090 / 8790。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { PLAN_DISPOSITION_ONLY_ACTIONS, PLAN_EXECUTION_GATED_ACTIONS, type User, type VerifyResult } from '@mrp/core';
import { createLicenseGuard, matchLicenseRoute } from '../src/middleware/licenseGuard';
import { LICENSE_LIMIT_CODE, assertLicenseLimit } from '../src/middleware/licenseLimits';
import { createRoleGuard } from '../src/middleware/roleGuard';
import { registerOrgRoutes, type OrganizationRecord } from '../src/routes/orgs';
import { Router, createServer } from '../src/http/router';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS } from '../../../apps/personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../../apps/personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const ORG_ROUTE_SRC = resolve(REPO, 'packages/server/src/routes/orgs.ts');
const PERSONAL_MAIN = resolve(REPO, 'apps/personal/server/main.ts');
const LIMITS_SRC = resolve(REPO, 'packages/server/src/middleware/licenseLimits.ts');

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

function verifyWith(overrides: Partial<VerifyResult> = {}): VerifyResult {
  return {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效',
    ...overrides,
  } as VerifyResult;
}

interface Probe {
  readonly base: string;
  orgs: Map<string, OrganizationRecord>;
  close(): Promise<void>;
}

/**
 * @param verify 当前许可态（null = 装配不接 verify，用于回归「未接线时行为不变」）
 * @param withFeatureGate 是否同时挂 `MRP_LICENSE_RULES` 的功能位闸门
 */
async function startProbe(
  verify: VerifyResult | null,
  options: { withFeatureGate?: boolean; seedOrgs?: number } = {},
): Promise<Probe> {
  const router = new Router();
  const orgs = new Map<string, OrganizationRecord>();
  const seed = (n: number) => {
    for (let i = 0; i < n; i += 1) {
      const record: OrganizationRecord = {
        organizationId: `ORG-${String(i)}`,
        orgCode: `HZ${String(i)}`,
        orgName: `组织 ${String(i)}`,
        parentOrganizationId: null,
        timezone: 'Asia/Shanghai',
        defaultCalendarId: 'CAL-STD',
        erpOrgCode: null,
        status: 'enabled',
      };
      orgs.set(record.organizationId, record);
    }
  };
  seed(options.seedOrgs ?? 1);

  registerOrgRoutes(router, {
    listOrgs: () => [...orgs.values()],
    findOrg: (id) => orgs.get(id),
    findOrgByCode: (code) => [...orgs.values()].find((o) => o.orgCode === code),
    saveOrg: (record) => {
      orgs.set(record.organizationId, record);
    },
    currentUser: () => ADMIN,
    currentOrgId: () => 'ORG-0',
    switchOrg: () => undefined,
    newId: () => `ORG-NEW-${String(orgs.size)}`,
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    ...(verify === null ? {} : { verify: () => verify }),
  });

  const server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-0', operator: 'admin', user: ADMIN }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    ...(options.withFeatureGate
      ? {
          licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
          resolveVerify: () => verify ?? verifyWith(),
        }
      : {}),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    orgs,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}

async function createOrg(probe: Probe, orgCode: string) {
  const res = await fetch(`${probe.base}/api/v1/orgs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ orgCode, orgName: `新增 ${orgCode}`, timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD' }),
  });
  const text = await res.text();
  const body = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
  const error = (body?.error ?? null) as { code?: string; message?: string; details?: Record<string, unknown> } | null;
  return { status: res.status, body, code: error?.code ?? null, message: error?.message ?? null, details: error?.details ?? null };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('① 个人版：新增第二个组织被拒，且与「功能位不足」可区分', { timeout: 20_000 }, () => {
  it('许可含 multi-org 但 orgLimit=1 → 403 LICENSE_LIMIT_EXCEEDED（不是 FEATURE_NOT_ENTITLED）', async () => {
    // 个人版许可里 orgLimit=1 是 PRD 明文；features 是否含 multi-org 由厂商签发的许可决定，
    // 这里用「含 multi-org 但额度为 1」的许可形态，专门验证**额度维度**自身（不被功能位抢先）
    const verify = verifyWith({ entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'multi-org'] }] });
    const p = await startProbe(verify, { withFeatureGate: true, seedOrgs: 1 });
    try {
      const r = await createOrg(p, 'SZ99');
      console.log('① 个人版第 2 个组织 ->', JSON.stringify({ status: r.status, code: r.code, details: r.details }));
      expect(r.status).toBe(403);
      expect(r.code).toBe(LICENSE_LIMIT_CODE);
      expect(r.details).toMatchObject({ subject: 'orgCount', limit: 1, prospective: 2, current: 1 });
      // 与功能位不足可区分：不带 feature 字段
      expect(r.details ?? {}).not.toHaveProperty('feature');
      // 文案不威胁、不编造
      expect(r.message).toContain('组织数已达当前许可上限');
      expect(r.message).toContain('仍可查看、导出与备份');
      expect(r.message ?? '').not.toMatch(/将被锁定|会被删除|数据将被|价格|¥|立即购买/);
      // 没有被写进去
      expect(p.orgs.size).toBe(1);
    } finally {
      await p.close();
    }
  });

  it('①b docs/75 后：同一路由不再有功能位闸（表为空）→ 额度码而非功能位码（机制本身未删）', async () => {
    const p = await startProbe(verifyWith(), { withFeatureGate: true, seedOrgs: 1 });
    try {
      const r = await createOrg(p, 'SZ98');
      console.log('①b docs/75 后 ->', JSON.stringify({ status: r.status, code: r.code, details: r.details }));
      // docs/75：功能位表为空 → 该路由只剩额度闸；两维度不再叠在同一路由上
      expect(r.code).toBe(LICENSE_LIMIT_CODE);
      expect(r.details ?? {}).not.toHaveProperty('feature');
      // 功能位机制本身仍在（只是不登记 orgs）：合成规则即可恢复 FEATURE_NOT_ENTITLED 判定
      expect(
        matchLicenseRoute(
          [{ path: '/api/v1/orgs', method: 'POST', feature: 'multi-org' }],
          'POST',
          '/api/v1/orgs',
        ),
      ).toMatchObject({ feature: 'multi-org' });
    } finally {
      await p.close();
    }
  });

  it('PRD 2.6 的「明确提示并拒绝」在不挂功能位闸门的装配里也由额度给出（两版同一执行点）', async () => {
    const p = await startProbe(verifyWith(), { withFeatureGate: false, seedOrgs: 1 });
    try {
      const r = await createOrg(p, 'SZ97');
      console.log('①c 只有额度闸门 ->', JSON.stringify({ status: r.status, code: r.code }));
      expect(r.status).toBe(403);
      expect(r.code).toBe(LICENSE_LIMIT_CODE);
    } finally {
      await p.close();
    }
  });
});

describe('② 企业版：未超上限正常新增（不误拦）', { timeout: 20_000 }, () => {
  it('orgLimit=3、已有 2 个 → 新增成功；已有 3 个 → 403 超限', async () => {
    const enterprise = verifyWith({
      edition: 'enterprise',
      entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'multi-org', 'erp-adapter', 'open-api'] }],
      limits: { orgLimit: 3, userLimit: 50, snapshotRetention: 36, instanceLimit: 5 },
    });

    const ok = await startProbe(enterprise, { withFeatureGate: true, seedOrgs: 2 });
    try {
      const r = await createOrg(ok, 'SZ01');
      console.log('② 企业版第 3 个组织 ->', JSON.stringify({ status: r.status, code: r.code }));
      expect(r.status).toBe(200);
      expect(r.body).toHaveProperty('orgCode', 'SZ01');
      expect(ok.orgs.size).toBe(3);
    } finally {
      await ok.close();
    }

    const full = await startProbe(enterprise, { withFeatureGate: true, seedOrgs: 3 });
    try {
      const r = await createOrg(full, 'SZ02');
      console.log('②b 企业版第 4 个组织 ->', JSON.stringify({ status: r.status, code: r.code, details: r.details }));
      expect(r.status).toBe(403);
      expect(r.code).toBe(LICENSE_LIMIT_CODE);
      expect(r.details).toMatchObject({ subject: 'orgCount', limit: 3, prospective: 4 });
      expect(r.details).toMatchObject({ edition: 'enterprise' });
    } finally {
      await full.close();
    }
  });

  it('等于上限仍放行（`current > limit` 才算超限，与 withinLimits 原语义一致）', async () => {
    const verify = verifyWith({
      entitlements: [{ line: 'mrp', enabled: true, features: ['multi-org'] }],
      limits: { orgLimit: 2, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    });
    const p = await startProbe(verify, { seedOrgs: 1 });
    try {
      const r = await createOrg(p, 'SZ03');
      expect(r.status).toBe(200); // 1 → 2 正好等于上限
      expect(p.orgs.size).toBe(2);
      const r2 = await createOrg(p, 'SZ04');
      expect(r2.code).toBe(LICENSE_LIMIT_CODE);
    } finally {
      await p.close();
    }
  });

  it('不接 verify 的装配保持既有行为（回归：本次接线没有改变无许可来源时的语义）', async () => {
    const p = await startProbe(null, { seedOrgs: 5 });
    try {
      const r = await createOrg(p, 'SZ05');
      expect(r.status).toBe(200);
    } finally {
      await p.close();
    }
  });
});

describe('③ 用户数上限', { timeout: 20_000 }, () => {
  it('assertLicenseLimit：userLimit=1 时第 2 个账号被拒、第 1 个放行', () => {
    const verify = verifyWith({ limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 } });
    expect(() => assertLicenseLimit(verify, 'userCount', 1)).not.toThrow();
    type Thrown = { status: number; code: string; details: Record<string, unknown> };
    let caught: Thrown | null = null;
    try {
      assertLicenseLimit(verify, 'userCount', 2, { method: 'POST', path: '/api/v1/users' });
    } catch (e) {
      caught = e as Thrown;
    }
    console.log('③ 第 2 个账号 ->', JSON.stringify(caught));
    const details = (caught as unknown as Thrown | null)?.details ?? {};
    expect((caught as unknown as Thrown | null)?.status).toBe(403);
    expect((caught as unknown as Thrown | null)?.code).toBe(LICENSE_LIMIT_CODE);
    expect(details).toMatchObject({ subject: 'userCount', label: '用户数', limit: 1, prospective: 2, current: 1 });
    expect(details).toMatchObject({ method: 'POST', path: '/api/v1/users' });
    expect(String(details.edition ?? '')).toBe('personal');
  });

  it('企业版 userLimit=50 → 第 2 个账号放行（不因个人版口径误拦）', () => {
    const verify = verifyWith({
      edition: 'enterprise',
      limits: { orgLimit: 50, userLimit: 50, snapshotRetention: 36, instanceLimit: 5 },
    });
    expect(() => assertLicenseLimit(verify, 'userCount', 2)).not.toThrow();
  });

  /**
   * 真实执行点在 `apps/personal/server/main.ts`（装配脚本有开监听等副作用，不能进测试进程），
   * 所以这一维度用「单元判定 + 源码位置机检」两层钉住；机检见 §⑤。
   */
});

describe('④ 既有 403 语义逐字段未变', { timeout: 20_000 }, () => {
  it('FEATURE_NOT_ENTITLED 与 LICENSE_READ_ONLY 的 details 仍是不含 subject 的原结构', async () => {
    const readOnly = verifyWith({
      status: 'revoked',
      readOnly: true,
      reasonCode: 'LICENSE_REVOKED',
      entitlements: [{ line: 'mrp', enabled: true, features: ['multi-org'] }],
      limits: { orgLimit: 5, userLimit: 5, snapshotRetention: 12, instanceLimit: 1 },
    });
    const p = await startProbe(readOnly, { withFeatureGate: true, seedOrgs: 1 });
    try {
      const r = await createOrg(p, 'SZ06');
      console.log('④ 只读态新增组织 ->', JSON.stringify({ status: r.status, code: r.code, details: r.details }));
      expect(r.status).toBe(403);
      // 只读优先于额度（既有优先级未动）
      expect(r.code).toBe('LICENSE_READ_ONLY');
      expect(r.details).toMatchObject({ status: 'revoked', reasonCode: 'LICENSE_REVOKED', method: 'POST', path: '/api/v1/orgs' });
      expect(Object.keys(r.details ?? {}).sort()).toEqual(['method', 'path', 'reasonCode', 'status']);
      expect(r.details ?? {}).not.toHaveProperty('subject');
    } finally {
      await p.close();
    }
  });

  it('功能位不足的响应体结构仍为 { feature, productLine, status, reasonCode, edition }（docs/75 后经合成规则的真实 guard 验证）', () => {
    // docs/75：MRP 装配的功能位表为空（orgs 移到额度闸）——但「功能位不足」的响应体契约
    // 仍由 licenseGuard 持有，用**真实 guard + 合成规则**直接验证契约未变
    const guard = createLicenseGuard({
      productLine: 'mrp',
      routes: [{ path: '/api/v1/orgs', method: 'POST', feature: 'multi-org' }],
    });
    const decision = guard({
      method: 'POST',
      path: '/api/v1/orgs',
      verify: verifyWith(),
    } as never);
    expect(decision.allowed).toBe(false);
    const blocked = decision as { code: string; details?: Record<string, unknown> };
    expect(blocked.code).toBe('FEATURE_NOT_ENTITLED');
    expect(Object.keys(blocked.details ?? {}).sort()).toEqual([
      'edition', 'feature', 'productLine', 'reasonCode', 'status',
    ]);
  });
});

describe('⑤ 机检与反向探针（加固版 stripComments，只读代码不读注释）', { timeout: 20_000 }, () => {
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

  const LIMITS = stripComments(readFileSync(LIMITS_SRC, 'utf8'));
  const ORGS = stripComments(readFileSync(ORG_ROUTE_SRC, 'utf8'));
  const PERSONAL = stripComments(readFileSync(PERSONAL_MAIN, 'utf8'));
  const ACCOUNTS = stripComments(readFileSync(resolve(REPO, 'packages/server/src/routes/accounts.ts'), 'utf8'));

  /** 「先判额度、再落库」的唯一判定（正向与反向探针共用，避免两处逻辑漂移） */
  function limitPrecedesSave(code: string, routeMarker: string, saveMarker: string, span: number): boolean {
    const at = code.indexOf(routeMarker);
    if (at < 0) return false;
    const block = code.slice(at, at + span);
    const callAt = block.indexOf('assertLicenseLimit(');
    const saveAt = block.indexOf(saveMarker);
    return callAt > -1 && saveAt > -1 && callAt < saveAt;
  }

  const orgLimitWired = (code: string) => limitPrecedesSave(code, "router.post('/api/v1/orgs'", 'deps.saveOrg(', 2600);
  /**
   * docs/66 起用户路由下沉到 `packages/server/src/routes/accounts.ts`（两版共用），
   * userCount 执行点随之挪进共享注册函数 —— 这里改钉**共享实现**，个人版/企业版装配各挂一次。
   */
  const userLimitWired = (code: string) => limitPrecedesSave(code, "router.post('/api/v1/users'", 'deps.saveUser(', 3000);

  it('正向：判定只在 core 一处，执行件真的调 withinLimits，两个执行点都调 assertLicenseLimit', () => {
    expect(LIMITS).toContain('withinLimits(verify, {');
    // 没有第二份比较实现
    expect(LIMITS).not.toMatch(/>\s*verify\.limits\.orgLimit\s*\)/);
    expect(LIMITS).toContain('LICENSE_LIMIT_EXCEEDED');
    expect(orgLimitWired(ORGS), '组织执行点没接上额度判定').toBe(true);
    expect(userLimitWired(ACCOUNTS), '用户执行点没接上额度判定').toBe(true);
    // 组织执行点还要在 409 重复校验之后（表单/冲突优先于额度提示）
    const postBlock = ORGS.slice(ORGS.indexOf("router.post('/api/v1/orgs'"));
    expect(postBlock.indexOf('assertLicenseLimit(')).toBeGreaterThan(postBlock.indexOf("throw new HttpError(\n    409"));
    // 装配把许可态来源接进了组织路由
    expect(PERSONAL).toContain('verify: currentVerify');
    // 组织路由的 deps 声明了 verify（可选，未传时不改变既有行为）
    expect(ORGS).toContain('verify?: () => VerifyResult | Promise<VerifyResult>');
  });

  it('反向探针①：组织执行点删掉调用 → 机检判红', () => {
    const regression = ORGS.replace(
      "assertLicenseLimit(verify, 'orgCount', deps.listOrgs().length + 1, { method: 'POST', path: '/api/v1/orgs' });",
      '',
    );
    expect(regression, '探针没改动任何文本').not.toBe(readFileSync(ORG_ROUTE_SRC, 'utf8'));
    expect(orgLimitWired(regression)).toBe(false);
  });

  it('反向探针②：用户执行点挪到 saveUser 之后 → 同一个判定函数判红', () => {
    const real = readFileSync(resolve(REPO, 'packages/server/src/routes/accounts.ts'), 'utf8');
    const callRe = /assertLicenseLimit\(verify, 'userCount'[\s\S]*?\}\);/;
    const matched = callRe.exec(real);
    expect(matched, 'accounts.ts 里找不到 userCount 额度执行点').not.toBeNull();
    expect(userLimitWired(stripComments(real))).toBe(true);

    // 合成版本：摘掉原调用，插到 deps.saveUser(updated); 那一行之后
    const withoutCall = real.replace(callRe, '');
    const saveAt = withoutCall.indexOf('deps.saveUser(updated);');
    const saveLineEnd = withoutCall.indexOf('\n', saveAt) + 1;
    const moved = withoutCall.slice(0, saveLineEnd) + `  ${matched![0].trim()}\n` + withoutCall.slice(saveLineEnd);
    expect(moved).not.toBe(real);
    expect(userLimitWired(stripComments(moved))).toBe(false);
  });
  it('反向探针③：执行件自己再写一份比较逻辑（绕过 withinLimits）→ 判红', () => {
    const duplicated = readFileSync(LIMITS_SRC, 'utf8').replace(
      'const result = withinLimits(verify, {',
      'const result = { ok: prospective <= (subject === "orgCount" ? verify.limits.orgLimit : verify.limits.userLimit), exceeded: [] as string[] , __unused: {',
    );
    expect(duplicated).not.toBe(readFileSync(LIMITS_SRC, 'utf8'));
    const code = stripComments(duplicated);
    expect(code).not.toContain('withinLimits(verify, {');
  });

  /**
   * 本条原本断言「企业版没挂组织路由，所以额度闸门只在个人版有真实 HTTP 入口」。
   * docs/62 把企业版路由补上之后，**该事实已改变**，于是这条改成钉新状态并保留同等强度：
   * 两版都必须「挂同一份 orgs.ts + 传 verify」，任一漏接都会被合成回归证明会被抓。
   */
  it('反向探针④：任一装配漏挂组织路由或漏传 verify → 机检能抓', () => {
    const depsOf = (code: string): string => {
      const at = code.indexOf('registerOrgRoutes(router, {');
      if (at < 0) return '';
      let depth = 0;
      for (let i = at + 24; i < code.length; i += 1) {
        if (code[i] === '{') depth += 1;
        else if (code[i] === '}') {
          depth -= 1;
          if (depth === 0) return code.slice(at, i + 1);
        }
      }
      return code.slice(at, at + 1500);
    };
    // doc 86 · 开源子集：企业版不在 staging，其对照断言与合成回归 A/B 剔除（C 保留）
    expect(depsOf(PERSONAL)).toContain('verify: currentVerify');
    expect(ORGS).toContain('deps.verify');

    // 合成回归 C：个人版漏传 verify → 同样抓得到
    const personalNoVerify = depsOf(stripComments(readFileSync(PERSONAL_MAIN, 'utf8'))).replace('verify: currentVerify,', '');
    expect(personalNoVerify).not.toContain('verify:');
  });

  it('core 侧：withinLimits 与 limitViolation 共用同一判定，且原语义（> 才算超限）未变', async () => {
    const { limitViolation, withinLimits } = await import('@mrp/core');
    const verify = verifyWith({ limits: { orgLimit: 2, userLimit: 2, snapshotRetention: 12, instanceLimit: 2 } });
    expect(withinLimits(verify, { orgCount: 2, userCount: 2, instanceCount: 2 }).ok).toBe(true);
    expect(limitViolation(verify, 'orgCount', 2)).toBeNull();
    const bad = withinLimits(verify, { orgCount: 3, userCount: 2, instanceCount: 2 });
    expect(bad.ok).toBe(false);
    expect(bad.exceeded).toEqual(['组织数']);
    expect(limitViolation(verify, 'userCount', 3)).toMatchObject({ label: '用户数', limit: 2, current: 3 });
  });

  it('规则↔实现一致性（docs/75/78/94 · doc 42 拆 gate）：orgs 不登记功能位；功能位表 = ERP 两条 + 开放接口两条 + 计划执行五条', () => {
    // docs/75（用户裁决修正）：POST /api/v1/orgs 不再登记功能位规则，
    // orgLimit 由 orgs.ts handler 的 assertLicenseLimit(verify, 'orgCount', …) 执行（本文件上面已钉）
    expect(matchLicenseRoute(MRP_LICENSE_RULES, 'POST', '/api/v1/orgs')).toBeUndefined();
    // docs/78（I-1）+ docs/81（I-2）+ docs/94（item 2）+ doc 42（O4b 拆 gate）：
    // 功能位表 = ERP 配置两条 + 开放接口令牌两条 + **计划执行五条**（曾七条，处置两条已移出）= 9 条
    expect(MRP_LICENSE_RULES).toHaveLength(9);
    expect(
      (MRP_LICENSE_RULES as readonly { path: string; method?: string; feature?: string }[]).every(
        (r) =>
          r.method !== undefined &&
          (r.feature === 'erp-adapter' || r.feature === 'open-api' || r.feature === 'plan-execution'),
      ),
    ).toBe(true);
    // 结构断言保留：原 ERP/open-api 4 条结构不变 + plan-execution **5** 条逐条在册
    const integrationRules = MRP_LICENSE_RULES.filter(
      (r) => r.feature === 'erp-adapter' || r.feature === 'open-api',
    );
    expect(integrationRules).toHaveLength(4);
    const planExecutionRules = MRP_LICENSE_RULES.filter((r) => r.feature === 'plan-execution');
    expect(planExecutionRules).toHaveLength(5);
    expect(planExecutionRules.map((r) => `${r.method ?? 'ANY'} ${r.path}`)).toEqual([
      'POST /api/v1/plans/{planId}:submit',
      'POST /api/v1/plans/{planId}:confirm',
      'POST /api/v1/plans/{planId}:release',
      'POST /api/v1/plans/{planId}:change',
      'POST /api/v1/plans/{planId}:force-close',
    ]);
    /**
     * doc 42 · O4b（用户裁决「处置 ≠ 执行」）：驳回 / 作废两条**不在**功能位表内，
     * 且表里的计划动作与 `@mrp/core` 状态机标注的 `executionGated` **逐条相等**
     * ——路由名 `:confirm` 对应动作名 `approve`，映射一次。
     * 这条对账是防「两处名单分叉」：改了状态机归属而不改路由表（或反之）在这里直接判红。
     */
    for (const suffix of ['reject', 'void']) {
      expect(
        matchLicenseRoute(MRP_LICENSE_RULES, 'POST', `/api/v1/plans/PLN-1:${suffix}`),
        `plans/:${suffix} 不该再被功能位门禁`,
      ).toBeUndefined();
    }
    expect(PLAN_EXECUTION_GATED_ACTIONS).toEqual(['submit', 'approve', 'release', 'change', 'force-close']);
    expect(PLAN_DISPOSITION_ONLY_ACTIONS).toEqual(['reject', 'void']);
    expect(planExecutionRules.map((r) => r.path)).toEqual(
      PLAN_EXECUTION_GATED_ACTIONS.map(
        // 状态机里的动作名是 `approve`（路由后缀是 `confirm`），映射一次
        (action) => `/api/v1/plans/{planId}:${action === 'approve' ? 'confirm' : action}`,
      ),
    );
    // 反向探针：把 multi-org 规则加回去 → 命中恢复（证明 matchLicenseRoute 与规则表仍同源生效，
    // 「不登记」是口径而非解析失效）
    const restored = [
      ...MRP_LICENSE_RULES,
      { path: '/api/v1/orgs', method: 'POST', feature: 'multi-org' } as const,
    ];
    expect(matchLicenseRoute(restored, 'POST', '/api/v1/orgs')).toMatchObject({ feature: 'multi-org' });
  });
});
