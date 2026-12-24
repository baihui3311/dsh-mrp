/**
 * item 27 · 走查缺陷：未登录账号区占位「·」不可点/不误导。
 *
 * 改造前 `AccountMenu` 在 `session === null` 时仍渲染一个带 `aria-haspopup="menu"` 的
 * 按钮，但 `if (!session)` 提前 return、永不挂菜单 → 点了没反应，读屏还宣称有菜单。
 * 现在未登录态渲染明确的登录入口（真实 `<a href="/login">`），登录态菜单行为不变。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountMenu } from '../src/AccountMenu';
import { MrpShell } from '../src/MrpShell';

const REPO = join(import.meta.dirname, '../../..');
const ACCOUNT_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/AccountMenu.tsx'), 'utf8');
const noop = () => undefined;

describe('未登录账号区 = 明确登录入口', () => {
  it('session=null：渲染 `<a href="/login">` 登录入口，不再是点了没反应的菜单按钮', () => {
    const html = renderToStaticMarkup(createElement(AccountMenu, { session: null, onLogout: noop }));
    expect(html).toContain('href="/login"');
    expect(html).toContain('data-account-login="true"');
    expect(html).toContain('未登录');
    expect(html).toContain('title="前往登录"');
    expect(html).toContain('aria-label="未登录，前往登录"');
    // 未登录不挂菜单 → 不许宣称有菜单（旧行为是 aria-haspopup + 永远打不开）
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).not.toContain('aria-controls="mrp-account-menu"');
    expect(html).not.toContain('账号信息');
    expect(html).not.toContain('退出登录');
  });

  it('登录态：账号菜单行为不变（按钮 + aria-haspopup + aria-controls）', () => {
    const html = renderToStaticMarkup(
      createElement(AccountMenu, {
        session: { accountId: 'admin', displayName: '管理员', roles: ['admin'] },
        onLogout: noop,
      }),
    );
    expect(html).toContain('管理员');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-controls="mrp-account-menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-account-login');
    expect(html).not.toContain('href="/login"');
  });

  it('MrpShell 未登录（缺省账号位）同样得到登录入口，而不是死的「·」占位', () => {
    const html = renderToStaticMarkup(
      createElement(MrpShell as never, {
        navItems: [],
        session: null,
        verify: null,
        currentPath: '/runs',
        onNavigate: noop,
        children: createElement('div', null, '内容'),
      }),
    );
    expect(html).toContain('data-testid="mrp-shell"');
    expect(html).toContain('data-account-login="true"');
    expect(html).toContain('href="/login"');
  });

  it('源码机检 + 反向探针：登录入口接线被抹掉 → 机检判红', () => {
    expect(ACCOUNT_SRC).toContain('href="/login"');
    expect(ACCOUNT_SRC).toContain('data-account-login="true"');
    const corrupted = ACCOUNT_SRC.replaceAll('href="/login"', 'href="#"').replaceAll('data-account-login="true"', '');
    expect(corrupted).not.toBe(ACCOUNT_SRC);
    expect(corrupted).not.toContain('href="/login"');
    expect(corrupted).not.toContain('data-account-login');
  });
});
