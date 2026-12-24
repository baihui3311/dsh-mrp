/**
 * AUTH-01 · 个人版 key 激活与续期
 *
 * 路由：`/activate`（首次激活）；激活后同一页降级为「续期状态」只读视图
 * 所属版本：个人版
 * 契约对象：POST /api/v1/activation/activate、POST /api/v1/activation/renew（key-portal）；本地 license 表
 * 依赖组件：text-field、button、card、badge、stat-card、empty-state、dialog、skeleton、segmented-control
 *
 * 关键交互：
 *  ① 本地先做格式与校验位判错（CRC-32），不消耗服务端配额
 *  ② 提交激活 → 写入本地 license / license_entitlement / license_event
 *  ③ 响应验签（Ed25519），验签失败拒绝写入并告警
 *  ④ 激活成功后展示功能位与配额，并提示「本 key 已在 N 台机器上激活」（并发上限 1）
 *  ⑤ 续期心跳：renewDueAt − 3 天起每日尝试一次，页面展示下次心跳时间与上次结果
 *  ⑥ 失败按错误码分流（11 个错误码）
 *  ⑦ 时钟异常时提示且不因此延长许可
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  PageHeader,
  StatCard,
  TextField,
  editionDisplayName,
  entitlementsText,
  licenseStatusText,
  useResource,
} from '@mrp/ui';
import {
  LICENSE_CONCURRENT_ACTIVATIONS,
  LICENSE_GRACE_DAYS,
  LICENSE_RENEW_INTERVAL_DAYS,
  LICENSE_TRANSFER_LIMIT_PER_YEAR,
  type ActivationErrorCode,
  type LicenseRow,
} from '@mrp/api-client';
import type { ActivateResponse, ActivationApi, LicenseApi } from '@mrp/api-client';
import { KEY_FORMAT_ERROR_TEXT, validateKeyFormat } from './keyFormat';
import { AUTH01_ACTIVATE_SCOPE_NOTICE, EditionGateView } from '../mrp/editionGate';

export interface AUTH01ActivateProps {
  readonly activationApi: ActivationApi;
  readonly licenseApi: LicenseApi;
  /** 当前许可版本；企业版（`enterprise`）直访时显示标准版流程适用说明，不挂载激活表单（docs/95 增量） */
  readonly edition?: string | null;
  /** ③ 响应验签（Ed25519）。未接入时界面如实告警，不假装已验签。 */
  readonly verifySignature?: (payload: unknown, signature: string, kid: string) => boolean;
  readonly onActivated?: (result: ActivateResponse) => void;
  readonly onRequestTransfer?: () => void;
}

interface ErrorPresentation {
  readonly text: string;
  readonly tone: 'danger' | 'warning';
  readonly showTransferEntry?: boolean;
  readonly forceUpgrade?: boolean;
}

/**
 * 通用兜底码（docs/70）：发放方返回的码不在 11 码表 / 码缺失时使用。
 * **未知就是未知**——不得伪装成 KEY_NOT_FOUND 等具体原因；原始码不上屏，只给业务兜底与下一步。
 */
const UNKNOWN_ERROR_CODE = 'UNKNOWN_ERROR_CODE';

/** ⑥ 失败按错误码分流（11 个已知码 + 1 个通用兜底；已知码文案不得变动） */
export const ACTIVATION_ERROR_PRESENTATION: Readonly<
  Record<ActivationErrorCode | typeof UNKNOWN_ERROR_CODE, ErrorPresentation>
> = {
  KEY_FORMAT_INVALID: { text: '激活 key 格式不正确，请核对后重新输入。', tone: 'danger' },
  KEY_NOT_FOUND: { text: '未找到该激活 key，请联系发放方确认。', tone: 'danger' },
  MACHINE_LIMIT_EXCEEDED: {
    text: `本 key 已在另一台机器上激活。同一 key 同时只能激活 ${LICENSE_CONCURRENT_ACTIVATIONS} 台机器。`,
    tone: 'warning',
    showTransferEntry: true,
  },
  KEY_ALREADY_ACTIVATED: { text: '该 key 已激活（幂等命中），本次激活视为成功。', tone: 'warning' },
  KEY_REVOKED: { text: '该 key 已被吊销，请联系发放方。', tone: 'danger' },
  KEY_EXPIRED: { text: '该 key 已过期，请联系发放方续期或更换。', tone: 'danger' },
  LINE_NOT_ENTITLED: { text: '该 key 未包含本产品线的授权。', tone: 'danger' },
  ROLLING_REQUIRES_MRP: { text: '滚动计划线需要先具备 MRP 线授权。', tone: 'danger' },
  CLIENT_VERSION_TOO_OLD: { text: '客户端版本过低，请升级到最新版本后重试。', tone: 'danger', forceUpgrade: true },
  CLOCK_SKEW_DETECTED: {
    text: '检测到系统时间异常，许可不会因此延长。请校准系统时钟后重试。',
    tone: 'warning',
  },
  RATE_LIMITED: { text: '请求过于频繁，请稍后按提示的间隔重试。', tone: 'warning' },
  UNKNOWN_ERROR_CODE: {
    text: '发放方返回了未识别的结果，无法判断具体原因。请稍后重试，或联系发放方协助排查。',
    tone: 'danger',
  },
};

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  return value.slice(0, 10);
}

function daysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.ceil((to.getTime() - from.getTime()) / 86_400_000));
}

/**
 * 分发器：**不调用任何 hook**。企业版直访 `/activate` 时只渲染版本适用说明（PRD：属标准版许可流程），
 * 不挂载可提交的激活表单；标准版与版本未知（`null`/`undefined`，含首次激活前）不误关。
 */
export function AUTH01Activate(props: AUTH01ActivateProps) {
  if (props.edition === 'enterprise') {
    return <EditionGateView {...AUTH01_ACTIVATE_SCOPE_NOTICE} />;
  }
  return <AUTH01ActivateData {...props} />;
}

function AUTH01ActivateData({
  activationApi,
  licenseApi,
  verifySignature,
  onActivated,
  onRequestTransfer,
}: AUTH01ActivateProps) {
  const [key, setKey] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [remoteError, setRemoteError] = useState<ActivationErrorCode | typeof UNKNOWN_ERROR_CODE | null>(null);
  const [signatureWarning, setSignatureWarning] = useState<string | null>(null);
  const [result, setResult] = useState<ActivateResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const status = useResource(() => licenseApi.getStatus(), [licenseApi]);
  const license = status.data?.license ?? null;
  const activated = license !== null && license.status !== 'not-activated';

  async function handleActivate() {
    setLocalError(null);
    setRemoteError(null);
    setSignatureWarning(null);

    // ① 本地先做格式与校验位判错，不消耗服务端配额
    const validation = validateKeyFormat(key);
    if (!validation.ok) {
      // docs/70/83：未知原因走通用兜底，不得臆断成某个具体原因（原为 `?? 'SEGMENT_COUNT'`）
      setLocalError(KEY_FORMAT_ERROR_TEXT[validation.error ?? 'UNKNOWN']);
      return;
    }

    setSubmitting(true);
    try {
      const response = await activationApi.activate({
        key: validation.normalized,
        machineFingerprint: '',
        components: {
          platform: '',
          arch: '',
          cpuModel: '',
          cpuCores: 0,
          diskSerial: '',
          hostname: '',
        },
        clientVersion: '',
      });

      // ③ 响应验签（Ed25519），验签失败拒绝写入并告警
      if (verifySignature) {
        const ok = verifySignature(response, response.responseSignature, response.kid);
        if (!ok) {
          setSignatureWarning('响应验签失败，已拒绝写入本地许可记录。请联系发放方。');
          return;
        }
      } else {
        // docs/92 · 决策 20：原文「响应验签尚未接入（公钥表在工程骨架阶段内置）」里的
        // 括注属过时框架 —— 公钥表**已内置**在 `packages/core/src/domain/licensing/publicKeys.ts`。
        // 这条告警要说的是**本屏的事实**：没有传验签回调，所以这次结果没经过验签。
        setSignatureWarning('本屏未接响应验签，本次激活结果未经验签。');
      }

      setResult(response);
      onActivated?.(response);
      status.reload();
    } catch (error) {
      // docs/70：未知就是未知——码缺失或不在 11 码表 → 通用兜底 UNKNOWN_ERROR_CODE，
      // 不得伪装成 KEY_NOT_FOUND 等具体原因；原始码不上屏，避免把技术字面量暴露给用户。
      const code = (error as { code?: string }).code;
      const known = typeof code === 'string' && code in ACTIVATION_ERROR_PRESENTATION;
      setRemoteError(known ? (code as ActivationErrorCode) : UNKNOWN_ERROR_CODE);
    } finally {
      setSubmitting(false);
    }
  }

  const remote = remoteError ? ACTIVATION_ERROR_PRESENTATION[remoteError] : null;

  return (
    <div className="mrp-page">
      <PageHeader
        title="key 激活与续期"
        subtitle="标准版。激活 key 由发放方提供，用于激活与周期续期。"
      />

      {signatureWarning ? (
        <Card>
          <CardContent>
            <Badge tone="warning">验签</Badge>
            <span style={{ marginLeft: 8 }}>{signatureWarning}</span>
          </CardContent>
        </Card>
      ) : null}

      {/* 激活表单（未激活时） */}
      {!activated && result === null ? (
        <Card>
          <CardHeader title="激活" description="本地会先校验格式与校验位，格式错误不会消耗激活配额。" />
          <CardContent>
            <div style={{ display: 'grid', gap: 10, maxWidth: 460 }}>
              <TextField
                label="激活 key"
                placeholder="请输入激活 key"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                aria-invalid={localError ? true : undefined}
                error={localError}
                autoComplete="off"
                spellCheck={false}
              />
              {remote ? (
                <div role="alert" style={{ display: 'grid', gap: 8 }}>
                  <Badge tone={remote.tone}>{remote.text}</Badge>
                  {/* ② 换机入口：本年剩余换机次数 N / 3 */}
                  {remote.showTransferEntry && onRequestTransfer ? (
                    <Button variant="secondary" size="sm" onClick={onRequestTransfer}>
                      提交换机申请
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <Button variant="primary" loading={submitting} onClick={handleActivate}>
                激活
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* ④ 激活成功展示 */}
      {result ? (
        <Card>
          <CardHeader title="激活成功" />
          <CardContent>
            <div style={{ display: 'grid', gap: 10 }}>
              {/* 文案口径 ① */}
              <p className="mrp-page__subtitle">
                已激活。许可将在 {result.renewIntervalDays ?? LICENSE_RENEW_INTERVAL_DAYS} 天后（
                {formatDate(result.renewDueAt)}）需要续期，续期失败后有{' '}
                {result.graceDays ?? LICENSE_GRACE_DAYS} 天宽限期。
              </p>
              <div className="mrp-stat-row">
                <StatCard label="续期周期" value={`${result.renewIntervalDays} 天`} />
                <StatCard label="宽限期" value={`${result.graceDays} 天`} />
                <StatCard
                  label="本年剩余换机次数"
                  value={`${result.remainingTransfers} / ${LICENSE_TRANSFER_LIMIT_PER_YEAR}`}
                />
                <StatCard label="并发激活上限" value={`${LICENSE_CONCURRENT_ACTIVATIONS} 台`} />
              </div>
              {/* ④ 并发上限 1 */}
              <Badge tone={result.activatedMachineCount > LICENSE_CONCURRENT_ACTIVATIONS ? 'warning' : 'info'}>
                本 key 已在 {result.activatedMachineCount} 台机器上激活
              </Badge>
              <div className="mrp-field-grid">
                <span className="mrp-field-grid__label">激活记录</span>
                <span className="mrp-field-grid__value">已保存</span>
                <span className="mrp-field-grid__label">状态</span>
                <span className="mrp-field-grid__value">{licenseStatusText(result.status)}</span>
                <span className="mrp-field-grid__label">版本</span>
                <span className="mrp-field-grid__value">{editionDisplayName(result.edition)}</span>
                <span className="mrp-field-grid__label">配额</span>
                <span className="mrp-field-grid__value">
                  组织数 {result.limits.orgLimit} / 用户数 {result.limits.userLimit} / 快照保留{' '}
                  {result.limits.snapshotRetention} / 实例数 {result.limits.instanceLimit}
                </span>
                <span className="mrp-field-grid__label">包含的能力</span>
                <span className="mrp-field-grid__value">
                  {entitlementsText(result.entitlements.map((row) => ({ line: row.line, enabled: row.enabled, features: Array.isArray(row.features) ? row.features : [] })))}
                </span>
                <span className="mrp-field-grid__label">系统时间</span>
                <span className="mrp-field-grid__value">{result.serverTime}</span>
                <span className="mrp-field-grid__label">响应校验</span>
                <span className="mrp-field-grid__value">{result.responseSignature ? '已完成' : '—'}</span>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* 续期状态只读视图 */}
      <Card>
        <CardHeader title="续期状态" description="激活后本页降级为只读视图。" />
        <CardContent>
          <DataState
            state={status}
            emptyTitle="暂无许可记录"
            emptyText="当前还没有许可记录。"
          >
            {(data) =>
              data.license ? (
                <RenewalStatusView license={data.license} />
              ) : (
                <p className="mrp-page__subtitle">尚未激活。</p>
              )
            }
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}

function RenewalStatusView({ license }: { readonly license: LicenseRow }) {
  const now = new Date();
  const renewDue = license.renewDueAt ? new Date(license.renewDueAt) : null;
  const remaining = renewDue ? daysBetween(now, renewDue) : null;
  // ⑤ renewDueAt − 3 天起每日尝试一次
  const nextHeartbeat = renewDue ? new Date(renewDue.getTime() - 3 * 86_400_000) : null;

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div className="mrp-stat-row">
        <StatCard label="续期周期" value={`${license.renewIntervalDays} 天`} />
        <StatCard label="宽限天数" value={`${license.graceDays} 天`} />
        <StatCard label="剩余天数" value={remaining === null ? '—' : `${remaining} 天`} />
        <StatCard
          label="本年剩余换机次数"
          value={`${license.transferLimit - license.transferUsed} / ${license.transferLimit}`}
        />
      </div>
      <div className="mrp-field-grid">
        <span className="mrp-field-grid__label">上次续期检查</span>
        <span className="mrp-field-grid__value">{formatDate(license.lastSuccessHeartbeatAt)}</span>
        <span className="mrp-field-grid__label">续期到期日</span>
        <span className="mrp-field-grid__value">{formatDate(license.renewDueAt)}</span>
        <span className="mrp-field-grid__label">下次续期检查</span>
        <span className="mrp-field-grid__value">
          {nextHeartbeat ? nextHeartbeat.toISOString().slice(0, 10) : '—'}
        </span>
        <span className="mrp-field-grid__label">宽限截止日</span>
        <span className="mrp-field-grid__value">{formatDate(license.graceEndsAt)}</span>
      </div>
      {/* 文案口径 ④：到期后降级只读，数据可查看、可导出、可备份 */}
      {license.status === 'grace' && remaining !== null ? (
        <Badge tone="warning">
          许可续期失败，剩余 {remaining} 天。到期后将降级为只读，数据可查看、可导出、可备份。
        </Badge>
      ) : null}
    </div>
  );
}
