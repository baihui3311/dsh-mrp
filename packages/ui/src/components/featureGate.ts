/**
 * 前端功能位判定（docs/95 · item 25）。
 *
 * 与 `@mrp/core` 的 `hasFeature` 同语义，但**落在界面层、只依赖 `@mrp/api-client` 的类型**：
 * 屏与壳**禁止 import `@mrp/core` 桶**（会拖入 `node:crypto` 导致浏览器整页卸载）。
 * 判的是 `entitlements[].features` 功能位集合，不写 `edition === '...'` 版本分支 ——
 * 标准版档案（`['mcp','ai-suggestion']`）与未签该功能位的企业版许可自然判为 `false`。
 */
import type { Feature, ProductLine, VerifyResult } from '@mrp/api-client';

/**
 * 指定产品线的启用授权中是否包含某功能位。
 * `verify` 为 `null` / `undefined`（快照尚未取到）时返回 `false`；
 * 界面是否需要因「快照未取到」而放行，由调用方按 `editionGate` 缺信息不误关口径另行决定。
 *
 * 与 `@mrp/core`（`application/guards/licensing.ts` 的 `hasFeature`）**逐行同语义**：
 * 先用 `.find` 取该产品线的**首条** entitlement（当前领域不变量为每 line 单条授权），
 * 再判 `entitlement.enabled` 与 `features.includes(feature)`；即便未来出现同 line 多行，也不与 core 分叉。
 */
export function hasFeature(
  verify: Pick<VerifyResult, 'entitlements'> | null | undefined,
  line: ProductLine,
  feature: Feature,
): boolean {
  if (!verify) return false;
  const entitlement = verify.entitlements.find((e) => e.line === line);
  if (!entitlement || !entitlement.enabled) return false;
  return entitlement.features.includes(feature);
}
