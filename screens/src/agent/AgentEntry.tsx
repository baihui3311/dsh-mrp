/**
 * 新会话入口视图（批13 · doc 104 · KevinUI 化重排，用户裁决「首屏视线里只有三件套」）：
 * **问候（你好，{用户名}）+ 干净大输入框 + 能力 chips 直排**——零说明、零卡片堆。
 * 概览四卡与上下文状态条撤出首屏，由 Workspace 装进页头「概览」按钮的次级面板；
 * 红条错误态（notice）、附件/输入错误反馈保留（必要信息）。chips 点击＝预填 composer（不自动发送）。
 * 无路由 hook、无数据请求，SSR / 纯函数测试可直接渲染断言；真实取数与 SSE 由 AgentWorkspace 负责。
 */
import type { ReactNode } from 'react';
import type { AgentAssistantNotice, AgentSuggestion } from './agentModel';
import { AGENT_SUGGESTIONS } from './agentModel';
import { AgentComposer } from './AgentComposer';

export interface AgentEntryViewProps {
  /** 批13：问候语用户名（取自现有会话状态 displayName；缺省/未登录 = 泛问候「你好」） */
  readonly userName?: string | null;
  /** 输入框 placeholder（批13：短句「问计划、缺料、交期」；缺省同此） */
  readonly placeholder?: string;
  readonly notice: AgentAssistantNotice | null;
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
  /** chips 预填载荷（由 Workspace 递增 token；本视图只负责渲染与回调） */
  readonly prefill?: { text: string; token: number } | null;
  /** chip 点击＝预填，不发送（发送权留给用户，写操作仍要先过审批） */
  readonly onPickChip?: (suggestion: AgentSuggestion) => void;
  /** 批19（doc 111）：概览卡片网格回首屏——Workspace 组好 ui-ov 四卡传入（形状见 AgentOverviewCards） */
  readonly overview?: ReactNode | null;
}

/** 批19（doc 111）：chips 彩色语义图标——几何线条 SVG（stroke=currentColor 随 tone 色调；无匹配回落圆） */
const CHIP_ICONS: Record<string, ReactNode> = {
  red: (
    <>
      <rect x="4" y="5" width="16" height="15" rx="2" />
      <path d="M8 10h8M8 14h5" />
    </>
  ),
  blue: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4l3 2" />
    </>
  ),
  violet: (
    <>
      <path d="M20 12a8 8 0 1 1-3-6.2" />
      <path d="M20 4v5h-5" />
    </>
  ),
  green: (
    <>
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 21h16" />
    </>
  ),
};

export function AgentEntryView({
  userName = null,
  placeholder,
  notice,
  busy,
  canAsk,
  attachNotice,
  inputError,
  onSend,
  onAttach,
  onRetryTools,
  prefill = null,
  onPickChip,
  overview = null,
}: AgentEntryViewProps) {
  const sendBlocked = busy || !canAsk;
  return (
    <section className="mrp-agent-entry" aria-label="新会话" data-testid="agent-entry">
      <div className="mrp-agent-entry-inner">
        <div className="mrp-agent-hero" data-testid="agent-hero">
          <span className="mrp-agent-hero-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 5h16M4 12h10M4 19h7" />
            </svg>
          </span>
          <h1 className="mrp-agent-title">BHMRP 计划助手</h1>
          <p className="mrp-agent-greeting">你好{userName?.trim() ? `，${userName.trim()}` : ''}</p>
        </div>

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
            placeholder={placeholder ?? "问计划、缺料、交期"}
            onSend={(message) => onSend(message)}
            onAttach={onAttach}
            busy={busy}
            autoFocus
            prefill={prefill}
          />
        </div>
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
              <svg className="mrp-agent-chip-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {CHIP_ICONS[suggestion.tone] ?? <circle cx="12" cy="12" r="9" />}
              </svg>
              {suggestion.title}
            </button>
          ))}
        </section>

        {/* 批19（doc 111）：概览卡片网格回首屏（推翻批13 次级面板决策）——S02 标杆形态 */}
        {overview}
      </div>
    </section>
  );
}
