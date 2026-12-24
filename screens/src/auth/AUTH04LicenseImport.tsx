/**
 * AUTH-04 · 企业版 license 导入与校验
 *
 * 路由：`/license/import`（企业版）；`/license` 为许可总览（与 AUTH-02 详情页合并）
 * 所属版本：企业版
 * 契约对象：本地 license_file 表（licId / kid / 签名算法 / 原始内容 / 载荷 / 签名 / 校验结果 / 校验时间 / 加载账号）；license / license_event
 * 依赖组件：dropzone、card、stat-card、badge、data-table、button、dialog、empty-state、text-field
 *
 * 关键交互：
 *  ① 上传文件 → 解析 JWS → 按 kid 取内置公钥验签 → 校验 notBefore / notAfter / graceDays / bindMode / licVersion / revokedKids
 *  ② 校验通过立即生效（不等 6 小时定期任务），旧记录保留并标记「已被取代」
 *  ③ 验签失败 / 格式错误 / licVersion 过高 / kid 在 revokedKids → **拒绝启动**（不是降级）
 *  ④ now < notBefore → 拒绝启动并提示生效时间
 *  ⑤ 到期前 30 天起提示
 *  ⑥ 宽限期内全功能 + 提示
 *  ⑦ 宽限期满 → 降级只读
 *  ⑧ 本轮 bindMode 只实现 none 与 machine，domain / instance 显示「本版本暂不支持」
 *  ⑨ 上传动作写 license_event（license 加载）与 8.4.21 审计日志
 *
 * 企业版**不联网**：验签与校验全部本地完成。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  businessErrorMessage,
  editionDisplayName,
  entitlementsText,
  CardContent,
  CardHeader,
  Dropzone,
  PageHeader,
  StatCard,
} from '@mrp/ui';
import type { BindMode, LicenseFileVerifyResult, LicensePayload } from '@mrp/api-client';
import type { LicenseFileApi } from '@mrp/api-client';
import {
  JWS_PARSE_ERROR_TEXT,
  SUPPORTED_BIND_MODES,
  UNSUPPORTED_BIND_MODES,
  parseJws,
  type ParsedJws,
} from './jws';
import { AUTH04_LICENSE_IMPORT_GATE, EditionGateView } from '../mrp/editionGate';

export const VERIFY_RESULT_LABEL: Readonly<Record<LicenseFileVerifyResult, string>> = {
  passed: '通过',
  'signature-failed': '验签失败',
  malformed: '格式错误',
  expired: '已过期',
  'not-yet-valid': '未生效',
};

/** 客户端支持的最高 licVersion；超过即拒绝启动 */
export const SUPPORTED_LIC_VERSION = 1;

export interface AUTH04LicenseImportProps {
  readonly licenseFileApi: LicenseFileApi;
  readonly loadedByAccountId: string;
  /** 当前许可版本；标准版（`personal`）直访时只渲染版本门禁，不挂载上传区（docs/95） */
  readonly edition?: string | null;
  /** ① 按 kid 取内置公钥验签；未接入时界面如实告警，不假装已验签 */
  readonly verifyJws?: (parsed: ParsedJws) => boolean;
  /** 客户端内置的已吊销 kid 列表 */
  readonly revokedKids?: readonly string[];
  readonly onImported?: () => void;
}

interface LocalCheck {
  readonly blocking: string | null;
  readonly warnings: readonly string[];
  readonly verifyResult: LicenseFileVerifyResult;
}

function daysBetween(from: Date, to: Date): number {
  return Math.ceil((to.getTime() - from.getTime()) / 86_400_000);
}

/** 本地校验（不含验签）：notBefore / notAfter / graceDays / bindMode / licVersion / revokedKids */
export function runLocalChecks(
  parsed: ParsedJws,
  options: { readonly revokedKids: readonly string[]; readonly now: Date },
): LocalCheck {
  const warnings: string[] = [];
  const payload = parsed.payload as unknown as Partial<LicensePayload>;
  const kid = typeof parsed.header.kid === 'string' ? parsed.header.kid : '';

  // ③ kid 在 revokedKids → 拒绝启动
  if (kid !== '' && options.revokedKids.includes(kid)) {
    return { blocking: '签发密钥已被吊销', warnings, verifyResult: 'signature-failed' };
  }

  // ③ licVersion 过高 → 拒绝启动
  const licVersion = typeof payload.licVersion === 'number' ? payload.licVersion : 0;
  if (licVersion > SUPPORTED_LIC_VERSION) {
    return {
      blocking: '许可格式版本高于本客户端支持的版本',
      warnings,
      verifyResult: 'malformed',
    };
  }

  // ⑧ bindMode 本轮只实现 none 与 machine
  const bindMode = (payload.bindMode ?? 'none') as BindMode;
  if ((UNSUPPORTED_BIND_MODES as readonly string[]).includes(bindMode)) {
    warnings.push('当前绑定模式本版本暂不支持。');
  }

  const notBefore = payload.notBefore ? new Date(payload.notBefore) : null;
  const notAfter = payload.notAfter ? new Date(payload.notAfter) : null;
  const graceDays = typeof payload.graceDays === 'number' ? payload.graceDays : 30;

  // ④ now < notBefore → 拒绝启动
  if (notBefore && options.now < notBefore) {
    return {
      blocking: `许可尚未生效，生效时间 ${payload.notBefore?.slice(0, 10)}。`,
      warnings,
      verifyResult: 'not-yet-valid',
    };
  }

  if (notAfter) {
    const daysLeft = daysBetween(options.now, notAfter);
    // ⑤ 到期前 30 天起提示
    if (daysLeft > 0 && daysLeft <= 30) {
      warnings.push(`许可将于 ${daysLeft} 天后到期（${payload.notAfter?.slice(0, 10)}），请及时续期。`);
    }
    if (daysLeft <= 0) {
      const graceLeft = graceDays + daysLeft;
      // ⑥ 宽限期内全功能 + 提示
      if (graceLeft > 0) {
        warnings.push(`许可已到期，宽限 ${graceLeft} 天。宽限期满后将降级为只读。`);
      } else {
        // ⑦ 宽限期满 → 降级只读
        warnings.push('许可已过期。当前为只读模式：可查看、可导出、可备份。');
        return { blocking: null, warnings, verifyResult: 'expired' };
      }
    }
  }

  return { blocking: null, warnings, verifyResult: 'passed' };
}

/**
 * 分发器：**不调用任何 hook**。标准版直访只渲染与导航同语言的 `EditionGateView`，
 * 不挂载上传组件；版本未知（`null`/`undefined`）时不误关，由服务端做最终边界。
 */
export function AUTH04LicenseImport(props: AUTH04LicenseImportProps) {
  if (props.edition === 'personal') {
    return <EditionGateView {...AUTH04_LICENSE_IMPORT_GATE} />;
  }
  return <AUTH04LicenseImportData {...props} />;
}

function AUTH04LicenseImportData({
  licenseFileApi,
  loadedByAccountId,
  verifyJws,
  revokedKids = [],
  onImported,
}: AUTH04LicenseImportProps) {
  const [parsed, setParsed] = useState<ParsedJws | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [signatureNote, setSignatureNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [imported, setImported] = useState(false);

  async function handleFile(file: File) {
    setParseError(null);
    setSignatureNote(null);
    setActionError(null);
    setImported(false);

    const raw = await file.text();
    const result = parseJws(raw);
    if (!result.ok || !result.parsed) {
      setParsed(null);
      // docs/70：解析器未给出具体原因时走通用兜底，不得伪装成三段格式等具体错误
      setParseError(JWS_PARSE_ERROR_TEXT[result.error ?? 'UNKNOWN']);
      return;
    }

    // ① 验签
    if (verifyJws) {
      if (!verifyJws(result.parsed)) {
        setParsed(null);
        setParseError('许可文件校验失败（验签未通过），请联系发放方重新签发。');
        return;
      }
    } else {
      // docs/92 · 决策 20：同上，去掉「公钥表在工程骨架阶段提供」的过时括注
      //（公钥表已内置于 `@mrp/core` 的 `licensing/publicKeys.ts`）；只陈述本屏事实。
      setSignatureNote('当前未接入签名校验，仅完成本地结构与有效期校验。');
    }

    setParsed(result.parsed);
  }

  const checks = parsed ? runLocalChecks(parsed, { revokedKids, now: new Date() }) : null;

  async function handleImport() {
    if (!parsed) return;
    setActionError(null);
    setSubmitting(true);
    try {
      await licenseFileApi.importFile({ rawContent: parsed.raw, loadedByAccountId });
      setImported(true);
      onImported?.();
    } catch (error) {
      setActionError(businessErrorMessage(error, '许可文件导入失败，请稍后重试；若持续失败请联系管理员。'));
    } finally {
      setSubmitting(false);
    }
  }

  const payload = (parsed?.payload ?? {}) as Partial<LicensePayload>;

  return (
    <div className="mrp-page">
      <PageHeader
        title="许可文件导入与校验"
        subtitle="企业版。验签与校验全部在本地完成，无需联网。"
      />

      <Card>
        <CardHeader title="上传许可文件" description="文件为发放方签发的许可文件。" />
        <CardContent>
          <Dropzone
            accept={['.lic', '.jwt', '.txt']}
            hint="拖拽许可文件到此处，或点击选择文件"
            onUpload={async (file) => {
              await handleFile(file);
            }}
          />
          {parseError ? (
            <p role="alert" className="mrp-page__subtitle">
              {parseError}
            </p>
          ) : null}
          {signatureNote ? (
            <p className="mrp-page__subtitle">
              <Badge tone="warning">验签</Badge> {signatureNote}
            </p>
          ) : null}
        </CardContent>
      </Card>

      {parsed && checks ? (
        <Card>
          <CardHeader
            title="校验结果"
            action={
              <Badge tone={checks.verifyResult === 'passed' ? 'success' : 'danger'}>
                {VERIFY_RESULT_LABEL[checks.verifyResult]}
              </Badge>
            }
          />
          <CardContent>
            <div style={{ display: 'grid', gap: 10 }}>
              {/* ③ 阻断：拒绝启动（不是降级） */}
              {checks.blocking ? (
                <Badge tone="danger">
                  许可文件校验失败（{checks.blocking}），请联系发放方重新签发。
                </Badge>
              ) : null}
              {checks.warnings.map((warning) => (
                <Badge key={warning} tone="warning">
                  {warning}
                </Badge>
              ))}

              <div className="mrp-stat-row">
                <StatCard label="许可格式版本" value={String(payload.licVersion ?? '—')} />
                <StatCard label="宽限天数" value={String(payload.graceDays ?? 30)} />
                <StatCard
                  label="绑定模式"
                  value={
                    (SUPPORTED_BIND_MODES as readonly string[]).includes(payload.bindMode ?? 'none')
                      ? payload.bindMode === 'machine'
                        ? '绑定机器'
                        : '不绑定'
                      : '当前绑定模式暂不支持'
                  }
                />
              </div>

              <div className="mrp-field-grid">
                <span className="mrp-field-grid__label">许可编号</span>
                <span className="mrp-field-grid__value">{String(payload.licId ?? '—')}</span>
                <span className="mrp-field-grid__label">签发密钥标识</span>
                <span className="mrp-field-grid__value">{String(parsed.header.kid ?? '—')}</span>
                <span className="mrp-field-grid__label">数字签名</span>
                <span className="mrp-field-grid__value">{String(parsed.header.alg ?? 'EdDSA')}</span>
                <span className="mrp-field-grid__label">客户名称</span>
                <span className="mrp-field-grid__value">{String(payload.customerName ?? '—')}</span>
                <span className="mrp-field-grid__label">客户编码</span>
                <span className="mrp-field-grid__value">{String(payload.customerCode ?? '—')}</span>
                <span className="mrp-field-grid__label">版本</span>
                <span className="mrp-field-grid__value">{editionDisplayName(payload.edition ?? 'enterprise')}</span>
                <span className="mrp-field-grid__label">包含的能力</span>
                <span className="mrp-field-grid__value">
                  {entitlementsText((payload.entitlements ?? []).map((row) => ({ line: row.line, enabled: row.enabled, features: Array.isArray(row.features) ? row.features : [] })))}
                </span>
                <span className="mrp-field-grid__label">配额</span>
                <span className="mrp-field-grid__value">
                  {payload.limits
                    ? `组织数 ${payload.limits.orgLimit} / 用户数 ${payload.limits.userLimit} / 快照保留 ${payload.limits.snapshotRetention} / 实例数 ${payload.limits.instanceLimit}`
                    : '—'}
                </span>
                <span className="mrp-field-grid__label">生效起</span>
                <span className="mrp-field-grid__value">{String(payload.notBefore ?? '—')}</span>
                <span className="mrp-field-grid__label">到期日</span>
                <span className="mrp-field-grid__value">{String(payload.notAfter ?? '—')}</span>
                <span className="mrp-field-grid__label">绑定值</span>
                <span className="mrp-field-grid__value">{payload.bindValue ? '已记录' : '—'}</span>
                <span className="mrp-field-grid__label">签发方</span>
                <span className="mrp-field-grid__value">{String(payload.issuer ?? '—')}</span>
              </div>

              {actionError ? (
                <p role="alert" className="mrp-page__subtitle">
                  {actionError}
                </p>
              ) : null}

              {/* ② 校验通过立即生效；旧记录保留并标记「已被取代」 */}
              <Button
                variant="primary"
                loading={submitting}
                disabled={checks.blocking !== null}
                onClick={handleImport}
              >
                导入并立即生效
              </Button>
              {imported ? (
                <Badge tone="success">已导入并立即生效。旧许可记录已保留并标记「已被取代」。</Badge>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
