/**
 * 许可本地态读取器 —— 把 `license.db` 的 4 张许可表映射为 core 的 `LocalLicenseSnapshot`。
 *
 * 落点依据：`05` §3.3（4 张表）与 §5.1（`LicenseStateReader` 端口）。
 * 数据层**允许**知道「个人版 / 企业版」与「key / license」（§5.2 分层表）。
 *
 * 口径：
 *  - `read()` 只读 `license` + `license_entitlement`；无记录时返回 `record: null`（未激活），
 *    **不伪造任何「已激活」状态**。
 *  - `write()` 在**一个事务**内写 `license` + `license_entitlement` + 一条 `license_event`（§3.3.3）。
 *  - `appendEvent()` 追加本地事件流水；仓储内部按 §3.3.3 保留最近 1000 条。
 *
 * `write()` 只允许在**响应验签通过后**调用（由调用方保证）；本层不判断签名。
 */
import { randomUUID } from 'node:crypto';
import type {
  LicenseStateReader,
  LocalLicenseSnapshot,
  LocalLicenseState,
  LicenseStatus,
  MachineComponents,
} from '@mrp/core';
import { LICENSE_GRACE_DAYS, LICENSE_RENEW_INTERVAL_DAYS, LICENSE_TRANSFER_LIMIT_PER_YEAR } from '@mrp/core';
import type { SqliteConnection } from '../connection';
import type { LicenseRecord, LicenseRepositories } from '../repositories';

/** 个人版固定单行（§3.3.1） */
export const DEFAULT_LICENSE_ID = 'LIC-LOCAL';

/** 无记录时的限额默认值 —— 与 `unverifedResult()` 保持一致，不放大能力 */
const DEFAULT_LIMITS = { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 } as const;

/**
 * docs/90 · C-8（决策 5）：把 `license` 表的基线六列（迁移 0012）还原成 `MachineComponents`。
 *
 * **六列全空即「基线不可得」→ 返回 `null`**，绝不拿部分列拼一个看起来完整的基线
 * （旧库行 / 未激活 / 旧门户没下发都属于这一类）。判定权在门户侧，本函数只负责如实转达。
 */
function machineComponentsOf(row: LicenseRecord): MachineComponents | null {
  const present =
    row.machinePlatform !== null ||
    row.machineArch !== null ||
    row.machineCpuModel !== null ||
    row.machineCpuCores !== null ||
    row.machineDiskSerial !== null ||
    row.machineHostname !== null;
  if (!present) return null;
  return {
    platform: row.machinePlatform ?? '',
    arch: row.machineArch ?? '',
    cpuModel: row.machineCpuModel ?? '',
    cpuCores: row.machineCpuCores ?? 0,
    diskSerial: row.machineDiskSerial ?? '',
    hostname: row.machineHostname ?? '',
  };
}

export interface LicenseStateReaderOptions {
  /** 无本地记录时的版本归属（个人版默认 personal；企业版装配时传 enterprise） */
  readonly defaultEdition?: 'personal' | 'enterprise';
  /** 无本地记录时的凭证类型 */
  readonly defaultCredentialType?: 'personal-key' | 'enterprise-license';
  /** 无本地记录时的许可种类 */
  readonly defaultLicenseKind?: 'free-activation' | 'subscription';
  /** 事件标识生成（测试可注入） */
  readonly nextEventId?: () => string;
}

/** `write()` 可选的显式事件；不传时按状态迁移推导（见 `deriveEventType`） */
export interface LicenseWriteEvent {
  readonly eventType: string;
  readonly reasonCode?: string | null;
  readonly reasonMessage?: string | null;
  readonly occurredAt?: string;
  readonly serverTime?: string | null;
  /**
   * 凭证字段。`LocalLicenseSnapshot` 不携带 keyId / activationId / 响应签名等，
   * 这些字段只能来自**已验签的门户响应**，因此随事件一并传入；不传则保留本地既有值。
   * **明文 key 永不落库**（§3.3.1 只存 `key_digest`）。
   */
  readonly credential?: {
    readonly keyId?: string | null;
    readonly keyDigest?: string | null;
    readonly activationId?: string | null;
    readonly licenseKind?: 'free-activation' | 'subscription';
    readonly notBefore?: string | null;
    readonly responseSignature?: string | null;
    readonly signatureKid?: string | null;
  };
}

export interface WritableLicenseStateReader extends LicenseStateReader {
  write(snapshot: LocalLicenseSnapshot, event?: LicenseWriteEvent): Promise<void>;
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/**
 * 状态迁移 → 事件类型（§3.3.3 枚举）。
 * 仅在调用方未显式给出事件时使用；推导依据是**真实发生的状态迁移**，不制造成功事件。
 */
function deriveEventType(from: LicenseStatus | null, to: LicenseStatus | null): string {
  if (from === null) return 'activate';
  switch (to) {
    case 'grace':
      return 'enter-grace';
    case 'expired':
      return 'enter-expired';
    case 'revoked':
      return 'revoked-received';
    case 'transfer-pending':
      return 'transfer-initiated';
    case 'invalid':
      return 'license-verify-fail';
    default:
      // 其余迁移（进入/回到 active、renewing、not-activated）一律记为续期成功
      return 'renew-success';
  }
}

export function createLicenseStateReader(
  repos: LicenseRepositories,
  connection: SqliteConnection,
  options: LicenseStateReaderOptions = {},
): WritableLicenseStateReader {
  const nextEventId = options.nextEventId ?? (() => `EVT-${randomUUID()}`);
  const defaultEdition = options.defaultEdition ?? 'personal';

  function currentLicense(): LicenseRecord | undefined {
    return repos.license.findCurrent();
  }

  function append(event: {
    readonly licenseId: string;
    readonly eventType: string;
    readonly fromStatus: LicenseStatus | null;
    readonly toStatus: LicenseStatus | null;
    readonly reasonCode: string | null;
    readonly reasonMessage: string | null;
    readonly occurredAt: string;
    readonly serverTime: string | null;
  }): void {
    repos.licenseEvent.append({
      eventId: nextEventId(),
      licenseId: event.licenseId,
      eventType: event.eventType,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      reasonCode: event.reasonCode,
      reasonMessage: event.reasonMessage,
      occurredAt: event.occurredAt,
      serverTime: event.serverTime,
      clientIp: null,
      requestId: null,
      createdAt: event.occurredAt,
    });
  }

  return {
    async read(): Promise<LocalLicenseSnapshot> {
      const row = currentLicense();
      if (!row) {
        return {
          record: null,
          edition: defaultEdition,
          entitlements: [],
          limits: { ...DEFAULT_LIMITS },
          transferLimit: LICENSE_TRANSFER_LIMIT_PER_YEAR,
          transferUsed: 0,
          expiresAt: null,
        };
      }

      const record: LocalLicenseState = {
        status: row.status,
        renewIntervalDays: row.renewIntervalDays,
        graceDays: row.graceDays,
        lastSuccessHeartbeatAt: toDate(row.lastSuccessHeartbeatAt),
        renewDueAt: toDate(row.renewDueAt),
        graceEndsAt: toDate(row.graceEndsAt),
        lastServerTime: toDate(row.lastServerTime),
        revokedAt: toDate(row.revokedAt),
        revokeReason: row.revokeReason,
        machineFingerprint: row.machineFingerprint,
        // docs/90 · C-8：基线六列 → `MachineComponents`。
        // 六列**全空**（旧库行 / 尚未激活 / 旧门户没下发）→ `null`，即「基线不可得」，
        // 界面必须如实标注，**不得**拿当前硬件冒充基线（docs/83 的自比恒真缺陷）。
        machineComponents: machineComponentsOf(row),
      };

      const entitlements = repos.licenseEntitlement.listByLicense(row.licenseId).map((item) => ({
        line: item.line,
        enabled: item.enabled,
        features: item.features === '' ? [] : item.features.split(','),
      }));

      return {
        record,
        edition: row.edition,
        entitlements,
        limits: {
          orgLimit: row.orgLimit,
          userLimit: row.userLimit,
          snapshotRetention: row.snapshotRetention,
          instanceLimit: row.instanceLimit,
        },
        transferLimit: row.transferLimit,
        transferUsed: row.transferUsed,
        expiresAt: toDate(row.expiresAt),
      };
    },

    async write(snapshot: LocalLicenseSnapshot, event?: LicenseWriteEvent): Promise<void> {
      const now = new Date().toISOString();
      const occurredAt = event?.occurredAt ?? now;

      connection.transaction(() => {
        const existing = currentLicense();
        const licenseId = existing?.licenseId ?? DEFAULT_LICENSE_ID;
        const state = snapshot.record;

        /**
         * docs/90 · C-8：组件比对基线六列的取值。
         * `state` 带了 `machineComponents` → 以它为准（**显式 `null` 就是清空**，
         * 与上面 P0-1 的「显式清空不得被当成未提供」同一口径）；
         * 缺省（`undefined`，例如只写状态不动许可）→ 保留库里既有值，不清空。
         */
        const incomingBaseline = state?.machineComponents;
        const NO_BASELINE = {
          platform: null,
          arch: null,
          cpuModel: null,
          cpuCores: null,
          diskSerial: null,
          hostname: null,
        } as const;
        const baseline =
          incomingBaseline === undefined
            ? {
                platform: existing?.machinePlatform ?? null,
                arch: existing?.machineArch ?? null,
                cpuModel: existing?.machineCpuModel ?? null,
                cpuCores: existing?.machineCpuCores ?? null,
                diskSerial: existing?.machineDiskSerial ?? null,
                hostname: existing?.machineHostname ?? null,
              }
            : incomingBaseline === null
              ? // 显式 `null` = 清空基线（例如换机后门户没再下发）
                NO_BASELINE
              : {
                  platform: incomingBaseline.platform,
                  arch: incomingBaseline.arch,
                  cpuModel: incomingBaseline.cpuModel,
                  cpuCores: incomingBaseline.cpuCores,
                  diskSerial: incomingBaseline.diskSerial,
                  hostname: incomingBaseline.hostname,
                };

        const next: LicenseRecord = {
          licenseId,
          credentialType:
            existing?.credentialType ??
            options.defaultCredentialType ??
            (snapshot.edition === 'enterprise' ? 'enterprise-license' : 'personal-key'),
          edition: snapshot.edition,
          licenseKind: event?.credential?.licenseKind ?? existing?.licenseKind ?? options.defaultLicenseKind ?? 'free-activation',
          status: state?.status ?? 'not-activated',
          // 凭证相关字段快照里没有；只接受随事件传入的已验签值，否则保留本地既有值（不凭空生成）
          keyId: event?.credential?.keyId ?? existing?.keyId ?? null,
          keyDigest: event?.credential?.keyDigest ?? existing?.keyDigest ?? null,
          activationId: event?.credential?.activationId ?? existing?.activationId ?? null,
          machineFingerprint: state?.machineFingerprint ?? existing?.machineFingerprint ?? null,
          // docs/90 · C-8：基线六列（迁移 0012）
          machinePlatform: baseline.platform,
          machineArch: baseline.arch,
          machineCpuModel: baseline.cpuModel,
          machineCpuCores: baseline.cpuCores,
          machineDiskSerial: baseline.diskSerial,
          machineHostname: baseline.hostname,
          orgLimit: snapshot.limits.orgLimit,
          userLimit: snapshot.limits.userLimit,
          snapshotRetention: snapshot.limits.snapshotRetention,
          instanceLimit: snapshot.limits.instanceLimit,
          notBefore: event?.credential?.notBefore ?? existing?.notBefore ?? null,
          expiresAt: toIso(snapshot.expiresAt),
          renewIntervalDays:
            state?.renewIntervalDays ?? existing?.renewIntervalDays ?? LICENSE_RENEW_INTERVAL_DAYS,
          graceDays: state?.graceDays ?? existing?.graceDays ?? LICENSE_GRACE_DAYS,
          // 「调用方提供了 record」与「未提供」必须可区分：
          // 旧写法 `toIso(state?.x ?? null) ?? existing?.x` 会把**显式清空（null）**
          // 当成「未提供」而回退到旧值 —— 换新 key 激活后仍带着上一个 key 的吊销时间，
          // 导致永久只读（P0-1）。
          // 语义：state 存在 → 以 state 为准（null 就是 null）；state 缺省 → 保留既有值。
          lastSuccessHeartbeatAt:
            state == null
              ? (existing?.lastSuccessHeartbeatAt ?? null)
              : toIso(state.lastSuccessHeartbeatAt),
          renewDueAt: state == null ? (existing?.renewDueAt ?? null) : toIso(state.renewDueAt),
          graceEndsAt: state == null ? (existing?.graceEndsAt ?? null) : toIso(state.graceEndsAt),
          lastServerTime:
            state == null ? (existing?.lastServerTime ?? null) : toIso(state.lastServerTime),
          revokedAt: state == null ? (existing?.revokedAt ?? null) : toIso(state.revokedAt),
          revokeReason: state == null ? (existing?.revokeReason ?? null) : state.revokeReason,
          transferLimit: snapshot.transferLimit,
          transferUsed: snapshot.transferUsed,
          responseSignature: event?.credential?.responseSignature ?? existing?.responseSignature ?? null,
          signatureKid: event?.credential?.signatureKid ?? existing?.signatureKid ?? null,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        repos.license.save(next);

        // 功能位：按 (license_id, line) 唯一索引复用既有 entitlement_id，避免重复行
        const existingEntitlements = repos.licenseEntitlement.listByLicense(licenseId);
        const idByLine = new Map(existingEntitlements.map((row) => [row.line, row]));
        for (const item of snapshot.entitlements) {
          const previous = idByLine.get(item.line);
          repos.licenseEntitlement.save({
            entitlementId: previous?.entitlementId ?? `${licenseId}-${item.line}`,
            licenseId,
            line: item.line,
            enabled: item.enabled,
            features: item.features.join(','),
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          });
        }

        const fromStatus = (existing?.status ?? null) as LicenseStatus | null;
        const toStatus = (state?.status ?? null) as LicenseStatus | null;
        append({
          licenseId,
          eventType: event?.eventType ?? deriveEventType(fromStatus, toStatus),
          fromStatus,
          toStatus,
          reasonCode: event?.reasonCode ?? null,
          reasonMessage: event?.reasonMessage ?? null,
          occurredAt,
          serverTime: event?.serverTime ?? toIso(state?.lastServerTime ?? null),
        });
      });
    },

    async appendEvent(event): Promise<void> {
      const row = currentLicense();
      append({
        licenseId: row?.licenseId ?? DEFAULT_LICENSE_ID,
        eventType: event.eventType,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        reasonCode: event.reasonCode,
        reasonMessage: event.reasonMessage,
        occurredAt: event.occurredAt,
        serverTime: event.serverTime,
      });
    },
  };
}
