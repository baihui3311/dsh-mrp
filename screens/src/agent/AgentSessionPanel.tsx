/**
 * 助手页「会话面板」（doc 68 · Agent 页 S02 对齐批）。
 *
 * ## 它取代了什么
 * 改造前 `AgentShell.tsx` 自成一档壳（品牌 / 组织 / 新会话 / 会话历史 / 工作区 / 账号 / 顶栏面包屑），
 * 于是助手页绕过了统一壳 `MrpShell`——用户对照 S02 的截图投诉「一点也不像」的**根因就在这里**
 * （报告 68 §1）。本批把壳换成 `MrpShell` 一档，**只把 S02 也没有等价物的两件事留在页内**：
 *  ① 会话列表（S02 放在壳的左侧 chats 列；MRP 统一壳的 rail 是**导航分组**、没有会话槽）
 *     → 按 S02 的「抽屉承载次要内容」口径，做成页内会话面板，从页头按钮打开；
 *  ② 工作区下钻链接（业务屏入口）→ 同样收进面板，rail 里已有同名导航项，**不做第二套导航**。
 *
 * 壳位（品牌 / 组织 / 时区 / 语言 / 主题 / 账号 / 面包屑）一律由 `MrpShell` 提供，本组件不再渲染。
 */
import { useEffect } from 'react';
import type { AgentSessionView } from '@mrp/api-client';
import { AGENT_WORKSPACE_LINKS, deriveSessionListDisplay, formatSessionTitle, type AgentLicenseState } from './agentModel';
import './agent.css';

const LICENSE_HINTS: Readonly<Record<AgentLicenseState, string | null>> = {
  ok: null,
  readonly: '许可只读：可查看与导出，写操作需续期或重新激活。',
  // 未知不当正常（决策 6 同口径）：明说是未知，不渲染「许可正常」徽标
  unknown: '许可状态未知：暂按只读处理入口提示，可在「许可与版本」查看。',
};

export interface AgentSessionPanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly sessions: readonly AgentSessionView[];
  readonly sessionsLoading: boolean;
  readonly sessionsUnavailable: boolean;
  readonly sessionsErrorText: string | null;
  readonly onRetrySessions?: () => void;
  readonly currentSessionId: string | null;
  readonly onNewSession: () => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNavigate: (to: string) => void;
  /** 无 manage-orgs 权限时在面板里说明「设置类入口仍可查看但改不动」（不隐藏入口） */
  readonly canManage?: boolean;
  readonly licenseState?: AgentLicenseState;
}

export function AgentSessionPanel({
  open,
  onClose,
  sessions,
  sessionsLoading,
  sessionsUnavailable,
  sessionsErrorText,
  onRetrySessions,
  currentSessionId,
  onNewSession,
  onSelectSession,
  onNavigate,
  canManage = true,
  licenseState = 'ok',
}: AgentSessionPanelProps) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const display = deriveSessionListDisplay({
    loading: sessionsLoading,
    unavailable: sessionsUnavailable,
    errorText: sessionsErrorText,
    items: sessions,
  });
  const licenseHint = LICENSE_HINTS[licenseState];

  return (
    <>
      <button type="button" className="mrp-agent-scrim" aria-label="关闭会话面板" onClick={onClose} />
      <aside className="mrp-agent-panel" role="dialog" aria-label="会话与工作区" data-testid="agent-session-panel">
        <header className="mrp-agent-panel-head">
          <b>会话</b>
          <button type="button" className="mrp-agent-link-btn" onClick={onClose} aria-label="关闭会话面板">
            关闭
          </button>
        </header>

        <button type="button" className="mrp-agent-new" onClick={onNewSession}>
          ＋ 新会话
        </button>

        <nav className="mrp-agent-history" aria-label="会话历史" data-testid="agent-session-history">
          {display.kind === 'loading' ? (
            <p className="mrp-agent-history-state" role="status" data-testid="agent-sessions-loading">
              {display.text}
            </p>
          ) : display.kind === 'unavailable' || display.kind === 'error' ? (
            <div className="mrp-agent-history-error" role="alert" data-testid="agent-sessions-error">
              <p>{display.text}</p>
              {onRetrySessions ? (
                <button type="button" className="mrp-agent-link-btn" onClick={onRetrySessions}>
                  重试
                </button>
              ) : null}
            </div>
          ) : display.kind === 'empty' ? (
            <p className="mrp-agent-history-state" data-testid="agent-sessions-empty">
              {display.text}
            </p>
          ) : (
            <ul className="mrp-agent-history-list">
              {sessions.map((session) => {
                const active = currentSessionId === session.sessionId;
                return (
                  <li key={session.sessionId}>
                    <button
                      type="button"
                      className={`mrp-agent-session${active ? ' is-active' : ''}`}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => onSelectSession(session.sessionId)}
                      title={formatSessionTitle(session.title)}
                    >
                      {formatSessionTitle(session.title)}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>

        <div className="mrp-agent-side-sep" />
        <div className="mrp-agent-side-label">工作区</div>
        <nav className="mrp-agent-workspace" aria-label="工作区入口" data-testid="agent-workspace-links">
          {AGENT_WORKSPACE_LINKS.map((link) => (
            <a
              key={link.to}
              href={link.to}
              className="mrp-agent-workspace-link"
              title={link.hint}
              onClick={(event) => {
                event.preventDefault();
                onClose();
                onNavigate(link.to);
              }}
            >
              {link.label}
            </a>
          ))}
        </nav>
        {!canManage ? (
          <p className="mrp-agent-side-hint" data-testid="agent-permission-hint">
            组织与用户设置需管理员权限；入口仍可查看。
          </p>
        ) : null}
        {licenseHint ? (
          <p className="mrp-agent-side-hint" data-testid="agent-license-hint">
            {licenseHint}
          </p>
        ) : null}
      </aside>
    </>
  );
}
