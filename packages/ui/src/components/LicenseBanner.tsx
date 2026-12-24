/**
 * AUTH-02 · 许可状态横幅与只读降级提示。
 *
 * 状态 → 横幅映射（`10` 章 §3 AUTH-02 关键交互 ①）：
 *   已激活 / 续期中 → 无横幅
 *   宽限期          → 黄色提示
 *   已过期 / 已吊销 / 已换机 → 红色提示 + 「只读模式」徽标
 *   无效            → 阻断页（由调用方渲染，本组件返回 null 并由外层接管）
 *
 * 文案口径：到期 / 吊销 / 换机一律「降级只读 + 可导出 + 可备份，永不删数据」。
 * **不得出现「数据将被锁定 / 删除」这类表述。**
 */
import { Badge } from '../vendor/kevinui/badge';
import { Button } from '../vendor/kevinui/button';
import type { LicenseStatus, VerifyResult } from '@mrp/api-client';
import { LICENSE_GRACE_DAYS } from '@mrp/api-client';
import { StatusBadge } from './StatusBadge';
import { reasonCodeLabel } from './businessCopy';

export type BannerTone = 'none' | 'warn' | 'danger' | 'blocked';

export function bannerToneFor(status: LicenseStatus): BannerTone {
  switch (status) {
    case 'active':
    case 'renewing':
      return 'none';
    case 'grace':
      return 'warn';
    case 'expired':
    case 'revoked':
    case 'transfer-pending':
      return 'danger';
    case 'not-activated':
    case 'invalid':
      return 'blocked';
  }
}

/**
 * P0-6（评审 M-06）：`graceEndsAt` 来自 HTTP JSON 时是**字符串**，
 * 直接 `.getTime()` 会抛 TypeError —— 该组件全局挂载在 AppShell，
 * 一旦抛错会**卸载整个外壳且控制台不报错**（与上一轮 `/license/status` 同类问题）。
 * 这里统一兼容 `Date | string | number`。
 */
function toEpochMs(value: Date | string | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  const ms = value.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function daysBetween(from: Date, to: Date | string | number): number {
  const fromMs = toEpochMs(from);
  const toMs = toEpochMs(to);
  if (fromMs === null || toMs === null) return 0;
  return Math.max(0, Math.ceil((toMs - fromMs) / 86_400_000));
}

export interface LicenseBannerProps {
  readonly verify: VerifyResult | null;
  /** 当前时间；缺省用本机时钟 */
  readonly now?: Date;
  readonly onOpenDetail?: () => void;
  readonly onRequestTransfer?: () => void;
}

/** 横幅文案 —— 数值口径来自 `10` 章 §3 AUTH-02 文案口径 */
export function bannerMessage(verify: VerifyResult, now: Date): string {
  switch (verify.status) {
    case 'grace': {
      const left = verify.graceEndsAt ? daysBetween(now, verify.graceEndsAt) : LICENSE_GRACE_DAYS;
      return `许可续期失败，剩余 ${left} 天。到期后将降级为只读。`;
    }
    case 'expired':
      return '许可已过期。当前为只读模式：可查看、可导出、可备份，不可新增 / 修改 / 删除数据、不可触发运算。恢复网络后许可会自动续期。';
    case 'revoked':
      return '该 key 已被吊销，请联系发放方。当前为只读模式，数据可查看、可导出、可备份。';
    case 'transfer-pending':
      return '检测到机器指纹变更，当前为只读模式。请提交换机申请。';
    default:
      return verify.reasonMessage;
  }
}

export function LicenseBanner({ verify, now = new Date(), onOpenDetail, onRequestTransfer }: LicenseBannerProps) {
  if (!verify) return null;
  const tone = bannerToneFor(verify.status);
  // 已激活 / 续期中 → 无横幅；无效 → 由调用方渲染阻断页
  if (tone === 'none' || tone === 'blocked') return null;

  return (
    <div
      className={`mrp-license-banner mrp-license-banner--${tone}`}
      role="status"
      aria-live="polite"
    >
      <StatusBadge status={verify.status} />
      <span className="mrp-license-banner__text">{bannerMessage(verify, now)}</span>
      {/* 已吊销不提供自助换机入口（`05` §1.3） */}
      {verify.status === 'transfer-pending' && onRequestTransfer ? (
        <Button variant="secondary" size="sm" onClick={onRequestTransfer}>
          提交换机申请
        </Button>
      ) : null}
      {onOpenDetail ? (
        <Button variant="ghost" size="sm" onClick={onOpenDetail}>
          许可详情
        </Button>
      ) : null}
    </div>
  );
}

/** 只读拦截提示 —— 许可只读时的业务说明（原因码映射为中文业务状态，不裸出 raw code） */
export function ReadOnlyHint({
  reasonCode,
}: {
  readonly reasonCode?: string | null;
  readonly reasonMessage?: string | null;
}) {
  return (
    <span className="mrp-readonly-hint">
      <Badge tone="warning">只读</Badge>
      许可已到期或处于只读状态（{reasonCodeLabel(reasonCode)}），当前只能查看；续期或重新激活许可后即可继续操作。
    </span>
  );
}
