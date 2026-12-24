/**
 * ⚠️ **已退役（doc 68 · 2026-12-23 Agent 页 S02 对齐批）：本文件的 `AgentShell` 不再是装配路径的一部分。**
 *
 * 为什么退役：用户双截图对照投诉「MRP AI 助手页与 S02 助手页一点也不像」，根因是助手页
 * 用这一份**自成一档的壳**（自有侧栏 + 自有顶栏面包屑）绕过了统一壳 `MrpShell`——
 * 于是没有图标 rail、没有顶栏搜索⌘K/组织/时区/主题/账号，与其余 27 屏两套形状。
 * 现在助手页挂在 `MrpShell` 里（`apps/preview/src/App.tsx` 只有一档壳），
 * 会话列表与工作区下钻搬进页内 `AgentSessionPanel`（见 `./AgentSessionPanel.tsx`）。
 *
 * 处置（按用户裁决「文件保留标退役或删除并登记」取**保留并标注**）：
 *  - `AgentShell` 组件与它的顶栏/侧栏 JSX **保留但零接线**，`apps/preview/test/sideWiring.test.ts`
 *    机检装配层 `AgentShell` token = 0（接回去即红）；
 *  - 本文件仍在用的只有三个**数据/工具导出**：`AGENT_WORKSPACE_LINKS`（工作区入口清单，
 *    会话面板与旧测试都引用）、`agentRoleLabel`（角色文案）、`AgentLicenseState`（许可三态类型）。
 *    它们不是壳的一部分，留在这里是为避免同一份清单出现第二份实现。
 *
 * 历史说明（改造前）：AI 原生会话壳（item 40）——左侧栏（品牌 / 账套上下文 / 新会话 / 会话历史 /
 * 工作区下钻 / 账号登出）+ 主区顶栏与内容插槽，形态对齐《BHMRP AI 原生方向与交互规范 v2》§2。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { OrgContextBadge, type OrgContextView } from '@mrp/ui';
import type { AgentSessionView } from '@mrp/api-client';
import { AGENT_WORKSPACE_LINKS, agentRoleLabel, deriveSessionListDisplay, formatSessionTitle, type AgentLicenseState } from './agentModel';
import './agent.css';

/* ROLE_LABELS / agentRoleLabel / AgentLicenseState / AGENT_WORKSPACE_LINKS 已迁到 ./agentModel（doc 68：退役壳不再是被引用方） */

const LICENSE_LABELS: Readonly<Record<AgentLicenseState, string>> = {
  ok: '许可正常',
  readonly: '许可只读',
  unknown: '许可状态未知',
};

export interface AgentShellProps {
  readonly crumb: string;
  readonly orgContext?: OrgContextView | null;
  readonly sessionOrgId?: string | null;
  readonly orgName?: string | null;
  readonly sessions: readonly AgentSessionView[];
  readonly sessionsLoading: boolean;
  readonly sessionsUnavailable: boolean;
  readonly sessionsErrorText: string | null;
  readonly onRetrySessions?: () => void;
  readonly currentSessionId: string | null;
  readonly onNewSession: () => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNavigate: (to: string) => void;
  readonly accountName: string;
  readonly roles: readonly string[];
  readonly permissions?: readonly string[];
  readonly licenseState: AgentLicenseState;
  readonly theme: 'light' | 'dark';
  readonly onToggleTheme?: () => void;
  readonly onLogout?: () => void;
  readonly children: ReactNode;
}

export function AgentShell({
  crumb,
  orgContext,
  sessionOrgId,
  orgName,
  sessions,
  sessionsLoading,
  sessionsUnavailable,
  sessionsErrorText,
  onRetrySessions,
  currentSessionId,
  onNewSession,
  onSelectSession,
  onNavigate,
  accountName,
  roles,
  permissions = [],
  licenseState,
  theme,
  onToggleTheme,
  onLogout,
  children,
}: AgentShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    if (!drawerOpen) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  const display = deriveSessionListDisplay({
    loading: sessionsLoading,
    unavailable: sessionsUnavailable,
    errorText: sessionsErrorText,
    items: sessions,
  });
  const roleText = agentRoleLabel(roles);
  const initial = (accountName.trim() || '员').slice(0, 1);
  const canManage = permissions.includes('manage-orgs');
  const licenseLabel = LICENSE_LABELS[licenseState];

  const navigateTo = (to: string): void => {
    setDrawerOpen(false);
    onNavigate(to);
  };
  const newSession = (): void => {
    setDrawerOpen(false);
    onNewSession();
  };
  const selectSession = (id: string): void => {
    setDrawerOpen(false);
    onSelectSession(id);
  };

  return (
    <div className="mrp-agent-app" data-testid="agent-shell">
      <aside
        id="mrp-agent-sidebar"
        className="mrp-agent-side"
        data-open={drawerOpen ? 'true' : 'false'}
        aria-label="会话与工作区"
      >
        <div className="mrp-agent-brand">
          <div className="mrp-agent-logo" aria-hidden="true">
            BH
          </div>
          <div className="mrp-agent-brand-text">
            <b>BHMRP 计划助手</b>
            <small>AI 原生 MRP 工作台</small>
          </div>
        </div>

        <div className="mrp-agent-org">
          <OrgContextBadge orgContext={orgContext} sessionOrgId={sessionOrgId} />
        </div>

        <button type="button" className="mrp-agent-new" onClick={newSession}>
          ＋ 新会话
        </button>

        <div className="mrp-agent-side-label">会话</div>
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
                      onClick={() => selectSession(session.sessionId)}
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
        <nav className="mrp-agent-workspace" aria-label="工作区入口">
          {AGENT_WORKSPACE_LINKS.map((link) => (
            <a
              key={link.to}
              href={link.to}
              className="mrp-agent-workspace-link"
              title={link.hint}
              onClick={(event) => {
                event.preventDefault();
                navigateTo(link.to);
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
        {licenseState === 'readonly' ? (
          <p className="mrp-agent-side-hint" data-testid="agent-license-hint">
            许可只读：可查看与导出，写操作需续期或重新激活。
          </p>
        ) : null}

        <div className="mrp-agent-side-foot">
          <div className="mrp-agent-user">
            <span className="mrp-agent-avatar" aria-hidden="true">
              {initial}
            </span>
            <span className="mrp-agent-user-text">
              <b>{accountName}</b>
              <small>{roleText}</small>
            </span>
          </div>
          <div className="mrp-agent-side-actions">
            {onToggleTheme ? (
              <button type="button" className="mrp-agent-link-btn" onClick={onToggleTheme}>
                {theme === 'dark' ? '切换浅色' : '切换深色'}
              </button>
            ) : null}
            {onLogout ? (
              <button type="button" className="mrp-agent-link-btn mrp-agent-logout" onClick={onLogout}>
                退出登录
              </button>
            ) : null}
          </div>
        </div>
      </aside>

      {drawerOpen ? (
        <button
          type="button"
          className="mrp-agent-scrim"
          aria-label="关闭会话与工作区菜单"
          onClick={() => setDrawerOpen(false)}
        />
      ) : null}

      <div className="mrp-agent-main">
        <header className="mrp-agent-topbar">
          <button
            type="button"
            className="mrp-agent-menu"
            aria-label="打开会话与工作区菜单"
            aria-expanded={drawerOpen ? 'true' : 'false'}
            aria-controls="mrp-agent-sidebar"
            onClick={() => setDrawerOpen((open) => !open)}
          >
            菜单
          </button>
          <span className="mrp-agent-crumb">{crumb}</span>
          <span className="mrp-agent-top-spacer" />
          <span className="mrp-agent-chip">{orgName?.trim() || '账套未确认'}</span>
          <span
            className={`mrp-agent-chip mrp-agent-chip--${licenseState}`}
            data-testid="agent-license-chip"
          >
            {licenseLabel}
          </span>
        </header>
        <div className="mrp-agent-viewport">{children}</div>
      </div>
    </div>
  );
}
