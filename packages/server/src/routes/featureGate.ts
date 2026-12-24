/**
 * handler 层功能位判定 —— 照滚动线 `integration/deps.ts:assertFeature` 先例。
 *
 * `licenseGuard` 对 GET / HEAD / OPTIONS 一律放行（D-AUTH-01 既有不变量），
 * 而 MCP / AI 建议 / ERP / 开放接口要求**读写都过功能位**；缺位必须返回明确的
 * 403 `FEATURE_NOT_ENTITLED`，不能返回空数组冒充「没有数据」。
 *
 * docs/97 · M3 · 18 号 §6⑥（功能位判定收敛到单点模块）：
 *  - 全仓唯一的判定是 `hasFeature(verify, 'mrp', feature)`（core 守卫，按 entitlement 行判定），
 *    本模块不写任何版本分支（`edition` 只作为响应 details 透出，不参与判定）；
 *  - `erpAdapter.ts` / `openApiTokens.ts` 原本地 `assertFeature` / `hasOpenApi`
 *    已收敛到本文件的 `assertFeature`；`requireFeatureForHandler` 保留既有函数名与 details 口径；
 *  - 两条入口共享内部 `requireFeature`，读与写 handler 都过（`licenseGuard` 放行 GET 的
 *    不变量不被破坏，读侧业务闸由 handler 二次判定承担）。
 */
import { hasFeature, type Feature, type VerifyResult } from '@mrp/core';
import { HttpError } from '../http/router';

export interface FeatureGateDeps {
  /** 当前内存许可态来源；缺省时按「无法证明已授权」拒绝（fail-closed） */
  readonly resolveVerify?: () => VerifyResult | Promise<VerifyResult>;
}

/** 功能位缺位/无法证明时构造 403（details 保留两套既有调用方的字段并集） */
function featureEntitledError(verify: VerifyResult, feature: string): HttpError {
  return new HttpError(
    403,
    'FEATURE_NOT_ENTITLED',
    `当前许可未包含功能位 ${feature}（产品线 mrp，许可状态 ${verify.status}），无法执行该操作。`,
    {
      feature,
      productLine: 'mrp',
      status: verify.status,
      licenseStatus: verify.status,
      reasonCode: verify.reasonCode,
      edition: verify.edition ?? null,
    },
  );
}

/** 唯一判定：先取许可态（缺源 fail-closed），再用 core `hasFeature` 判功能位 */
async function requireFeature(deps: FeatureGateDeps, feature: Feature | string): Promise<VerifyResult> {
  if (deps.resolveVerify === undefined) {
    throw new HttpError(
      403,
      'LICENSE_NOT_CONFIGURED',
      `未装配许可态来源（resolveVerify），无法证明功能位 ${feature} 已授权，故拒绝执行。`,
      { feature, productLine: 'mrp' },
    );
  }
  const verify = await deps.resolveVerify();
  if (!hasFeature(verify, 'mrp', feature as Feature)) {
    throw featureEntitledError(verify, feature);
  }
  return verify;
}

/** MCP / AI 建议 handler 入口（既有调用点与 details 形状保持） */
export async function requireFeatureForHandler(deps: FeatureGateDeps, feature: Feature): Promise<VerifyResult> {
  return requireFeature(deps, feature);
}

/** ERP 适配器 / 开放接口令牌 handler 入口（既有调用点 `assertFeature(deps, '…')` 保持） */
export async function assertFeature(deps: FeatureGateDeps, feature: Feature | string): Promise<VerifyResult> {
  return requireFeature(deps, feature);
}
