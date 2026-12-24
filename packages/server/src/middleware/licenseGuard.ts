/**
 * `licenseGuard` 中间件 —— `05` §4.3「每次请求」/ §5.1「统一调用点」。
 *
 * **只做内存态校验**：
 *  ① 当前路由所需 `feature` 是否在 `entitlements[].features` 内（core `hasFeature`）；
 *  ② 状态是否为只读 —— 只读态拦截 `POST` / `PUT` / `PATCH` / `DELETE`，返回 `403 LICENSE_READ_ONLY`。
 *
 * **不重复读 license 文件、不重复验签**（§4.3）：验签只在启动时做一次，
 * 中间件拿到的是调用方传入的内存 `VerifyResult`。
 *
 * 读（GET）与导出端点**永不拦截**（D-AUTH-01：数据可查看、可导出、可备份）。
 *
 * 越权返回**明确错误码与文案**，不返回空数据（2.6）。
 */
import type { Feature, ProductLine, VerifyResult } from '@mrp/core';
import { hasFeature, isReadOnly, readOnlyMessage } from '@mrp/core';
import { matchPath } from './pathMatch';

/** 只读态下被拦截的写方法 */
export const BLOCKED_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

export interface LicenseGuardRequest {
  readonly method: string;
  readonly path: string;
  readonly verify: VerifyResult;
}

export type LicenseGuardDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly details?: unknown;
    };

/** 路由 → 所需功能位 */
export interface LicenseRouteRule {
  /** 精确路径或前缀（以 `*` 结尾表示前缀匹配） */
  readonly path: string;
  readonly method?: string;
  readonly feature: Feature;
}

export interface LicenseGuardOptions {
  /** 功能位判定所用的产品线，默认 `mrp` */
  readonly productLine?: ProductLine;
  /** 按路由声明所需功能位；未声明的路由只做只读拦截 */
  readonly routes?: readonly LicenseRouteRule[];
  /**
   * 任何状态下都放行的路径（精确或 `*` 前缀）。
   * 默认放行登录/初始化与激活/续期/换机、license 导入 —— 否则只读态下用户无法登录、无法激活、
   * 无法通过换机或重新导入 license 恢复，违反 §1.3「任何状态下都不删数据、不卸载程序」与自助恢复口径。
   */
  readonly alwaysAllow?: readonly string[];
  /** 导出端点判定（默认：路径含 `/export` 或以 `:export` 结尾）；导出永不被拦截 */
  readonly isExportPath?: (path: string) => boolean;
}

/** 默认放行：会话与鉴权恢复通道 */
export const DEFAULT_ALWAYS_ALLOW: readonly string[] = [
  '/api/v1/auth/*',
  '/api/v1/activation/*',
  '/api/v1/license',
  '/api/v1/license/*',
];

/**
 * 路径匹配复用 `./pathMatch`（docs/82）—— 此前本文件另有一份**只支持 `*` 与全等**的实现，
 * 与 `roleGuard` 不一致，导致 `licenseRules` 里带 `{id}` 参数段的规则（如
 * `DELETE /api/v1/integration/api/tokens/{id}`）对真实请求路径永不命中，
 * 功能位中间件闸静默失效。现两个守卫共用唯一一份匹配器。
 */

function defaultIsExportPath(path: string): boolean {
  // B-08（评审）：原先用 `path.includes('/export')` **子串**匹配，
  // 任何路径里带 `/export` 字样都会被当成导出接口而放行 → 越权放行风险。
  // 改为**精确匹配**：只认约定的导出/备份端点。
  return (
    path === '/api/v1/export' ||
    path === '/api/v1/backup' ||
    path.endsWith(':export')
  );
}

export type LicenseGuard = (request: LicenseGuardRequest) => LicenseGuardDecision;

/**
 * 规则匹配（与守卫内部**同一份语义**，供机检复用，避免测试里再手写一份匹配器）。
 * 首命中为准（`find`），所以更具体的规则要排在前面。
 */
export function matchLicenseRoute(
  routes: readonly LicenseRouteRule[],
  method: string,
  path: string,
): LicenseRouteRule | undefined {
  return routes.find(
    (item) => matchPath(item.path, path) && (item.method === undefined || item.method === method),
  );
}

export function createLicenseGuard(options: LicenseGuardOptions = {}): LicenseGuard {
  const productLine = options.productLine ?? 'mrp';
  const routes = options.routes ?? [];
  const alwaysAllow = options.alwaysAllow ?? DEFAULT_ALWAYS_ALLOW;
  const isExport = options.isExportPath ?? defaultIsExportPath;

  return ({ method, path, verify }: LicenseGuardRequest): LicenseGuardDecision => {
    // 读与导出永不拦截
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return { allowed: true };
    if (isExport(path)) return { allowed: true };
    if (alwaysAllow.some((rule) => matchPath(rule, path))) return { allowed: true };

    // ① 只读态拦截写操作（§1.7 能力矩阵）
    if (BLOCKED_METHODS.includes(method.toUpperCase()) && (verify.readOnly || isReadOnly(verify.status))) {
      return {
        allowed: false,
        status: 403,
        code: 'LICENSE_READ_ONLY',
        message: readOnlyMessage(verify.reasonMessage),
        details: { status: verify.status, reasonCode: verify.reasonCode, method, path },
      };
    }

    // ② 按路由所需功能位判定（匹配语义与 `matchLicenseRoute` 同一份，机检复用）
    const rule = matchLicenseRoute(routes, method, path);
    if (rule && !hasFeature(verify, productLine, rule.feature)) {
      return {
        allowed: false,
        status: 403,
        code: 'FEATURE_NOT_ENTITLED',
        message: `当前许可未包含功能位 ${rule.feature}（产品线 ${productLine}），无法执行该操作。`,
        // docs/56：`edition` 是与滚动线 `integration/deps.ts` 的 403 对齐后**新增**的字段
        // （原有 `feature` / `productLine` / `status` / `reasonCode` 一字未改，纯增量）
        details: {
          feature: rule.feature,
          productLine,
          status: verify.status,
          reasonCode: verify.reasonCode,
          edition: verify.edition ?? null,
        },
      };
    }

    return { allowed: true };
  };
}
