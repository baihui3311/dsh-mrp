/**
 * AUTH-03 · 个人版换机申请
 *
 * 路由：`/license/transfer`
 * 所属版本：个人版
 * 契约对象：POST /api/v1/activation/transfer（key-portal）；本地 license / license_event
 * 依赖组件：select、text-area、card、badge、button、dialog、empty-state、stat-card
 *
 * 关键交互：
 *  ① 客户端检测到 machineId 与本地记录不一致时自动进入本页（状态「已换机」，只读）
 *  ② 用户也可主动发起
 *  ③ 重装豁免：原因码 REINSTALL 且 5 个硬件分量中 4 个一致（仅 machineId 变）→ REINSTALL_EXEMPT，不消耗次数，自动通过
 *     ✅ docs/90 · C-8（决策 5 已采纳）：比对基线**已随许可状态下发** —— 门户在激活 / 续期响应里带
 *     `components`，客户端存进 `license` 表 `machine_*` 六列（迁移 0012），本页从许可行还原基线后
 *     与当前硬件比对（`licenseBaselineComponents` + `countComponentMatches`），docs/83 的
 *     「基线不可得 → `matched` 一律 0」降级路径**保留**为基线仍取不到时的口径（不伪造）。
 *     ⚠ **判定权在门户侧**：本页的「预计审批模式」只是预览，最终结论以提交后门户返回的
 *     `approvalMode` 为准；客户端**不自行判定豁免**，只把证据（对上了几个分量）摆给用户看。
 *  ④ 本年已用次数 < 3 且原因码 ≠ DEVICE_LOST → AUTO 自动通过
 *  ⑤ 已用 ≥ 3 或 DEVICE_LOST → MANUAL 转人工审批（本轮不实现，页面提示「已提交，等待发放方审批」）
 *  ⑥ 幂等键 = SHA-256("transfer"|activationId|newFingerprint)，不重复扣减次数
 *  ⑦ 审批通过后写入新激活记录，回到「已激活」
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
  Select,
  StatCard,
  TextArea,
  businessErrorMessage,
  editionDisplayName,
  useResource,
} from '@mrp/ui';
import {
  countComponentMatches,
  LICENSE_TRANSFER_LIMIT_PER_YEAR,
  REINSTALL_EXEMPT_MATCH_THRESHOLD,
  TRANSFER_COMPONENT_KEYS,
  type LicenseRow,
  type MachineComponents,
  type TransferApprovalMode,
  type TransferReasonCode,
} from '@mrp/api-client';
import type { ActivationApi, LicenseApi, TransferResponse } from '@mrp/api-client';
import { AUTH03_TRANSFER_SCOPE_NOTICE, EditionGateView } from '../mrp/editionGate';

/** ⑥ 幂等键 = SHA-256("transfer"|activationId|newFingerprint) */
export async function transferIdempotencyKey(
  activationId: string,
  newFingerprint: string,
): Promise<string> {
  const input = `transfer|${activationId}|${newFingerprint}`;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const TRANSFER_REASON_LABEL: Readonly<Record<TransferReasonCode, string>> = {
  REINSTALL: '系统重装',
  NEW_HARDWARE: '更换硬件',
  DEVICE_LOST: '设备丢失',
  OTHER: '其他',
};

export const TRANSFER_APPROVAL_MODE_LABEL: Readonly<Record<TransferApprovalMode, string>> = {
  AUTO: '自动通过',
  MANUAL: '人工审批',
  REINSTALL_EXEMPT: '重装豁免',
};

const TRANSFER_COMPONENT_LABEL: Readonly<Record<string, string>> = {
  platform: '操作系统',
  arch: '处理器架构',
  cpuModel: '处理器型号',
  cpuCores: '处理器核数',
  diskSerial: '磁盘序列号',
  hostname: '主机名',
};

/** ③④⑤ 审批模式判定（客户端预览；权威判定在 key-portal） */
export function decideApprovalMode(input: {
  readonly reasonCode: TransferReasonCode;
  readonly usedCount: number;
  readonly matchedComponents: number;
}): TransferApprovalMode {
  if (input.reasonCode === 'REINSTALL' && input.matchedComponents >= REINSTALL_EXEMPT_MATCH_THRESHOLD) {
    return 'REINSTALL_EXEMPT';
  }
  if (input.usedCount < LICENSE_TRANSFER_LIMIT_PER_YEAR && input.reasonCode !== 'DEVICE_LOST') {
    return 'AUTO';
  }
  return 'MANUAL';
}

/**
 * docs/90 · C-8（决策 5）：从许可行还原**激活时记录的组件比对基线**。
 *
 * 基线六列由门户随激活 / 续期响应下发（`components`），经 `license` 表 `machine_*`
 * 落库（迁移 0012），再由 `GET /api/v1/license` 透出。
 *
 * **六列全空 = 基线不可得**（旧库行 / 未激活 / 旧门户没下发）→ 返回 `null`，
 * 绝不拿当前硬件冒充基线（docs/83 报出的「自比恒真」缺陷形态）。
 * 本函数只做还原，**不做豁免判定** —— 判定权在门户侧。
 */
export function licenseBaselineComponents(license: LicenseRow | null | undefined): MachineComponents | null {
  if (license == null) return null;
  const present =
    license.machinePlatform !== null ||
    license.machineArch !== null ||
    license.machineCpuModel !== null ||
    license.machineCpuCores !== null ||
    license.machineDiskSerial !== null ||
    license.machineHostname !== null;
  if (!present) return null;
  return {
    platform: license.machinePlatform ?? '',
    arch: license.machineArch ?? '',
    cpuModel: license.machineCpuModel ?? '',
    cpuCores: license.machineCpuCores ?? 0,
    diskSerial: license.machineDiskSerial ?? '',
    hostname: license.machineHostname ?? '',
  };
}

export interface AUTH03TransferProps {
  readonly activationApi: ActivationApi;
  readonly licenseApi: LicenseApi;
  /** 当前许可版本；企业版（`enterprise`）直访时显示标准版流程适用说明，不挂载换机表单（docs/95 增量） */
  readonly edition?: string | null;
  /** 本机当前采集到的机器分量；未接入时为空，页面如实显示「未采集」 */
  readonly currentComponents?: MachineComponents | null;
  readonly currentFingerprint?: string;
  /** ① 检测到 machineId 不一致时由外层传入 true，页面降级为只读 */
  readonly detectedMismatch?: boolean;
  readonly onSubmitted?: (result: TransferResponse) => void;
}

/**
 * 分发器：**不调用任何 hook**。企业版直访 `/license/transfer` 时只渲染版本适用说明（PRD：属标准版许可流程），
 * 不挂载可提交的换机表单；标准版与版本未知（`null`/`undefined`）不误关。
 */
export function AUTH03Transfer(props: AUTH03TransferProps) {
  if (props.edition === 'enterprise') {
    return <EditionGateView {...AUTH03_TRANSFER_SCOPE_NOTICE} />;
  }
  return <AUTH03TransferData {...props} />;
}

function AUTH03TransferData({
  activationApi,
  licenseApi,
  currentComponents = null,
  currentFingerprint = '',
  detectedMismatch = false,
  onSubmitted,
}: AUTH03TransferProps) {
  const [reasonCode, setReasonCode] = useState<TransferReasonCode>('REINSTALL');
  const [reasonMessage, setReasonMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [result, setResult] = useState<TransferResponse | null>(null);

  const status = useResource(() => licenseApi.getStatus(), [licenseApi]);
  const license = status.data?.license ?? null;
  const usedCount = license?.transferUsed ?? 0;
  const limit = license?.transferLimit ?? LICENSE_TRANSFER_LIMIT_PER_YEAR;
  const remaining = Math.max(0, limit - usedCount);

  /**
   * docs/90 · C-8（决策 5）：**基线现在随许可状态下发**，比对是真的比对。
   *
   * `matchedComponents` 的语义始终是「当前硬件与**激活时记录的**组件清单的匹配数」。
   * 改造前基线拿不到 → 一律按 `0` 处理（docs/83 的保守降级，**该路径保留**）；
   * 现在基线来自许可行的 `machine_*` 六列（门户激活 / 续期响应下发，迁移 0012 落库），
   * 取不到时仍按 0 处理并如实标注 —— **绝不**用当前硬件自比（docs/83 的自比恒真缺陷）。
   *
   * `previewMode` 只是**预览**：豁免判定权在门户侧（`isReinstallExempt` 在 key-portal 算），
   * 客户端不自行判定，最终结论以提交后门户返回的 `approvalMode` 为准。
   */
  const baseline = licenseBaselineComponents(license);
  const matched =
    baseline !== null && currentComponents !== null
      ? countComponentMatches(baseline, currentComponents)
      : 0;
  const matchedBaselineAvailable = baseline !== null && currentComponents !== null;
  const previewMode = decideApprovalMode({ reasonCode, usedCount, matchedComponents: matched });

  async function handleSubmit() {
    setActionError(null);
    if (!license?.activationId) {
      setActionError('本地没有激活记录，无法发起换机。');
      return;
    }
    if (reasonMessage.trim() === '') {
      setActionError('请填写换机原因说明。');
      return;
    }
    setSubmitting(true);
    try {
      const idempotencyKey = await transferIdempotencyKey(license.activationId, currentFingerprint);
      const response = await activationApi.transfer({
        fromActivationId: license.activationId,
        fromFingerprint: license.machineFingerprint ?? '',
        toFingerprint: currentFingerprint,
        toComponents: currentComponents ?? {
          platform: '',
          arch: '',
          cpuModel: '',
          cpuCores: 0,
          diskSerial: '',
          hostname: '',
        },
        reasonCode,
        reasonMessage: reasonMessage.trim(),
        idempotencyKey,
      });
      setResult(response);
      onSubmitted?.(response);
      status.reload();
    } catch (error) {
      setActionError(businessErrorMessage(error, '换机申请提交失败，请稍后重试；若持续失败请联系管理员。'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mrp-page">
      <PageHeader title="换机申请" subtitle={`${editionDisplayName('personal')}。本年换机次数上限 3 次。`} />

      {detectedMismatch ? (
        <Card>
          <CardContent>
            <Badge tone="warning">已换机</Badge>
            <span style={{ marginLeft: 8 }}>
              检测到机器指纹变更，当前为只读模式。请提交换机申请。数据可查看、可导出、可备份。
            </span>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader title="换机额度" />
        <CardContent>
          <DataState
            state={status}
            emptyTitle="暂无许可记录"
            emptyText="当前还没有许可记录。"
          >
            {() => (
              <div className="mrp-stat-row">
                <StatCard label="本年剩余换机次数" value={`${remaining} / ${limit}`} />
                <StatCard label="已用次数" value={String(usedCount)} />
                <StatCard label="预计审批模式" value={TRANSFER_APPROVAL_MODE_LABEL[previewMode]} />
                {reasonCode === 'REINSTALL' && matchedBaselineAvailable ? (
                  // docs/90 · C-8：把**证据**摆出来（对上了几个分量、阈值是多少），
                  // 但结论仍由门户给 —— 客户端不自行判定豁免（决策 5）
                  <p className="mrp-readonly-hint">
                    组件比对证据：与激活时记录的基线相比，{TRANSFER_COMPONENT_KEYS.length} 个硬件分量中
                    {matched} 个一致（豁免阈值 {REINSTALL_EXEMPT_MATCH_THRESHOLD}）。
                    最终结论以发放方返回的审批模式为准。
                  </p>
                ) : null}
                {reasonCode === 'REINSTALL' && !matchedBaselineAvailable ? (
                  <p className="mrp-readonly-hint">
                    组件比对基线不可用（激活时记录的组件清单未随许可状态下发，或本机分量未采集），
                    本次重装豁免不生效，将按常规换机流程处理。
                  </p>
                ) : null}
              </div>
            )}
          </DataState>
        </CardContent>
      </Card>

      <Card>
        <CardHeader
          title="换机申请"
          description={
            reasonCode === 'REINSTALL' && matchedBaselineAvailable
              ? '提交换机申请，按所选原因进入审批流程；重装豁免由发放方按组件比对结果判定，本页只展示证据与预计模式。'
              : '提交换机申请，按所选原因进入审批流程；组件比对基线不可得时，重装原因按常规流程处理。'
          }
        />
        <CardContent>
          <div style={{ display: 'grid', gap: 10, maxWidth: 460 }}>
            <Select
              label="换机原因"
              aria-label="换机原因"
              value={reasonCode}
              disabled={detectedMismatch}
              options={[
                { value: 'REINSTALL', label: TRANSFER_REASON_LABEL.REINSTALL },
                { value: 'NEW_HARDWARE', label: TRANSFER_REASON_LABEL.NEW_HARDWARE },
                { value: 'DEVICE_LOST', label: TRANSFER_REASON_LABEL.DEVICE_LOST },
                { value: 'OTHER', label: TRANSFER_REASON_LABEL.OTHER },
              ]}
              onChange={(value) => setReasonCode(value as TransferReasonCode)}
            />
            <TextArea
              label="原因说明"
              placeholder="请说明换机原因"
              value={reasonMessage}
              disabled={detectedMismatch}
              onChange={(event) => setReasonMessage(event.target.value)}
            />
            <div className="mrp-field-grid">
              <span className="mrp-field-grid__label">本机机器分量</span>
              <span className="mrp-field-grid__value">
                {currentComponents
                  ? TRANSFER_COMPONENT_KEYS.map(
                      (key) => `${TRANSFER_COMPONENT_LABEL[key] ?? '硬件信息'}：${String(currentComponents[key] ?? '未采集')}`,
                    ).join('；')
                  : '未采集（本机未提供硬件信息）'}
              </span>
              <span className="mrp-field-grid__label">机器指纹</span>
              <span className="mrp-field-grid__value">{currentFingerprint ? '已采集' : '未采集'}</span>
            </div>
            {actionError ? (
              <p role="alert" className="mrp-page__subtitle">
                {actionError}
              </p>
            ) : null}
            <Button variant="primary" loading={submitting} onClick={handleSubmit}>
              提交换机申请
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* 结果与文案口径 ①–④ */}
      {result ? (
        <Card>
          <CardHeader title="提交结果" />
          <CardContent>
            <div style={{ display: 'grid', gap: 10 }}>
              {result.approvalMode === 'REINSTALL_EXEMPT' ? (
                <Badge tone="success">
                  检测到系统重装（硬件未变），本次不消耗换机次数。本年剩余 {result.remainingTransfers} /{' '}
                  {LICENSE_TRANSFER_LIMIT_PER_YEAR} 次。
                </Badge>
              ) : null}
              {result.approvalMode === 'AUTO' ? (
                <Badge tone="success">
                  换机成功。本年剩余换机次数 {result.remainingTransfers} / {LICENSE_TRANSFER_LIMIT_PER_YEAR}。
                </Badge>
              ) : null}
              {result.approvalMode === 'MANUAL' ? (
                <Badge tone="warning">
                  {reasonCode === 'DEVICE_LOST'
                    ? '设备丢失需人工审核，已提交申请。'
                    : `本年换机次数已用尽（${LICENSE_TRANSFER_LIMIT_PER_YEAR} / ${LICENSE_TRANSFER_LIMIT_PER_YEAR}）。已提交人工审批，请联系发放方。`}
                </Badge>
              ) : null}
              <p className="mrp-page__subtitle">已提交，等待发放方审批。</p>
              <div className="mrp-field-grid">
                <span className="mrp-field-grid__label">申请状态</span>
                <span className="mrp-field-grid__value">已记录</span>
                <span className="mrp-field-grid__label">审批模式</span>
                <span className="mrp-field-grid__value">
                  {TRANSFER_APPROVAL_MODE_LABEL[result.approvalMode]}
                </span>
                <span className="mrp-field-grid__label">是否消耗次数</span>
                <span className="mrp-field-grid__value">{result.consumed ? '是' : '否'}</span>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
