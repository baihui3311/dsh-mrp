/**
 * 个人版 key 校验器 —— `05` §5.1 / A-02。
 *
 * 读本地 `license` 表 → 按 §1.3 状态机与 §1.5 时钟规则判定状态
 * → 校验 `entitlements` 与 `limits` → 返回 `VerifyResult`。
 * 联网能力通过 `ActivationClient` port 注入；**领域层不直接发 HTTP**。
 */
import type {
  Edition,
  Feature,
  LicenseStatus,
  Limits,
  VerifyInput,
  VerifyResult,
  LicenseVerifier,
  Entitlement,
} from '../../domain/licensing/ports';
import { decideState } from '../../domain/licensing/stateMachine';
import type { LicenseStateReader } from '../../application/ports/licensing';

export interface PersonalKeyVerifierDeps {
  readonly reader: LicenseStateReader;
  /** 当前机器指纹；用于判定「已换机」 */
  readonly currentFingerprint?: () => string;
}

export class PersonalKeyLicenseVerifier implements LicenseVerifier {
  constructor(private readonly deps: PersonalKeyVerifierDeps) {}

  async verify(_input: VerifyInput): Promise<VerifyResult> {
    const snapshot = await this.deps.reader.read();
    const fingerprint = this.deps.currentFingerprint?.() ?? '';
    const decision = decideState(snapshot.record, new Date(), {
      ...(fingerprint === '' ? {} : { currentFingerprint: fingerprint }),
    });

    const entitlements: Entitlement[] = snapshot.entitlements.map((row) => ({
      line: row.line,
      enabled: row.enabled,
      features: row.features.filter((f): f is Feature =>
        ['mcp', 'erp-adapter', 'open-api', 'webhook', 'scheduled-run', 'multi-org', 'ai-suggestion', 'plan-execution'].includes(f),
      ),
    }));

    const limits: Limits = snapshot.limits;

    return {
      status: decision.status,
      edition: snapshot.edition as Edition,
      entitlements,
      limits,
      readOnly: decision.readOnly,
      reasonCode: decision.clockAnomaly ? 'CLOCK_SKEW_DETECTED' : decision.reasonCode,
      reasonMessage: decision.clockAnomaly
        ? '检测到系统时间异常，许可不会因此延长。请校准系统时钟后重试。'
        : decision.reasonMessage,
      ...(snapshot.expiresAt ? { expiresAt: snapshot.expiresAt } : {}),
      ...(snapshot.record?.renewDueAt ? { renewDueAt: snapshot.record.renewDueAt } : {}),
      ...(snapshot.record?.graceEndsAt ? { graceEndsAt: snapshot.record.graceEndsAt } : {}),
    };
  }
}

/** 未接入鉴权时的诚实默认（不伪造「已激活」） */
export function notActivatedResult(): VerifyResult {
  return {
    status: 'not-activated' as LicenseStatus,
    edition: 'personal',
    entitlements: [],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'NOT_ACTIVATED',
    reasonMessage: '尚未激活，请先激活 key。',
  };
}
