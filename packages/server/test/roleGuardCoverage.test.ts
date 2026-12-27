/**
 * 守卫覆盖机检（MRP 线）—— **fail-closed 的看门狗**。
 *
 * 要防的事（本轮修掉的结构性缺陷）：写路由忘了在 `roleGuard` 的 `routes` 里声明权限位时，
 * 旧实现 `if (!rule) return null` 会**静默放行**，评审与测试都看不出来。
 * 现在中间件已经 fail-closed（写方法未命中规则 → 403 `ROUTE_RULE_MISSING`），
 * 本用例再做一层**源码级机检**：
 *
 * 1. `readFileSync` 实读装配侧与路由侧源码，抽出所有 `router.post/put/patch/delete` 与
 *    `router.add('POST'|'PUT'|'PATCH'|'DELETE', …)` 的路径；
 * 2. 逐条用**守卫自己的匹配函数** `matchRoleRule` 去比对声明的规则（不手写第二份匹配语义）；
 * 3. 任一条写路由没有显式规则 → 本用例失败，并把缺的路由打印出来。
 *
 * 规则清单同样**从源码解析**，不手抄：新增路由忘了配规则时会在这里红。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchRoleRule } from '../src/middleware/roleGuard';
import { matchPath } from '../src/middleware/pathMatch';

const REPO = resolve(import.meta.dirname, '../../..');

/** 路由注册侧：接入层 routes + 个人版装配层里直接注册的路由 */
const ROUTE_SOURCES = [
  join(REPO, 'packages/server/src/routes'),
  join(REPO, 'apps/personal/server'),
];

/** 规则声明侧：个人版装配 main.ts 里的 createRoleGuard({ routes: [...] }) */
// 规则表与免登录清单已抽到 `guardRules.ts`（两版共用，docs/49），
// 因此机检读**那份实现**，同时读 main.ts 确认装配处确实用的是它（不是另写一份）。
const RULES_SOURCE = join(REPO, 'apps/personal/server/guardRules.ts');
const WIRING_SOURCE = readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8');
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

interface Rule {
  path: string;
  method?: string;
  permission?: string;
}

/** 取 `marker` 之后第一个配对完整的 `[ ... ]` 文本（避免越界吃到别的数组） */
function sliceArray(source: string, marker: string): string {
  const at = source.indexOf(marker);
  if (at < 0) throw new Error(`源码里找不到标记 ${marker}（规则数组被改写时本用例会失效，这是故意的）`);
  // 跳过类型标注里的 `[]`（如 `readonly RoleRule[] = [`），定位真正的数组起点
  const assign = source.indexOf('=', at);
  const open = source.indexOf('[', assign);
  if (open < 0) throw new Error(`${marker} 之后没有数组`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '[') depth += 1;
    else if (source[i] === ']') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`${marker} 的数组没有闭合`);
}

/** 从源码里抠出 `{ path: '…', method: '…', permission: '…' }` 规则对象（键顺序不敏感） */
function parseRuleObjects(source: string, marker: string): Rule[] {
  const body = sliceArray(source, marker);
  const objs = body.match(/\{[^{}]*path:\s*'[^']+'[^{}]*\}/g) ?? [];
  const rules: Rule[] = [];
  for (const o of objs) {
    const path = /path:\s*'([^']+)'/.exec(o)?.[1];
    const method = /method:\s*'([^']+)'/.exec(o)?.[1];
    const permission = /permission:\s*'([^']+)'/.exec(o)?.[1];
    if (path === undefined) continue;
    rules.push({ path, ...(method ? { method } : {}), ...(permission ? { permission } : {}) });
  }
  return rules;
}


function collectWriteRoutes(): { method: string; path: string; file: string }[] {
  const files = ROUTE_SOURCES.flatMap(walk);
  const found: { method: string; path: string; file: string }[] = [];
  const shortcut = /\brouter\.(post|put|patch|delete)\(\s*'([^']+)'/g;
  const explicit = /\brouter\.add\(\s*'(POST|PUT|PATCH|DELETE)'\s*,\s*'([^']+)'/g;
  for (const file of files) {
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

/** `{planId}` 之类的占位段换成一个具体值，模拟真实请求路径 */
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, 'ZZ1');

const rulesSourceText = readFileSync(RULES_SOURCE, 'utf8');
const rules = parseRuleObjects(rulesSourceText, 'MRP_ROLE_RULES');
const bootstrap = parseRuleObjects(rulesSourceText, 'BOOTSTRAP_PUBLIC_PATHS');
const personalExtra = parseRuleObjects(rulesSourceText, 'PERSONAL_ACTIVATION_PUBLIC_PATHS');
const publicPaths = [...bootstrap, ...personalExtra].map((r) => r.path);

describe('MRP 线 · 装配处确实引用了共用声明（防两版各写一份）', () => {
  it('personal main.ts 用 guardRules 的规则表与免登录清单', () => {
    expect(WIRING_SOURCE).toContain("from './guardRules'");
    expect(WIRING_SOURCE).toContain('routes: MRP_ROLE_RULES');
    expect(WIRING_SOURCE).toContain('publicPaths: PERSONAL_PUBLIC_PATHS');
    // 旧的无 method 通配写法不得回潮
    expect(WIRING_SOURCE).not.toContain("'/api/v1/auth/*'");
    expect(WIRING_SOURCE).not.toContain("'/api/v1/license/*'");
  });
});

describe('MRP 线 · 写路由必须显式声明权限规则（fail-closed 机检）', () => {
  it('规则数组与免登录清单都从源码解析出来了（防止解析器空转假绿）', () => {
    expect(rules.length).toBeGreaterThan(10);
    expect(rules.every((r) => r.path.startsWith('/api/v1/'))).toBe(true);
    expect(publicPaths.length).toBeGreaterThan(0);
  });

  it('源码里能扫到写路由（同样防空转）', () => {
    expect(collectWriteRoutes().length).toBeGreaterThan(10);
  });

  it('每条写路由都命中一条带权限位的规则', () => {
    const missing: string[] = [];
    for (const route of collectWriteRoutes()) {
      const path = concrete(route.path);
      if (publicPaths.some((p) => matchRoleRule([{ path: p }], route.method, path))) continue;
      const hit = matchRoleRule(rules, route.method, path);
      if (!hit || hit.permission === undefined) {
        missing.push(`${route.method} ${path}  (${route.file})`);
        continue;
      }
    }
    expect(missing, `未声明权限规则的写路由：\n${missing.join('\n')}`).toEqual([]);
  });

  /**
   * 不变量：**`permission: 'read'` 的规则必须显式写 method**。
   * 一条不带 method 的 read 规则等于「任何方法只要可读就能做」——
   * 这正是新增写路由被静默降级的通道。
   * 管理位（如 `/api/v1/users/*` → manage-users）不带 method 是可接受的：
   * 它把整段路径都抬到管理门槛，不会降低任何写的要求。
   */
  it('只读规则一律显式带 method（不带 method 的 read = 写路由的静默降级通道）', () => {
    const readNoMethod = rules.filter((r) => r.permission === 'read' && r.method === undefined);
    expect(
      readNoMethod.map((r) => r.path),
      '以下 read 规则没写 method，会接住所有写方法：',
    ).toEqual([]);
  });

  it('写方法未命中任何规则 → 403 ROUTE_RULE_MISSING（探针路由）', async () => {
    const { createRoleGuard } = await import('../src/middleware/roleGuard');
    const guard = createRoleGuard({ routes: rules as never });
    const user = {
      userId: 'U1',
      account: 'probe',
      displayName: '探针',
      role: 'admin' as const,
      orgIds: [],
      grantedPermissions: [],
      status: 'enabled' as const,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const denied = guard({ method: 'POST', path: '/api/v1/__probe/write', user });
    expect(denied?.status).toBe(403);
    expect(denied?.code).toBe('ROUTE_RULE_MISSING');
    expect(denied?.message).toContain('路由未声明权限规则');
    // 读方法未命中仍放行（登录已校验）
    expect(guard({ method: 'GET', path: '/api/v1/__probe/read', user })).toBeNull();
  });
});

/**
 * O-4 收口（docs/92 · 第 5 项）：把验收 v3 探针的**按域**口径搬进交付测试。
 *
 * ## 为什么「有没有权限位」不够
 *
 * 上面 `:133` 那条断言锁的是「每条写路由都命中**一条带权限位**的规则」。
 * 验收反向探针 **R2** 把 `/api/v1/master/*` POST 的 `write-masterdata` **改宽**成 `read` 之后，
 * 该文件 6 条**全绿** —— 规则还在、权限位还在，只是被换成了更宽的那一位，
 * 于是计划员写主数据、只读账号写主数据都拿到 HTTP 200（真库真落库）。
 * `roleGuard` 是 fail-closed 的，所以「**删**规则」运行时仍是 403（R3 已实证），
 * 真正会放行的是「**改宽**规则」。
 *
 * → 结论：**权限覆盖率断言必须按域核「权限位是哪一位」**。
 * 下面的 `DOM_PERMISSION` 就是验收报告 §6.1 O-4 建议补的那条映射
 * （`master→write-masterdata`、`demand→write-demand`、`supply→write-supply`），
 * 判定式与 v3 探针 `4-规则覆盖率 33/33` 逐字同形：`rule.permission !== domPerm[域]` 即判红。
 *
 * ⚠️ 匹配仍用**守卫自己的** `matchRoleRule`，不在这里手写第二份匹配语义（与本文件头一致）。
 */
describe('MRP 线 · 按域权限位（O-4 收口：改宽型旁路必须判红）', () => {
  /** 域 → 该域写操作**必须**是这一位（验收 §6.1 O-4 口径） */
  const DOM_PERMISSION: Readonly<Record<string, string>> = {
    master: 'write-masterdata',
    demand: 'write-demand',
    supply: 'write-supply',
  };

  /** 写方法白名单：域前缀规则里的只读规则（GET → read）不参与按域写断言 */
  const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

  /** `/api/v1/master/materials/{id}` → `master`（与 v3 探针 `r.path.split('/')[3]` 同形，取的是**域段**） */
  const domainSegment = (path: string): string => path.split('/')[3] ?? '';

  /** 该路径是否属于三域之一 */
  const domainOf = (path: string): string | undefined =>
    Object.hasOwn(DOM_PERMISSION, domainSegment(path)) ? domainSegment(path) : undefined;

  const domainWriteRoutes = collectWriteRoutes().filter(
    (r) => domainOf(r.path) !== undefined && WRITE_METHODS.includes(r.method),
  );

  it('按域机检不是空转：三个域都扫到了写路由（防解析器失效假绿）', () => {
    for (const dom of Object.keys(DOM_PERMISSION)) {
      expect(domainWriteRoutes.filter((r) => domainOf(r.path) === dom).length, `域 ${dom} 一条写路由都没扫到`).toBeGreaterThan(0);
    }
  });

  it('每条域内写路由的权限位**按域正确**（不是只要求「有权限位」）', () => {
    const wrong: string[] = [];
    for (const route of domainWriteRoutes) {
      const path = concrete(route.path);
      const expected = DOM_PERMISSION[domainOf(route.path)!]!;
      if (publicPaths.some((p) => matchRoleRule([{ path: p }], route.method, path))) continue;
      const hit = matchRoleRule(rules, route.method, path);
      if (hit?.permission !== expected) {
        wrong.push(`${route.method} ${path} 期望 ${expected}，实得 ${hit?.permission ?? '（无规则）'}  (${route.file})`);
      }
    }
    expect(wrong, `按域权限位不符的写路由（改宽 / 串域 / 缺规则）：\n${wrong.join('\n')}`).toEqual([]);
  });

  it('三域前缀写规则恰好 9 条且逐条对位（前缀被删 / 被改宽都判红）', () => {
    const prefixRules = rules
      .filter(
        (r) =>
          r.method !== undefined &&
          WRITE_METHODS.includes(r.method) &&
          r.path.endsWith('/*') &&
          domainOf(r.path) !== undefined,
      )
      .map((r) => `${r.path} ${r.method} → ${r.permission}`)
      .sort();
    const expected: string[] = [];
    for (const [dom, perm] of Object.entries(DOM_PERMISSION)) {
      // doc 76：demand 域新增 PATCH（销售订单部分更新，缺省回落原值）—— 前缀写规则 9 → 10 条
      // doc 76：demand 域 PATCH（部分更新）—— 前缀写规则 9 → 10 条
      for (const method of ['POST', 'PUT', 'DELETE', ...(dom === 'demand' ? (['PATCH'] as const) : [])]) {
        expected.push(`/api/v1/${dom}/* ${method} → ${perm}`);
      }
    }
    expect(prefixRules).toEqual(expected.sort());
  });

  it('只读面未被写规则顶掉（GET 三域仍命中 read）', () => {
    const got = ['master', 'demand', 'supply'].map(
      (dom) => matchRoleRule(rules, 'GET', `/api/v1/${dom}/materials`)?.permission,
    );
    expect(got).toEqual(['read', 'read', 'read']);
  });

  it('doc 91-⑤ · 死规则修正实证：`demand/*:unapprove` 单段通配+后缀匹配不到多段真实路径，已删除', () => {
    // ① 删除正确：guardRules 源码不含死规则串
    expect(rulesSourceText).not.toContain("'/api/v1/demand/*:unapprove'");
    // ② matchPath 语义实证（单段 `*` 后带固定后缀匹配不到多段真实路径——死规则根因）
    expect(matchPath('/api/v1/demand/*:unapprove', '/api/v1/demand/orders/lines/L1:unapprove')).toBe(false);
    expect(matchPath('/api/v1/demand/*', '/api/v1/demand/orders/lines/L1:unapprove')).toBe(true);
    // ③ 反审查：反审核走 :164 `demand/* POST` 首命中（matchRoleRule 用 find，更具体的排前面）
    const hit = matchRoleRule(rules, 'POST', '/api/v1/demand/orders/lines/L1:unapprove');
    expect(hit?.permission).toBe('write-demand');
  });

  it('item 6 · Q2 预查询 GET 命中 read（既有 /api/v1/demand/* → read 前缀规则覆盖新路由）', () => {
    // 新只读路由：/api/v1/demand/forecasts/batches/{batchId}/void-impact
    const hit = matchRoleRule(
      rules,
      'GET',
      '/api/v1/demand/forecasts/batches/FCB-1/void-impact',
    );
    expect(hit?.permission).toBe('read');
    // 同路径写方法仍按 demand 域写权限位走（不会被读规则放行）
    expect(matchRoleRule(rules, 'DELETE', '/api/v1/demand/forecasts/batches/FCB-1')?.permission).toBe(
      'write-demand',
    );
  });
});
