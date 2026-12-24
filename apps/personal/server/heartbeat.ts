/**
 * 续期心跳（客户端调度）—— `05` §1.5 / §1.6 / A-09。
 *
 * 口径（逐条来自方案）：
 *  - 心跳提前量 **3 天**：`renewDueAt - 3 天` 起改为**每日 1 次**（不再退避）。
 *  - 失败退避：`delay = min(6 小时, 5 分钟 × 2^attempt) × (1 + random(0, 0.2))`，`attempt` 从 0 起。
 *  - 每日最多 **8 次**；超出后当日不再重试，等次日。
 *  - `429 RATE_LIMITED`：按 `Retry-After` 等待，**不计入失败次数**。
 *  - 业务错误（4xx 除 429）/ 响应验签失败：**不重试**。
 *  - 已过期后：继续每日 1 次（心跳是自动恢复的唯一路径）。
 *
 * 本轮 key-portal 未实现，因此心跳会真实失败并按退避重试 —— 这是如实行为，不伪造成功。
 *
 * **明文 key 不落库**（§3.3.1 只存 `key_digest`），所以心跳需要调用方提供内存中的 key；
 * 没有 key 时**不发请求**，如实记录「本地未持有明文 key」。
 */
import type {
  ActivationClient,
  ActivationResponse,
  LicenseStatus,
  LocalLicenseSnapshot,
} from '@mrp/core';
import { ActivationError, isRetryable } from '@mrp/core';
import type { WritableLicenseStateReader } from '@mrp/data';
import { activationResponseToSnapshot, redactInternalError, redactUnexpectedErrorMessage, type MachineIdentity } from '@mrp/server';

export const HEARTBEAT_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const HEARTBEAT_MAX_DELAY_MS = 6 * 60 * 60 * 1000;
export const HEARTBEAT_MAX_ATTEMPTS_PER_DAY = 8;
export const HEARTBEAT_LEAD_DAYS = 3;
const DAY_MS = 86_400_000;

export interface HeartbeatDeps {
  readonly stateReader: WritableLicenseStateReader;
  readonly client: ActivationClient;
  readonly machineIdentity: () => MachineIdentity;
  /** 内存中的明文 key；没有则返回 null（不落库、不从库里反推） */
  readonly getKey: () => string | null;
  /** 本地 `license.activation_id`；没有则返回空串（此时不发请求） */
  readonly getActivationId: () => string;
  readonly clientVersion: string;
  readonly hasher: { sha256Hex(input: string): string };
  readonly now?: () => Date;
  readonly log?: (message: string) => void;
  readonly random?: () => number;
  /**
   * 本地许可态变化后的回调 —— 宿主据此**立即失效 30 秒许可态缓存**（P0-5）。
   * 不加这个钩子，心跳触发降级后要等最多 30 秒才生效，违反 §1.4.2「立即降级」。
   */
  readonly onStateChanged?: () => void;
}

export interface HeartbeatHandle {
  stop(): void;
}

/** 退避延迟（§1.6 公式）：`min(6h, 5min × 2^attempt) × (1 + random(0, 0.2))` */
export function backoffDelayMs(attempt: number, jitter: number): number {
  const base = Math.min(HEARTBEAT_MAX_DELAY_MS, HEARTBEAT_INITIAL_DELAY_MS * 2 ** attempt);
  return Math.round(base * (1 + jitter * 0.2));
}

export function startRenewalHeartbeat(deps: HeartbeatDeps): HeartbeatHandle {
  const now = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const log = deps.log ?? ((message: string) => process.stdout.write(`${message}\n`));

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let attempt = 0;
  let attemptsToday = 0;
  let dayKey = now().toISOString().slice(0, 10);

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void tick();
    }, delayMs);
    timer.unref?.();
  };

  const rollDay = (): void => {
    const current = now().toISOString().slice(0, 10);
    if (current !== dayKey) {
      dayKey = current;
      attemptsToday = 0;
      attempt = 0;
    }
  };

  const appendFail = async (
    fromStatus: LicenseStatus,
    reasonCode: string,
    reasonMessage: string,
  ): Promise<void> => {
    await deps.stateReader.appendEvent({
      eventType: 'renew-fail',
      fromStatus,
      toStatus: fromStatus,
      reasonCode,
      reasonMessage,
      occurredAt: now().toISOString(),
      serverTime: null,
    });
  };

  const applyResponse = async (
    response: ActivationResponse,
    fingerprint: string,
    previous: LocalLicenseSnapshot,
    key: string,
  ): Promise<void> => {
    const revoked = response.status === 'REVOKED';
    await deps.stateReader.write(activationResponseToSnapshot(response, fingerprint, previous), {
      eventType: revoked ? 'revoked-received' : 'renew-success',
      reasonCode: 'PORTAL_RESPONSE',
      reasonMessage: `key-portal 返回 ${response.status}`,
      occurredAt: now().toISOString(),
      serverTime: response.serverTime,
      credential: {
        keyId: response.keyId,
        keyDigest: deps.hasher.sha256Hex(key),
        activationId: response.activationId,
        responseSignature: response.signature,
        signatureKid: response.kid,
      },
    });
  };

  /**
   * doc 61 · 必须修①（心跳侧同形缺陷）：「门户外呼」与「本地落库 / 验签」原先共用一个 try，
   * 本地 state 写失败会被写成 `PORTAL_UNREACHABLE` 并按网络故障退避重试 ⇒ 用户去查网络、真因在本地库。
   * 本地环节失败改挂这一标记，错误码与话术都换成本地口径（文本已脱敏）。
   */
  class LocalStateFailure extends Error {
    constructor(readonly phase: string, message: string) {
      super(message);
      this.name = 'LocalStateFailure';
    }
  }

  const handleFailure = async (error: unknown, fromStatus: LicenseStatus): Promise<void> => {
    if (error instanceof ActivationError) {
      if (error.code === 'RATE_LIMITED') {
        // §1.6：429 不计入失败次数，按 Retry-After 等待
        attemptsToday = Math.max(0, attemptsToday - 1);
        const seconds = error.retryAfterSeconds ?? 60;
        log(`[license] 被限流，按 Retry-After 等待 ${seconds} 秒（不计入失败次数）。`);
        schedule(seconds * 1000);
        return;
      }
      if (error.code === 'KEY_REVOKED' || error.code === 'KEY_EXPIRED') {
        // P0-4（评审 B-03）：心跳路径原先只写事件、**不降级**，
        // 与 HTTP 路由的 `rethrowWithDowngrade` 不一致 → key 已吊销但客户端仍可写。
        // §1.4.2「客户端据此立即降级」/ §1.6「立即按错误码进入对应状态」。
        // 降级口径：只读 + 可导出 + 可备份，**永不删数据**。
        const previous = await deps.stateReader.read();
        if (previous.record) {
          const now = (deps.now ?? (() => new Date()))();
          const revoked = error.code === 'KEY_REVOKED';
          await deps.stateReader.write(
            {
              ...previous,
              record: {
                ...previous.record,
                status: revoked ? 'revoked' : 'expired',
                revokedAt: revoked ? now : previous.record.revokedAt,
                // doc 61 · 必须修①：revokeReason / reasonMessage 都进 license_state_*，可经许可状态面回读 ⇒ 落库前过闸门
                revokeReason: revoked ? redactUnexpectedErrorMessage(error.message) : previous.record.revokeReason,
              },
            },
            {
              eventType: revoked ? 'revoked-received' : 'enter-expired',
              reasonCode: error.code,
              reasonMessage: redactUnexpectedErrorMessage(error.message),
              occurredAt: now.toISOString(),
              serverTime: null,
            },
          );
          deps.onStateChanged?.();
          log(`[license] 心跳收到 ${error.code}，已立即降级为只读（数据可查看、可导出、可备份）。`);
        }
        await appendFail(fromStatus, error.code, redactUnexpectedErrorMessage(error.message));
        schedule(HEARTBEAT_MAX_DELAY_MS);
        return;
      }
      if (!isRetryable(error.code)) {
        // 业务错误不重试，按错误码记录并保持现状
        await appendFail(fromStatus, error.code, redactUnexpectedErrorMessage(error.message));
        log(`[license] 续期被拒绝（${error.code}）：${error.message}。不重试。`);
        schedule(HEARTBEAT_MAX_DELAY_MS);
        return;
      }
    }

    if (error instanceof LocalStateFailure) {
      // 本地环节：许可态未变更，不得说成「key-portal 不可达」（原文已在抛出点写进程标准错误）
      await appendFail(fromStatus, 'LOCAL_STATE_FAILED', error.message).catch(() => undefined);
      log(`[license] 续期响应已收到，但本地环节（${error.phase}）失败：${error.message}。许可态未变更，按退避重试。`);
      attempt += 1;
      schedule(backoffDelayMs(attempt, random()));
      return;
    }

    // 传输层错误 / 5xx：指数退避 + 抖动
    const message = redactUnexpectedErrorMessage(error instanceof Error ? error.message : String(error));
    await appendFail(fromStatus, 'PORTAL_UNREACHABLE', message);
    const delay = backoffDelayMs(attempt, random());
    attempt += 1;
    log(
      `[license] 续期失败（${message}），${Math.round(delay / 1000)} 秒后重试（当日第 ${attemptsToday} 次）。`,
    );
    schedule(delay);
  };

  /** `renewDueAt - 3 天` 起改为每日 1 次；否则按退避 */
  const nextDelay = (renewDueAt: Date | null): number => {
    if (renewDueAt && now().getTime() >= renewDueAt.getTime() - HEARTBEAT_LEAD_DAYS * DAY_MS) {
      return DAY_MS;
    }
    return backoffDelayMs(0, random());
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    rollDay();

    const snapshot = await deps.stateReader.read();
    const record = snapshot.record;
    if (!record) {
      log('[license] 本地无激活记录，暂不发起心跳。');
      schedule(HEARTBEAT_MAX_DELAY_MS);
      return;
    }

    const key = deps.getKey();
    if (!key) {
      log('[license] 本地未持有明文 key（不落库），本次心跳跳过；请在激活页重新提交 key。');
      schedule(HEARTBEAT_MAX_DELAY_MS);
      return;
    }

    const activationId = deps.getActivationId();
    if (activationId === '') {
      log('[license] 本地无 activation_id，无法续期；请重新激活。');
      schedule(HEARTBEAT_MAX_DELAY_MS);
      return;
    }

    if (attemptsToday >= HEARTBEAT_MAX_ATTEMPTS_PER_DAY) {
      log(`[license] 当日心跳已达 ${HEARTBEAT_MAX_ATTEMPTS_PER_DAY} 次上限，次日再试。`);
      schedule(DAY_MS);
      return;
    }

    const identity = deps.machineIdentity();
    const lastRenewDueAt = record.renewDueAt ? record.renewDueAt.toISOString() : '';
    const fromStatus = record.status as LicenseStatus;

    attemptsToday += 1;
    try {
      const response = await deps.client.renew({
        activationId,
        key,
        machineFingerprint: identity.fingerprint,
        fingerprintComponents: identity.components,
        clientVersion: deps.clientVersion,
        lastRenewDueAt,
        requestedAt: now().toISOString(),
        idempotencyKey: deps.hasher
          .sha256Hex(`${key}|${identity.fingerprint}|${lastRenewDueAt}`)
          .slice(0, 32),
      });

      try {
        const signatureOk = deps.client.verifyResponseSignature(
          response as unknown as Record<string, unknown>,
          response.signature,
          response.kid,
        );
        if (!signatureOk) {
          // §1.4.5 / §1.6：验签失败不重试，保持原状态并告警
          await deps.stateReader.appendEvent({
            eventType: 'signature-verify-fail',
            fromStatus,
            toStatus: fromStatus,
            reasonCode: 'SIGNATURE_INVALID',
            reasonMessage: '续期响应验签失败（疑似中间人），保持原状态。',
            occurredAt: now().toISOString(),
            serverTime: null,
          });
          log('[license] 续期响应验签失败，保持原状态并停止本次重试。');
          schedule(HEARTBEAT_MAX_DELAY_MS);
          return;
        }

        await applyResponse(response, identity.fingerprint, snapshot, key);
      } catch (error) {
        throw new LocalStateFailure('renew:local-state', redactInternalError('license-heartbeat:renew:local', error));
      }
      attempt = 0;
      log(`[license] 续期成功，服务端时间 ${response.serverTime}。`);
      schedule(nextDelay(record.renewDueAt));
    } catch (error) {
      await handleFailure(error, fromStatus);
    }
  };

  // 首次：按 §1.5「初始 5 分钟」起跳（未激活 / 无 key 时会在 tick 内改判）
  schedule(HEARTBEAT_INITIAL_DELAY_MS);

  return {
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
