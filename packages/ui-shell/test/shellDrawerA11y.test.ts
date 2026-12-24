/**
 * item 27 · 评审建议 ⑥：窄屏导航抽屉的焦点陷阱 / 背景 inert / 滚动锁。
 *
 * 本仓 vitest 是 `environment: 'node'`（无 jsdom），沿用壳包既有分层：
 *  ① 纯 helper 直测（`drawerA11y.ts`：可聚焦查询 / 首尾环回 / 安全归还 / inert / 滚动锁）；
 *  ② SSR 渲染产物（关着时背景不带 inert、抽屉不在 DOM）；
 *  ③ 源码机检（helper 真的接进 `MrpShell.tsx` —— 只写 helper 不接线不会被判绿）；
 *  ④ 合成反向探针（证明 ③ 的抓手有牙）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';
import {
  FOCUSABLE_SELECTOR,
  backgroundInertProps,
  canFocusTarget,
  focusableElements,
  lockPageScroll,
  resolveTabTrap,
  restoreFocus,
  type FocusableContainer,
  type FocusableLike,
} from '../src/drawerA11y';
import { MrpShell } from '../src/MrpShell';

const REPO = join(import.meta.dirname, '../../..');
const SHELL_RAW = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
const SHELL_SRC = SHELL_RAW.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*(\/\/|\*).*$/gm, '');

const ADMIN_PERMS = ['read', 'export', 'manage-orgs', 'manage-users'];
const noop = () => undefined;

function mrpHtml(): string {
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: buildMrpNavItems({ edition: 'personal', currentPath: '/runs', permissions: ADMIN_PERMS }),
      session: {
        accountId: 'admin',
        displayName: '管理员',
        orgId: 'default',
        roles: ['admin'],
        permissions: ADMIN_PERMS,
        locale: 'zh-CN',
      },
      currentPath: '/runs',
      verify: null,
      onNavigate: noop,
      onToggleTheme: noop,
      onLogout: noop,
      children: createElement('div', null, '页面内容'),
    }),
  );
}

interface FakeNode extends FocusableLike {
  readonly id: string;
  readonly focused: () => boolean;
}

function node(
  id: string,
  options: {
    readonly attrs?: Record<string, string | null>;
    readonly hidden?: boolean;
    readonly disabled?: boolean;
    readonly style?: { readonly display?: string; readonly visibility?: string };
    readonly rects?: number;
    readonly isConnected?: boolean;
  } = {},
): FakeNode {
  let focused = false;
  const attrs = options.attrs ?? {};
  const self: FakeNode = {
    id,
    hidden: options.hidden,
    disabled: options.disabled,
    style: options.style,
    isConnected: options.isConnected ?? true,
    getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
    focus: () => {
      focused = true;
    },
    focused: () => focused,
    ...(options.rects === undefined ? {} : { getClientRects: () => ({ length: options.rects }) as ArrayLike<unknown> }),
  };
  return self;
}

function containerOf(nodes: readonly FocusableLike[]): FocusableContainer & { selectors: string[] } {
  const selectors: string[] = [];
  return {
    selectors,
    querySelectorAll: (selector: string) => {
      selectors.push(selector);
      return nodes;
    },
  };
}

describe('① 纯 helper：可聚焦元素查询与过滤', () => {
  it('选择器涵盖链接/按钮/表单控件/contenteditable/tabindex，并排除 disabled 与 tabindex=-1', () => {
    expect(FOCUSABLE_SELECTOR).toContain('a[href]');
    expect(FOCUSABLE_SELECTOR).toContain('button:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('input:not([disabled]):not([type="hidden"])');
    expect(FOCUSABLE_SELECTOR).toContain('textarea:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('select:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('[contenteditable="true"]');
    expect(FOCUSABLE_SELECTOR).toContain('[tabindex]:not([tabindex="-1"])');
  });

  it('过滤隐藏 / 禁用 / aria-hidden / inert / tabindex=-1 / display:none / 零尺寸 元素', () => {
    const visible = node('visible');
    const nodes = [
      visible,
      node('hidden-prop', { hidden: true }),
      node('disabled-prop', { disabled: true }),
      node('disabled-attr', { attrs: { disabled: '' } }),
      node('hidden-attr', { attrs: { hidden: '' } }),
      node('aria-hidden', { attrs: { 'aria-hidden': 'true' } }),
      node('inert', { attrs: { inert: '' } }),
      node('tabindex-neg', { attrs: { tabindex: '-1' } }),
      node('display-none', { style: { display: 'none' } }),
      node('visibility-hidden', { style: { visibility: 'hidden' } }),
      node('zero-rects', { rects: 0 }),
      node('non-zero-rects', { rects: 2 }),
    ];
    const root = containerOf(nodes);
    const result = focusableElements(root);
    expect(root.selectors).toEqual([FOCUSABLE_SELECTOR]);
    expect(result.map((n) => n.id)).toEqual(['visible', 'non-zero-rects']);
  });
});

describe('② 纯 helper：Tab / Shift+Tab 首尾环回与安全降级', () => {
  const a = node('a');
  const b = node('b');
  const c = node('c');
  const root = containerOf([a, b, c]);

  it('中间项前进 / 后退；首尾环回（最后 Tab → 第一个；第一个 Shift+Tab → 最后一个）', () => {
    expect(resolveTabTrap(root, b, false).target).toBe(c);
    expect(resolveTabTrap(root, b, true).target).toBe(a);
    expect(resolveTabTrap(root, c, false).target).toBe(a);
    expect(resolveTabTrap(root, a, true).target).toBe(c);
    expect(resolveTabTrap(root, a, false).target).toBe(b);
    expect(resolveTabTrap(root, c, true).target).toBe(b);
  });

  it('焦点在抽屉外 / null 时拉回抽屉：Tab → 第一个，Shift+Tab → 最后一个', () => {
    const outside = node('outside');
    expect(resolveTabTrap(root, outside, false)).toEqual({ handled: true, target: a });
    expect(resolveTabTrap(root, outside, true)).toEqual({ handled: true, target: c });
    expect(resolveTabTrap(root, null, false).target).toBe(a);
    expect(resolveTabTrap(root, null, true).target).toBe(c);
  });

  it('抽屉内没有可聚焦元素 → handled=true、target=null（吞掉 Tab，不从空对话框逃到背景）', () => {
    const empty = containerOf([node('hidden', { hidden: true })]);
    expect(resolveTabTrap(empty, null, false)).toEqual({ handled: true, target: null });
  });

  it('没有抽屉根（SSR / 未挂载）→ handled=false，不抛错', () => {
    expect(resolveTabTrap(null, null, false)).toEqual({ handled: false, target: null });
    expect(resolveTabTrap(undefined, null, true)).toEqual({ handled: false, target: null });
  });
});

describe('③ 纯 helper：关闭时焦点安全归还（触发器不可见/不存在时降级）', () => {
  it('触发器可见 → 还给触发器；触发器 display:none → 退回到打开前焦点；两者都不可用 → false 不抛错', () => {
    const trigger = node('trigger');
    const opener = node('opener');
    expect(restoreFocus(trigger, opener)).toBe(true);
    expect(trigger.focused()).toBe(true);
    expect(opener.focused()).toBe(false);

    const hiddenTrigger = node('hidden-trigger', { style: { display: 'none' } });
    const opener2 = node('opener2');
    expect(restoreFocus(hiddenTrigger, opener2)).toBe(true);
    expect(hiddenTrigger.focused()).toBe(false);
    expect(opener2.focused()).toBe(true);

    expect(restoreFocus(null, null)).toBe(false);
    expect(restoreFocus(node('disconnected', { isConnected: false }), null)).toBe(false);
    expect(restoreFocus(node('hidden', { hidden: true }), undefined)).toBe(false);
  });

  it('`canFocusTarget` 对隐藏 / 禁用 / 无 focus / 已断开 的元素返回 false', () => {
    expect(canFocusTarget(node('ok'))).toBe(true);
    expect(canFocusTarget(node('no-focus', { style: { display: 'none' } }))).toBe(false);
    expect(canFocusTarget(node('disabled', { disabled: true }))).toBe(false);
    expect(canFocusTarget(node('gone', { isConnected: false }))).toBe(false);
    expect(canFocusTarget(null)).toBe(false);
    expect(canFocusTarget({ id: 'no-method' })).toBe(false);
  });
});

describe('④ 纯 helper：背景 inert 与滚动锁', () => {
  it('背景 inert：打开返回 inert + aria-hidden，关闭返回空对象（移除属性）', () => {
    expect(backgroundInertProps(false)).toEqual({});
    expect(backgroundInertProps(true)).toEqual({ inert: true, 'aria-hidden': true });
  });

  it('滚动锁：打开锁 html/body overflow=hidden，恢复原值；重复恢复幂等；无 document 安全', () => {
    const html = { overflow: 'auto' };
    const body = { overflow: 'scroll' };
    const doc = { documentElement: { style: html }, body: { style: body } };
    const release = lockPageScroll(doc);
    expect(html.overflow).toBe('hidden');
    expect(body.overflow).toBe('hidden');
    release();
    expect(html.overflow).toBe('auto');
    expect(body.overflow).toBe('scroll');
    // 幂等：第二次恢复不会把后来改过的值再覆盖回去
    html.overflow = 'clip';
    release();
    expect(html.overflow).toBe('clip');

    const emptyDoc: { documentElement: { style: { overflow?: string } }; body: { style: { overflow?: string } } } = {
      documentElement: { style: {} },
      body: { style: {} },
    };
    const release2 = lockPageScroll(emptyDoc);
    expect(emptyDoc.documentElement.style.overflow).toBe('hidden');
    release2();
    expect(emptyDoc.documentElement.style.overflow).toBe('');

    // SSR / node：null / undefined / 缺样式节点 → 空操作不抛错
    for (const bad of [null, undefined, {}, { documentElement: null, body: null }]) {
      const stop = lockPageScroll(bad as never);
      expect(typeof stop).toBe('function');
      expect(() => stop()).not.toThrow();
    }
  });
});

describe('⑤ SSR 渲染产物：关着时背景不带 inert（清理状态）', () => {
  it('缺省关着：全文档无 inert；抽屉不在 DOM；根节点仍在', () => {
    const html = mrpHtml();
    expect(html).toContain('data-testid="mrp-shell"');
    expect(html).not.toContain('inert');
    expect(html).not.toContain('mrp-shell-nav-drawer');
  });
});

describe('⑥ 源码机检：helper 真的接进 MrpShell（不是只写了个没人调用的 helper）', () => {
  it('import 了 drawerA11y 的五个入口', () => {
    for (const name of ['backgroundInertProps', 'canFocusTarget', 'lockPageScroll', 'resolveTabTrap', 'restoreFocus']) {
      expect(SHELL_SRC).toContain(name);
    }
  });

  it('Tab 键走 resolveTabTrap 并 preventDefault；Esc 关闭保留', () => {
    expect(SHELL_SRC).toMatch(/if \(event\.key === 'Tab'\)/);
    expect(SHELL_SRC).toMatch(
      /const result = resolveTabTrap\(drawerRef\.current,\s*active,\s*event\.shiftKey\);/,
    );
    expect(SHELL_SRC).toMatch(/if \(!result\.handled\) return;/);
    expect(SHELL_SRC).toContain('event.preventDefault();');
    expect(SHELL_SRC).toContain("if (event.key === 'Escape') setNavOpen(false);");
  });

  it('背景 inert 接在 rail 与主内容两处（`backgroundInertProps(navOpen)` 恰 2 处）', () => {
    expect(SHELL_SRC.match(/backgroundInertProps\(navOpen\)/g)).toHaveLength(2);
    expect(SHELL_SRC).toMatch(/<aside[^>]*\{\.\.\.backgroundInertProps\(navOpen\)\}/);
    expect(SHELL_SRC).toMatch(/<div className=\{shell\.main\}[^>]*\{\.\.\.backgroundInertProps\(navOpen\)\}/);
  });

  it('滚动锁：navOpen 时锁、effect 清理返回 lockPageScroll(document)，且守卫 document 不存在', () => {
    expect(SHELL_SRC).toMatch(
      /if \(!navOpen\) return undefined;\s*if \(typeof document === 'undefined'\) return undefined;\s*return lockPageScroll\(document\);/,
    );
  });

  it('焦点归还保留触发器优先，并在不可见/不存在时降级到打开前焦点', () => {
    expect(SHELL_SRC).toContain('navToggleRef.current?.focus();');
    expect(SHELL_SRC).toContain('canFocusTarget(navToggleRef.current)');
    expect(SHELL_SRC).toContain('restoreFocus(null, openerRef.current)');
    expect(SHELL_SRC).toContain('prevNavOpen.current = navOpen;');
    expect(SHELL_SRC).toContain('openerRef.current =');
  });

  it('抽屉仍是 role="dialog" aria-modal="true"（a11y 语义保留）', () => {
    expect(SHELL_SRC).toContain('role="dialog"');
    expect(SHELL_SRC).toContain('aria-modal="true"');
  });

  it('**反向探针**：抹掉 Tab 陷阱接线 → 机检判红；少挂一处背景 inert → 计数判红', () => {
    const noTrap = SHELL_SRC.replace(/const result = resolveTabTrap\([^;]+;/, 'const result = { handled: false, target: null };');
    expect(noTrap).not.toBe(SHELL_SRC);
    expect(noTrap).not.toMatch(/const result = resolveTabTrap\(drawerRef\.current/);

    const oneInert = SHELL_SRC.replace('{...backgroundInertProps(navOpen)}', '');
    expect(oneInert).not.toBe(SHELL_SRC);
    expect(oneInert.match(/backgroundInertProps\(navOpen\)/g)).toHaveLength(1);
  });
});
