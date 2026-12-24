/**
 * 顶栏回调的装配动作（docs/80）—— 把「props 可选 → 静默哑按钮」缺陷类的**行为**抽成可单测的纯函数。
 *
 * - 登出：**先请服务端**（`POST /api/v1/auth/logout` 删会话行）→ **api-client 内部清本地令牌**
 *   （`mrp.session.token`，endpoints.logout 已实现）→ **再跳登录页**。三步顺序由测试钉住，
 *   不得只清前端不请服务端（docs/71 服务端已支持按令牌删行）。
 * - 主题：生效机制是 `<html data-theme="…">`（`layout.css` 的 `:root[data-theme='dark']` 全部令牌
 *   挂在该属性上，grep 实证无第二套机制）+ `localStorage['mrp.theme']` 持久化。
 * - 清除示例数据：**破坏性动作，必须二次确认**；未确认 → 不发请求（调用次数 0）。
 */
import { setUnauthorizedHandler, type AuthApi, type SetupApi } from '@mrp/api-client';

export type ThemeName = 'light' | 'dark';

/** 主题切换的下一个状态（唯一口径） */
export function nextTheme(current: ThemeName): ThemeName {
  return current === 'dark' ? 'light' : 'dark';
}

/** 把主题写进生效机制：`<html data-theme>` + localStorage 持久化 */
export function applyTheme(
  theme: ThemeName,
  doc: { documentElement: { setAttribute(name: string, value: string): void } } = document,
): void {
  doc.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem('mrp.theme', theme);
  } catch {
    /* 无 localStorage 环境只保留运行态 */
  }
}

/** 读取持久化主题；缺省亮色 */
export function readTheme(store: { getItem(name: string): string | null } = localStorage): ThemeName {
  try {
    return store.getItem('mrp.theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/**
 * 登出三步：① 服务端 `logout`（删 `app_session` 行，docs/71）；② api-client 清本地令牌
 * （`endpoints.logout` 内部 `clearSessionToken()`）；③ 跳登录页。
 * `redirect` 注入便于测试钉顺序（不依赖浏览器 location）。
 */
export async function logoutAndRedirect(
  authApi: Pick<AuthApi, 'logout'>,
  redirect: (to: string) => void,
): Promise<void> {
  await authApi.logout();
  redirect('/login');
}

/**
 * 清除示例数据（破坏性）：**未二次确认不发请求**；确认后调服务端 purge 并返回 true（供刷新）。
 */
export async function purgeSampleAfterConfirm(
  setupApi: Pick<SetupApi, 'purgeSampleData'>,
  orgId: string,
  confirmFn: () => boolean,
): Promise<boolean> {
  if (!confirmFn()) return false;
  await setupApi.purgeSampleData(orgId);
  return true;
}

/**
 * item 27 · E：由 `setupApi.getProgress()` 派生「引导未完成」常驻条开关。
 *
 * 口径：
 *  - 已取到进度且 `completedAt` 非空 / `phase === 'completed'` → 已完成（false）；
 *  - `phase` 为 `phase-1` / `phase-2`（且没有完成时间）→ 未完成（true）；
 *  - 取不到 / 形态未知（null / undefined / 字段缺失）→ **不误报**（false，保持既有缺省行为；
 *    宁可少一条提醒，也不要把已完成用户标成未完成；`/setup` 入口始终可达）。
 *
 * 注：服务端 `serializeProgress` 目前把领域层的 `completed` 折成 `phase-2`（类型契约也只声明
 * `phase-1 | phase-2`），因此**完成判据以 `completedAt` 为准**，同时兼容未来直接返回 `completed`。
 */
export function deriveSetupIncomplete(
  progress:
    | {
        readonly phase?: string | null;
        readonly completedAt?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (progress === null || progress === undefined) return false;
  if (typeof progress.completedAt === 'string' && progress.completedAt.length > 0) return false;
  if (progress.phase === 'completed') return false;
  if (progress.phase === 'phase-1' || progress.phase === 'phase-2') return true;
  return false;
}

/**
 * item 27 · X-01：登录页与公开页（激活/许可自助通道）不参与 401 → /login 跳转，
 * 否则未登录用户会在这些页面被反复重定向（循环）。
 */
export const AUTH_PUBLIC_PATHS: readonly string[] = [
  '/login',
  '/setup-account',
  '/activate',
  '/license/status',
  '/license/transfer',
  '/license/import',
];

export function isAuthPublicPath(pathname: string): boolean {
  const path = pathname.trim() || '/';
  return AUTH_PUBLIC_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}

/**
 * 把「401 跳登录」做成**可注入、可单测**的纯逻辑：
 *  - 当前在公开页 → 不跳（避免循环）；
 *  - 同一页面生命周期里只跳一次（并发多屏 401 不重复 assign）。
 * 返回是否真的触发跳转（测试与故障排查用）。
 */
export function createUnauthorizedRedirector(options: {
  readonly getPath: () => string;
  readonly redirect: (to: string) => void;
}): (apiPath: string) => boolean {
  let redirected = false;
  return () => {
    if (redirected) return false;
    if (isAuthPublicPath(options.getPath())) return false;
    redirected = true;
    options.redirect('/login');
    return true;
  };
}

/** 注册到 api-client 的唯一 401 钩子上（由 `apps/preview/src/App.tsx` 装配时调用一次） */
export function installUnauthorizedRedirect(options?: {
  readonly getPath?: () => string;
  readonly redirect?: (to: string) => void;
}): () => void {
  const getPath =
    options?.getPath ??
    (() => (typeof window === 'undefined' ? '' : window.location.pathname));
  const redirect =
    options?.redirect ??
    ((to: string): void => {
      if (typeof window !== 'undefined') window.location.assign(to);
    });
  return setUnauthorizedHandler(createUnauthorizedRedirector({ getPath, redirect }));
}
