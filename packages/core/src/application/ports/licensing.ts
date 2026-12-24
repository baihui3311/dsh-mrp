/**
 * 鉴权端口 —— `05` §5.1。由数据层 / 接入层实现并注入到 core。
 * **领域层不直接发 HTTP、不直接读文件。**
 */
import type { LicenseStatus, VerifyResult } from '../../domain/licensing/ports';
import type { LocalLicenseState } from '../../domain/licensing/stateMachine';
import type { MachineComponents } from '../../domain/licensing/machineFingerprint';

/* ───────────── 本地许可态读取 ───────────── */

export interface LocalLicenseSnapshot {
  readonly record: LocalLicenseState | null;
  readonly edition: 'personal' | 'enterprise';
  readonly entitlements: readonly {
    readonly line: 'mrp' | 'rolling';
    readonly enabled: boolean;
    readonly features: readonly string[];
  }[];
  readonly limits: {
    readonly orgLimit: number;
    readonly userLimit: number;
    readonly snapshotRetention: number;
    readonly instanceLimit: number;
  };
  readonly transferLimit: number;
  readonly transferUsed: number;
  readonly expiresAt: Date | null;
}

export interface LicenseStateReader {
  read(): Promise<LocalLicenseSnapshot>;
  /**
   * 写入本地许可态（激活 / 续期 / 换机成功后）；**验签失败时不得调用**。
   * 可选第二参数：与本次写入同事务落一条 `license_event`。
   */
  write(
    snapshot: LocalLicenseSnapshot,
    event?: {
      readonly eventType: string;
      readonly reasonCode: string | null;
      readonly reasonMessage: string | null;
      readonly occurredAt: string;
      readonly serverTime: string | null;
      /** 实现方可携带额外上下文字段（如 credential） */
      readonly [key: string]: unknown;
    },
  ): Promise<void>;
  /** 追加本地许可事件流水（最近 1000 条） */
  appendEvent(event: {
    readonly eventType: string;
    readonly fromStatus: LicenseStatus | null;
    readonly toStatus: LicenseStatus | null;
    readonly reasonCode: string | null;
    readonly reasonMessage: string | null;
    readonly occurredAt: string;
    readonly serverTime: string | null;
  }): Promise<void>;
}

/* ───────────── 个人版：key-portal 联网能力 ───────────── */

export interface ActivateRequest {
  readonly key: string;
  readonly machineFingerprint: string;
  readonly fingerprintComponents: MachineComponents;
  readonly clientVersion: string;
  readonly productLine: 'mrp' | 'rolling';
  readonly requestedAt: string;
  /** `SHA-256(key + "|" + machineFingerprint)` 前 32 位十六进制；有效期 24 小时 */
  readonly idempotencyKey: string;
}

export interface RenewRequest {
  readonly activationId: string;
  readonly key: string;
  readonly machineFingerprint: string;
  readonly fingerprintComponents: MachineComponents;
  readonly clientVersion: string;
  readonly lastRenewDueAt: string;
  readonly requestedAt: string;
  /** `SHA-256(key + "|" + machineFingerprint + "|" + lastRenewDueAt)` 前 32 位；有效期 8 天 */
  readonly idempotencyKey: string;
}

export type TransferReasonCode = 'REINSTALL' | 'NEW_HARDWARE' | 'DEVICE_LOST' | 'OTHER';
export type TransferApprovalMode = 'AUTO' | 'MANUAL' | 'REINSTALL_EXEMPT';
export type TransferStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface TransferRequest {
  readonly activationId: string;
  readonly key: string;
  readonly oldMachineFingerprint: string;
  readonly newMachineFingerprint: string;
  readonly newFingerprintComponents: MachineComponents;
  readonly reasonCode: TransferReasonCode;
  readonly reasonText: string;
  readonly requestedAt: string;
  /** `SHA-256("transfer|" + activationId + "|" + newMachineFingerprint)`；不重复扣减次数 */
  readonly idempotencyKey: string;
}

/** 激活 / 续期响应（`05` §1.4.1 / §1.4.2）。**必须带 `signature`，客户端验签后才允许写入** */
export interface ActivationResponse {
  readonly activationId: string;
  readonly keyId: string;
  readonly status: string;
  readonly edition: 'personal' | 'enterprise';
  readonly entitlements: readonly {
    readonly line: 'mrp' | 'rolling';
    readonly enabled: boolean;
    readonly features: readonly string[];
  }[];
  readonly limits: {
    readonly orgLimit: number;
    readonly userLimit: number;
    readonly snapshotRetention: number;
    readonly instanceLimit: number;
  };
  readonly renewIntervalDays: number;
  readonly renewDueAt: string;
  readonly graceDays: number;
  readonly graceEndsAt: string;
  readonly serverTime: string;
  readonly transferRemaining: number;
  readonly signature: string;
  readonly kid: string;
  readonly renewalId?: string;
  readonly revokedAt?: string;
  /**
   * docs/90 · C-8（决策 5 已采纳）：**激活时记录的组件比对基线**，随激活 / 续期响应下发。
   *
   * 客户端把它存进 `license` 表的 `machine_*` 六列（迁移 0012），用途只有一个：
   * 向用户**解释**门户给出的豁免结论与证据（「5 个硬件分量里对上了 4 个，所以算重装不扣次数」）。
   *
   * **豁免判定权在门户侧**（`isReinstallExempt` 在 `apps/key-portal/server/activation.ts` 算），
   * 客户端**不得**自行判定豁免 —— 只展示结论。旧门户不带该字段时为 `undefined`，
   * 客户端按「基线不可用」处理并如实标注，**不伪造**基线。
   */
  readonly components?: MachineComponents | null;
}

export interface TransferResponse {
  readonly transferId: string;
  readonly approvalMode: TransferApprovalMode;
  readonly status: TransferStatus;
  readonly transferRemaining: number;
  readonly newActivation: ActivationResponse | null;
  readonly signature: string;
  readonly kid: string;
}

export interface ActivationClient {
  activate(req: ActivateRequest): Promise<ActivationResponse>;
  renew(req: RenewRequest): Promise<ActivationResponse>;
  transfer(req: TransferRequest): Promise<TransferResponse>;
  /** 响应签名校验（§1.4.5）。验签失败 → 拒绝写入本地许可态并告警 */
  verifyResponseSignature(response: Record<string, unknown>, signature: string, kid: string): boolean;
}

/* ───────────── 企业版：license 文件读取 ───────────── */

export interface LoadedLicenseFile {
  readonly rawContent: string;
  readonly loadedByAccountId: string | null;
}

export interface LicenseFileStore {
  load(): Promise<LoadedLicenseFile | null>;
  save(file: LoadedLicenseFile): Promise<void>;
}

/* ───────────── 统一调用点 ───────────── */

export interface LicenseGuardContext {
  readonly verify: VerifyResult;
}
