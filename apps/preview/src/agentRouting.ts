/**
 * AI 原生入口路由纯函数（item 40）。
 *
 * 默认 `/` = 新会话入口；会话中 `/agent/sessions/:sessionId`。
 * 旧业务屏（`/runs`、`/runs/current/plans` 等）保持原路由与 MrpShell。
 */

export const AGENT_ENTRY_PATH = '/';
export const AGENT_SESSION_PREFIX = '/agent/sessions/';

export function agentSessionPath(sessionId: string): string {
  return `${AGENT_SESSION_PREFIX}${encodeURIComponent(sessionId)}`;
}

/** 从 pathname 解析会话 id；非会话路由 / 非法编码返回 null */
export function agentSessionIdFromPath(pathname: string): string | null {
  const match = /^\/agent\/sessions\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1]!);
    return decoded.trim() === '' ? null : decoded;
  } catch {
    return null;
  }
}

/** 是否走 AI 原生会话壳（默认入口或会话中） */
export function isAgentRoutePath(pathname: string): boolean {
  return pathname === AGENT_ENTRY_PATH || agentSessionIdFromPath(pathname) !== null;
}
