/**
 * 许可状态机 —— `05` §1.3（七态 + `invalid`）。
 *
 * | 状态 | 进入条件 | 客户端行为 | 可读 | 可写 | 可导出 | 可备份 |
 * |---|---|---|---|---|---|---|
 * | 未激活 | 无激活记录 | 只能访问激活页 | ✗ | ✗ | ✗ | ✗ |
 * | 已激活 | 激活成功 | 全功能 | ✓ | ✓ | ✓ | ✓ |
 * | 续期中 | 距上次成功心跳 ≥ 7 天 | 全功能；后台每日心跳 | ✓ | ✓ | ✓ | ✓ |
 * | 宽限期 | renewDueAt ≤ now < graceEndsAt | **全功能** + 顶部提示 | ✓ | ✓ | ✓ | ✓ |
 * | 已过期 | now ≥ graceEndsAt | **降级只读** | ✓ | ✗ | ✓ | ✓ |
 * | 已吊销 | 心跳返回 REVOKED | **降级只读**；不提供自助换机入口 | ✓ | ✗ | ✓ | ✓ |
 * | 已换机 | machineId 与本地记录不一致 | 换机审批期间只读 | ✓ | ✗ | ✓ | ✓ |
 *
 * **任何状态下都不删数据、不卸载程序**（§1.3 关键口径）。
 */
import type { LicenseStatus } from './ports';
import type { MachineComponents } from './machineFingerprint';
import { CLOCK_SKEW_LIMIT_MS } from './errors';

/** 本地许可态（由数据层 `license` 表映射而来；领域层不感知数据库） */
export interface LocalLicenseState {
  readonly status: LicenseStatus | 'active' | 'renewing' | 'grace' | 'expired' | 'revoked' | 'transfer-pending';
  readonly renewIntervalDays: number;
  readonly graceDays: number;
  readonly lastSuccessHeartbeatAt: Date | null;
  readonly renewDueAt: Date | null;
  readonly graceEndsAt: Date | null;
  readonly lastServerTime: Date | null;
  readonly revokedAt: Date | null;
  readonly revokeReason: string | null;
  readonly machineFingerprint: string | null;
  /**
   * docs/90 · C-8（决策 5）：**激活时记录的组件比对基线**（门户随激活 / 续期响应下发，
   * 客户端存进 `license` 表 `machine_*` 六列，迁移 0012）。
   *
   * 只用于**向用户解释**门户给出的换机豁免结论与证据；
   * `undefined` / `null` = 基线不可得（旧门户或未激活），界面必须如实标注，**不得伪造**。
   * 客户端**不做**豁免判定 —— 判定权在门户侧（`isReinstallExempt`）。
   */
  readonly machineComponents?: MachineComponents | null;
}

export interface StateDecision {
  readonly status: LicenseStatus;
  readonly readOnly: boolean;
  readonly reasonCode: string;
  readonly reasonMessage: string;
  /** 时钟异常：本地时间早于上次服务端时间超过 24 小时 */
  readonly clockAnomaly: boolean;
  /** 判定所用的「有效当前时间」（时钟异常时取 lastServerTime，不因此延长许可） */
  readonly effectiveNow: Date;
}

/** 只读降级的状态（§1.7 能力矩阵） */
export const READ_ONLY_STATUSES: readonly LicenseStatus[] = [
  'not-activated',
  'expired',
  'revoked',
  'transfer-pending',
  'invalid',
];

export function isReadOnly(status: LicenseStatus): boolean {
  return READ_ONLY_STATUSES.includes(status);
}

/** 剩余天数（向上取整）；到期后为 0 */
export function daysRemaining(now: Date, until: Date | null): number {
  if (!until) return 0;
  const ms = until.getTime() - now.getTime();
  return ms > 0 ? Math.ceil(ms / 86_400_000) : 0;
}

/**
 * 判定当前状态。
 *
 * 时钟回拨防护（§1.5）：若 `now < lastServerTime - 24 小时`，判定为时钟异常，
 * **不因此延长许可** —— 状态按 `lastServerTime` 推算。
 */
export function decideState(
  record: LocalLicenseState | null,
  now: Date,
  options: { readonly currentFingerprint?: string } = {},
): StateDecision {
  if (!record) {
    return {
      status: 'not-activated',
      readOnly: true,
      reasonCode: 'NOT_ACTIVATED',
      reasonMessage: '尚未激活，请先激活 key。',
      clockAnomaly: false,
      effectiveNow: now,
    };
  }

  // 时钟回拨防护
  const lastServer = record.lastServerTime;
  const clockAnomaly =
    lastServer !== null && now.getTime() < lastServer.getTime() - CLOCK_SKEW_LIMIT_MS;
  const effectiveNow = clockAnomaly && lastServer ? lastServer : now;

  // 已吊销：不可逆终态
  if (record.revokedAt !== null) {
    return {
      status: 'revoked',
      readOnly: true,
      reasonCode: 'KEY_REVOKED',
      reasonMessage: record.revokeReason ?? '该 key 已被吊销，请联系发放方。',
      clockAnomaly,
      effectiveNow,
    };
  }

  // 指纹漂移 → 已换机待确认（只读），不判定盗版、不锁数据
  const recorded = record.machineFingerprint;
  const current = options.currentFingerprint;
  if (recorded && current && recorded !== current) {
    return {
      status: 'transfer-pending',
      readOnly: true,
      reasonCode: 'MACHINE_MISMATCH',
      reasonMessage: '检测到机器指纹变更，当前为只读模式。请提交换机申请。',
      clockAnomaly,
      effectiveNow,
    };
  }

  const renewDueAt = record.renewDueAt;
  const graceEndsAt = record.graceEndsAt;

  if (renewDueAt && graceEndsAt) {
    if (effectiveNow.getTime() >= graceEndsAt.getTime()) {
      return {
        status: 'expired',
        readOnly: true,
        reasonCode: 'LICENSE_EXPIRED',
        reasonMessage: '许可已过期。当前为只读模式：可查看、可导出、可备份。',
        clockAnomaly,
        effectiveNow,
      };
    }
    if (effectiveNow.getTime() >= renewDueAt.getTime()) {
      const left = daysRemaining(effectiveNow, graceEndsAt);
      return {
        status: 'grace',
        readOnly: false,
        reasonCode: 'IN_GRACE',
        reasonMessage: `许可续期失败，剩余 ${left} 天。到期后将降级为只读。`,
        clockAnomaly,
        effectiveNow,
      };
    }
  }

  // 距上次成功心跳 ≥ 续期周期 → 续期中
  const lastHeartbeat = record.lastSuccessHeartbeatAt;
  if (lastHeartbeat) {
    const renewingAt = new Date(lastHeartbeat.getTime() + record.renewIntervalDays * 86_400_000);
    if (effectiveNow.getTime() >= renewingAt.getTime()) {
      return {
        status: 'renewing',
        readOnly: false,
        reasonCode: 'RENEWING',
        reasonMessage: '许可续期中。',
        clockAnomaly,
        effectiveNow,
      };
    }
  }

  return {
    status: 'active',
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效。',
    clockAnomaly,
    effectiveNow,
  };
}

/** 降级只读时的统一提示（§1.7）。**不得出现「数据将被锁定/删除」这类表述** */
export function readOnlyMessage(reasonMessage: string): string {
  return `当前为只读模式（原因：${reasonMessage}），无法执行该操作。数据可查看、可导出、可备份。`;
}
