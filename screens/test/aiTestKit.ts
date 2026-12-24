/**
 * MRP-15 / MRP-16 屏测试共享工具（node 环境，无 DOM）：
 *  - `renderToStaticMarkup` 静态渲染 + **无 hook 组件元素树直调**（同 `planExecutionGate.test.ts` 风格）；
 *  - 只展开白名单内的无 hook 组件（本仓 `screens/src/ai/*`、`DataState`、`DetailDrawer`、`CreateFormError`、
 *    `LicenseErrorState`），含 hook 的 vendor / i18n 组件（`Button` / `Dialog` / `AlertDialog` / `DataTable` /
 *    `Select` / `Pagination` / `FilterBar`）保留元素节点，直接断言 props 并调用 `onClick` / `onChange` / `onConfirm`。
 */
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AlertDialog,
  Button,
  DataTable,
  DetailDrawer,
  Dialog,
  NumberInput,
  Pagination,
  Select,
  TextField,
} from '@mrp/ui';

/** 含 hook 的交互原语边界：收集其 props，不执行函数体；其 `children` / `footer` 插槽仍继续遍历 */
const HOOK_BOUNDARY_COMPONENTS: ReadonlySet<unknown> = new Set([
  Button,
  Dialog,
  AlertDialog,
  Select,
  TextField,
  Pagination,
  DataTable,
  NumberInput,
  DetailDrawer,
]);

export function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes('*/')) {
        inBlock = true;
        continue;
      }
      line = line.replace(/^\s*\/\*.*?\*\//, '');
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*\/\//.test(line)) continue;
    const at = line.indexOf('//');
    if (at > 0 && line[at - 1] !== ':' && line[at - 1] !== '/') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

export function nodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    if (node.type === Fragment) return nodeText(props.children);
    if (typeof node.type === 'function' && !HOOK_BOUNDARY_COMPONENTS.has(node.type)) {
      try {
        return nodeText((node.type as (p: unknown) => ReactNode)(node.props));
      } catch {
        return nodeText(props.children);
      }
    }
    return nodeText(props.children);
  }
  return '';
}

/** 遍历元素树：拦截含 hook 原语（保留 props 供断言），其余函数组件求值；显式遍历 `children`/`footer`/`action`/`fields` 插槽 */
export function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
  extraHookFree?: ReadonlySet<unknown>,
): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out, extraHookFree);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.type === Fragment) {
    collectElements(el.props.children as ReactNode, predicate, out, extraHookFree);
    return out;
  }
  if (typeof el.type === 'function') {
    if (!HOOK_BOUNDARY_COMPONENTS.has(el.type)) {
      collectElements(
        (el.type as (p: unknown) => ReactNode)(el.props),
        predicate,
        out,
        extraHookFree,
      );
      return out;
    }
    if (el.type === DetailDrawer) {
      collectElements(el.props.footer as ReactNode, predicate, out, extraHookFree);
    }
  }
  collectElements(el.props.children as ReactNode, predicate, out, extraHookFree);
  collectElements(el.props.action as ReactNode, predicate, out, extraHookFree);
  const fields = el.props.fields as readonly { children?: ReactNode }[] | undefined;
  if (Array.isArray(fields)) {
    for (const f of fields) collectElements(f.children, predicate, out, extraHookFree);
  }
  return out;
}

export function findButton(
  root: ReactNode,
  label: string,
  extraHookFree?: ReadonlySet<unknown>,
): ReactElement<Record<string, unknown>> {
  const buttons = collectElements(
    root,
    (el) => el.type === Button && nodeText(el.props.children as ReactNode).includes(label),
    [],
    extraHookFree,
  );
  if (buttons.length !== 1) {
    throw new Error(`期望找到 1 个「${label}」Button，实际 ${String(buttons.length)} 个`);
  }
  return buttons[0]!;
}

export function findByType(
  root: ReactNode,
  type: unknown,
  extraHookFree?: ReadonlySet<unknown>,
): ReactElement<Record<string, unknown>> {
  const hits = collectElements(root, (el) => el.type === type, [], extraHookFree);
  if (hits.length !== 1) {
    throw new Error(`期望找到 1 个目标组件，实际 ${String(hits.length)} 个`);
  }
  return hits[0]!;
}

export function fireClick(el: ReactElement<Record<string, unknown>>): void {
  const onClick = el.props.onClick as ((e?: unknown) => void) | undefined;
  onClick?.({ preventDefault: () => undefined, stopPropagation: () => undefined });
}

export function fireChange(el: ReactElement<Record<string, unknown>>, value: string): void {
  const onChange = el.props.onChange as ((e: { target: { value: string } }) => void) | undefined;
  onChange?.({ target: { value } });
}

/** 构造 vendor `DataTable` 数据格点击事件目标（`td[data-cell="r-c"]`） */
export function cellClickEvent(row: number, col: number) {
  const td = {
    getAttribute: (name: string) => (name === 'data-cell' ? `${String(row)}-${String(col)}` : null),
  };
  return {
    target: {
      closest: (selector: string) => (selector === 'td[data-cell]' ? td : null),
    },
  };
}

/** 构造 vendor `DataTable` 表头排序点击事件目标（第 0 列为勾选列，故 `th` 索引 = `col + 1`） */
export function sortClickEvent(col: number) {
  const headRow: { children: { parentElement: unknown }[] } = { children: [] };
  const ths = Array.from({ length: 8 }, () => ({ parentElement: headRow }));
  headRow.children = ths;
  const targetTh = ths[col + 1]!;
  const btn = {
    closest: (selector: string) => (selector === 'th' ? targetTh : null),
  };
  return {
    target: {
      closest: (selector: string) => (selector === '.ui-dt__th' ? btn : null),
    },
  };
}

export function renderView(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

export function renderComponent(type: unknown, props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(type as never, props as never));
}
