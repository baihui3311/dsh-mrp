/**
 * 新会话入口视图（item 40 · 纯呈现层，doc 68 按 S02 助手首页形状重排）：
 * 居中域标题 + composer（含「自动 · 写操作需审批」模式语义）+ **快捷 chips 行** + **概览四卡** + 上下文脚注。
 *
 * 与改造前的差别只有排布与 chips 交互（chip 点击＝**预填 composer**，不自动发送）；
 * 诚实横幅（`notice`）、上下文脚注（`context`）、审批语义、确定性 intent 产品逻辑一字未改。
 * 无路由 hook、无数据请求，SSR / 纯函数测试可直接渲染断言；真实取数与 SSE 由 AgentWorkspace 负责。
 */
import type { ReactNode } from 'react';
import type { AgentAssistantNotice, AgentContextSummary, AgentSuggestion } from './agentModel';
import { AGENT_SUGGESTIONS } from './agentModel';
import { AgentComposer } from './AgentComposer';

export interface AgentEntryViewProps {
  readonly orgName?: string | null;
  readonly notice: AgentAssistantNotice | null;
  readonly context: AgentContextSummary;
  readonly busy: boolean;
  readonly canAsk: boolean;
  readonly attachNotice: string | null;
  readonly inputError: string | null;
  readonly onSend: (content: string, intent?: string) => void;
  /**
   * 本视图**不再调用**（doc 68：入口页 chips 改成预填，发送权留给用户）；
   * 保留为可选字段只为不撕裂既有调用点与会话内建议卡的形状。会话视图仍用它直接发送。
   */
  readonly onSendSuggestion?: (suggestion: AgentSuggestion) => void;
  readonly onAttach: () => void;
  readonly onRetryTools?: () => void;
  readonly onNavigate: (to: string) => void;
  /** chips 预填载荷（由 Workspace 递增 token；本视图只负责渲染与回调） */
  readonly prefill?: { text: string; token: number } | null;
  /** chip 点击＝预填，不发送（发送权留给用户，写操作仍要先过审批） */
  readonly onPickChip?: (suggestion: AgentSuggestion) => void;
  /** 概览四卡由 Workspace 组好数据后传入；`null` = 数据面未就绪 ⇒ 渲染诚实占位而不是空卡阵列 */
  readonly overview?: ReactNode | null;
}

export function AgentEntryView({
  orgName,
  notice,
  context,
  busy,
  canAsk,
  attachNotice,
  inputError,
  onSend,
  onAttach,
  onRetryTools,
  onNavigate,
  prefill = null,
  onPickChip,
  overview = null,
}: AgentEntryViewProps) {
  const sendBlocked = busy || !canAsk;
  return (
    <section className="mrp-agent-entry" aria-label="新会话" data-testid="agent-entry">
      <div className="mrp-agent-entry-inner">
        <p className="mrp-agent-identity">
          <span className="mrp-agent-identity-dot" aria-hidden="true" />
          BHMRP 计划助手 · 规则助手与工具 · 回答附证据与计算过程
        </p>
        <h1 className="mrp-agent-title">今天想先弄清楚哪件事？</h1>
        <p className="mrp-agent-lead">
          直接问计划、缺料、交期，或者让我跑一次运算、查清原因、起草操作。写操作会先请你审批，所有数字可核对来源。
        </p>

        {notice ? (
          <div
            className={`mrp-agent-notice mrp-agent-notice--${notice.tone}`}
            role={notice.tone === 'error' ? 'alert' : 'status'}
            data-testid="agent-assistant-notice"
          >
            <span>{notice.text}</span>
            {notice.retryable && onRetryTools ? (
              <button type="button" className="mrp-agent-link-btn" onClick={onRetryTools}>
                重试
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="mrp-agent-entry-composer">
          <AgentComposer
            placeholder="问我：本周哪些料会影响交期？或：某个物料为什么缺料？"
            onSend={(message) => onSend(message)}
            onAttach={onAttach}
            busy={busy}
            autoFocus
            prefill={prefill}
          />
        </div>
        <p className="mrp-agent-composer-hint">
          <span>Enter 发送 · Shift+Enter 换行</span>
          <span>答案只读当前账套与最近运算快照；不编造数据</span>
        </p>
        {attachNotice ? (
          <p className="mrp-agent-attach-note" role="status">
            {attachNotice}
          </p>
        ) : null}
        {inputError ? (
          <p className="mrp-agent-input-error" role="alert" data-testid="agent-input-error">
            {inputError}
          </p>
        ) : null}

        {/*
         * 快捷 chips（S02 同款一行胶囊）：四条都是**完整问句**，点击写入 composer 而非直接发送；
         * 「直接发送」的老通道 onSendSuggestion 仍保留（会话内建议走它），两条语义在 DOM 上可分辨。
         */}
        <section className="mrp-agent-chips" aria-label="快捷提问" data-testid="agent-chips">
          <span className="mrp-agent-chips-label">快捷提问</span>
          {AGENT_SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion.id}
              type="button"
              className={`mrp-agent-chip-btn mrp-agent-chip-btn--${suggestion.tone}`}
              data-testid={`agent-chip-${suggestion.id}`}
              data-sends="false"
              disabled={sendBlocked || onPickChip === undefined}
              onClick={() => onPickChip?.(suggestion)}
              title={`${suggestion.description}（点击填入输入框，可改后再发送）`}
            >
              {suggestion.title}
            </button>
          ))}
        </section>

        {overview}

        <section className="mrp-agent-context" aria-label="当前上下文" data-testid="agent-context-bar">
          <span className="mrp-agent-context-dot" aria-hidden="true" />
          <span className="mrp-agent-context-text">
            当前上下文：<b>{orgName?.trim() || context.orgLine.replace(/^当前账套：/, '')}</b>
            <span className="mrp-agent-context-sep"> · </span>
            {context.runLine}
            <span className="mrp-agent-context-sep"> · </span>
            {context.issuesLine}
          </span>
          <button
            type="button"
            className="mrp-agent-link-btn"
            onClick={() => onNavigate(context.hasCompletedRun ? '/runs/current/plans' : '/runs')}
          >
            {context.hasCompletedRun ? '查看计划结果 →' : '去运算 →'}
          </button>
        </section>
      </div>
    </section>
  );
}
