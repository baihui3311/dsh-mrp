/** 许可状态徽标 —— 8 值状态的中文标签与色调（`05` §5.1 LicenseStatus）。 */
import { Badge, type BadgeTone } from '../vendor/kevinui/badge';
import type { LicenseStatus } from '@mrp/api-client';

export const LICENSE_STATUS_LABEL: Readonly<Record<LicenseStatus, string>> = {
  'not-activated': '未激活',
  active: '已激活',
  renewing: '续期中',
  grace: '宽限期',
  expired: '已过期',
  revoked: '已吊销',
  'transfer-pending': '已换机',
  invalid: '无效',
};

export const LICENSE_STATUS_TONE: Readonly<Record<LicenseStatus, BadgeTone>> = {
  'not-activated': 'neutral',
  active: 'success',
  renewing: 'info',
  grace: 'warning',
  expired: 'danger',
  revoked: 'danger',
  'transfer-pending': 'danger',
  invalid: 'danger',
};

/** 只读降级的四个状态（`05` §1.3：数据可读、可导出、可备份，仅不可写） */
export const READ_ONLY_STATUSES: readonly LicenseStatus[] = [
  'not-activated',
  'expired',
  'revoked',
  'transfer-pending',
];

export interface StatusBadgeProps {
  readonly status: LicenseStatus;
  readonly showReadOnly?: boolean;
}

export function StatusBadge({ status, showReadOnly = true }: StatusBadgeProps) {
  const readOnly = READ_ONLY_STATUSES.includes(status);
  return (
    <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
      <Badge tone={LICENSE_STATUS_TONE[status]} dot>
        {LICENSE_STATUS_LABEL[status]}
      </Badge>
      {showReadOnly && readOnly ? <Badge tone="warning">只读模式</Badge> : null}
    </span>
  );
}
