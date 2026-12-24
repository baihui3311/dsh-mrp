/**
 * 许可与鉴权端点签名 —— 路径来自 `10` 章 §3（AUTH-01–04 契约对象）与 `05` §1.4。
 * 服务端实现**已建**：个人版 `apps/personal/server/`（激活 / 续期 / 换机 / 许可状态 / 会话），
 * 厂商侧 `apps/key-portal/server/`（签发与激活记录，开发期本机 8790）。
 * （docs/92 · 决策 20：原头注写「实现依赖服务端，工程骨架阶段才建」，属过时陈述。）
 */

import { clearSessionToken, setSessionToken } from './client';
import type { ApiClient } from './client';
import type { SessionInfo } from './mrp';
import type {
  ActivationErrorCode,
  LicenseEntitlementRow,
  LicenseEventRow,
  LicenseFileRow,
  LicenseRow,
  MachineComponents,
  MachineFingerprint,
  TransferApprovalMode,
  TransferApprovalStatus,
  TransferReasonCode,
  VerifyResult,
} from './licensing';

/* ───────────── AUTH-01 · 个人版 key 激活与续期 ───────────── */

export interface ActivateRequest {
  /** 52 字符，格式 BH-<LINE>-<YYYY>-<BODY>-<CHK>；界面不得暗示其内含有效期/产品线语义 */
  key: string;
  machineFingerprint: MachineFingerprint;
  components: MachineComponents;
  clientVersion: string;
}

export interface ActivateResponse {
  activationId: string;
  keyId: string;
  status: string;
  edition: string;
  entitlements: readonly LicenseEntitlementRow[];
  limits: {
    orgLimit: number;
    userLimit: number;
    snapshotRetention: number;
    instanceLimit: number;
  };
  renewIntervalDays: number;
  renewDueAt: string;
  graceDays: number;
  graceEndsAt: string;
  serverTime: string;
  /** 本年剩余换机次数（初值 3） */
  remainingTransfers: number;
  /** Ed25519 响应签名，客户端必须验签后才允许写入 */
  responseSignature: string;
  kid: string;
  /** §1.4：并发上限 1 台 */
  activatedMachineCount: number;
}

export interface RenewRequest {
  activationId: string;
  machineFingerprint: MachineFingerprint;
  clientTime: string;
}

export interface RenewResponse {
  status: string;
  renewDueAt: string;
  graceEndsAt: string;
  serverTime: string;
  renewCount: number;
  responseSignature: string;
  kid: string;
}

export interface ActivationFailure {
  code: ActivationErrorCode;
  message: string;
  /** RATE_LIMITED 时按 Retry-After 退避 */
  retryAfterSeconds?: number;
  /** MACHINE_LIMIT_EXCEEDED 时给出换机入口 */
  transferEntryAvailable?: boolean;
}

export interface ActivationApi {
  activate(req: ActivateRequest): Promise<ActivateResponse>;
  renew(req: RenewRequest): Promise<RenewResponse>;
  transfer(req: TransferRequest): Promise<TransferResponse>;
}

export function createActivationApi(client: ApiClient): ActivationApi {
  return {
    activate: (req) => client.request<ActivateResponse>('/api/v1/activation/activate', { method: 'POST', body: req }),
    renew: (req) => client.request<RenewResponse>('/api/v1/activation/renew', { method: 'POST', body: req }),
    transfer: (req) => client.request<TransferResponse>('/api/v1/activation/transfer', { method: 'POST', body: req }),
  };
}

/* ───────────── AUTH-03 · 个人版换机申请 ───────────── */

export interface TransferRequest {
  fromActivationId: string;
  fromFingerprint: MachineFingerprint;
  toFingerprint: MachineFingerprint;
  toComponents: MachineComponents;
  reasonCode: TransferReasonCode;
  reasonMessage: string;
  /** 幂等键 = SHA-256("transfer"|activationId|newFingerprint)，不重复扣减次数 */
  idempotencyKey: string;
}

export interface TransferResponse {
  transferId: string;
  approvalMode: TransferApprovalMode;
  approvalStatus: TransferApprovalStatus;
  remainingTransfers: number;
  consumed: boolean;
  responseSignature: string;
  kid: string;
}

/* ───────────── AUTH-02 · 许可状态 ───────────── */

export interface LicenseStatusResponse {
  verify: VerifyResult;
  license: LicenseRow | null;
  entitlements: readonly LicenseEntitlementRow[];
  /** 企业版额外：license 文件信息 */
  licenseFile: LicenseFileRow | null;
  serverTime: string | null;
}

export interface LicenseApi {
  getStatus(): Promise<LicenseStatusResponse>;
  /** 本地许可事件流水，最近 1000 条 */
  listEvents(limit?: number): Promise<readonly LicenseEventRow[]>;
}

export function createLicenseApi(client: ApiClient): LicenseApi {
  return {
    getStatus: () => client.request<LicenseStatusResponse>('/api/v1/license'),
    listEvents: (limit = 1000) =>
      client.request<readonly LicenseEventRow[]>(`/api/v1/license/events?limit=${limit}`),
  };
}

/* ───────────── AUTH-04 · 企业版 license 导入与校验 ───────────── */

export interface LicenseImportRequest {
  /** JWS 紧凑序列化 header.payload.signature */
  rawContent: string;
  loadedByAccountId: string;
}

export interface LicenseImportResponse {
  file: LicenseFileRow;
  verify: VerifyResult;
}

export interface LicenseFileApi {
  importFile(req: LicenseImportRequest): Promise<LicenseImportResponse>;
}

export function createLicenseFileApi(client: ApiClient): LicenseFileApi {
  return {
    importFile: (req) => client.request<LicenseImportResponse>('/api/v1/license/import', { method: 'POST', body: req }),
  };
}

/* ───────────── MRP-01 · 会话 ───────────── */

export interface AuthApi {
  status(): Promise<import('./mrp').AuthStatus>;
  login(req: import('./mrp').LoginRequest): Promise<import('./mrp').SessionInfo>;
  setup(req: import('./mrp').SetupRequest): Promise<import('./mrp').SessionInfo>;
  logout(): Promise<void>;
  session(): Promise<import('./mrp').SessionInfo>;
}

export function createAuthApi(client: ApiClient): AuthApi {
  return {
    status: () => client.request('/api/v1/auth/status'),
    // docs/71：login/setup 响应携带会话令牌，客户端存下并随请求经 `x-session` 出示
    login: async (req) => {
      const session = await client.request<SessionInfo>('/api/v1/auth/login', { method: 'POST', body: req });
      if (session.token) setSessionToken(session.token);
      return session;
    },
    setup: async (req) => {
      const session = await client.request<SessionInfo>('/api/v1/auth/setup', { method: 'POST', body: req });
      if (session.token) setSessionToken(session.token);
      return session;
    },
    logout: async () => {
      // docs/71：服务端按请求令牌删除会话行（真正失效）；本地令牌一并清除
      await client.request<void>('/api/v1/auth/logout', { method: 'POST' });
      clearSessionToken();
    },
    session: () => client.request('/api/v1/session'),
  };
}
