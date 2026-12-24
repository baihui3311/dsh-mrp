/**
 * MRP-23 · 许可与版本（`04` §MRP-23-license，PRD 5.10.3）。
 *
 * 读真实接口 `GET /api/v1/license`。本轮**只读展示**。
 * 降级口径：到期/吊销/换机一律 **只读 + 可导出 + 可备份，永不删数据**；
 * 文案不得出现「数据将被锁定/删除」。
 */
import { Card, CardContent, CardHeader, DataState, PageHeader, StatCard, editionDisplayName, orgDateTime, reasonCodeLabel, resolveOrgTimeZone, useResource } from '@mrp/ui';
import { createApiClient } from '@mrp/api-client';

const client = createApiClient();

interface LicenseData {
  status: string;
  edition: string;
  readOnly: boolean;
  reasonCode: string;
  reasonMessage: string;
  expiresAt: string | null;
  renewDueAt: string | null;
  graceEndsAt: string | null;
  transferRemaining: number;
  limits: { orgLimit: number; userLimit: number; snapshotRetention: number; instanceLimit: number };
}

const STATUS_LABEL: Record<string, string> = {
  'not-activated': '未激活',
  active: '已激活',
  renewing: '续期中',
  grace: '宽限期',
  expired: '已过期',
  revoked: '已吊销',
  'transfer-pending': '已换机',
  invalid: '无效',
};

export interface MRP23LicenseProps {
  /** 当前组织时区（装配层传会话 `timeZone`）；缺省 / 非法回退 `@mrp/ui` 默认时区 */
  readonly timeZone?: string | null;
}

/** 许可详情字段（无 hook 纯展示）：到期 / 续期 / 宽限时间戳按当前组织时区展示 */
export function MRP23LicenseDetails({
  data,
  timeZone,
}: {
  readonly data: LicenseData;
  readonly timeZone?: string | null;
}) {
  const tz = resolveOrgTimeZone(timeZone);
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div className="mrp-stat-row">
        <StatCard label="状态" value={STATUS_LABEL[data.status] ?? data.status} />
        <StatCard label="版本" value={editionDisplayName(data.edition)} />
        <StatCard label="是否只读" value={data.readOnly ? '是' : '否'} />
        <StatCard label="剩余换机次数" value={String(data.transferRemaining)} />
      </div>
      <div className="mrp-field-grid">
        <span className="mrp-field-grid__label">变更原因</span>
        <span className="mrp-field-grid__value">{reasonCodeLabel(data.reasonCode)}</span>
        <span className="mrp-field-grid__label">原因说明</span>
        <span className="mrp-field-grid__value">{data.reasonMessage}</span>
        <span className="mrp-field-grid__label">到期日</span>
        <span className="mrp-field-grid__value">{orgDateTime(data.expiresAt, tz)}</span>
        <span className="mrp-field-grid__label">续期到期日</span>
        <span className="mrp-field-grid__value">{orgDateTime(data.renewDueAt, tz)}</span>
        <span className="mrp-field-grid__label">宽限截止日</span>
        <span className="mrp-field-grid__value">{orgDateTime(data.graceEndsAt, tz)}</span>
        <span className="mrp-field-grid__label">配额</span>
        <span className="mrp-field-grid__value">
          组织数 {data.limits.orgLimit} / 用户数 {data.limits.userLimit} / 快照保留 {data.limits.snapshotRetention} / 实例数 {data.limits.instanceLimit}
        </span>
      </div>
    </div>
  );
}

export function MRP23License({ timeZone }: MRP23LicenseProps = {}) {
  const res = useResource<LicenseData>(() => client.request('/api/v1/license'), []);

  return (
    <div className="mrp-page">
      <PageHeader title="许可与版本" subtitle="查看当前许可状态、版本与到期信息；许可变化不影响已有数据的查看、导出与备份。" />
      <Card>
        <CardHeader title="许可状态" />
        <CardContent>
          <DataState state={res} emptyTitle="暂无许可记录" emptyText="当前没有许可记录。">
            {(data) => <MRP23LicenseDetails data={data} timeZone={timeZone} />}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}
