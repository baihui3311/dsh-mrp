/**
 * MRP-15 详情抽屉与处置弹窗（全部为**无 hook 纯展示组件**，便于 SSR 与元素树直调 `onClick` 断言）。
 *
 * 文案与语义红线（2026-12-16 定稿）：
 *  - 「采纳（仅标记）」：`仅记录处置状态并留痕，不修改 / 确认计划订单，不创建采购订单。`
 *  - 「采纳并写入运算参数」（参数调整，`save-parameters`）：
 *    `将写入新的运算参数版本（批量规则改为按需），不进入计划确认流程。`
 *  - 「进入计划确认流程」（仅下单/催交，`plan-execution`）：缺功能位置灰 + 「企业版」标签；
 *    缺角色权限不渲染 + 角色说明；两类门禁绝不混用。
 *  - 「驳回」：`AlertDialog`（`confirmLabel="确认驳回"` / `cancelLabel="取消"` / `closeLabel="关闭"` / `danger`），
 *    原因**选填可空**（区别于 MRP-04 计划单驳回必填）。
 */
import type { ApiError } from '@mrp/api-client';
import {
  AlertDialog,
  Badge,
  Button,
  Dialog,
  TextField,
  featureLabel,
} from '@mrp/ui';
import { orgDateTime } from '@mrp/ui';
import { CreateFormError } from '../mrp/createForms';
import { EDITION_TAG_ENTERPRISE } from '../mrp/editionGate';
import {
  EVIDENCE_TYPE_LABELS,
  ENTER_CONFIRM_DESCRIPTION,
  PARAMETER_ADOPT_DESCRIPTION,
  PLAN_EXECUTION_FEATURE,
  PRIORITY_BADGE_TONE,
  REJECT_DESCRIPTION,
  SHALLOW_ADOPT_DESCRIPTION,
  STATUS_BADGE_TONE,
  parameterAdjustRoleHint,
  suggestionActionAvailability,
  suggestionSummary,
  type AiParameterChange,
  type AiSuggestion,
  type SuggestionActionKind,
} from './suggestionsModel';

export type SuggestionDialogKind = 'adopt' | 'enter-confirm' | 'reject';

export interface SuggestionDialogState {
  readonly kind: SuggestionDialogKind;
  readonly suggestionId: string;
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function ParameterChangeView({ change }: { readonly change: AiParameterChange }) {
  return (
    <div className="mrp-parameter-change" role="status" data-lot-sizing-rule={change.lotSizingRule}>
      <div className="mrp-detail-section__head">
        <Badge tone="success">已写入新运算参数版本</Badge>
        <span>
          参数版本：{change.parameterVersionBefore} → {change.parameterVersionAfter}
        </span>
      </div>
      <p className="mrp-calc-process">
        批量规则已调整为「{change.lotSizingRule === 'lot-for-lot' ? '按需（lot-for-lot）' : change.lotSizingRule}」；
        {change.planTouched === false ? '未改动任何计划订单，未进入计划确认流程。' : ''}
      </p>
      {change.changes.length > 0 ? (
        <ul className="mrp-change-list">
          {change.changes.map((c) => (
            <li key={c.field}>
              {c.label}（{c.field}）：{displayValue(c.before)} → {displayValue(c.after)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export interface SuggestionDetailBodyProps {
  readonly item: AiSuggestion;
  readonly timeZone?: string | null;
  /** 本次采纳刚返回的参数版本变化（优先于历史记录展示） */
  readonly latestParameterChange?: AiParameterChange | null;
}

export function SuggestionDetailBody(props: SuggestionDetailBodyProps) {
  const { item, timeZone, latestParameterChange } = props;
  const chain = [...(item.evidenceChain ?? [])].sort((a, b) => a.sequence - b.sequence);
  const parameterChange = latestParameterChange ?? item.parameterChange ?? null;

  return (
    <div className="mrp-suggestion-detail">
      <section className="mrp-detail-section" aria-label="建议内容与处置留痕">
        <h4 className="mrp-detail-section__title">建议内容与处置留痕</h4>
        <div className="mrp-detail-badges">
          <Badge tone={PRIORITY_BADGE_TONE[item.priority]}>优先级：{item.priorityLabel}</Badge>
          <Badge tone="info">{item.typeLabel}</Badge>
          <Badge tone={STATUS_BADGE_TONE[item.adoptStatus]}>
            {item.statusLabel}
            {item.adoptStatus === 'adopted' && item.adoptionModeLabel ? ` · ${item.adoptionModeLabel}` : ''}
          </Badge>
        </div>
        <dl className="mrp-detail-kv">
          <dt>建议摘要</dt>
          <dd>{suggestionSummary(item)}</dd>
          <dt>来源单据</dt>
          <dd>{item.sourceDocNo || '—'}</dd>
          <dt>关联计划</dt>
          <dd>{item.linkedPlanId ? '已关联计划订单' : '—'}</dd>
          <dt>来源运算</dt>
          <dd>{item.runId ? '当前运算快照' : '—'}</dd>
          <dt>证据摘要</dt>
          <dd>{item.evidence || '—'}</dd>
        </dl>
        {item.adoptStatus !== 'pending' ? (
          <dl className="mrp-detail-kv mrp-disposition-trace" data-status={item.adoptStatus}>
            <dt>处置人</dt>
            <dd>{item.dispositionBy ?? '—'}</dd>
            <dt>处置时间</dt>
            <dd>{item.dispositionAt ? orgDateTime(item.dispositionAt, timeZone) : '—'}</dd>
            <dt>处置原因</dt>
            <dd>{item.dispositionReason?.trim() ? item.dispositionReason : '（未填写原因）'}</dd>
          </dl>
        ) : null}
        {parameterChange ? <ParameterChangeView change={parameterChange} /> : null}
      </section>

      <section className="mrp-detail-section" aria-label="证据链">
        <h4 className="mrp-detail-section__title">证据链（是什么单子的需求）</h4>
        {chain.length > 0 ? (
          <ol className="mrp-evidence-list">
            {chain.map((ev) => (
              <li key={ev.evidenceId} className="mrp-evidence-item" data-sequence={ev.sequence}>
                <div className="mrp-evidence-item__head">
                  <span className="mrp-evidence-item__seq">{ev.sequence}</span>
                  <strong>{ev.title}</strong>
                  <Badge tone="neutral">{EVIDENCE_TYPE_LABELS[ev.evidenceType] ?? ev.evidenceType}</Badge>
                </div>
                <p className="mrp-evidence-item__content">{ev.content}</p>
                {ev.sourceRef ? <span className="mrp-evidence-item__ref">来源引用：{ev.sourceRef}</span> : null}
              </li>
            ))}
          </ol>
        ) : (
          <p className="mrp-readonly-hint">暂无证据明细</p>
        )}
      </section>

      <section className="mrp-detail-section" aria-label="计算过程">
        <h4 className="mrp-detail-section__title">计算过程（怎么算出来、为什么这么建议）</h4>
        {item.calculationProcess?.trim() ? (
          <p className="mrp-calc-process">{item.calculationProcess}</p>
        ) : (
          <p className="mrp-readonly-hint">暂无计算过程说明</p>
        )}
      </section>
    </div>
  );
}

function GatedActionButton(props: {
  readonly label: string;
  readonly variant: 'primary' | 'secondary';
  readonly gatedByEdition: boolean;
  readonly disabled: boolean;
  readonly busy?: boolean;
  readonly onClick: () => void;
}) {
  const { label, variant, gatedByEdition, disabled, busy, onClick } = props;
  const isDisabled = disabled || gatedByEdition;
  return (
    <span
      className={gatedByEdition ? 'mrp-plan-action is-locked' : 'mrp-plan-action'}
      data-feature={gatedByEdition ? PLAN_EXECUTION_FEATURE : undefined}
    >
      <Button
        variant={variant}
        size="sm"
        loading={busy}
        disabled={isDisabled}
        aria-disabled={isDisabled ? true : undefined}
        onClick={gatedByEdition ? undefined : onClick}
      >
        {label}
      </Button>
      {gatedByEdition ? <em className="mrp-topbar__sub-tag">{EDITION_TAG_ENTERPRISE}</em> : null}
    </span>
  );
}

export interface SuggestionActionFooterProps {
  readonly item: AiSuggestion;
  readonly permissions?: readonly string[];
  readonly hasPlanExecution?: boolean;
  readonly readOnly: boolean;
  readonly busyAction: SuggestionActionKind | null;
  readonly onAction: (kind: SuggestionActionKind) => void;
}

/** 抽屉 footer：严格按 `availableActions` + 许可只读 + `plan-execution` 门禁 + `save-parameters` 渲染 */
export function SuggestionActionFooter(props: SuggestionActionFooterProps) {
  const { item, permissions, hasPlanExecution, readOnly, busyAction, onAction } = props;
  const busy = busyAction !== null;

  if (item.adoptStatus !== 'pending') {
    return (
      <div className="mrp-action-footer" data-disposed={item.adoptStatus}>
        <Badge tone={STATUS_BADGE_TONE[item.adoptStatus]}>
          {item.adoptStatus === 'rejected'
            ? '已驳回（终态，不可恢复）'
            : `已采纳${item.adoptionModeLabel ? ` · ${item.adoptionModeLabel}` : ''}`}
        </Badge>
        {item.dispositionBy ? <span>处置人：{item.dispositionBy}</span> : null}
        {item.dispositionReason?.trim() ? <span>原因：{item.dispositionReason}</span> : null}
      </div>
    );
  }

  if (item.type === 'substitute') {
    return (
      <div className="mrp-action-footer">
        <span className="mrp-readonly-hint">替代料建议当前仅展示只读详情，不提供在线处置。</span>
      </div>
    );
  }

  const base = { item, permissions, hasPlanExecution, readOnly, busy };
  const adopt = suggestionActionAvailability({ ...base, kind: 'adopt' });
  const enterConfirm = suggestionActionAvailability({ ...base, kind: 'enter-confirm' });
  const reject = suggestionActionAvailability({ ...base, kind: 'reject' });
  const isParameterAdjust = item.type === 'parameter-adjust';
  const paramRoleHint = parameterAdjustRoleHint(item);

  return (
    <div className="mrp-action-footer" data-type={item.type}>
      {adopt.visible ? (
        <GatedActionButton
          label={isParameterAdjust ? '采纳并写入运算参数' : '采纳（仅标记）'}
          variant="primary"
          gatedByEdition={false}
          disabled={adopt.disabled}
          busy={busyAction === 'adopt'}
          onClick={() => onAction('adopt')}
        />
      ) : null}
      {paramRoleHint ? <span className="mrp-readonly-hint">{paramRoleHint}</span> : null}
      {!isParameterAdjust && adopt.roleHint ? (
        <span className="mrp-readonly-hint">{adopt.roleHint}</span>
      ) : null}

      {enterConfirm.visible ? (
        <GatedActionButton
          label="进入计划确认流程"
          variant="secondary"
          gatedByEdition={enterConfirm.gatedByEdition}
          disabled={enterConfirm.disabled}
          busy={busyAction === 'enter-confirm'}
          onClick={() => onAction('enter-confirm')}
        />
      ) : null}
      {enterConfirm.roleHint ? (
        <span className="mrp-readonly-hint">{enterConfirm.roleHint}</span>
      ) : null}
      {enterConfirm.visible && enterConfirm.gatedByEdition ? (
        <span className="mrp-readonly-hint">
          进入计划确认流程属{EDITION_TAG_ENTERPRISE}能力（{featureLabel(PLAN_EXECUTION_FEATURE)}），当前版本不可用且不会发起请求；可在「许可与版本」页查看当前许可范围。
        </span>
      ) : null}

      {reject.visible ? (
        <GatedActionButton
          label="驳回"
          variant="secondary"
          gatedByEdition={false}
          disabled={reject.disabled}
          busy={busyAction === 'reject'}
          onClick={() => onAction('reject')}
        />
      ) : null}
      {reject.roleHint ? <span className="mrp-readonly-hint">{reject.roleHint}</span> : null}

      {readOnly ? (
        <span className="mrp-readonly-hint">许可已到期或处于只读状态，当前只能查看；续期或重新激活许可后即可继续操作。</span>
      ) : null}
    </div>
  );
}

export interface SuggestionActionDialogsProps {
  readonly item: AiSuggestion | null;
  readonly dialog: SuggestionDialogState | null;
  readonly reason: string;
  readonly busy: boolean;
  readonly error: ApiError | null;
  readonly onReasonChange: (value: string) => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<void>;
}

/** 采纳 / 进入确认用 `Dialog`；驳回用 `AlertDialog`（原因选填可空，失败保持打开） */
export function SuggestionActionDialogs(props: SuggestionActionDialogsProps) {
  const { item, dialog, reason, busy, error, onReasonChange, onCancel, onConfirm } = props;
  const kind = dialog?.kind ?? null;
  const isParameterAdjust = item?.type === 'parameter-adjust';

  let adoptTitle = '采纳（仅标记）';
  let adoptDescription = SHALLOW_ADOPT_DESCRIPTION;
  let confirmLabel = '确认采纳';
  if (kind === 'adopt' && isParameterAdjust) {
    adoptTitle = '采纳并写入运算参数';
    adoptDescription = PARAMETER_ADOPT_DESCRIPTION;
    confirmLabel = '确认写入参数';
  } else if (kind === 'enter-confirm') {
    adoptTitle = '进入计划确认流程';
    adoptDescription = ENTER_CONFIRM_DESCRIPTION;
    confirmLabel = '确认进入确认流程';
  }

  const reasonField = (
    <TextField
      label={kind === 'reject' ? '驳回原因（选填）' : '处置说明（选填）'}
      placeholder={kind === 'reject' ? '可留空；填写后用于处置记录' : '可留空；填写后用于操作记录'}
      value={reason}
      maxLength={512}
      disabled={busy}
      onChange={(event) => onReasonChange(event.target.value)}
    />
  );

  return (
    <>
      <Dialog
        open={kind === 'adopt' || kind === 'enter-confirm'}
        onOpenChange={(open) => {
          if (!open && !busy) onCancel();
        }}
        title={adoptTitle}
        description={adoptDescription}
        closeLabel="关闭"
        size="md"
        footer={
          <>
            <Button variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              onClick={() => {
                void Promise.resolve(onConfirm()).catch(() => undefined);
              }}
            >
              {confirmLabel}
            </Button>
          </>
        }
      >
        <div className="mrp-dialog-form">
          {item ? (
            <p className="mrp-calc-process">
              {item.materialCode} · {item.materialName}（{suggestionSummary(item)}）
            </p>
          ) : null}
          {reasonField}
          <CreateFormError error={error} />
        </div>
      </Dialog>

      <AlertDialog
        open={kind === 'reject'}
        onOpenChange={(open) => {
          if (!open && !busy) onCancel();
        }}
        title="驳回该 AI 建议？"
        description={REJECT_DESCRIPTION}
        confirmLabel="确认驳回"
        cancelLabel="取消"
        danger
        onCancel={onCancel}
        onConfirm={async () => {
          await onConfirm();
        }}
      >
        <div className="mrp-dialog-form">
          {reasonField}
          <CreateFormError error={error} />
        </div>
      </AlertDialog>
    </>
  );
}
