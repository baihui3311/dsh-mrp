/**
 * AUTH-02 · 许可状态横幅与只读降级提示（详情页）
 *
 * 路由：全局横幅（挂在 MRP-05 外壳）；详情页 `/license/status`
 * 所属版本：两版共用（个人版读本地 license 表；企业版读 license_file 表）
 * 契约对象：GET /api/v1/license；本地 license / license_entitlement / license_event
 * 依赖组件：badge、card、stat-card、data-table、button、empty-state、dialog、icon-button、skeleton
 *
 * 关键交互：
 *  ① 状态映射到横幅（横幅组件见 `@mrp/ui` 的 LicenseBanner）
 *  ② 只读降级：readOnly=true 时写操作被 licenseGuard 拦截返回 403 LICENSE_READ_ONLY，按钮置灰并给出原因
 *  ③ 读、导出、备份始终可用（D-AUTH-01：数据可拿走）
 *  ④ 详情页展示本地许可事件流水（license_event，最近 1000 条）
 *  ⑤ 企业版额外展示 license 文件的 licId / kid / 校验结果 / 加载时间
 *
 * 文案口径：到期 / 吊销 / 换机一律「降级只读 + 可导出 + 可备份，永不删数据」。
 */
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  DataState,
  DataTable,
  ExportButton,
  PageHeader,
  ReadOnlyHint,
  StatCard,
  StatusBadge,
  editionDisplayName,
  entitlementsText,
  licenseStatusText,
  reasonCodeLabel,
  safeBusinessMessage,
  orgDateTime,
  resolveOrgTimeZone,
  useResource,
  type DataColumn,
  type DataRow,
} from '@mrp/ui';
import { LICENSE_EVENT_RETENTION, type LicenseEventRow } from '@mrp/api-client';
import type { LicenseApi } from '@mrp/api-client';

const EVENT_COLUMNS: DataColumn[] = [
  { key: 'eventType', label: '事件类型', type: 'title' },
  { key: 'fromStatus', label: '事件前状态', type: 'tag' },
  { key: 'toStatus', label: '事件后状态', type: 'tag' },
  { key: 'reasonCode', label: '变更原因', type: 'text' },
  { key: 'reasonMessage', label: '原因说明', type: 'text' },
  { key: 'occurredAt', label: '发生时间', type: 'text' },
];

export const LICENSE_EVENT_TYPE_LABEL: Readonly<Record<LicenseEventRow['eventType'], string>> = {
  activate: '激活',
  'renew-success': '续期成功',
  'renew-fail': '续期失败',
  'enter-grace': '进入宽限期',
  'enter-expired': '进入已过期',
  'revoked-received': '收到吊销',
  'transfer-initiated': '发起换机',
  'transfer-approved': '换机通过',
  'transfer-rejected': '换机驳回',
  'fingerprint-drift': '指纹漂移',
  'clock-skew': '时钟异常',
  'signature-verify-fail': '验签失败',
  'license-loaded': '许可加载',
  'license-verify-fail': '许可校验失败',
};

export const AUTH01_ACTIVATE_ROUTE = '/activate';
export const AUTH03_TRANSFER_ROUTE = '/license/transfer';
export const AUTH04_IMPORT_ROUTE = '/license/import';

/** 许可事件流水行（纯函数）：发生时间按当前组织时区展示（UTC 存储不变） */
export function buildLicenseEventRows(
  events: readonly LicenseEventRow[],
  timeZone?: string | null,
): DataRow[] {
  const tz = resolveOrgTimeZone(timeZone);
  return events.map(
    (event): DataRow => ({
      id: event.eventId,
      eventType: LICENSE_EVENT_TYPE_LABEL[event.eventType],
      fromStatus: event.fromStatus ? licenseStatusText(event.fromStatus) : '—',
      toStatus: event.toStatus ? licenseStatusText(event.toStatus) : '—',
      reasonCode: event.reasonCode ? reasonCodeLabel(event.reasonCode) : '—',
      reasonMessage: event.reasonMessage ?? '—',
      occurredAt: orgDateTime(event.occurredAt, tz),
    }),
  );
}

/**
 * 鉴权下钻按许可版本对称过滤（docs/95 · item 25 增量口径）：
 *  - 标准版（`personal`）：保留 `/activate` 与 `/license/transfer`，滤除企业版 `/license/import`；
 *  - 企业版（`enterprise`）：保留 `/license/import`，滤除标准版 `/activate` 与 `/license/transfer`；
 *  - 版本未知（`null` / `undefined`）：按缺信息不误关口径保留全部传入入口。
 */
export function authDrillDownForEdition<T extends { readonly to: string }>(
  drillDown: readonly T[],
  edition: string | null | undefined,
): readonly T[] {
  if (edition === 'personal') return drillDown.filter((link) => link.to !== AUTH04_IMPORT_ROUTE);
  if (edition === 'enterprise') {
    return drillDown.filter((link) => link.to !== AUTH01_ACTIVATE_ROUTE && link.to !== AUTH03_TRANSFER_ROUTE);
  }
  return drillDown;
}

export interface AUTH02LicenseStatusProps {
  readonly licenseApi: LicenseApi;
  readonly onExport?: () => void;
  readonly onBackup?: () => void;
  /**
   * 鉴权下钻入口（IA 规范 §2.1 / D-NAV-02）：
   * 鉴权四屏不再进顶栏主导航，许可徽标 → `/license/status` → 由本页下钻
   * `/activate`、`/license/transfer`、`/license/import`。
   * 由外壳传入，页面自身不关心路由实现；标准版下 `/license/import` 由 `authDrillDownForEdition` 滤除。
   */
  readonly drillDown?: readonly { readonly label: string; readonly to: string }[];
  /** 当前许可版本（含 `?demoEdition=` 界面覆盖派生值）；标准版不显示 license 导入，企业版不显示激活/换机 */
  readonly edition?: string | null;
  readonly onNavigate?: (to: string) => void;
  /** 当前组织时区（装配层传会话 `timeZone`）；缺省 / 非法回退 `@mrp/ui` 默认时区，不写死展示取值 */
  readonly timeZone?: string | null;
}


/**
 * 许可日期可能来自 HTTP JSON（字符串）或内存态（Date）。
 * 统一转成 YYYY-MM-DD；**不得直接调用 `.toISOString()`**——
 * 契约里是字符串时那会抛 TypeError，导致整页卸载。
 */
function toDateText(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value.slice(0, 10);
  return Number.isNaN(value.getTime()) ? '—' : value.toISOString().slice(0, 10);
}

export function AUTH02LicenseStatus({
  licenseApi,
  onExport,
  onBackup,
  drillDown = [],
  edition = null,
  onNavigate,
  timeZone,
}: AUTH02LicenseStatusProps) {
  const status = useResource(() => licenseApi.getStatus(), [licenseApi]);
  const events = useResource<readonly LicenseEventRow[]>(
    () => licenseApi.listEvents(LICENSE_EVENT_RETENTION),
    [licenseApi],
  );
  const visibleDrillDown = authDrillDownForEdition(drillDown, edition);
  const tz = resolveOrgTimeZone(timeZone);

  return (
    <div className="mrp-page">
      <PageHeader
        title="许可状态"
        subtitle="查看当前许可状态、配额与事件记录。"
        actions={
          <div style={{ display: 'flex', gap: 10 }}>
            {/* ③ 读、导出、备份始终可用，只读态也不禁用 */}
            <ExportButton label="导出数据" onExport={() => onExport?.()} />
            <ExportButton label="备份数据库" onExport={() => onBackup?.()} />
          </div>
        }
      />

      {/* 鉴权下钻：主导航里没有鉴权入口，激活 / 换机 / 导入（仅企业版）由本页到达（IA 规范 §2.1） */}
      {visibleDrillDown.length > 0 ? (
        <Card>
          <CardHeader
            title="鉴权操作入口"
            description="可在此进入激活、换机或导入许可文件。"
          />
          <CardContent>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {visibleDrillDown.map((link) => (
                <button
                  key={link.to}
                  type="button"
                  className="mrp-page__title"
                  style={{
                    background: 'none',
                    border: '1px solid var(--aui-border)',
                    borderRadius: 7,
                    padding: '6px 10px',
                    font: 'inherit',
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                  onClick={() => onNavigate?.(link.to)}
                >
                  {link.label}
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      <DataState
        state={status}
        emptyTitle="暂无许可记录"
        emptyText="当前还没有许可记录。"
      >
        {(data) => (
          <div style={{ display: 'grid', gap: 10 }}>
            <Card>
              <CardHeader
                title="当前状态"
                action={<StatusBadge status={data.verify.status} />}
                description={safeBusinessMessage(data.verify.reasonMessage) ?? '请查看下方状态与配额。'}
              />
              <CardContent>
                <div style={{ display: 'grid', gap: 10 }}>
                  <div className="mrp-stat-row">
                    <StatCard label="版本" value={editionDisplayName(data.verify.edition)} />
                    <StatCard label="组织数上限" value={String(data.verify.limits.orgLimit)} />
                    <StatCard label="用户数上限" value={String(data.verify.limits.userLimit)} />
                    <StatCard label="快照保留次数" value={String(data.verify.limits.snapshotRetention)} />
                    <StatCard label="实例数上限" value={String(data.verify.limits.instanceLimit)} />
                  </div>
                  {/* ② 只读降级提示 */}
                  {data.verify.readOnly ? <ReadOnlyHint reasonCode={data.verify.reasonCode} reasonMessage={data.verify.reasonMessage} /> : null}
                  <div className="mrp-field-grid">
                    <span className="mrp-field-grid__label">是否只读</span>
                    <span className="mrp-field-grid__value">{data.verify.readOnly ? '是' : '否'}</span>
                    <span className="mrp-field-grid__label">到期日</span>
                    <span className="mrp-field-grid__value">
                      {toDateText(data.verify.expiresAt)}
                    </span>
                    <span className="mrp-field-grid__label">续期到期日</span>
                    <span className="mrp-field-grid__value">
                      {toDateText(data.verify.renewDueAt)}
                    </span>
                    <span className="mrp-field-grid__label">宽限截止日</span>
                    <span className="mrp-field-grid__value">
                      {toDateText(data.verify.graceEndsAt)}
                    </span>
                    <span className="mrp-field-grid__label">变更原因</span>
                    <span className="mrp-field-grid__value">{reasonCodeLabel(data.verify.reasonCode)}</span>
                    <span className="mrp-field-grid__label">包含的能力</span>
                    <span className="mrp-field-grid__value">{entitlementsText(data.verify.entitlements)}</span>
                    <span className="mrp-field-grid__label">系统时间</span>
                    <span className="mrp-field-grid__value">{data.serverTime ?? '—'}</span>
                    {data.license ? (
                      <>
                        <span className="mrp-field-grid__label">剩余换机次数</span>
                        <span className="mrp-field-grid__value">
                          {data.license.transferLimit - data.license.transferUsed} / {data.license.transferLimit}
                        </span>
                      </>
                    ) : null}
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* ⑤ 企业版额外展示 license 文件信息 */}
            {data.licenseFile ? (
              <Card>
                <CardHeader title="许可文件" description="企业版许可文件的验签信息。" />
                <CardContent>
                  <div className="mrp-field-grid">
                    <span className="mrp-field-grid__label">许可编号</span>
                    <span className="mrp-field-grid__value">{data.licenseFile.licId}</span>
                    <span className="mrp-field-grid__label">签发密钥标识</span>
                    <span className="mrp-field-grid__value">{data.licenseFile.kid}</span>
                    <span className="mrp-field-grid__label">数字签名</span>
                    <span className="mrp-field-grid__value">{data.licenseFile.signatureAlgorithm}</span>
                    <span className="mrp-field-grid__label">校验结果</span>
                    <span className="mrp-field-grid__value">
                      {data.licenseFile.verifyResult === 'passed'
                        ? '通过'
                        : data.licenseFile.verifyResult === 'signature-failed'
                          ? '验签失败'
                          : data.licenseFile.verifyResult === 'malformed'
                            ? '格式错误'
                            : data.licenseFile.verifyResult === 'expired'
                              ? '已过期'
                              : data.licenseFile.verifyResult === 'not-yet-valid'
                                ? '未生效'
                                : '其他'}
                    </span>
                    <span className="mrp-field-grid__label">加载时间</span>
                    <span className="mrp-field-grid__value">{data.licenseFile.verifiedAt}</span>
                  </div>
                </CardContent>
              </Card>
            ) : null}
          </div>
        )}
      </DataState>

      {/* ④ 本地许可事件流水，最近 1000 条 */}
      <Card>
        <CardHeader title="许可事件流水" description={`本地保留最近 ${LICENSE_EVENT_RETENTION} 条。`} />
        <CardContent>
          <DataState
            state={events}
            hasData={(data) => data.length > 0}
            emptyTitle="暂无许可事件"
            emptyText="当前还没有许可事件记录。"
          >
            {(data) => (
              <DataTable editable={false}
                title="许可事件流水"
                columns={EVENT_COLUMNS}
                rows={buildLicenseEventRows(data, tz)}
              />
            )}
          </DataState>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <Badge tone="info">数据主权</Badge>
          <span style={{ marginLeft: 8 }}>
            许可变化不影响已有数据的查看、导出与备份；许可只限制能否继续写入。
          </span>
        </CardContent>
      </Card>
    </div>
  );
}
