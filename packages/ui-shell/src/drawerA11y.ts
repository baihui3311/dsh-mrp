/**
 * 窄屏导航抽屉的无障碍纯逻辑（item 27 · 评审建议 ⑥，2026-12-17）。
 *
 * 背景：`MrpShell` 的窄屏抽屉已经挂了 `role="dialog" aria-modal="true"`，焦点两端
 * （打开进抽屉、关闭还触发器）也已有，但中间没有任何约束：
 *  - Tab / Shift+Tab 能走出抽屉落到背景内容；
 *  - 背景（rail / 顶栏 / 主内容）没有 `inert`，读屏与键盘仍能进入；
 *  - 抽屉打开时页面仍可滚动。
 *
 * 本仓 vitest 是 `environment: 'node'`（无 jsdom / 无 fireEvent），所以把这三件事拆成
 * **不碰 React 的纯 helper**，在 node 环境直接注入假对象测行为；`MrpShell.tsx` 只负责接线
 * （源码机检钉住接线，见 `test/shellDrawerA11y.test.ts` 的分层分工）。
 */

/** 抽屉里可 Tab 到的元素选择器（与 WAI-ARIA APG 对话框焦点陷阱的常见集合一致） */
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** 只依赖最小结构面：真实 DOM 元素与测试自造对象都满足（node 环境不需要 jsdom） */
export interface FocusableLike {
  readonly id?: string;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly tabIndex?: number;
  readonly isConnected?: boolean;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  focus?(): void;
  getClientRects?(): ArrayLike<unknown>;
  readonly style?: { readonly display?: string; readonly visibility?: string };
}

export interface FocusableContainer {
  querySelectorAll(selector: string): ArrayLike<FocusableLike>;
}

/** 元素自身当前是否可聚焦（隐藏 / 禁用 / tabindex=-1 / display:none 一律不算） */
export function isTabbableElement(element: FocusableLike): boolean {
  if (element.disabled === true) return false;
  if (element.hidden === true) return false;
  if (element.getAttribute?.('disabled') !== null && element.getAttribute?.('disabled') !== undefined) return false;
  if (element.getAttribute?.('hidden') !== null && element.getAttribute?.('hidden') !== undefined) return false;
  if (element.getAttribute?.('aria-hidden') === 'true') return false;
  if (element.getAttribute?.('inert') !== null && element.getAttribute?.('inert') !== undefined) return false;
  if (element.getAttribute?.('tabindex') === '-1') return false;
  if (element.style?.display === 'none' || element.style?.visibility === 'hidden') return false;
  if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false;
  return true;
}

/** 取抽屉内可聚焦元素（保持 DOM 顺序，天然就是 Tab 顺序） */
export function focusableElements(root: FocusableContainer): FocusableLike[] {
  return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isTabbableElement);
}

export interface TabTrapResult {
  /** 是否由焦点陷阱接管了这次 Tab（接管时调用方应 `preventDefault()`） */
  readonly handled: boolean;
  /** 应该把焦点移到的元素；没有可聚焦元素时为 null（安全降级，不抛错） */
  readonly target: FocusableLike | null;
}

/**
 * 计算一次 Tab / Shift+Tab 的落点：
 *  - 抽屉内首尾环回（最后一个 Tab → 第一个；第一个 Shift+Tab → 最后一个）；
 *  - 焦点当前在抽屉外（或落在非可聚焦节点上）→ 拉回抽屉第一个（Shift+Tab 时最后一个）；
 *  - 抽屉里一个可聚焦元素都没有 → `handled=true, target=null`（吞掉 Tab，避免从空对话框逃到背景）。
 */
export function resolveTabTrap(
  root: FocusableContainer | null | undefined,
  active: FocusableLike | null | undefined,
  shift: boolean,
): TabTrapResult {
  if (!root) return { handled: false, target: null };
  const items = focusableElements(root);
  if (items.length === 0) return { handled: true, target: null };
  const index = active ? items.indexOf(active) : -1;
  if (index === -1) {
    return { handled: true, target: shift ? items[items.length - 1]! : items[0]! };
  }
  const nextIndex = (index + (shift ? -1 : 1) + items.length) % items.length;
  return { handled: true, target: items[nextIndex]! };
}

/** 焦点归还前的安全判定：元素存在、仍连接在文档里、可聚焦（触发器被隐藏时返回 false） */
export function canFocusTarget(element: FocusableLike | null | undefined): boolean {
  if (!element) return false;
  if (element.isConnected === false) return false;
  if (typeof element.focus !== 'function') return false;
  return isTabbableElement(element);
}

/**
 * 安全归还焦点：优先给触发器；触发器不可见 / 不存在时退回打开抽屉前的焦点元素；
 * 两者都不可用时静默放弃（不抛错，也不把焦点硬塞进 `display:none` 元素）。
 */
export function restoreFocus(
  trigger: FocusableLike | null | undefined,
  fallback?: FocusableLike | null | undefined,
): boolean {
  const target = canFocusTarget(trigger) ? trigger : canFocusTarget(fallback) ? fallback : null;
  if (!target?.focus) return false;
  target.focus();
  return true;
}

/** 背景 inert：抽屉打开时 rail / 顶栏 / 主内容同时加 `inert` 与 `aria-hidden`，关闭时移除 */
export function backgroundInertProps(
  open: boolean,
): { readonly inert?: boolean; readonly 'aria-hidden'?: boolean } {
  return open ? { inert: true, 'aria-hidden': true } : {};
}

export interface ScrollStyleTarget {
  overflow?: string;
}

export interface ScrollDocumentLike {
  readonly documentElement?: { readonly style?: ScrollStyleTarget } | null;
  readonly body?: { readonly style?: ScrollStyleTarget } | null;
}

/**
 * 锁定背景滚动，返回恢复函数。同时锁 `documentElement` 与 `body`（覆盖主流浏览器），
 * 并保存/恢复原 overflow；重复调用恢复函数安全（只恢复一次）。
 * `doc` 缺失（SSR / node）时返回空操作，不抛错。
 */
export function lockPageScroll(doc: ScrollDocumentLike | null | undefined): () => void {
  const htmlStyle = doc?.documentElement?.style;
  const bodyStyle = doc?.body?.style;
  if (!htmlStyle && !bodyStyle) return () => undefined;
  const prevHtml = htmlStyle?.overflow ?? '';
  const prevBody = bodyStyle?.overflow ?? '';
  if (htmlStyle) htmlStyle.overflow = 'hidden';
  if (bodyStyle) bodyStyle.overflow = 'hidden';
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (htmlStyle) htmlStyle.overflow = prevHtml;
    if (bodyStyle) bodyStyle.overflow = prevBody;
  };
}
