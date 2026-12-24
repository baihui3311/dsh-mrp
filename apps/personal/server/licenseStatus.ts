/**
 * 许可状态 —— 装配 `PersonalKeyLicenseVerifier` 后的**真实**校验结果。
 *
 * 之前这里返回硬编码的「未接入」载荷；现在读本地 `license` 表并按 §1.3 状态机判定。
 * **不伪造「已激活」，也不假装已验签**：无激活记录时状态就是 `not-activated`。
 */
import type { LicenseVerifier, VerifyInput, VerifyResult } from '@mrp/core';

export interface LicenseStatusPayload {
  readonly status: string;
  readonly edition: string;
  readonly readOnly: boolean;
  readonly entitlements: readonly unknown[];
  readonly limits: { orgLimit: number; userLimit: number; snapshotRetention: number; instanceLimit: number };
  readonly expiresAt: string | null;
  readonly renewDueAt: string | null;
  readonly graceEndsAt: string | null;
  readonly reasonCode: string;
  readonly reasonMessage: string;
  readonly transferRemaining: number;
  readonly serverTime: string | null;
  /** 界面契约：verify / license / entitlements / licenseFile */
  readonly verify: VerifyResult;
  readonly license: null;
  readonly licenseFile: null;
}

/**
 * 兼容旧装配（`ServerDeps.licenseStatus`）：用注入的 verifier 出真实结果。
 * 装配了 `licensing` 时路由走 `packages/server/src/routes/licensing.ts`，本函数不参与。
 */
export function createLicenseStatus(
  verifier: LicenseVerifier,
  options: { readonly now?: () => Date } = {},
): () => Promise<LicenseStatusPayload> {
  const now = options.now ?? (() => new Date());
  return async () => {
    const input: VerifyInput = {
      now: now(),
      productLine: 'mrp',
      requiredFeatures: [],
      currentOrgCount: 1,
      currentUserCount: 1,
      currentInstanceCount: 1,
    };
    const verify = await verifier.verify(input);
    return {
      status: verify.status,
      edition: verify.edition,
      readOnly: verify.readOnly,
      entitlements: verify.entitlements,
      limits: verify.limits,
      expiresAt: verify.expiresAt ? verify.expiresAt.toISOString() : null,
      renewDueAt: verify.renewDueAt ? verify.renewDueAt.toISOString() : null,
      graceEndsAt: verify.graceEndsAt ? verify.graceEndsAt.toISOString() : null,
      reasonCode: verify.reasonCode,
      reasonMessage: verify.reasonMessage,
      transferRemaining: 0,
      serverTime: null,
      verify,
      license: null,
      licenseFile: null,
    };
  };
}
