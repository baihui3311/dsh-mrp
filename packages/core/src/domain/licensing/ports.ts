/**
 * 鉴权抽象 —— `05` §5.1（A-01）。
 *
 * 本轮**只留接口，不实现**（鉴权实现是后半段）。
 * 领域层只认 `VerifyResult`，不认 key 也不认 license 文件。
 */

/** 功能位枚举 —— 唯一的功能开关来源，业务代码只引用它 */
export type Feature =
  | 'mcp'
  | 'erp-adapter'
  | 'open-api'
  | 'webhook'
  | 'scheduled-run'
  | 'multi-org'
  | 'ai-suggestion'
  | 'plan-execution';

export type ProductLine = 'mrp' | 'rolling';
export type Edition = 'personal' | 'enterprise';

/** 许可状态 —— §1.3 七态 + `invalid`（凭证无效），共 8 值 */
export type LicenseStatus =
  | 'not-activated'
  | 'active'
  | 'renewing'
  | 'grace'
  | 'expired'
  | 'revoked'
  | 'transfer-pending'
  | 'invalid';

export interface Entitlement {
  readonly line: ProductLine;
  readonly enabled: boolean;
  readonly features: readonly Feature[];
  readonly since?: Date;
}

export interface Limits {
  readonly orgLimit: number;
  readonly userLimit: number;
  readonly snapshotRetention: number;
  readonly instanceLimit: number;
}

export interface VerifyInput {
  readonly now: Date;
  readonly productLine: ProductLine;
  readonly requiredFeatures: readonly Feature[];
  readonly currentOrgCount: number;
  readonly currentUserCount: number;
  readonly currentInstanceCount: number;
  readonly machineFingerprint?: string;
  readonly hostDomain?: string;
}

export interface VerifyResult {
  readonly status: LicenseStatus;
  readonly edition: Edition;
  readonly entitlements: readonly Entitlement[];
  readonly limits: Limits;
  readonly expiresAt?: Date;
  readonly graceEndsAt?: Date;
  readonly renewDueAt?: Date;
  /** 是否只读（expired / revoked / transfer-pending / not-activated 为真） */
  readonly readOnly: boolean;
  readonly reasonCode: string;
  readonly reasonMessage: string;
}

/** 唯一对外接口：领域层与应用层只依赖它 */
export interface LicenseVerifier {
  verify(input: VerifyInput): Promise<VerifyResult>;
}

/** 四个用户拍板数值 */
export const LICENSE_GRACE_DAYS = 14;
export const LICENSE_RENEW_INTERVAL_DAYS = 7;
export const LICENSE_TRANSFER_LIMIT_PER_YEAR = 3;
export const LICENSE_CONCURRENT_ACTIVATIONS = 1;

/**
 * 本轮未接入鉴权实现时的**诚实默认**：个人版本地部署、无许可记录。
 * 不伪造「已激活」，界面据此渲染「未激活」并给出说明。
 */
export function unverifedResult(now: Date): VerifyResult {
  return {
    status: 'not-activated',
    edition: 'personal',
    entitlements: [],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'LICENSE_NOT_IMPLEMENTED',
    reasonMessage: '鉴权实现属本阶段后半段，当前未接入许可校验。',
    expiresAt: undefined,
    graceEndsAt: undefined,
    renewDueAt: undefined,
    ...(now ? {} : {}),
  };
}
