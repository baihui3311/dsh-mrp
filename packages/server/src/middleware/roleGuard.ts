/**
 * 角色守卫 —— P-04（PRD 6.3）。
 *
 * 接入层只做「鉴权 + 参数校验」，**不含业务规则**。
 * 硬约束（PRD 2.6）：**鉴权不信任前端传入的组织标识** ——
 * 可见组织一律取自服务端会话里的用户档案。
 */
import { matchPath } from './pathMatch';
import {
  PermissionError,
  assertAnyPermission,
  assertOrgAccess,
  assertPermission,
  type Permission,
  type User,
} from '@mrp/core';
import { HttpError } from '../http/router';

export interface RoleGuardRequest {
  readonly method: string;
  readonly path: string;
  /** 服务端会话解析出的用户；未登录为 null */
  readonly user: User | null;
  /** 请求里声称的组织标识（**不可信**，只用于与可见范围比对） */
  readonly requestedOrgId?: string | null;
}

export interface RoleGuardOptions {
  /**
   * 路由 → 所需权限；未列出的路由默认只要登录。
   *
   * `alsoAccepted`（doc 45 · O4c）：**任一即可**的替代权限位，只给显式登记它的条目用
   * （目前只有计划订单的处置两条路由 `:reject` / `:void` —— 裁决要计划员可处置，
   * 而 PRD 6.3 又把驳回逐字留给审批人，单一位必然丢掉另一方）。
   * 未写该字段的条目仍走单位判定，**错误信息与 detail 一字不变**（既有断言不受影响）。
   */
  readonly routes?: readonly {
    path: string;
    method?: string;
    permission: Permission;
    alsoAccepted?: readonly Permission[];
  }[];
  /**
   * 免登录（匿名可达）路径。
   *
   * **method-aware（2026-12-08 修）**：此前只接受字符串并且**只比路径不比方法**，
   * 于是把 `/api/v1/open/plans` 放进白名单后，同一个路径上的
   * `POST`/`PUT`/`DELETE` 也一并免登录免鉴权 —— 免登录入口等于开了整段方法。
   *
   * 现在支持两种写法：
   * - `{ path, method }`：只在该方法上免登录（**新写法一律用这个**）；
   * - `string`：向后兼容，等价于「该方法不限」；除 `HARMLESS_METHODLESS_PUBLIC_PATHS`
   *   白名单（登录页要用的 `auth/login` / `auth/status` 等）以外，
   *   机检会拒绝新增无方法的字符串条目（见两线的 `publicPathPolicy` 用例）。
   */
  readonly publicPaths?: readonly PublicPathRule[];
}

/** 免登录条目：对象（推荐，带 method）或字符串（兼容旧写法，方法不限） */
export type PublicPathRule = string | { readonly path: string; readonly method?: string };

/**
 * 允许「无方法」写法的存量条目（穷举，不接受前缀通配）。
 * 这些是登录流程本身要用的，任何方法匿名可达都无害；
 * **新增免登录入口必须写成 `{ path, method }`**。
 */
export const HARMLESS_METHODLESS_PUBLIC_PATHS: readonly string[] = [
  '/api/v1/auth/login',
  '/api/v1/auth/status',
  '/api/v1/auth/logout',
];

/** 归一化条目，供机检与匹配复用（避免两处各写一份判断） */
export function normalizePublicPath(rule: PublicPathRule): { path: string; method?: string } {
  return typeof rule === 'string' ? { path: rule } : { path: rule.path, ...(rule.method ? { method: rule.method } : {}) };
}

/** 机检用：列出「无 method 且不在无害白名单里」的条目 */
export function offendingMethodlessPublicPaths(
  rules: readonly PublicPathRule[],
): { path: string; reason: string }[] {
  return rules
    .map(normalizePublicPath)
    .filter((r) => r.method === undefined && !HARMLESS_METHODLESS_PUBLIC_PATHS.includes(r.path))
    .map((r) => ({
      path: r.path,
      reason: r.path.includes('*')
        ? '免登录条目不得使用通配，且必须显式声明 method'
        : '免登录条目必须显式声明 method（否则同一路径的所有方法都免鉴权）',
    }));
}

/**
 * 路径匹配：唯一实现在 `./pathMatch`（docs/82）。
 *
 * 此前这里是 roleGuard 自己的一份，而 `licenseGuard` 另有一份**语义不同**的
 * （不支持 `{param}`），导致 `licenseRules` 里带参数段的规则静默失效。
 * 现在两个守卫复用同一份匹配器，杜绝再次分叉。
 * 与 `http/router.ts` 的 `toPattern` 口径保持一致，避免「规则写了但永远匹配不到」。
 */

/**
 * 返回 null 表示放行；返回 HttpError 表示拒绝。
 * 拒绝一律给**明确错误**，不返回空数据（PRD 2.6）。
 *
 * ## fail-closed（2026-12-08 修）
 *
 * 此前未命中规则时 `return null`（**默认放行**）。配合滚动线 `ROLE_RULES` 末尾那条
 * 不带 method 的兜底 `{ path: '/api/v1/rolling/*', permission: 'read' }`，
 * 组合效果是：**今后任何新增写路由只要忘了加显式规则，会静默降级成只需 `read` 权限**
 * —— 不报错、不拦截，评审也看不出来（规则是 `routes.find()` 按顺序首命中，
 * 兜底排在最后，任何遗漏都被它接住）。
 *
 * 现在改为：
 * - **读方法**（`GET` / `HEAD` / `OPTIONS`）未命中规则 → 仍放行（登录已在上一步校验，
 *   且 `05` D-AUTH-01 要求「数据可查看」，读侧不设默认门槛）；
 * - **写方法**未命中规则 → **403 `ROUTE_RULE_MISSING`**，带路由诊断信息；
 * - 兜底规则必须显式写 `method`（见 `rolling-server/src/routes.ts`），不再兼作写方法的默认答案。
 *
 * 同时提供 `matchRoleRule` 给机检用例复用**同一套匹配语义**，
 * 避免测试里再手写一份 `matchPath`（两份实现迟早漂移）。
 */
export const GUARD_READ_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

/** 与守卫内部完全同口径的规则匹配（供机检断言复用，不另写一份） */
export function matchRoleRule(
  routes: readonly { path: string; method?: string; permission?: string }[],
  method: string,
  path: string,
): { path: string; method?: string; permission?: string } | undefined {
  return routes.find((r) => matchPath(r.path, path) && (r.method === undefined || r.method === method));
}

export function createRoleGuard(options: RoleGuardOptions = {}) {
  const publicPaths = options.publicPaths ?? ['/api/v1/auth/*'];
  const routes = options.routes ?? [];

  return (req: RoleGuardRequest): HttpError | null => {
    // method-aware：条目声明了 method 时，只有该方法才免登录
    if (
      publicPaths.some((rule) => {
        const normalized = normalizePublicPath(rule);
        return (
          matchPath(normalized.path, req.path) &&
          (normalized.method === undefined || normalized.method === req.method)
        );
      })
    ) {
      return null;
    }

    if (!req.user) {
      return new HttpError(401, 'UNAUTHORIZED', '尚未登录，请先登录。');
    }
    if (req.user.status !== 'enabled') {
      return new HttpError(403, 'FORBIDDEN', '账号已停用。', { userId: req.user.userId });
    }

    // 组织范围：请求里的 orgId 必须落在用户可见范围内
    if (req.requestedOrgId) {
      try {
        assertOrgAccess(req.user, req.requestedOrgId);
      } catch (e) {
        const err = e as PermissionError;
        return new HttpError(403, err.code, err.message, err.details);
      }
    }

    const rule = matchRoleRule(routes, req.method, req.path);
    if (!rule) {
      // 读：未声明即放行（安全校验已做完）
      if (GUARD_READ_METHODS.includes(req.method.toUpperCase())) return null;
      // 写：未声明权限规则 → 拒绝，而不是悄悄按「登录即可」放过
      return new HttpError(
        403,
        'ROUTE_RULE_MISSING',
        `路由未声明权限规则：${req.method} ${req.path}。按 fail-closed 拒绝（新增写路由必须显式声明所需权限位）。`,
        {
          method: req.method,
          path: req.path,
          fix: '在装配 roleGuard 的 routes 数组里补一条 { path, method, permission }，并把该路由加进守卫覆盖机检用例。',
        },
      );
    }

    try {
      const also = (rule as { alsoAccepted?: readonly Permission[] }).alsoAccepted ?? [];
      if (also.length === 0) {
        assertPermission(req.user, rule.permission as Permission);
      } else {
        // 任一即可：主位在前，报错信息里两个位都列出来（界面要知道该找谁开通哪一位）
        assertAnyPermission(req.user, [rule.permission as Permission, ...also]);
      }
    } catch (e) {
      const err = e as PermissionError;
      return new HttpError(403, err.code, err.message, err.details);
    }
    return null;
  };
}
