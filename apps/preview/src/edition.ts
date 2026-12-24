/**
 * 预览装配的 `edition` 派生（docs/60）。
 *
 * ## 为什么要有这个文件
 *
 * `apps/preview/src/App.tsx` 此前写死 `const EDITION = 'personal'`，于是：
 * 企业版没有可运行的界面口径，上一轮落地的版本门禁（`screens/src/mrp/editionGate.tsx`）
 * 在真实运行里永远只走个人版分支。
 *
 * ## edition 的权威来源（已存在，不需要新增接口）
 *
 * `GET /api/v1/license` 的响应里已经带许可快照：
 * - 服务端 `packages/server/src/routes/licensing.ts:275-297` 返回 `edition` 与整个 `verify`；
 * - 客户端契约 `packages/api-client/src/endpoints.ts:121-128` 的 `LicenseStatusResponse.verify: VerifyResult`
 *   含 `edition`，AUTH-02 屏已经在用它显示版本（`screens/src/auth/AUTH02LicenseStatus.tsx:166`）。
 *
 * 所以本模块只做**派生与降级**，不新增语义：
 * - 默认：`licenseEdition` 有值就用它，来源标 `license`；
 * - 许可读不到（未登录 / 服务不可达 / 尚未激活返回体缺字段）→ `edition=null`，来源 `unknown`。
 *   `editionGate.isEnterpriseOnlyApi()` 对 null 的处理是**不门禁**（宁可放行一次诚实空态，
 *   也不要把可用功能误关），与本模块的「不猜」原则一致；
 * - 演示覆盖（`?demoEdition=personal|enterprise`）只影响**界面**，来源标 `override`，
 *   并且必须在界面上写明「演示覆盖」，**不得**伪装成真实许可，也不参与任何服务端判定。
 */
import type { LicenseStatusResponse, VerifyResult } from '@mrp/api-client';
import { editionDisplayName, hasFeature } from '@mrp/ui';

export type EditionValue = 'personal' | 'enterprise' | null;
export type EditionSource = 'license' | 'override' | 'unknown';

export interface EditionState {
  readonly edition: EditionValue;
  readonly source: EditionSource;
  /** 需要显示在界面上的口径标记；null = 不需要 */
  readonly notice: string | null;
}

/** 演示覆盖用的查询参数名 */
export const EDITION_OVERRIDE_PARAM = 'demoEdition';

/** 覆盖态的界面标记前缀（机检与测试都引用它，避免文案漂移） */
export const DEMO_OVERRIDE_MARK = '演示覆盖';

function normalizeEdition(raw: unknown): 'personal' | 'enterprise' | null {
  return raw === 'personal' || raw === 'enterprise' ? raw : null;
}

/**
 * 从许可状态响应里取版本。
 * 服务端同时返回顶层 `edition` 与 `verify.edition`（同一来源），
 * 这里优先取 `verify.edition`（与 AUTH-02 屏同口径），取不到再退到顶层字段。
 */
export function licenseEdition(status: LicenseStatusResponse | Record<string, unknown> | null): EditionValue {
  if (status === null) return null;
  const viaVerify = normalizeEdition((status as { verify?: { edition?: unknown } }).verify?.edition);
  if (viaVerify !== null) return viaVerify;
  return normalizeEdition((status as { edition?: unknown }).edition);
}

/** 解析查询串里的演示覆盖参数（只接受 personal / enterprise，其它一律忽略） */
export function parseEditionOverride(search: string): 'personal' | 'enterprise' | null {
  const raw = new URLSearchParams(search).get(EDITION_OVERRIDE_PARAM);
  return normalizeEdition(raw);
}

/**
 * 派生当前用于界面门禁的版本口径。
 *
 * @param licenseEditionFromServer `/api/v1/license` 里的真实版本（读不到传 null）
 * @param override 演示覆盖（`?demoEdition=`）
 */
export function deriveEdition(
  licenseEditionFromServer: EditionValue,
  override: 'personal' | 'enterprise' | null,
): EditionState {
  if (override !== null) {
    return {
      edition: override,
      source: 'override',
      notice:
        `${DEMO_OVERRIDE_MARK}：界面按${editionDisplayName(override)}渲染（?${EDITION_OVERRIDE_PARAM} 演示开关），` +
        `真实许可快照为${editionDisplayName(licenseEditionFromServer ?? undefined)}；真实许可仍由系统判定，本标记不授予任何权限。`,
    };
  }
  if (licenseEditionFromServer !== null) {
    return { edition: licenseEditionFromServer, source: 'license', notice: null };
  }
  return {
    edition: null,
    source: 'unknown',
    notice: null,
  };
}

/**
 * `?demoEdition=` 演示覆盖用的两档标准档案（docs/94）：**只用于界面演示派生，不进入任何请求**。
 * 实机 `.dev-data` 可能仍是旧快照（企业版仅 `mcp,erp-adapter,multi-org`），演示企业版不能因此被误关。
 */
export const DEMO_PROFILE_FEATURES = {
  personal: ['mcp', 'ai-suggestion'],
  enterprise: ['mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution'],
} as const;

/**
 * MRP-04 `plan-execution` 界面门禁三态派生（docs/95 增量口径）：
 *  - `source === 'override'`（`?demoEdition=`）：按覆盖档位的标准档案派生 ——
 *    `personal` → `false`（闭环置灰标企业版）；`enterprise` → `true`（**不因实机旧快照缺位而置灰**）；
 *  - `source === 'license'`（真实许可快照）：按 `hasFeature(verify, 'mrp', 'plan-execution')` 诚实判定
 *    （旧企业快照未签 `plan-execution` → `false`，与服务端 403 `FEATURE_NOT_ENTITLED` 一致）；
 *  - `source === 'unknown'`（快照未取到）：`undefined`（不误关）。
 */
export function derivePlanExecutionEntitlement(
  state: EditionState,
  verify: Pick<VerifyResult, 'entitlements'> | null | undefined,
): boolean | undefined {
  if (state.source === 'override') {
    return state.edition === 'enterprise';
  }
  if (state.source === 'license' && verify) {
    return hasFeature(verify, 'mrp', 'plan-execution');
  }
  return undefined;
}
