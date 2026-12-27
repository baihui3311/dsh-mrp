/**
 * docs/108 · item 37：MRP-01 登录页整屏深色 + 状态底栏 + 重复「欢迎回来」修复。
 *
 * 无 jsdom 手法：SSR（renderToStaticMarkup）+ 纯函数 + React 元素树直调 onClick + 源码机检。
 * 覆盖：
 *  ① 登录屏根 class 为 `auth-login`，无 `mrp-page` / `PageHeader` / `mrp-page__head` 浅色头；
 *  ② auth/status 五态（loading / ready / setup-required / unavailable / error）文案诚实，
 *     submitError 与 `前往初始化` 都在深色状态底栏内（role=status/aria-live、role=alert）；
 *  ③ `WELCOME BACK` 译名不再等于「欢迎回来」且非空（vendor h2「欢迎回来」只保留一处）；
 *  ④ overrides.css 的 `.auth-login` 规则：min-height:100dvh + 深色底、`.klogin` 覆盖、底栏深色、零硬编码 hex；
 *  ⑤ vendor 登录源码/样式哈希未变；key-portal 的 `.kp-login` 不受 `.auth-login` 作用域影响。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@mrp/api-client';
import { ZH_CN_TEXT, t } from '@mrp/ui';
import {
  MRP01Login,
  MrpLoginStatusBar,
  deriveMrpLoginStatus,
  type MrpLoginResourceState,
  type MrpLoginStatusView,
} from '@mrp/screens/mrp/MRP01Login';

const LOGIN_SRC = readFileSync(resolve(import.meta.dirname, '../src/mrp/MRP01Login.tsx'), 'utf8');
const OVERRIDES_CSS = readFileSync(resolve(import.meta.dirname, '../../packages/ui/src/styles/overrides.css'), 'utf8');
const VENDOR_LOGIN = resolve(import.meta.dirname, '../../packages/ui/src/vendor/kevinui/kevinui-login.tsx');
const VENDOR_LOGIN_CSS = resolve(import.meta.dirname, '../../packages/ui/src/styles/kevinui.css');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}

const CLEAN_CSS = stripComments(OVERRIDES_CSS);
const ITEM37_CSS = CLEAN_CSS.slice(CLEAN_CSS.indexOf('.auth-login {'));

function resource(over: Partial<MrpLoginResourceState> = {}): MrpLoginResourceState {
  return { data: null, loading: false, unavailable: false, error: null, ...over };
}

function renderBar(view: MrpLoginStatusView, opts: { onGoSetup?: () => void; submitError?: string | null } = {}) {
  return renderToStaticMarkup(createElement(MrpLoginStatusBar, { view, ...opts }));
}

/** 在纯展示组件的元素树里找到原生 <button> 并直调 onClick（无 DOM） */
function findButton(node: ReactNode): ReactElement<{ onClick?: () => void; type?: string; disabled?: boolean }> | null {
  if (!isValidElement(node)) return null;
  if (node.type === 'button') {
    return node as ReactElement<{ onClick?: () => void; type?: string; disabled?: boolean }>;
  }
  const children = (node.props as { children?: ReactNode }).children;
  if (children === undefined || children === null) return null;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findButton(child);
    if (found) return found;
  }
  return null;
}

describe('docs/108 · ① 登录屏结构：整屏深色容器，去掉浅色 PageHeader / mrp-page', () => {
  it('MRP01Login SSR：根 class 为 auth-login，无 mrp-page / mrp-page__head / PageHeader 残留', () => {
    const authApi = { status: vi.fn(async () => ({ authenticated: false, setupCompleted: true, session: null })) };
    const html = renderToStaticMarkup(
      createElement(MRP01Login, { authApi: authApi as never, onGoSetup: () => {} }),
    );
    // React 19 会把 vendor 的 <style> 提升到前部；去掉后 React 根节点必须是 .auth-login
    expect(html.replace(/^<style[\s\S]*?<\/style>/, '')).toMatch(/^<div class="auth-login">/);
    expect(html).toContain('mrp-login__status');
    expect(html).toContain('mrp-login__status-row');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('正在确认本机初始化状态…');
    expect(html).toContain('前往初始化');
    expect(html).not.toContain('mrp-page');
    expect(html).not.toContain('mrp-page__head');
    expect(html).not.toContain('mrp-page__subtitle');
    // 登录页初始只渲染加载态，不伪造「已完成首次初始化」
    expect(html).not.toContain('已完成首次初始化，请直接登录。');
  });

  it('登录失败：handleLogin setSubmitError 后 reject，阻止 vendor 误报「身份验证通过」成功提示', () => {
    const loginFnStart = LOGIN_SRC.indexOf('async function handleLogin');
    const loginFnEnd = LOGIN_SRC.indexOf('  const statusView = deriveMrpLoginStatus');
    expect(loginFnStart).toBeGreaterThan(-1);
    expect(loginFnEnd).toBeGreaterThan(loginFnStart);
    const body = LOGIN_SRC.slice(loginFnStart, loginFnEnd);
    expect(body).toContain("setSubmitError(businessErrorMessage(error, '登录失败，请检查账号和密码后重试。'))");
    // throw 在 setSubmitError 之后：既不吞错，也不让 vendor 走到成功提示
    expect(body.indexOf('setSubmitError')).toBeLessThan(body.indexOf("throw new Error('')"));
    expect(body).toContain("throw new Error('')");
  });

  it('MRP01Login 不再用 DataState / PageHeader 渲染登录页（setup 屏保留 PageHeader 不受影响）', () => {
    const loginFnStart = LOGIN_SRC.indexOf('export function MRP01Login');
    const loginFnEnd = LOGIN_SRC.indexOf('/* ───────────── 首次初始化（/setup） ───────────── */');
    expect(loginFnStart).toBeGreaterThan(-1);
    expect(loginFnEnd).toBeGreaterThan(loginFnStart);
    const loginBody = LOGIN_SRC.slice(loginFnStart, loginFnEnd);
    expect(loginBody).toContain('className="auth-login"');
    expect(loginBody).not.toContain('mrp-page');
    expect(loginBody).not.toContain('PageHeader');
    expect(loginBody).not.toContain('DataState');
    expect(loginBody).toContain('<MrpLoginStatusBar');
    // setup 屏未受影响
    expect(LOGIN_SRC.slice(loginFnEnd)).toContain('className="mrp-page"');
    expect(LOGIN_SRC.slice(loginFnEnd)).toContain('PageHeader');
  });
});

describe('docs/108 · ② auth/status 五态 + submitError：文案诚实、入口可用、全在深色底栏', () => {
  it('loading：不伪造状态，提示正在确认 + 前往初始化可用', () => {
    const view = deriveMrpLoginStatus(resource({ loading: true }));
    expect(view.kind).toBe('loading');
    expect(view.message).toContain('正在确认本机初始化状态');
    expect(view.message).not.toContain('已完成首次初始化');
    const html = renderBar(view, { onGoSetup: () => {} });
    expect(html).toContain(view.message);
    expect(html).toContain('前往初始化');
  });

  it('已初始化（setupCompleted=true）：保留原文案「已完成首次初始化，请直接登录。」', () => {
    const view = deriveMrpLoginStatus(
      resource({ data: { authenticated: false, setupCompleted: true, session: null } }),
    );
    expect(view.kind).toBe('ready');
    expect(view.message).toBe('已完成首次初始化，请直接登录。');
    const html = renderBar(view, { onGoSetup: () => {} });
    expect(html).toContain('已完成首次初始化，请直接登录。');
    expect(html).toContain('前往初始化');
  });

  it('未初始化（setupCompleted=false）：明确未完成，不误报服务不可用/已完成，仍提供前往初始化', () => {
    const view = deriveMrpLoginStatus(
      resource({ data: { authenticated: false, setupCompleted: false, session: null } }),
    );
    expect(view.kind).toBe('setup-required');
    expect(view.message).toContain('尚未完成首次初始化');
    expect(view.message).not.toContain('已完成首次初始化');
    expect(view.message).not.toContain('本机服务尚未启动');
    const html = renderBar(view, { onGoSetup: () => {} });
    expect(html).toContain('尚未完成首次初始化');
    expect(html).toContain('前往初始化');
  });

  it('接口不可用（unavailable）：不吞状态，如实说明本机服务尚未启动 + 前往初始化', () => {
    const view = deriveMrpLoginStatus(resource({ unavailable: true }));
    expect(view.kind).toBe('unavailable');
    expect(view.message).toContain('本机服务尚未启动，无法确认初始化状态');
    expect(view.message).toContain('首次使用请先创建管理员账号');
    const html = renderBar(view, { onGoSetup: () => {} });
    expect(html).toContain('本机服务尚未启动，无法确认初始化状态');
    expect(html).toContain('前往初始化');
  });

  it('接口错误（ApiError）：给业务说明与下一步，不裸出错误码或接口路径（不降级成空态/不可用）', () => {
    const error = new ApiError('/api/v1/auth/status', 403, 'LICENSE_MISSING', '许可缺失');
    const view = deriveMrpLoginStatus(resource({ error }));
    expect(view.kind).toBe('error');
    expect(view.message).toContain('无法确认初始化状态');
    expect(view.message).toContain('许可缺失');
    expect(view.message).toContain('请稍后重试');
    expect(view.message).not.toContain('LICENSE_MISSING');
    expect(view.message).not.toContain('/api/');
    const html = renderBar(view, { onGoSetup: () => {} });
    expect(html).toContain('许可缺失');
    expect(html).not.toContain('LICENSE_MISSING');
    expect(html).toContain('前往初始化');
  });

  it('非 loading/非 error 但 data=null：如实说明读不到状态（不伪装已初始化）', () => {
    const view = deriveMrpLoginStatus(resource());
    expect(view.kind).toBe('unavailable');
    expect(view.message).toContain('未能读取初始化状态');
  });

  it('submitError + 五态均渲染在 .mrp-login__status 深色底栏内：role=alert / role=status / aria-live，无浅色卡片', () => {
    const views: MrpLoginStatusView[] = [
      { kind: 'loading', message: '正在确认本机初始化状态…' },
      { kind: 'ready', message: '已完成首次初始化，请直接登录。' },
      { kind: 'setup-required', message: '尚未完成首次初始化，请先创建管理员账号。' },
      { kind: 'unavailable', message: '本机服务尚未启动，无法确认初始化状态。首次使用请先创建管理员账号。' },
      { kind: 'error', message: '无法确认初始化状态：系统异常；请稍后重试；若持续失败请联系管理员。' },
    ];
    for (const view of views) {
      const html = renderBar(view, { onGoSetup: () => {}, submitError: '账号或密码错误' });
      expect(html).toMatch(/^<div class="mrp-login__status">/);
      expect(html).toContain(`data-mrp-login-status="${view.kind}"`);
      expect(html).toContain(view.message);
      expect(html).toContain('role="status"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain('role="alert"');
      expect(html).toContain('data-mrp-login-error');
      expect(html).toContain('账号或密码错误');
      expect(html).toContain('前往初始化');
      expect(html).not.toContain('mrp-page');
      expect(html).not.toContain('mrp-page__subtitle');
      expect(html).not.toContain('ui-crd');
    }
  });

  it('「前往初始化」为可聚焦原生 button（type=button，未 disabled），点击真实触发 onGoSetup', () => {
    const onGoSetup = vi.fn();
    const el = MrpLoginStatusBar({
      view: { kind: 'ready', message: '已完成首次初始化，请直接登录。' },
      onGoSetup,
      submitError: null,
    }) as ReactElement;
    const button = findButton(el);
    expect(button).not.toBeNull();
    expect(button?.type).toBe('button');
    expect(button?.props.type).toBe('button');
    const ssr = renderBar({ kind: 'ready', message: '已完成首次初始化，请直接登录。' }, { onGoSetup });
    expect(ssr).toContain('<button type="button" class="mrp-login__setup-button">前往初始化</button>');
    expect(ssr).not.toMatch(/<button[^>]*disabled/);
    button?.props.onClick?.();
    expect(onGoSetup).toHaveBeenCalledTimes(1);
  });

  it('未传 onGoSetup 时不渲染「前往初始化」按钮（不伪造入口）', () => {
    const html = renderBar({ kind: 'ready', message: '已完成首次初始化，请直接登录。' });
    expect(html).not.toContain('前往初始化');
    expect(html).not.toContain('mrp-login__setup-button');
  });
});

describe('docs/108 · ③ 重复「欢迎回来」修复：WELCOME BACK 不再译为「欢迎回来」', () => {
  it('词典译名非空、为中文且不同于「欢迎回来」', () => {
    const translated = ZH_CN_TEXT['WELCOME BACK'];
    expect(translated).toBeDefined();
    expect(translated.trim().length).toBeGreaterThan(0);
    expect(translated).not.toBe('欢迎回来');
    expect(translated).toMatch(/[\u4e00-\u9fff]/);
    expect(t('WELCOME BACK')).toBe(translated);
    expect(t('WELCOME BACK')).toBe('本地账号登录');
  });

  it('vendor 登录卡仍保留唯一 h2「欢迎回来」，kicker 由词典换成另一文案（不隐藏 kicker）', () => {
    const vendor = readFileSync(VENDOR_LOGIN, 'utf8');
    expect(vendor.match(/<h2>欢迎回来<\/h2>/g)?.length).toBe(1);
    expect(vendor).toContain('WELCOME BACK');
    expect(vendor.match(/欢迎回来/g)?.length).toBe(1);
  });

  it('wrapper 文档 ④ 与 messages 注释已同步新口径', () => {
    const wrapper = readFileSync(
      resolve(import.meta.dirname, '../../packages/ui/src/i18n/wrappers/KevinuiLogin.tsx'),
      'utf8',
    );
    const messages = readFileSync(resolve(import.meta.dirname, '../../packages/ui/src/i18n/messages.ts'), 'utf8');
    expect(wrapper).toContain('本地账号登录');
    expect(wrapper).not.toContain('④ `WELCOME BACK` / 「欢迎回来」→ LocaleScope 译为「欢迎回来」');
    expect(messages).toContain("'WELCOME BACK': '本地账号登录'");
  });
});

describe('docs/108 · ④ overrides.css：.auth-login 整屏深色 + .klogin 填满剩余高度 + 底栏深色', () => {
  it('.auth-login 声明 min-height:100dvh、flex 纵向、深色背景；html/body/#root 同步深色', () => {
    const at = ITEM37_CSS.indexOf('.auth-login {');
    expect(at).toBeGreaterThan(-1);
    const block = ITEM37_CSS.slice(at, ITEM37_CSS.indexOf('.auth-login > .mrp-login'));
    expect(block).toContain('min-height: 100dvh');
    expect(block).toContain('display: flex');
    expect(block).toContain('flex-direction: column');
    expect(block).toContain('background: var(--aui-inverse');
    expect(block).toContain('color: var(--aui-on-image');
    expect(ITEM37_CSS).toContain('html:has(.auth-login)');
    expect(ITEM37_CSS).toContain('body:has(.auth-login)');
    expect(ITEM37_CSS).toContain('#root:has(.auth-login)');
  });

  it('.mrp-login 壳与 .klogin 覆盖：填满剩余高度、min-height:0、border-radius:0（避免 100dvh 叠加底栏产生滚动）', () => {
    const at = ITEM37_CSS.indexOf('.auth-login > .mrp-login');
    expect(at).toBeGreaterThan(-1);
    const shell = ITEM37_CSS.slice(at, ITEM37_CSS.indexOf('.auth-login .klogin'));
    expect(shell).toContain('display: flex');
    expect(shell).toContain('flex: 1 1 auto');
    expect(shell).toContain('min-height: 0');
    const klogin = ITEM37_CSS.slice(ITEM37_CSS.indexOf('.auth-login .klogin'), ITEM37_CSS.indexOf('.mrp-login__status'));
    expect(klogin).toContain('flex: 1 1 auto');
    expect(klogin).toContain('min-height: 0');
    expect(klogin).toContain('border-radius: 0');
  });

  it('状态底栏深色、不覆盖 klogin（flex 兄弟节点）；按钮浅色可读且可键盘聚焦；错误行深色可读', () => {
    expect(ITEM37_CSS).toContain('.mrp-login__status {');
    expect(ITEM37_CSS).toContain('.mrp-login__status-row {');
    // 非定位浮层：底栏自身不 position:absolute/fixed（避免遮挡 footer/面板）
    const barAt = ITEM37_CSS.indexOf('.mrp-login__status {');
    const bar = ITEM37_CSS.slice(barAt, ITEM37_CSS.indexOf('.mrp-login__status-row'));
    expect(bar).toContain('background: var(--aui-inverse');
    expect(bar).not.toContain('position: absolute');
    expect(bar).not.toContain('position: fixed');
    expect(bar).not.toContain('z-index');
    const btn = ITEM37_CSS.slice(
      ITEM37_CSS.indexOf('.mrp-login__setup-button'),
      ITEM37_CSS.indexOf('.mrp-login__submit-error'),
    );
    expect(btn).toContain('color: var(--aui-on-image');
    expect(btn).toContain(':focus-visible');
    expect(btn).toContain('outline:');
    const err = ITEM37_CSS.slice(ITEM37_CSS.indexOf('.mrp-login__submit-error'));
    expect(err).toContain('color: rgba(255, 214, 208');
    expect(err).toContain('background: rgba(120, 30, 18');
  });

  it('item 37 样式块零硬编码 hex；不污染 key-portal 的 .kp-login 作用域', () => {
    expect(ITEM37_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(ITEM37_CSS).not.toContain('.kp-login');
    // doc 86 · 开源子集：KPT 登录页对照断言剔除（key-portal/web 不在 staging）
  });

  it('矮视口（≤780px 高）收紧 klogin 纵向留白，防止 1280×720 叠加底栏后溢出', () => {
    expect(ITEM37_CSS).toContain('@media (max-height: 780px)');
    expect(ITEM37_CSS).toContain('.auth-login .klogin__layout');
  });
});

describe('docs/108 · ⑤ vendor 源码未改（冻结只读）', () => {
  it('vendor kevinui-login.tsx 与 kevinui.css 内容哈希与修复前一致', () => {
    const loginHash = createHash('sha256').update(readFileSync(VENDOR_LOGIN)).digest('hex');
    const cssHash = createHash('sha256').update(readFileSync(VENDOR_LOGIN_CSS)).digest('hex');
    expect(loginHash).toBe('f871f254c7a94e83bda946a36fc6928d970711e9553328e422d7f67ae4e6b081');
    expect(cssHash).toBe('de6efd7934170a3a55461626cd5526870ca40f0302c55da6d0f3b60c7ed85876');
    // vendor 登录组件不含本次覆盖层 class / 词典（覆盖只发生在 wrapper / overrides.css）
    const vendor = readFileSync(VENDOR_LOGIN, 'utf8');
    expect(vendor).not.toContain('auth-login');
    expect(vendor).not.toContain('mrp-login__status');
    expect(vendor).not.toContain('本地账号登录');
  });

  it('反向探针：若把 WELCOME BACK 改回「欢迎回来」，重复文案判红', () => {
    const translations = { ...ZH_CN_TEXT, 'WELCOME BACK': '欢迎回来' };
    expect(translations['WELCOME BACK']).toBe('欢迎回来');
    expect(translations['WELCOME BACK'] === ZH_CN_TEXT['WELCOME BACK']).toBe(false);
  });
});
