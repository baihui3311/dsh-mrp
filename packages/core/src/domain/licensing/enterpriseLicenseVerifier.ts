/**
 * 企业版 license 校验器 —— `05` §5.1 / A-03。
 *
 * 读 `license_file` → Ed25519 验签（按 `kid` 取公钥）
 * → 校验 `notBefore` / `notAfter` / `graceDays` / `bindMode` / `bindValue` / `licVersion` / `revokedKids`
 * → 返回 `VerifyResult`。
 *
 * 关键口径：
 *  - **验签失败 / 格式错误 / `licVersion` 过高 / `kid` 在 `revokedKids` → 拒绝启动**（不是降级）
 *  - `now < notBefore` → 拒绝启动并提示生效时间
 *  - `notAfter` 已过但在 `graceDays` 内 → **启动并进入宽限**（全功能）
 *  - 宽限期满 → 降级只读（可查看、可导出、可备份）
 *  - **企业版不联网**（D-AUTH-02）
 */
import type {
  Edition,
  Feature,
  Limits,
  ProductLine,
  VerifyInput,
  VerifyResult,
  LicenseVerifier,
  Entitlement,
} from './ports';
import { parseJws, verifyEd25519, JWS_PARSE_ERROR_TEXT } from './jws';
import { resolvePublicKey } from './publicKeys';
import type { LicenseFileStore } from '../../application/ports/licensing';

export const SUPPORTED_LIC_VERSION = 1;
/** 到期前 30 天开始提示（§4.4） */
export const EXPIRY_WARNING_DAYS = 30;
/** 企业版宽限默认 30 天（§4.5） */
export const ENTERPRISE_DEFAULT_GRACE_DAYS = 30;
/**
 * 本轮实现 `none` / `machine` / `instance`（§4.4 推荐默认）。
 * `domain` 仍显示「本版本暂不支持」。
 */
export const SUPPORTED_BIND_MODES = ['none', 'machine', 'instance'] as const;
export const UNSUPPORTED_BIND_MODES = [] as const;

/** 实例超过 5 分钟无心跳视为已下线（§4.4） */
export const INSTANCE_OFFLINE_MS = 5 * 60 * 1000;

const KNOWN_FEATURES: readonly Feature[] = [
  'mcp',
  'erp-adapter',
  'open-api',
  'webhook',
  'scheduled-run',
  'multi-org',
  'ai-suggestion',
  'plan-execution',
];

export interface EnterpriseVerifierDeps {
  readonly store: LicenseFileStore;
  /** 当前机器指纹（`bindMode=machine` 时校验） */
  readonly currentFingerprint?: () => string;
  /** 测试注入：覆盖内置公钥表 */
  readonly publicKeys?: ReadonlyMap<string, string>;
  readonly revokedKids?: readonly string[];
  /**
   * `bindMode=instance` 的实例登记端口（§4.4）。
   * 启动时登记本实例并返回当前在线实例数；超过 `instanceLimit` → 拒绝启动。
   */
  readonly instanceRegistry?: {
    register(instanceId: string): Promise<{ readonly activeCount: number }>;
  };
  /** 本实例标识；缺省时由登记端口自行生成 */
  readonly instanceId?: () => string;
  /** `bindMode=domain` 时取请求 Host 头（忽略端口与 www. 前缀） */
  readonly requestHost?: () => string;
}

interface LicensePayload {
  licId: string;
  licVersion: number;
  issuedAt: string;
  notBefore: string;
  notAfter: string;
  customer: string;
  customerCode: string;
  edition: string;
  entitlements: { line: ProductLine; enabled: boolean; features: string[]; since?: string }[];
  orgLimit: number;
  userLimit: number;
  snapshotRetention: number;
  instanceLimit: number;
  bindMode: string;
  bindValue: string | null;
  graceDays: number;
  issuer: string;
  kid: string;
  features: string[];
}

function invalid(reasonCode: string, reasonMessage: string): VerifyResult {
  return {
    status: 'invalid',
    edition: 'enterprise',
    entitlements: [],
    limits: { orgLimit: 0, userLimit: 0, snapshotRetention: 0, instanceLimit: 0 },
    readOnly: true,
    reasonCode,
    reasonMessage,
  };
}

export class EnterpriseLicenseFileVerifier implements LicenseVerifier {
  constructor(private readonly deps: EnterpriseVerifierDeps) {}

  async verify(_input: VerifyInput): Promise<VerifyResult> {
    const file = await this.deps.store.load();
    if (!file) {
      return invalid('LICENSE_FILE_MISSING', '未找到 license 文件，企业版拒绝启动。');
    }

    const parsed = parseJws(file.rawContent);
    if (!parsed.ok || !parsed.parsed) {
      // docs/70：解析器未给出具体原因时走通用兜底，不得伪装成三段格式等具体错误（拒绝启动时的口径代价最高）
      return invalid(
        'LICENSE_MALFORMED',
        `license 校验失败（原因：${JWS_PARSE_ERROR_TEXT[parsed.error ?? 'UNKNOWN']}），服务拒绝启动。请联系发放方重新签发。`,
      );
    }

    const { header, payload, signingInput, signatureB64 } = parsed.parsed;

    // 按 kid 取公钥；未知或已吊销 → 拒绝启动
    const publicKey = resolvePublicKey(header.kid, {
      ...(this.deps.publicKeys ? { publicKeys: this.deps.publicKeys } : {}),
      ...(this.deps.revokedKids ? { revokedKids: this.deps.revokedKids } : {}),
    });
    if (!publicKey) {
      return invalid(
        'LICENSE_KID_UNTRUSTED',
        `license 校验失败（原因：公钥版本 ${header.kid} 未内置或已被吊销），服务拒绝启动。请联系发放方重新签发。`,
      );
    }

    // Ed25519 验签（JWS 标准签名输入）
    if (!verifyEd25519(publicKey, signingInput, signatureB64)) {
      return invalid(
        'LICENSE_SIGNATURE_INVALID',
        'license 校验失败（原因：验签失败），服务拒绝启动。请联系发放方重新签发。',
      );
    }

    const p = payload as unknown as LicensePayload;

    // licVersion 过高 → 拒绝启动
    if (typeof p.licVersion !== 'number' || p.licVersion > SUPPORTED_LIC_VERSION) {
      return invalid(
        'LICENSE_VERSION_UNSUPPORTED',
        `license 校验失败（原因：licVersion ${String(p.licVersion)} 高于本客户端支持的 ${SUPPORTED_LIC_VERSION}），服务拒绝启动。请升级客户端。`,
      );
    }

    // bindMode：本轮只实现 none 与 machine
    if ((UNSUPPORTED_BIND_MODES as readonly string[]).includes(p.bindMode)) {
      return invalid(
        'LICENSE_BIND_MODE_UNSUPPORTED',
        `license 校验失败（原因：绑定模式 ${p.bindMode} 本版本暂不支持），服务拒绝启动。`,
      );
    }
    if (p.bindMode === 'instance') {
      if (!this.deps.instanceRegistry) {
        return invalid(
          'LICENSE_INSTANCE_REGISTRY_MISSING',
          'license 校验失败（原因：绑定模式 instance 需要实例登记表，本部署未接入），服务拒绝启动。',
        );
      }
      const { activeCount } = await this.deps.instanceRegistry.register(
        this.deps.instanceId?.() ?? 'default',
      );
      if (activeCount > p.instanceLimit) {
        return invalid(
          'LICENSE_INSTANCE_LIMIT_EXCEEDED',
          `license 校验失败（原因：当前在线实例数 ${activeCount} 超过上限 ${p.instanceLimit}），服务拒绝启动。请联系发放方调整 instanceLimit。`,
        );
      }
    }
    if (p.bindMode === 'domain') {
      // §4.4：请求 `Host` 头与 bindValue 匹配（忽略端口、忽略 `www.` 前缀）
      const host = this.deps.requestHost?.() ?? '';
      const normalize = (v: string) => v.toLowerCase().replace(/^www\./, '').split(':')[0] ?? '';
      if (host === '' || normalize(host) !== normalize(String(p.bindValue ?? ''))) {
        return invalid(
          'LICENSE_BIND_MISMATCH',
          `license 校验失败（原因：请求域名 ${host || '未知'} 与 license 绑定值 ${String(p.bindValue ?? '')} 不一致），服务拒绝启动。`,
        );
      }
    }
    if (p.bindMode === 'machine') {
      const current = this.deps.currentFingerprint?.() ?? '';
      if (current === '' || current !== p.bindValue) {
        return invalid(
          'LICENSE_BIND_MISMATCH',
          'license 校验失败（原因：机器指纹与 license 绑定值不一致），服务拒绝启动。请联系发放方重新签发。',
        );
      }
    }

    const now = new Date();
    const notBefore = new Date(p.notBefore);
    const notAfter = new Date(p.notAfter);
    const graceDays = typeof p.graceDays === 'number' ? p.graceDays : ENTERPRISE_DEFAULT_GRACE_DAYS;
    const graceEndsAt = new Date(notAfter.getTime() + graceDays * 86_400_000);

    // now < notBefore → 拒绝启动
    if (now.getTime() < notBefore.getTime()) {
      return invalid(
        'LICENSE_NOT_YET_VALID',
        `许可尚未生效，生效时间 ${p.notBefore.slice(0, 10)}。`,
      );
    }

    const entitlements: Entitlement[] = (p.entitlements ?? []).map((row) => ({
      line: row.line,
      enabled: row.enabled,
      features: (row.features ?? []).filter((f): f is Feature =>
        (KNOWN_FEATURES as readonly string[]).includes(f),
      ),
      ...(row.since ? { since: new Date(row.since) } : {}),
    }));

    // 附录 C 前置：rolling 启用时 mrp 必须启用
    const rolling = entitlements.find((e) => e.line === 'rolling');
    const mrp = entitlements.find((e) => e.line === 'mrp');
    if (rolling?.enabled && !mrp?.enabled) {
      return invalid(
        'ROLLING_REQUIRES_MRP',
        'license 校验失败（原因：滚动线启用但 MRP 线未启用），服务拒绝启动。',
      );
    }

    const limits: Limits = {
      orgLimit: p.orgLimit,
      userLimit: p.userLimit,
      snapshotRetention: p.snapshotRetention,
      instanceLimit: p.instanceLimit,
    };

    const base = {
      edition: 'enterprise' as Edition,
      entitlements,
      limits,
      expiresAt: notAfter,
      graceEndsAt,
    };

    // 宽限期满 → 降级只读
    if (now.getTime() >= graceEndsAt.getTime()) {
      return {
        ...base,
        status: 'expired',
        readOnly: true,
        reasonCode: 'LICENSE_EXPIRED',
        reasonMessage: '许可已过期。当前为只读模式：可查看、可导出、可备份。',
      };
    }

    // 宽限期内 → 全功能 + 提示
    if (now.getTime() >= notAfter.getTime()) {
      const left = Math.ceil((graceEndsAt.getTime() - now.getTime()) / 86_400_000);
      return {
        ...base,
        status: 'grace',
        readOnly: false,
        reasonCode: 'IN_GRACE',
        reasonMessage: `许可已到期，宽限 ${left} 天。宽限期满后将降级为只读。`,
      };
    }

    // 到期前 30 天提示
    const daysLeft = Math.ceil((notAfter.getTime() - now.getTime()) / 86_400_000);
    return {
      ...base,
      status: 'active',
      readOnly: false,
      reasonCode: daysLeft <= EXPIRY_WARNING_DAYS ? 'EXPIRING_SOON' : 'ACTIVE',
      reasonMessage:
        daysLeft <= EXPIRY_WARNING_DAYS
          ? `许可将于 ${daysLeft} 天后到期（${p.notAfter.slice(0, 10)}），请及时续期。`
          : '许可有效。',
    };
  }
}
