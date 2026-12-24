/**
 * 会话中基础转录视图（item 40 · 纯呈现层）。
 *
 * 本项：用户消息 + 助手回答文本/来源摘要 + 流式状态（思考中 / 发送中 / 中断 / 重试 / 新建）
 * + 审批请求基础提示（不伪造已执行；完整审批卡、工具卡、证据卡、产物面板由 item 41 接入，
 * 状态模型已保留 toolCalls / approvals / sources 供其直接使用）。
 */
import { ThinkingLoader } from './vendor/affectui/thinking-loader';
import type { AgentAssistantNotice, AgentContextSummary, AgentConversationState, AgentSuggestion } from './agentModel';
import {
  AGENT_SUGGESTIONS,
  answerParagraphs,
  isConversationBusy,
  pendingApprovalOf,
  sourceDisplayText,
} from './agentModel';
import { AgentComposer } from './AgentComposer';

export type AgentHistoryPhase = 'loading' | 'ready' | 'not-found' | 'unavailable' | 'error';

export interface AgentConversationViewProps {
  readonly sessionTitle: string;
  readonly state: AgentConversationState;
  readonly historyPhase: AgentHistoryPhase;
  readonly historyErrorText: string | null;
  readonly onRetryHistory?: () => void;
  readonly notice: AgentAssistantNotice | null;
  readonly context: AgentContextSummary;
  readonly canAsk: boolean;
  readonly attachNotice: string | null;
  readonly inputError: string | null;
  readonly onSend: (content: string) => void;
  readonly onSendSuggestion: (suggestion: AgentSuggestion) => void;
  readonly onStop: () => void;
  readonly onRetry: () => void;
  readonly onAttach: () => void;
  readonly onNewSession: () => void;
  readonly onRetryTools?: () => void;
  readonly onNavigate: (to: string) => void;
}

function NoticeBar({ notice, onRetryTools }: { notice: AgentAssistantNotice | null; onRetryTools?: () => void }) {
  if (!notice) return null;
  return (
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
  );
}

export function AgentConversationView({
  sessionTitle,
  state,
  historyPhase,
  historyErrorText,
  onRetryHistory,
  notice,
  context,
  canAsk,
  attachNotice,
  inputError,
  onSend,
  onSendSuggestion,
  onStop,
  onRetry,
  onAttach,
  onNewSession,
  onRetryTools,
  onNavigate,
}: AgentConversationViewProps) {
  const busy = isConversationBusy(state);
  const pendingApproval = pendingApprovalOf(state);
  const lastAssistantIndex = (() => {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      if (state.messages[i]!.role === 'assistant') return i;
    }
    return -1;
  })();

  if (historyPhase !== 'ready') {
    const title =
      historyPhase === 'loading'
        ? '正在读取会话…'
        : historyPhase === 'not-found'
          ? '会话不存在或已无权查看'
          : historyPhase === 'unavailable'
            ? '本机服务尚未启动'
            : '无法读取会话内容';
    const text =
      historyPhase === 'loading'
        ? '正在加载该会话的历史消息与来源。'
        : historyPhase === 'not-found'
          ? '该会话可能已被删除，或不属于当前账套与账号；可以新建会话继续提问。'
          : historyPhase === 'unavailable'
            ? '暂时无法读取会话内容；请确认本机服务已启动后重试。'
            : (historyErrorText ?? '读取会话内容失败，请稍后重试。');
    return (
      <section className="mrp-agent-conversation" data-testid="agent-conversation" data-state={historyPhase}>
        <div className="mrp-agent-history-state-card" role={historyPhase === 'loading' ? 'status' : 'alert'}>
          <h2>{title}</h2>
          <p>{text}</p>
          <div className="mrp-agent-state-actions">
            {historyPhase !== 'loading' && historyPhase !== 'not-found' && onRetryHistory ? (
              <button type="button" className="mrp-agent-secondary" onClick={onRetryHistory}>
                重试
              </button>
            ) : null}
            {historyPhase !== 'loading' ? (
              <button type="button" className="mrp-agent-secondary" onClick={onNewSession}>
                新建会话
              </button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="mrp-agent-conversation" data-testid="agent-conversation" data-state="ready">
      <div className="mrp-agent-thread" aria-label="会话内容">
        <div className="mrp-agent-thread-inner">
          <div className="mrp-agent-conversation-head">
            <h1 className="mrp-agent-conversation-title">{sessionTitle}</h1>
            <span className="mrp-agent-conversation-context">{context.orgLine}</span>
          </div>
          <NoticeBar notice={notice} onRetryTools={onRetryTools} />

          {state.messages.length === 0 ? (
            <p className="mrp-agent-history-empty">这个会话还没有消息，继续提问吧。</p>
          ) : null}

          {state.messages.map((message, index) => {
            if (message.role === 'user') {
              return (
                <article key={message.id} className="mrp-agent-msg mrp-agent-msg--user" data-testid="user-message">
                  <div className="mrp-agent-bubble">{message.content}</div>
                </article>
              );
            }
            const isLastAssistant = index === lastAssistantIndex;
            const streaming = message.status === 'streaming';
            const paragraphs = answerParagraphs(message.content);
            return (
              <article
                key={message.id}
                className="mrp-agent-msg mrp-agent-msg--assistant"
                data-testid="assistant-message"
                data-status={message.status}
              >
                {streaming ? (
                  <div className="mrp-agent-thinking" data-testid="agent-thinking">
                    <ThinkingLoader
                      variant="plain"
                      size="sm"
                      phases={[state.thinking?.message ?? '正在准备回答…']}
                      phase={0}
                    />
                  </div>
                ) : null}
                {paragraphs.length > 0 ? (
                  <div className="mrp-agent-answer">
                    {paragraphs.map((paragraph, i) => (
                      <p key={i}>{paragraph}</p>
                    ))}
                  </div>
                ) : null}
                {isLastAssistant && pendingApproval ? (
                  <div className="mrp-agent-approval-pending" data-testid="approval-pending" role="status">
                    <b>{pendingApproval.actionLabel}</b>
                    <span>
                      ：已生成写操作审批请求，等待你确认后再执行；当前尚未写入任何数据。
                    </span>
                  </div>
                ) : null}
                {message.sources.length > 0 ? (
                  <div className="mrp-agent-sources" data-testid="assistant-sources" aria-label="回答来源">
                    <span className="mrp-agent-sources-label">来源：</span>
                    {message.sources.map((source, i) => (
                      <span className="mrp-agent-source" key={`${source.type}-${source.ref}-${i}`}>
                        {sourceDisplayText(source)}
                      </span>
                    ))}
                  </div>
                ) : message.sourcesTruncated ? (
                  <div
                    className="mrp-agent-sources mrp-agent-sources--truncated"
                    data-testid="assistant-sources-truncated"
                    role="note"
                  >
                    来源明细较多，已超出会话摘要存储上限；重新提问可查看完整来源。
                  </div>
                ) : null}
                {message.status === 'error' ? (
                  <div className="mrp-agent-msg-status" role="alert" data-testid="assistant-error">
                    <span>{state.errorMessage ?? '本次回答未完成，请稍后重试。'}</span>
                    {isLastAssistant && state.lastQuestion ? (
                      <button type="button" className="mrp-agent-link-btn" onClick={onRetry}>
                        重试
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {message.status === 'aborted' ? (
                  <div className="mrp-agent-msg-status" role="status" data-testid="assistant-aborted">
                    <span>已停止生成。</span>
                    {isLastAssistant && state.lastQuestion ? (
                      <button type="button" className="mrp-agent-link-btn" onClick={onRetry}>
                        重试
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {streaming && isLastAssistant ? (
                  <div className="mrp-agent-msg-actions">
                    <button type="button" className="mrp-agent-secondary" onClick={onStop}>
                      停止生成
                    </button>
                  </div>
                ) : null}
              </article>
            );
          })}

          {state.phase === 'sending' && state.messages.length === 0 ? (
            <p className="mrp-agent-history-empty" role="status">
              正在准备回答…
            </p>
          ) : null}

          {state.messages.length === 0 && state.phase !== 'sending' ? (
            <section className="mrp-agent-suggestions mrp-agent-suggestions--compact" aria-label="建议问题">
              {AGENT_SUGGESTIONS.slice(0, 4).map((suggestion) => (
                <button
                  key={suggestion.id}
                  type="button"
                  className={`mrp-agent-suggestion mrp-agent-suggestion--${suggestion.tone}`}
                  disabled={busy || !canAsk}
                  onClick={() => onSendSuggestion(suggestion)}
                >
                  <span className="mrp-agent-suggestion-title">{suggestion.title}</span>
                  <span className="mrp-agent-suggestion-desc">{suggestion.description}</span>
                </button>
              ))}
            </section>
          ) : null}
          <div className="mrp-agent-go-workspace">
            <button type="button" className="mrp-agent-link-btn" onClick={() => onNavigate('/runs/current/plans')}>
              查看计划结果 →
            </button>
            <button type="button" className="mrp-agent-link-btn" onClick={() => onNavigate('/runs')}>
              去运算 →
            </button>
          </div>
        </div>
      </div>

      <div className="mrp-agent-chat-composer-zone">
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
        <AgentComposer
          placeholder="继续问，例如：如果催不到，改期影响多大？"
          onSend={(message) => onSend(message)}
          onAttach={onAttach}
          busy={busy}
        />
        <p className="mrp-agent-composer-hint">
          {busy ? (
            <span role="status">正在回答，可查看上方输出；需要中断可点「停止生成」。</span>
          ) : (
            <span>BHMRP 计划助手可能会出错，请核对来源单据；写操作须审批并留痕。</span>
          )}
        </p>
      </div>
    </section>
  );
}
