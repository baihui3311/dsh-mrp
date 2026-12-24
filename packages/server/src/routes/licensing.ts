/**
 * 许可路由 —— `05` §1.4 / §4.3 / A-06 / A-08。
 *
 * 接入层**允许**知道「个人版 / 企业版」与「key / license」（§5.2 分层表）；
 * 这里只做路由 / 参数校验 / 错误码映射，**不含业务规则**。
 *
 * 关键口径：
 *  - `POST /activation/*` **必须**先过本地 key 格式 / CRC 预检（`@mrp/core` 的 keyFormat 领域规则），
 *    格式错误直接 `400 KEY_FORMAT_INVALID`，**不调用门户、不消耗服务端配额**（§1.1 / §1.8）。
 *  - 门户返回的响应**必须验签通过**才允许写入本地许可态（§1.4.5）；验签失败拒绝写入并告警。
 *  - key-portal **已实现**（`apps/key-portal/server/activation.ts` 提供 `activate` / `renew` /
 *    `transfer` / `status` 四端点，开发期本机 8790）。连不上门户属**运行环境**问题（门户没起），
 *    不是「没实现」；此时激活 / 续期 / 换机会以**真实的连接错误**失败，
 *    这里**如实透出错误**，绝不合成「已激活」。
 *    （docs/92 · 决策 20 订正：原文写「key-portal 本轮尚未实现（下一任务）」，与实盘不符。）
 */
import type {
  ActivationClient,
  ActivationErrorCode,
  ActivationResponse,
  LicenseStateReader,
  LocalLicenseSnapshot,
  MachineComponents,
  ProductLine,
  TransferRequest,
  TransferReasonCode,
  VerifyInput,
  VerifyResult,
  LicenseVerifier,
} from '@mrp/core';
import { ACTIVATION_ERROR_HTTP, ActivationError, DomainError } from '@mrp/core';
import { validateKeyFormat, KEY_FORMAT_ERROR_TEXT } from '@mrp/core';
import type { Router } from '../http/router';
import { HttpError, redactInternalError, redactUnexpectedErrorMessage } from '../http/router';
import { appendAudit, type AuditTrail } from './audit';

/* ───────────── 读取端口（结构化兼容 `@mrp/data` 的许可仓储） ───────────── */

export interface LicenseRowView {
  readonly licenseId: string;
  readonly credentialType: string;
  readonly edition: string;
  readonly licenseKind: string;
  readonly status: string;
  readonly keyId: string | null;
  readonly keyDigest: string | null;
  readonly activationId: string | null;
  readonly machineFingerprint: string | null;
  /**
   * docs/90 · C-8（决策 5）：激活时记录的**组件比对基线**（迁移 0012 的 `machine_*` 六列，
   * 与门户 `activation_record` 逐列对应）。`null` = 基线不可得（旧库 / 未激活 / 旧门户没下发）。
   * 接口只把它**透出给客户端展示**；豁免判定权在门户侧。
   */
  readonly machinePlatform: string | null;
  readonly machineArch: string | null;
  readonly machineCpuModel: string | null;
  readonly machineCpuCores: number | null;
  readonly machineDiskSerial: string | null;
  readonly machineHostname: string | null;
  readonly orgLimit: number;
  readonly userLimit: number;
  readonly snapshotRetention: number;
  readonly instanceLimit: number;
  readonly notBefore: string | null;
  readonly expiresAt: string | null;
  readonly renewIntervalDays: number;
  readonly graceDays: number;
  readonly lastSuccessHeartbeatAt: string | null;
  readonly renewDueAt: string | null;
  readonly graceEndsAt: string | null;
  readonly lastServerTime: string | null;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
  readonly transferLimit: number;
  readonly transferUsed: number;
  readonly responseSignature: string | null;
  readonly signatureKid: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LicenseEntitlementView {
  readonly entitlementId: string;
  readonly licenseId: string;
  readonly line: string;
  readonly enabled: boolean;
  readonly features: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LicenseEventView {
  readonly eventId: string;
  readonly licenseId: string;
  readonly eventType: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly reasonCode: string | null;
  readonly reasonMessage: string | null;
  readonly occurredAt: string;
  readonly serverTime: string | null;
  readonly clientIp: string | null;
  readonly requestId: string | null;
  readonly createdAt: string;
}

export interface LicenseFileView {
  readonly fileId: string;
  readonly licenseId: string;
  readonly licId: string;
  readonly kid: string;
  readonly signatureAlgorithm: string;
  readonly rawContent: string;
  readonly payload: string;
  readonly signature: string;
  readonly verifyResult: string;
  readonly verifiedAt: string;
  readonly loadedByAccountId: string | null;
  readonly createdAt: string;
}

export interface LicenseReadPort {
  findCurrent(): LicenseRowView | undefined;
  listEntitlements(licenseId: string): readonly LicenseEntitlementView[];
  /** 本地事件流水，最新在前，最多 `limit` 条（§3.3.3 保留 1000 条） */
  listEvents(licenseId: string, limit: number): readonly LicenseEventView[];
  listLicenseFiles(licenseId: string): readonly LicenseFileView[];
}

export interface MachineIdentity {
  readonly machineId: string;
  readonly fingerprint: string;
  readonly components: MachineComponents;
}

export interface LicensingDeps {
  readonly verifier: LicenseVerifier;
  readonly stateReader: LicenseStateReader;
  readonly repos: LicenseReadPort;
  /** 个人版注入 key-portal 客户端；企业版不联网，传 `null`（此时激活类接口 501） */
  readonly activationClient: ActivationClient | null;
  readonly machineIdentity: () => MachineIdentity;
  readonly clientVersion: string;
  readonly clock: { now(): Date };
  readonly hasher: { sha256Hex(input: string): string };
  /** 事件条数上限，默认 1000（§3.3.3） */
  readonly eventLimit?: number;
  /** 把已验签的激活响应落库（默认走 `stateReader.write`） */
  readonly persistActivation?: (response: ActivationResponse, eventType: string, keyDigest: string) => Promise<void>;
  /**
   * 本地许可态发生变化后的回调（激活 / 续期 / 换机 / **降级**）。
   * 宿主应用据此**立即失效**内存许可态缓存——§1.4.2 要求「立即降级」，
   * 不能等 30 秒兜底刷新。
   */
  readonly onStateChanged?: () => void;
  /**
   * docs/97 · M3 · A-11：许可写端点（激活 / 续期 / 换机）的业务审计落点
   * （`audit_log`；许可库另有 `license_event` / `license_file` 原生流水）。
   * 两版装配由 `buildRouter` 自动注入；测试桩可缺省。**不记录 key 明文 / 摘要**。
   */
  readonly audit?: AuditTrail;
}

export const LICENSE_EVENT_LIMIT = 1000;

const DEFAULT_VERIFY_INPUT = (now: Date): VerifyInput => ({
  now,
  productLine: 'mrp',
  requiredFeatures: [],
  currentOrgCount: 1,
  currentUserCount: 1,
  currentInstanceCount: 1,
});

function toIso(value: Date | undefined): string | null {
  return value ? value.toISOString() : null;
}

/** 统一错误映射：门户业务错误按 §1.4.1 的状态码返回；传输层错误如实透出 */
function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof ActivationError) {
    const status = ACTIVATION_ERROR_HTTP[error.code] ?? 500;
    // doc 61 · 机检升级：ActivationError 文本按门户返回的业务原因拼装（不是本仓五个已知领域码的固定中文），
    // 同样先过闸门 —— 中文原因直通不受影响，命中底层/驱动指纹才替换。
    return new HttpError(status, error.code, redactUnexpectedErrorMessage(error.message), {
      ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && (error as { cause?: unknown }).cause;
  const causeText = cause instanceof Error ? cause.message : cause === undefined ? '' : String(cause);
  return new HttpError(
    502,
    'ACTIVATION_PORTAL_UNREACHABLE',
    `key-portal 不可达，激活未完成：${redactUnexpectedErrorMessage(message)}${causeText ? `（${redactUnexpectedErrorMessage(causeText)}）` : ''}`,
    { retryable: true },
  );
}

/**
 * 本地一步（验签 / 落库 / 审计）的失败**不得冠「key-portal 不可达」**（doc 61 · 必须修①）。
 *
 * 缺陷形状：`activate` / `renew` / `transfer` 原先把「门户外呼 + 验签 + 本地 persist + 审计」
 * 全塞进同一个 try，catch 一律走 `toHttpError` ⇒ 本地写失败（库锁、迁移缺列、审计闸门）
 * 会说成「门户不可达、可重试」，把用户支去查网络而真因在本地库；
 * 且 `error.message` 原样进响应体（驱动文案带表名列名）。
 * 已定性的错误（`HttpError` / `DomainError`，含验签失败 403）原样上抛，
 * 只有**未预期**的本地错误才归 500 `INTERNAL` + 脱敏文本，原文写进程标准错误。
 */
async function runLocalStep<T>(phase: string, action: () => Promise<T> | T): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof HttpError || error instanceof DomainError) throw error;
    throw new HttpError(500, 'INTERNAL', redactInternalError(`license-local:${phase}`, error));
  }
}

function idempotencyKey(hasher: { sha256Hex(input: string): string }, input: string): string {
  return hasher.sha256Hex(input).slice(0, 32);
}

/** 门户响应 → 本地许可快照（仅在验签通过后调用） */
export function activationResponseToSnapshot(
  response: ActivationResponse,
  fingerprint: string,
  previous: LocalLicenseSnapshot,
): LocalLicenseSnapshot {
  const serverTime = new Date(response.serverTime);
  const renewDueAt = new Date(response.renewDueAt);
  const graceEndsAt = new Date(response.graceEndsAt);
  const revoked = response.status === 'REVOKED';

  return {
    record: {
      status: revoked ? 'revoked' : 'active',
      renewIntervalDays: response.renewIntervalDays,
      graceDays: response.graceDays,
      lastSuccessHeartbeatAt: serverTime,
      renewDueAt,
      graceEndsAt,
      lastServerTime: serverTime,
      revokedAt: revoked ? new Date(response.revokedAt ?? response.serverTime) : null,
      revokeReason: revoked ? 'key-portal 返回 REVOKED' : null,
      machineFingerprint: fingerprint,
      /**
       * docs/90 · C-8（决策 5）：门户随激活 / 续期响应下发的**组件比对基线**，随快照落库
       * （`license` 表 `machine_*` 六列，迁移 0012）。
       * 旧门户不带该字段 → `undefined` → 数据层按「基线不可得」存 `null`，**不伪造**。
       * 客户端只拿它向用户解释门户给出的豁免结论，**不自行判定豁免**。
       */
      machineComponents: response.components ?? null,
    },
    edition: response.edition,
    entitlements: response.entitlements.map((row) => ({
      line: row.line,
      enabled: row.enabled,
      features: row.features,
    })),
    limits: response.limits,
    transferLimit: previous.transferLimit,
    transferUsed: Math.max(0, previous.transferLimit - response.transferRemaining),
    expiresAt: previous.expiresAt,
  };
}


/**
 * 门户返回「凭证已失效」时**立即把本地许可态置为失效**（§1.4.2 / §1.6）。
 *
 * §1.6：业务错误（4xx，除 429）**不重试**，立即按错误码进入对应状态。
 * §1.4.2：`revokedAt` 出现时客户端据此**立即降级**。
 *
 * 降级口径：只读 + 可导出 + 可备份，**永不删数据**。
 * 本函数只改许可态，不触碰任何业务数据。
 */
async function markCredentialInvalid(
  deps: LicensingDeps,
  code: 'KEY_REVOKED' | 'KEY_EXPIRED',
  message: string,
): Promise<void> {
  const previous = await deps.stateReader.read();
  if (!previous.record) return;
  const now = deps.clock.now();
  const revoked = code === 'KEY_REVOKED';
  await deps.stateReader.write(
    {
      ...previous,
      record: {
        ...previous.record,
        status: revoked ? 'revoked' : 'expired',
        revokedAt: revoked ? now : previous.record.revokedAt,
        // doc 61 · 必须修①：revokeReason / reasonMessage 会随许可状态面回读 ⇒ 落库前过闸门
        revokeReason: revoked ? redactUnexpectedErrorMessage(message) : previous.record.revokeReason,
      },
    },
    {
      eventType: revoked ? 'revoked-received' : 'enter-expired',
      reasonCode: code,
      reasonMessage: redactUnexpectedErrorMessage(message),
      occurredAt: now.toISOString(),
      serverTime: null,
    },
  );
  deps.onStateChanged?.();
}

/** 门户业务错误 → 需要立即降级时先落本地态，再抛给接入层 */
async function rethrowWithDowngrade(deps: LicensingDeps, error: unknown): Promise<never> {
  if (error instanceof ActivationError && (error.code === 'KEY_REVOKED' || error.code === 'KEY_EXPIRED')) {
    await markCredentialInvalid(deps, error.code, error.message);
  }
  throw toHttpError(error);
}

export function registerLicenseRoutes(router: Router, deps: LicensingDeps): void {
  /** 许可写端点审计（只记动作/状态/激活标识，**不落 key 明文或摘要**） */
  const auditLicenseAction = async (
    ctx: import('../http/router').RequestContext,
    action: 'activate' | 'renew' | 'transfer',
    response: unknown,
  ): Promise<void> => {
    if (!deps.audit) return;
    const info = (response ?? {}) as {
      status?: unknown;
      activationId?: unknown;
      keyId?: unknown;
      serverTime?: unknown;
      newActivation?: { activationId?: unknown } | null;
    };
    await appendAudit(deps.audit, {
      orgId: ctx.orgId,
      operator: ctx.operator,
      objectType: `license-${action}`,
      objectId:
        typeof info.activationId === 'string'
          ? info.activationId
          : typeof info.newActivation?.activationId === 'string'
            ? info.newActivation.activationId
            : ctx.orgId,
      beforeValue: null,
      afterValue: {
        action,
        status: info.status ?? null,
        activationId: info.activationId ?? info.newActivation?.activationId ?? null,
        keyId: info.keyId ?? null,
        serverTime: info.serverTime ?? null,
      },
    });
  };
  const eventLimit = deps.eventLimit ?? LICENSE_EVENT_LIMIT;

  const verifyNow = async (): Promise<VerifyResult> =>
    deps.verifier.verify(DEFAULT_VERIFY_INPUT(deps.clock.now()));

  /* ───────────── AUTH-02 · 许可状态 ───────────── */
  router.get('/api/v1/license', async () => {
    const verify = await verifyNow();
    const row = deps.repos.findCurrent();
    const snapshot = await deps.stateReader.read();

    return {
      status: verify.status,
      edition: verify.edition,
      readOnly: verify.readOnly,
      entitlements: row ? deps.repos.listEntitlements(row.licenseId) : [],
      limits: verify.limits,
      expiresAt: toIso(verify.expiresAt),
      renewDueAt: toIso(verify.renewDueAt),
      graceEndsAt: toIso(verify.graceEndsAt),
      reasonCode: verify.reasonCode,
      reasonMessage: verify.reasonMessage,
      transferRemaining: Math.max(0, snapshot.transferLimit - snapshot.transferUsed),
      /** 本地记录的最近一次服务端时间；未联网过则为 null（不伪造） */
      serverTime: row?.lastServerTime ?? null,
      verify,
      license: row ?? null,
      licenseFile: row ? (deps.repos.listLicenseFiles(row.licenseId)[0] ?? null) : null,
    };
  });

  /* ───────────── AUTH-02 · 本地许可事件流水（最新在前，最多 1000 条） ───────────── */
  router.get('/api/v1/license/events', async (ctx) => {
    const row = deps.repos.findCurrent();
    if (!row) return [];
    const requested = Number(ctx.query.get('limit') ?? eventLimit);
    const limit = Math.min(eventLimit, Math.max(1, Number.isFinite(requested) ? requested : eventLimit));
    return deps.repos.listEvents(row.licenseId, limit);
  });

  /* ───────────── AUTH-01 · 激活 / 续期 / 换机 ───────────── */
  const requireClient = (): ActivationClient => {
    if (!deps.activationClient) {
      throw new HttpError(501, 'NOT_IMPLEMENTED', '本部署不联网（企业版），不提供 key 激活 / 续期 / 换机。');
    }
    return deps.activationClient;
  };

  /** 本地 key 格式 / CRC 预检 —— 不通过则**不调用门户**（§1.1） */
  const precheckKey = (raw: unknown): string => {
    const key = typeof raw === 'string' ? raw : '';
    const result = validateKeyFormat(key);
    if (!result.ok || result.error) {
      // docs/70：兜底走通用 UNKNOWN（原因未知不得说成「请输入激活 key」）；原始原因在 details.reason
      throw new HttpError(400, 'KEY_FORMAT_INVALID', KEY_FORMAT_ERROR_TEXT[result.error ?? 'UNKNOWN'], {
        reason: result.error,
        portalCalled: false,
      });
    }
    // §1.4.1：请求体带**完整 key（含分隔符）**，由 key-portal 侧规范化后比对。
    // 本地预检只做判错，**不得**把去分隔符的规范化形式发出去——
    // 门户侧的结构校验按 5 段解析，去分隔符会被判 SEGMENT_COUNT。
    return key.trim();
  };

  const persist = async (
    response: ActivationResponse,
    eventType: string,
    keyDigest: string,
  ): Promise<void> => {
    if (deps.persistActivation) {
      await deps.persistActivation(response, eventType, keyDigest);
      return;
    }
    const previous = await deps.stateReader.read();
    const identity = deps.machineIdentity();
    await deps.stateReader.write(activationResponseToSnapshot(response, identity.fingerprint, previous), {
      eventType,
      reasonCode: 'PORTAL_RESPONSE',
      reasonMessage: `key-portal 返回 ${response.status}`,
      occurredAt: deps.clock.now().toISOString(),
      serverTime: response.serverTime,
      credential: {
        keyId: response.keyId,
        keyDigest,
        activationId: response.activationId,
        responseSignature: response.signature,
        signatureKid: response.kid,
      },
    });
  };

  /** 响应验签（§1.4.5）：不通过则**拒绝写入本地许可态** */
  const assertSignature = (client: ActivationClient, response: ActivationResponse): void => {
    const ok = client.verifyResponseSignature(
      response as unknown as Record<string, unknown>,
      response.signature,
      response.kid,
    );
    if (!ok) {
      throw new HttpError(
        403,
        'SIGNATURE_INVALID',
        'key-portal 响应验签失败（疑似中间人），拒绝写入本地许可态。',
      );
    }
  };

  router.post('/api/v1/activation/activate', async (ctx) => {
    const body = (ctx.body ?? {}) as { key?: unknown; productLine?: unknown };
    const key = precheckKey(body.key);
    const client = requireClient();
    const identity = deps.machineIdentity();
    const productLine: ProductLine = body.productLine === 'rolling' ? 'rolling' : 'mrp';

    try {
      const response = await client.activate({
        key,
        machineFingerprint: identity.fingerprint,
        fingerprintComponents: identity.components,
        clientVersion: deps.clientVersion,
        productLine,
        requestedAt: deps.clock.now().toISOString(),
        idempotencyKey: idempotencyKey(deps.hasher, `${key}|${identity.fingerprint}`),
      });
      await runLocalStep('activate:signature', () => assertSignature(client, response));
      await runLocalStep('activate:persist', () => persist(response, 'activate', deps.hasher.sha256Hex(key)));
      await runLocalStep('activate:audit', () => auditLicenseAction(ctx, 'activate', response));
      return response;
    } catch (error) {
      return rethrowWithDowngrade(deps, error);
    }
  });

  router.post('/api/v1/activation/renew', async (ctx) => {
    const body = (ctx.body ?? {}) as { key?: unknown; activationId?: unknown };
    const key = precheckKey(body.key);
    const client = requireClient();
    const identity = deps.machineIdentity();
    const row = deps.repos.findCurrent();
    const activationId =
      typeof body.activationId === 'string' && body.activationId !== ''
        ? body.activationId
        : (row?.activationId ?? '');
    if (activationId === '') {
      throw new HttpError(409, 'ACTIVATION_NOT_FOUND', '本地没有激活记录，请先激活 key。');
    }
    const lastRenewDueAt = row?.renewDueAt ?? '';

    try {
      const response = await client.renew({
        activationId,
        key,
        machineFingerprint: identity.fingerprint,
        fingerprintComponents: identity.components,
        clientVersion: deps.clientVersion,
        lastRenewDueAt,
        requestedAt: deps.clock.now().toISOString(),
        idempotencyKey: idempotencyKey(deps.hasher, `${key}|${identity.fingerprint}|${lastRenewDueAt}`),
      });
      await runLocalStep('renew:signature', () => assertSignature(client, response));
      await runLocalStep('renew:persist', () =>
        persist(response, response.status === 'REVOKED' ? 'revoked-received' : 'renew-success', deps.hasher.sha256Hex(key)),
      );
      await runLocalStep('renew:audit', () => auditLicenseAction(ctx, 'renew', response));
      return response;
    } catch (error) {
      // §1.4.2 / §1.6：收到 KEY_REVOKED / KEY_EXPIRED 必须**立即降级为只读**，不得继续可写
      return rethrowWithDowngrade(deps, error);
    }
  });

  router.post('/api/v1/activation/transfer', async (ctx) => {
    const body = (ctx.body ?? {}) as {
      key?: unknown;
      activationId?: unknown;
      reasonCode?: unknown;
      reasonText?: unknown;
    };
    const key = precheckKey(body.key);
    const client = requireClient();
    const identity = deps.machineIdentity();
    const row = deps.repos.findCurrent();
    const activationId =
      typeof body.activationId === 'string' && body.activationId !== ''
        ? body.activationId
        : (row?.activationId ?? '');
    if (activationId === '') {
      throw new HttpError(409, 'ACTIVATION_NOT_FOUND', '本地没有激活记录，无法发起换机。');
    }
    const oldFingerprint = row?.machineFingerprint ?? '';
    const reasonCodes: readonly TransferReasonCode[] = ['REINSTALL', 'NEW_HARDWARE', 'DEVICE_LOST', 'OTHER'];
    const reasonCode: TransferReasonCode = reasonCodes.includes(body.reasonCode as TransferReasonCode)
      ? (body.reasonCode as TransferReasonCode)
      : 'OTHER';

    const request: TransferRequest = {
      activationId,
      key,
      oldMachineFingerprint: oldFingerprint,
      newMachineFingerprint: identity.fingerprint,
      newFingerprintComponents: identity.components,
      reasonCode,
      reasonText: typeof body.reasonText === 'string' ? body.reasonText : '',
      requestedAt: deps.clock.now().toISOString(),
      idempotencyKey: deps.hasher.sha256Hex(`transfer|${activationId}|${identity.fingerprint}`),
    };

    try {
      const response = await client.transfer(request);
      const signatureOk = client.verifyResponseSignature(
        response as unknown as Record<string, unknown>,
        response.signature,
        response.kid,
      );
      if (!signatureOk) {
        throw new HttpError(403, 'SIGNATURE_INVALID', 'key-portal 响应验签失败（疑似中间人），拒绝写入本地许可态。');
      }
      // 换机同理：本地落库 / 审计失败要说「本地写入失败」，不能说「门户不可达、可重试」
      await runLocalStep('transfer:persist', async () => {
        if (response.newActivation) {
          await persist(
            response.newActivation,
            response.status === 'APPROVED' ? 'transfer-approved' : 'transfer-initiated',
            deps.hasher.sha256Hex(key),
          );
        }
      });
      await runLocalStep('transfer:audit', () => auditLicenseAction(ctx, 'transfer', response));
      return response;
    } catch (error) {
      return rethrowWithDowngrade(deps, error);
    }
  });
}

export type { ActivationErrorCode };
