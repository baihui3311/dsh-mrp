/**
 * 免登录白名单的策略实测与棘轮（docs/48 任务 1）。
 *
 * 背景：`roleGuard` 原先 `publicPaths.some((p) => matchPath(p, req.path))` ——
 * **只比路径不比方法**。于是把某个只读入口放进白名单，等于该路径
 * `POST/PUT/DELETE` 全部免登录免鉴权。现在条目可以是
 * `{ path, method }`（推荐）或字符串（向后兼容，方法不限）。
 *
 * 本文件做三件事：
 * 1. 单元级把两种写法的语义钉死；
 * 2. 提供**双向探针**：不带 method 的新条目必须被 `offendingMethodlessPublicPaths` 抓出来；
 * 3. 对 MRP 装配侧收紧后的清单（`apps/personal/server/guardRules.ts`）做**实读机检**：
 *    条目必须逐条带 method、无通配、无过期口子，
 *    且「匿名可达的写接口」集合必须恰好等于引导类 + 激活三件套（docs/49）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HARMLESS_METHODLESS_PUBLIC_PATHS,
  createRoleGuard,
  normalizePublicPath,
  offendingMethodlessPublicPaths,
  type PublicPathRule,
} from '../src/middleware/roleGuard';
import type { User } from '@mrp/core';
import {
  ENTERPRISE_PUBLIC_PATHS,
  PERSONAL_PUBLIC_PATHS,
  publicPathNames,
} from '../../../apps/personal/server/guardRules';

const REPO = resolve(import.meta.dirname, '../../..');

/** 实读两版装配会注册到的全部路由（`packages/server/src/routes` + 两个入口目录） */
function collectRegistrations(): { method: string; path: string }[] {
  const roots = [
    join(REPO, 'packages/server/src/routes'),
    join(REPO, 'apps/personal/server'),
  ];
  const out: { method: string; path: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts')) {
        const text = readFileSync(full, 'utf8');
        for (const m of text.matchAll(/\brouter\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
          out.push({ method: m[1]!.toUpperCase(), path: m[2]!.replace(/\{[^}]+\}/g, 'ZZ1') });
        }
        for (const m of text.matchAll(/\brouter\.add\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*'([^']+)'/g)) {
          out.push({ method: m[1]!, path: m[2]!.replace(/\{[^}]+\}/g, 'ZZ1') });
        }
      }
    }
  };
  for (const r of roots) walk(r);
  return [...new Map(out.map((x) => [`${x.method} ${x.path}`, x])).values()];
}

/** 与 `roleGuard.matchPath` 同口径（支持精确、尾部 `*`、`{param}` 段） */
function matchPath(rule: string, path: string): boolean {
  if (rule === path) return true;
  if (rule.endsWith('*') && !rule.includes('{')) return path.startsWith(rule.slice(0, -1));
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const source = rule
    .split('/')
    .map((seg) => {
      const m = /^(?:\{[^}]+\}|\*)(.*)$/.exec(seg);
      return m ? `([^/]+?)${escape(m[1] ?? '')}` : escape(seg);
    })
    .join('/');
  return new RegExp(`^${source}$`).test(path);
}
const user: User = {
  userId: 'U1',
  account: 'probe',
  displayName: '探针',
  role: 'readonly',
  orgIds: [],
  grantedPermissions: [],
  status: 'enabled',
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
};

describe('publicPaths 的 method-aware 语义', () => {
  it('对象条目：只有声明的方法才免登录', () => {
    const guard = createRoleGuard({ publicPaths: [{ path: '/api/v1/open/plans', method: 'GET' }] });
    expect(guard({ method: 'GET', path: '/api/v1/open/plans', user: null })).toBeNull();
    const denied = guard({ method: 'POST', path: '/api/v1/open/plans', user: null });
    expect(denied?.status).toBe(401);
    expect(denied?.code).toBe('UNAUTHORIZED');
    // 登录用户也一样：该路径没有写规则 → fail-closed
    const asLogged = createRoleGuard({
      publicPaths: [{ path: '/api/v1/open/plans', method: 'GET' }],
      routes: [{ path: '/api/v1/anything', permission: 'read' }],
    })({ method: 'POST', path: '/api/v1/open/plans', user });
    expect(asLogged?.status).toBe(403);
    expect(asLogged?.code).toBe('ROUTE_RULE_MISSING');
  });

  it('字符串条目：向后兼容，方法不限（因此新写法不该再用它）', () => {
    const guard = createRoleGuard({ publicPaths: ['/api/v1/open/plans'] });
    expect(guard({ method: 'GET', path: '/api/v1/open/plans', user: null })).toBeNull();
    expect(guard({ method: 'POST', path: '/api/v1/open/plans', user: null })).toBeNull();
  });

  it('归一化：字符串等价于不带 method 的对象', () => {
    expect(normalizePublicPath('/a/b')).toEqual({ path: '/a/b' });
    expect(normalizePublicPath({ path: '/a/b', method: 'GET' })).toEqual({ path: '/a/b', method: 'GET' });
  });

  it('无害白名单只含登录流程那三条（精确、不含通配）', () => {
    expect(HARMLESS_METHODLESS_PUBLIC_PATHS).toEqual([
      '/api/v1/auth/login',
      '/api/v1/auth/status',
      '/api/v1/auth/logout',
    ]);
    expect(HARMLESS_METHODLESS_PUBLIC_PATHS.some((p) => p.includes('*'))).toBe(false);
  });
});

describe('无 method 条目的机检（双向探针）', () => {
  it('正向：合法清单不报错', () => {
    const ok: PublicPathRule[] = [
      { path: '/api/v1/auth/login', method: 'POST' },
      { path: '/api/v1/open/plans', method: 'GET' },
      '/api/v1/auth/status',
    ];
    expect(offendingMethodlessPublicPaths(ok)).toEqual([]);
  });

  it('反向：漏写 method 的新条目必须被抓出来，且通配条目单独给理由', () => {
    const bad: PublicPathRule[] = [
      '/api/v1/auth/login',
      { path: '/api/v1/open/plans' },
      '/api/v1/admin/*',
      { path: '/api/v1/open/reports', method: 'GET' },
    ];
    const offending = offendingMethodlessPublicPaths(bad);
    expect(offending.map((x) => x.path)).toEqual(['/api/v1/open/plans', '/api/v1/admin/*']);
    expect(offending.find((x) => x.path === '/api/v1/admin/*')?.reason).toContain('通配');
  });
});

/**
 * MRP 装配侧收紧后的机检（docs/49 任务 1）。
 *
 * 收紧前 `publicPaths` 是 5 条**无 method 的通配/前缀**：
 * `['/api/v1/auth/*', '/api/v1/activation/*', '/api/v1/license', '/api/v1/license/*', '/api/v1/session']`
 * —— 因为 `roleGuard` 旧实现只比路径不比方法，等于这些路径下的**所有方法**都匿名可达。
 * 现在必须逐条 `{ path, method }`，并由下面四组断言锁死。
 */
describe('MRP 免登录清单收紧后的机检', () => {
  it('两侧条目都必须带 method、且不含通配', () => {
    expect(offendingMethodlessPublicPaths(PERSONAL_PUBLIC_PATHS)).toEqual([]);
    expect(offendingMethodlessPublicPaths(ENTERPRISE_PUBLIC_PATHS)).toEqual([]);
    expect(publicPathNames(PERSONAL_PUBLIC_PATHS).filter((p) => p.includes('*'))).toEqual([]);
    expect(publicPathNames(ENTERPRISE_PUBLIC_PATHS).filter((p) => p.includes('*'))).toEqual([]);
  });

  it('反向探针：漏写 method 或改用前缀，机检必须报红', () => {
    const leaky = [...PERSONAL_PUBLIC_PATHS, { path: '/api/v1/license/import' }];
    expect(offendingMethodlessPublicPaths(leaky).map((x) => x.path)).toEqual(['/api/v1/license/import']);
    const wildcard = [...PERSONAL_PUBLIC_PATHS, '/api/v1/auth/*'];
    expect(offendingMethodlessPublicPaths(wildcard).length).toBe(1);
  });

  /** 实读装配侧注册的全部路由，算出「匿名可达」的真实集合 */
  const registrations = collectRegistrations();

  it('每条免登录声明都至少命中一个已注册路由（不留过期口子）', () => {
    const dead: string[] = [];
    for (const rule of PERSONAL_PUBLIC_PATHS) {
      const r = normalizePublicPath(rule);
      const hit = registrations.some((x) => x.method === r.method && matchPath(x.path, r.path));
      if (!hit) dead.push(`${String(r.method)} ${r.path}`);
    }
    expect(dead, '以下免登录条目没有对应路由（应删除而不是留着）：').toEqual([]);
  });

  /**
   * **本轮的核心安全断言**：匿名可达的写方法集合必须恰好等于
   * 「登录/初始化/登出 + 激活三件套」。多出一个就意味着未登录可写。
   */
  it('匿名可达的写接口只有引导/自持认证与激活，没有其它写操作（批12：auth/sso 自带 HMAC 验签）', () => {
    const ALLOWED_ANON_WRITE = [
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/setup',
      'POST /api/v1/auth/logout',
      'POST /api/v1/auth/sso', // 批12（doc 103）：自持认证端点（共享密钥 HMAC 验签，密钥未配=404）
      'POST /api/v1/activation/activate',
      'POST /api/v1/activation/renew',
      'POST /api/v1/activation/transfer',
    ].sort();
    const anonWrites = registrations
      .filter((x) => x.method !== 'GET' && x.method !== 'HEAD' && x.method !== 'OPTIONS')
      .filter((x) =>
        PERSONAL_PUBLIC_PATHS.some((rule) => {
          const r = normalizePublicPath(rule);
          return r.method === x.method && matchPath(r.path, x.path);
        }),
      )
      .map((x) => `${x.method} ${x.path}`)
      .sort();
    expect(anonWrites).toEqual(ALLOWED_ANON_WRITE);
    // 曾经被通配顺带公开的写接口，现在必须落到需要登录
    const enterpriseAnon = registrations
      .filter((x) => x.method === 'POST')
      .filter((x) =>
        ENTERPRISE_PUBLIC_PATHS.some((rule) => {
          const r = normalizePublicPath(rule);
          return r.method === x.method && matchPath(r.path, x.path);
        }),
      )
      .map((x) => x.path);
    expect(enterpriseAnon.sort()).toEqual([
      '/api/v1/auth/login',
      '/api/v1/auth/logout',
      '/api/v1/auth/setup',
      '/api/v1/auth/sso', // 批12（doc 103）：自持认证（自带 HMAC 验签；密钥未配=路由不注册）
    ]);
  });

  /**
   * P0 检查：**license 导入 / 任何管理类写接口不得匿名可达**。
   * 收紧前的 `/api/v1/license/*` 是无 method 前缀，一旦将来在该前缀下注册
   * `POST /api/v1/license/import`，就会未登录可调；现在前缀被拆成两条精确 GET。
   */
  /**
   * 收紧前的 `/api/v1/license`、`/api/v1/license/*`、`/api/v1/session` 三条其实是**空转条目**
   * （装配层另有一份精确 Set，运行时这三个接口仍要登录，实测 401）。
   * 本轮把它们从清单里删掉，并让两份清单同源，防止再分叉。
   */
  it('license / session 不再出现在匿名清单里，且两份清单同源', () => {
    const names = publicPathNames(PERSONAL_PUBLIC_PATHS);
    expect(names.filter((p) => p.startsWith('/api/v1/license'))).toEqual([]);
    expect(names).not.toContain('/api/v1/session');
    // 装配层不再有第二份手写清单（docs/71 后连 Set 也没有：匿名清单直接以
    // publicPathNames(PERSONAL_PUBLIC_PATHS) 传入共享 createSessionResolver，与 roleGuard 同源）
    const personal = readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8');
    expect(personal).toContain('publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS)');
    expect(personal).toContain('resolveSession: createSessionResolver({');
    expect(personal).not.toContain('new Set(publicPathNames(');
    expect(personal).not.toContain("'/api/v1/activation/activate',");
    // 即便将来在 license 前缀下加写路由，也不会匿名可达（既不在清单，也不在 Set）
    const licenseWrites = registrations.filter(
      (x) => x.path.startsWith('/api/v1/license') && !['GET', 'HEAD', 'OPTIONS'].includes(x.method),
    );
    expect(licenseWrites.map((x) => `${x.method} ${x.path}`)).toEqual([]);
  });

  // doc 86 · 开源子集：企业版装配对照断言剔除（personal roleGuard 接线断言保留）
  it('入口接线了同一份守卫与规则表（personal）', () => {
    const personal = readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8');
    expect(personal).toContain('roleGuard: createRoleGuard({');
  });
});
