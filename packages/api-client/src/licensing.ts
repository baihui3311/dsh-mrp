/**
 * 许可与鉴权契约 —— 全部来自 `05-鉴权方案设计.md` §5.1（ports.ts）与 §3.3（客户端 4 张表）。
 * 本文件是「类型化接口契约」，不是实现；表要到工程骨架阶段才建（`10` 章 M-15）。
 */

/* ───────────── §5.1 领域层抽象（唯一对外接口） ───────────── */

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
  | 'not-activated' // 未激活
  | 'active' // 已激活
  | 'renewing' // 续期中
  | 'grace' // 宽限期
  | 'expired' // 已过期（只读）
  | 'revoked' // 已吊销（只读）
  | 'transfer-pending' // 已换机（只读）
  | 'invalid'; // 凭证无效（企业版验签失败 / 个人版响应验签失败）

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
  /** 判定依据的错误码，供 UI 与日志使用 */
  readonly reasonCode: string;
  readonly reasonMessage: string;
}

export interface LicenseVerifier {
  verify(input: VerifyInput): Promise<VerifyResult>;
}

/* ───────────── §1.3 只读降级口径（界面文案必须体现） ───────────── */

/** 任何状态下数据都可读、可导出、可备份；只限制「能不能继续写」 */
export interface DataAccess {
  readonly readable: boolean;
  readonly writable: boolean;
  readonly exportable: boolean;
  readonly backupable: boolean;
}

/* ───────────── §3.3.1 `license` 表 ───────────── */

export type CredentialType = 'personal-key' | 'enterprise-license';
export type LicenseKind = 'free-activation' | 'subscription';

export interface LicenseRow {
  licenseId: string;
  credentialType: CredentialType;
  edition: Edition;
  licenseKind: LicenseKind;
  status: LicenseStatus;
  keyId: string | null;
  keyDigest: string | null;
  activationId: string | null;
  machineFingerprint: string | null;
  /**
   * docs/90 · C-8（决策 5）：**激活时记录的组件比对基线**（服务端 `license` 表 `machine_*` 六列，
   * 迁移 0012；与门户 `activation_record` 逐列对应）。
   *
   * 用途只有一个：向用户**解释**门户给出的换机豁免结论与证据
   * （「5 个硬件分量里对上了几个，为什么这次算重装不扣次数」）。
   * 全部为 `null` = 基线不可得，界面必须如实标注，**不得**用当前硬件冒充基线。
   * **客户端不自行判定豁免** —— 判定权在门户侧（决策 5）。
   */
  machinePlatform: string | null;
  machineArch: string | null;
  machineCpuModel: string | null;
  machineCpuCores: number | null;
  machineDiskSerial: string | null;
  machineHostname: string | null;
  orgLimit: number;
  userLimit: number;
  snapshotRetention: number;
  instanceLimit: number;
  notBefore: string | null;
  expiresAt: string | null;
  /** 续期周期天数：个人版来自 key-portal（7）；企业版恒为 0（不联网） */
  renewIntervalDays: number;
  /** 宽限天数：个人版 14；企业版来自 license 的 graceDays（默认 30） */
  graceDays: number;
  lastSuccessHeartbeatAt: string | null;
  renewDueAt: string | null;
  graceEndsAt: string | null;
  lastServerTime: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  transferLimit: number;
  transferUsed: number;
  responseSignature: string | null;
  signatureKid: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ───────────── §3.3.2 `license_entitlement` 表 ───────────── */

export interface LicenseEntitlementRow {
  entitlementId: string;
  licenseId: string;
  line: ProductLine;
  enabled: boolean;
  /** 逗号分隔的 feature 列表 */
  features: string;
  createdAt: string;
  updatedAt: string;
}

/* ───────────── §3.3.3 `license_event` 表 ───────────── */

export type LicenseEventType =
  | 'activate'
  | 'renew-success'
  | 'renew-fail'
  | 'enter-grace'
  | 'enter-expired'
  | 'revoked-received'
  | 'transfer-initiated'
  | 'transfer-approved'
  | 'transfer-rejected'
  | 'fingerprint-drift'
  | 'clock-skew'
  | 'signature-verify-fail'
  | 'license-loaded'
  | 'license-verify-fail';

export interface LicenseEventRow {
  eventId: string;
  licenseId: string;
  eventType: LicenseEventType;
  fromStatus: LicenseStatus | null;
  toStatus: LicenseStatus | null;
  reasonCode: string | null;
  reasonMessage: string | null;
  occurredAt: string;
  serverTime: string | null;
  clientIp: string | null;
  requestId: string | null;
  createdAt: string;
}

/** §3.3.3 保留期：最近 1000 条 */
export const LICENSE_EVENT_RETENTION = 1000;

/* ───────────── §3.3.4 `license_file` 表（企业版） ───────────── */

export type LicenseFileVerifyResult =
  | 'passed' // 通过
  | 'signature-failed' // 验签失败
  | 'malformed' // 格式错误
  | 'expired' // 已过期
  | 'not-yet-valid'; // 未生效

export type BindMode = 'none' | 'domain' | 'machine' | 'instance';

export interface LicenseFileRow {
  fileId: string;
  licenseId: string;
  licId: string;
  kid: string;
  signatureAlgorithm: 'EdDSA';
  /** JWS 紧凑序列化的完整字符串（header.payload.signature） */
  rawContent: string;
  /** payload 的 JSON 文本 */
  payload: string;
  signature: string;
  verifyResult: LicenseFileVerifyResult;
  verifiedAt: string;
  loadedByAccountId: string | null;
  createdAt: string;
}

/** §4.1 license payload（企业版） */
export interface LicensePayload {
  licId: string;
  licVersion: number;
  customerName: string;
  customerCode: string;
  edition: 'enterprise';
  entitlements: readonly Entitlement[];
  limits: Limits;
  notBefore: string;
  notAfter: string;
  /** 默认 30 */
  graceDays: number;
  bindMode: BindMode;
  bindValue: string | null;
  issuer: string;
}

/* ───────────── §1.4 激活 / 续期 / 换机 错误码 ───────────── */

export type ActivationErrorCode =
  | 'KEY_FORMAT_INVALID' // 400
  | 'KEY_NOT_FOUND' // 404
  | 'MACHINE_LIMIT_EXCEEDED' // 409，给出换机入口
  | 'KEY_ALREADY_ACTIVATED' // 409，幂等命中视为成功
  | 'KEY_REVOKED' // 403
  | 'KEY_EXPIRED' // 403
  | 'LINE_NOT_ENTITLED' // 403
  | 'ROLLING_REQUIRES_MRP' // 403
  | 'CLIENT_VERSION_TOO_OLD' // 403，强制升级
  | 'CLOCK_SKEW_DETECTED' // 403
  | 'RATE_LIMITED'; // 429，按 Retry-After

export const ACTIVATION_ERROR_HTTP: Readonly<Record<ActivationErrorCode, number>> = {
  KEY_FORMAT_INVALID: 400,
  KEY_NOT_FOUND: 404,
  MACHINE_LIMIT_EXCEEDED: 409,
  KEY_ALREADY_ACTIVATED: 409,
  KEY_REVOKED: 403,
  KEY_EXPIRED: 403,
  LINE_NOT_ENTITLED: 403,
  ROLLING_REQUIRES_MRP: 403,
  CLIENT_VERSION_TOO_OLD: 403,
  CLOCK_SKEW_DETECTED: 403,
  RATE_LIMITED: 429,
};

/* ───────────── §1.4 换机原因码与审批模式 ───────────── */

export type TransferReasonCode = 'REINSTALL' | 'NEW_HARDWARE' | 'DEVICE_LOST' | 'OTHER';
export type TransferApprovalMode = 'AUTO' | 'MANUAL' | 'REINSTALL_EXEMPT';
export type TransferApprovalStatus = 'pending' | 'approved' | 'rejected';

/** §1.2 机器指纹的 5 个分量（不采 MAC） */
export interface MachineComponents {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  diskSerial: string;
  hostname: string;
}

/** 指纹 = SHA-256(machineId) 前 32 位十六进制小写 */
export type MachineFingerprint = string;

export interface TransferRequestRow {
  transferId: string;
  fromActivationId: string;
  fromFingerprint: MachineFingerprint;
  toFingerprint: MachineFingerprint;
  toComponents: MachineComponents;
  reasonCode: TransferReasonCode;
  reasonMessage: string | null;
  approvalMode: TransferApprovalMode;
  approvalStatus: TransferApprovalStatus;
  /** 本年剩余换机次数 */
  remainingTransfers: number;
  consumed: boolean;
  createdAt: string;
}

/** §1.4.1 重装豁免：原因码 REINSTALL 且 5 个硬件分量中 4 个一致（仅 machineId 变） */
export const REINSTALL_EXEMPT_MATCH_THRESHOLD = 4;

/**
 * 参与重装豁免比对的 5 个硬件分量。
 *
 * 口径说明（需决策）：`05` §1.2 把「5 个分量」列为 machineId / platform+arch / cpuModel+cpuCores /
 * diskSerial / hostname；AUTH-03 的字段清单又写作「平台 / 架构 / CPU 型号 / CPU 核数 / 磁盘序列号 /
 * 主机名」（实为 6 个值）。本实现取**排除 hostname** 的 5 个硬件量（§1.2 标注 hostname「用户可改」），
 * 与「5 个分量中 4 个一致」自洽。若口径应为含 hostname 的 6 选 4，需改本常量。
 */
export const TRANSFER_COMPONENT_KEYS = [
  'platform',
  'arch',
  'cpuModel',
  'cpuCores',
  'diskSerial',
] as const;

export type TransferComponentKey = (typeof TRANSFER_COMPONENT_KEYS)[number];

/** 统计新旧机器在参与比对的分量上有多少项一致 */
export function countComponentMatches(
  from: MachineComponents,
  to: MachineComponents,
): number {
  return TRANSFER_COMPONENT_KEYS.reduce(
    (acc, key) => (from[key] === to[key] ? acc + 1 : acc),
    0,
  );
}

/* ───────────── 四个用户拍板数值（必须落到界面文案） ───────────── */

export const LICENSE_GRACE_DAYS = 14;
export const LICENSE_RENEW_INTERVAL_DAYS = 7;
export const LICENSE_TRANSFER_LIMIT_PER_YEAR = 3;
export const LICENSE_CONCURRENT_ACTIVATIONS = 1;
