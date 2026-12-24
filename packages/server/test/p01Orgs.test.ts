/**
 * P-01 多组织 —— 组织 CRUD 与切换（PRD 8.4.1 / 2.6）。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { Router } from '../src/http/router';
import { registerOrgRoutes, type OrgDeps, type OrganizationRecord } from '../src/routes/orgs';
import type { User } from '@mrp/core';

function user(overrides: Partial<User> = {}): User {
  return {
    userId: 'U1', account: 'a', displayName: 'A', role: 'admin',
    orgIds: ['ORG-A', 'ORG-B'], grantedPermissions: [], status: 'enabled',
    createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function org(id: string, code: string, status: 'enabled' | 'disabled' = 'enabled'): OrganizationRecord {
  return {
    organizationId: id, orgCode: code, orgName: `组织${code}`,
    parentOrganizationId: null, timezone: 'Asia/Shanghai',
    defaultCalendarId: 'CAL-STD', erpOrgCode: null, status,
  };
}

let store: OrganizationRecord[];
let currentOrg: string;
let currentUser: User | null;
let deps: OrgDeps;
let router: Router;

beforeEach(() => {
  store = [org('ORG-A', 'AAA'), org('ORG-B', 'BBB'), org('ORG-C', 'CCC')];
  currentOrg = 'ORG-A';
  currentUser = user();
  deps = {
    listOrgs: () => store,
    findOrg: (id) => store.find((o) => o.organizationId === id),
    findOrgByCode: (c) => store.find((o) => o.orgCode === c),
    saveOrg: (r) => {
      const i = store.findIndex((o) => o.organizationId === r.organizationId);
      if (i >= 0) store[i] = r; else store.push(r);
    },
    currentUser: () => currentUser,
    currentOrgId: () => currentOrg,
    switchOrg: (id) => { currentOrg = id; },
    newId: () => 'ORG-NEW',
    now: () => new Date('2026-12-08T06:00:00.000Z'),
  };
  router = new Router();
  registerOrgRoutes(router, deps);
});

function call(method: 'GET' | 'POST' | 'PUT', path: string, body: unknown = {}) {
  const matched = router.match(method, path);
  if (!matched) throw new Error(`路由未命中：${method} ${path}`);
  return matched.handler({
    method, path, query: new URLSearchParams(), params: matched.params,
    headers: {}, body, orgId: currentOrg, operator: 'a', user: currentUser, idempotencyKey: null,
  } as never);
}

describe('P-01 · 组织列表与数据范围', () => {
  it('非 manage-orgs 账号只返回授权组织（docs/77：可见范围裁剪对非管理员继续生效）', async () => {
    // docs/77：admin 见全部；数据范围裁剪改由**无 manage-orgs 权限位**的账号钉住（意图不变）
    currentUser = user({ role: 'planner', orgIds: ['ORG-A', 'ORG-B'] });
    const r = (await call('GET', '/api/v1/orgs')) as { items: OrganizationRecord[]; total: number };
    expect(r.items.map((o) => o.organizationId)).toEqual(['ORG-A', 'ORG-B']);
    expect(r.total).toBe(2);
  });

  it('docs/77：admin（持 manage-orgs）返回全部组织（用户产品决策）', async () => {
    currentUser = user(); // admin, orgIds [A,B]
    const r = (await call('GET', '/api/v1/orgs')) as { items: OrganizationRecord[]; total: number };
    expect(r.items.map((o) => o.organizationId)).toEqual(['ORG-A', 'ORG-B', 'ORG-C']);
    expect(r.total).toBe(3);
  });

  it('非 manage-orgs 账号访问未授权组织详情 → 403', async () => {
    currentUser = user({ role: 'planner', orgIds: ['ORG-A', 'ORG-B'] });
    await expect(call('GET', '/api/v1/orgs/ORG-C')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('docs/77：admin 访问任意组织详情 → 放行（org_ids 不含也可见）', async () => {
    currentUser = user({ role: 'admin', orgIds: ['ORG-A'] }); // org_ids 不含 ORG-C
    const r = (await call('GET', '/api/v1/orgs/ORG-C')) as OrganizationRecord;
    expect(r.organizationId).toBe('ORG-C');
  });

  it('未登录 → 401', async () => {
    currentUser = null;
    await expect(call('GET', '/api/v1/orgs')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('P-01 · 组织新建', () => {
  it('管理员可新建', async () => {
    const r = (await call('POST', '/api/v1/orgs', {
      orgCode: 'NEWCO', orgName: '新公司', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    })) as OrganizationRecord;
    expect(r.orgCode).toBe('NEWCO');
    expect(store.length).toBe(4);
  });

  it('非管理员 → 403', async () => {
    currentUser = user({ role: 'planner' });
    await expect(call('POST', '/api/v1/orgs', {
      orgCode: 'X', orgName: 'X', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('组织编码重复 → 409', async () => {
    await expect(call('POST', '/api/v1/orgs', {
      orgCode: 'AAA', orgName: 'X', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('缺必填字段 → 400', async () => {
    await expect(call('POST', '/api/v1/orgs', { orgCode: 'OK1' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('编码格式非法 → 400', async () => {
    await expect(call('POST', '/api/v1/orgs', {
      orgCode: '!bad', orgName: 'X', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('P-01 · 组织更新', () => {
  it('组织编码创建后不可改', async () => {
    await expect(call('PUT', '/api/v1/orgs/ORG-A', { orgCode: 'CHANGED' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('可改名称与时区', async () => {
    const r = (await call('PUT', '/api/v1/orgs/ORG-A', { orgName: '改名了', timezone: 'UTC' })) as OrganizationRecord;
    expect(r.orgName).toBe('改名了');
    expect(r.timezone).toBe('UTC');
  });
});

describe('P-01 · 组织切换（不信任前端传入的组织标识）', () => {
  it('可见组织可切换', async () => {
    await call('POST', '/api/v1/session/org', { orgId: 'ORG-B' });
    expect(currentOrg).toBe('ORG-B');
  });

  it('非 manage-orgs 账号切到未授权组织 → 403 且不切换（docs/77：admin 见「切换全部」另有覆盖）', async () => {
    currentUser = user({ role: 'planner', orgIds: ['ORG-A', 'ORG-B'] });
    await expect(call('POST', '/api/v1/session/org', { orgId: 'ORG-C' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(currentOrg).toBe('ORG-A');
  });

  it('docs/77：admin 切到任意组织 → 放行（org_ids 不含也可见）', async () => {
    currentUser = user({ role: 'admin', orgIds: ['ORG-A'] });
    await call('POST', '/api/v1/session/org', { orgId: 'ORG-C' });
    expect(currentOrg).toBe('ORG-C');
  });

  it('停用组织不可切换', async () => {
    store[1] = org('ORG-B', 'BBB', 'disabled');
    await expect(call('POST', '/api/v1/session/org', { orgId: 'ORG-B' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
});
