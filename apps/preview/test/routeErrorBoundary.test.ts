/**
 * item 27 · 走查缺陷：RouteErrorBoundary 隐私与恢复动作。
 *
 * 要求：错误视图不暴露 stack/内部堆栈（仅友好文案 + 可选错误编号）；
 * 补「重试」与「返回工作台」按钮；重试可恢复；返回工作台跳 `/runs` 或合适首页。
 *
 * 本仓无 jsdom，沿用既有「边界实例级单测 + SSR 产物 + 源码机检」手法：
 * 直接调用边界 `render()` 拿元素树，找到按钮的 `onClick` 真实调用，配合 `setState` 桩
 * 验证「先收错 → 兜底一次 → 重试清错 → 渲染回 children」的恢复流程。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteErrorBoundary, routeErrorId } from '@mrp/ui-shell';

const REPO = resolve(import.meta.dirname, '../../..');
const BOUNDARY_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/RouteErrorBoundary.tsx'), 'utf8');
const SHELL_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');

interface ButtonEl extends ReactElement<{ children?: ReactNode; onClick?: () => void }> {}

function findButton(node: ReactNode, label: string): ButtonEl | null {
  if (!isValidElement(node)) return null;
  const props = node.props as { children?: ReactNode; onClick?: () => void };
  if (node.type === 'button') {
    const text = Children.toArray(props.children).join('').trim();
    if (text === label) return node as ButtonEl;
  }
  let found: ButtonEl | null = null;
  Children.forEach(props.children, (child) => {
    if (found === null) found = findButton(child, label);
  });
  return found;
}

function stripComments(source: string): string {
  const blockRemoved = source.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

function buttonsOf(node: ReactNode): string[] {
  if (!isValidElement(node)) return [];
  const props = node.props as { children?: ReactNode };
  const own = node.type === 'button' ? [Children.toArray(props.children).join('').trim()] : [];
  const nested: string[] = [];
  Children.forEach(props.children, (child) => nested.push(...buttonsOf(child)));
  return [...own, ...nested];
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('错误编号：可对照但不泄漏原文', () => {
  it('由 name/message 确定性派生，不含原文；不同错误编号不同', () => {
    const a = routeErrorId(new Error('secret-message-A'));
    const b = routeErrorId(new Error('secret-message-A'));
    const c = routeErrorId(new Error('secret-message-B'));
    expect(a).toMatch(/^ERR-[0-9A-F]{8}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toContain('secret');
    expect(c).not.toContain('secret');
  });
});

describe('兜底视图：不暴露 message/stack，只有友好文案 + 错误编号 + 两个动作', () => {
  it('渲染产物无 stack / 内部路径 / 原始 message；有重试与返回工作台', () => {
    const error = new Error('内部错误原文-SECRET');
    error.stack = 'Error: 内部错误原文-SECRET\n    at /Users/private/repo/packages/secret.ts:10:5\n    at render';
    const boundary = new RouteErrorBoundary({
      children: ReactElementFrom('div', '不该出现的内容'),
      resetKey: '/runs',
    });
    boundary.state = { error };
    const html = renderToStaticMarkup(boundary.render() as ReactElement);
    expect(html).toContain('data-testid="route-error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('这一页没能渲染出来');
    expect(html).toContain('错误编号：ERR-');
    expect(html).toContain('重试');
    expect(html).toContain('返回工作台');
    expect(html).not.toContain('不该出现的内容');
    expect(html).not.toContain('内部错误原文-SECRET');
    expect(html).not.toContain('/Users/private/repo');
    expect(html).not.toContain('secret.ts');
    expect(html).not.toContain('at render');
  });

  it('无错时原样渲染 children（边界不吞内容）', () => {
    const boundary = new RouteErrorBoundary({ children: ReactElementFrom('div', '正常页面'), resetKey: '/runs' });
    expect(renderToStaticMarkup(boundary.render() as ReactElement)).toContain('正常页面');
  });
});

describe('捕获一次 → 重试可恢复', () => {
  it('收错后兜底；点「重试」清空错误并调 onRetry；随后渲染回 children（同一实例恢复）', () => {
    const onRetry = vi.fn();
    const boundary = new RouteErrorBoundary({
      children: ReactElementFrom('div', '恢复后的页面内容'),
      resetKey: '/runs',
      onRetry,
    });
    // 模拟「捕获一次」：边界 state 进入错误态（真实 React 走 getDerivedStateFromError）
    boundary.state = RouteErrorBoundary.getDerivedStateFromError(new Error('boom'));
    const fallback = boundary.render() as ReactElement;
    expect(buttonsOf(fallback)).toEqual(['重试', '返回工作台']);

    let patch: { error?: Error | null } | null = null;
    boundary.setState = ((next: { error: Error | null }) => {
      patch = next;
      boundary.state = { ...boundary.state, ...next };
    }) as never;
    const retry = findButton(fallback, '重试');
    expect(retry, '找不到重试按钮').not.toBeNull();
    retry!.props.onClick?.();
    expect(patch).toEqual({ error: null });
    expect(onRetry).toHaveBeenCalledTimes(1);
    // 恢复：错误态清空后原 children 重新渲染
    expect(renderToStaticMarkup(boundary.render() as ReactElement)).toContain('恢复后的页面内容');
    expect(renderToStaticMarkup(boundary.render() as ReactElement)).not.toContain('这一页没能渲染出来');
  });

  it('路由变化（resetKey）仍自动清空错误（既有复位语义不回归）', () => {
    const boundary = new RouteErrorBoundary({ children: null, resetKey: '/runs' });
    boundary.state = { error: new Error('x') };
    let patch: { error: Error | null } | null = null;
    boundary.setState = ((next: { error: Error | null }) => {
      patch = next;
    }) as never;
    boundary.componentDidUpdate({ children: null, resetKey: '/master/materials' });
    expect(patch).toEqual({ error: null });
  });
});

describe('返回工作台：SPA 回调 / 缺省与自定义首页 / 无 window 安全', () => {
  it('传了 onNavigate → 走 SPA 回调；缺省 /runs，可传 homePath（如 KPT /keys）', () => {
    const error = new Error('boom');
    const defaultCalls: string[] = [];
    const b1 = new RouteErrorBoundary({ children: null, resetKey: '/runs', onNavigate: (to) => defaultCalls.push(to) });
    b1.state = { error };
    findButton(b1.render() as ReactElement, '返回工作台')!.props.onClick?.();
    expect(defaultCalls).toEqual(['/runs']);

    const customCalls: string[] = [];
    const b2 = new RouteErrorBoundary({
      children: null,
      resetKey: '/keys',
      homePath: '/keys',
      onNavigate: (to) => customCalls.push(to),
    });
    b2.state = { error };
    findButton(b2.render() as ReactElement, '返回工作台')!.props.onClick?.();
    expect(customCalls).toEqual(['/keys']);
  });

  it('未传 onNavigate：无 window（SSR/node）时安全不抛错；有 window 时退化为 window.location.assign', () => {
    const b = new RouteErrorBoundary({ children: null, resetKey: '/runs' });
    b.state = { error: new Error('x') };
    const button = findButton(b.render() as ReactElement, '返回工作台')!;
    expect(button.props.onClick).toBeTypeOf('function');
    expect(() => button.props.onClick?.()).not.toThrow();

    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });
    findButton(b.render() as ReactElement, '返回工作台')!.props.onClick?.();
    expect(assign).toHaveBeenCalledWith('/runs');
  });
});

describe('壳装配与源码机检', () => {
  it('MrpShell 把 homePath / onNavigate 传给错误边界（KPT 也能回 /keys 而不是写死 /runs）', () => {
    expect(SHELL_SRC).toContain('homePath={homePath}');
    expect(SHELL_SRC).toMatch(/<RouteErrorBoundary[^>]*resetKey=\{path\}[^>]*homePath=\{homePath\}[^>]*onNavigate=\{onNavigate\}/);
    // 错误视图源码不再渲染 stack / error.message / <pre>（读去注释版，避免注释里的说明绊红）
    const code = stripComments(BOUNDARY_SRC);
    expect(code).not.toContain('error.stack');
    // error.message 只在 routeErrorId 内部做不可逆散列（不落到 DOM）；断言 JSX 里没有直接渲染它
    expect(code).not.toContain('{error.message');
    expect(code).not.toMatch(/\{error\.(message|stack)/);
    expect(code).not.toContain('<pre');
    expect(code).toContain('重试');
    expect(code).toContain('返回工作台');
  });

  it('**反向探针**：把 stack 渲染加回去 → 源码机检判红；抹掉 homePath 透传 → 接线断言判红', () => {
    const withStack = BOUNDARY_SRC.replace('错误编号：{routeErrorId(error)}', '{(error.stack || "").split("\\n").slice(1, 6).join("\\n")}');
    expect(withStack).not.toBe(BOUNDARY_SRC);
    expect(stripComments(withStack)).toContain('error.stack');
    const noHome = SHELL_SRC.replace(' homePath={homePath}', '');
    expect(noHome).not.toBe(SHELL_SRC);
    expect(noHome).not.toContain('homePath={homePath}');
  });
});

/** 小工具：不依赖 JSX 构造 createElement 子节点（本测试文件是 .ts） */
import { createElement } from 'react';
function ReactElementFrom(tag: string, text: string): ReactElement {
  return createElement(tag, null, text);
}
