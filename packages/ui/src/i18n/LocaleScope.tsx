/**
 * LocaleScope —— 在 DOM 层把库内硬编码英文替换为中文。
 *
 * 为什么需要它：硬约束「不得修改 vendor 组件源码」，而 Pagination 的 "Rows per page"、
 * Login 的 "WELCOME BACK" 等文案是库内硬编码、不走 prop，wrapper 无法从外部传入。
 * 本组件在容器内按词典替换**可见文本节点**与 `aria-label` / `placeholder` / `title`，
 * 属于包装层 i18n，不触碰库源码。
 *
 * 幂等性：词典的 key 全是英文、value 全是中文，替换后的文本不会再次命中，
 * 因此 MutationObserver 不会自激。
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { LITERAL_REPLACE, ZH_CN_ARIA, ZH_CN_PREFIX, ZH_CN_TEXT } from './messages';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA']);
const ATTRS = ['aria-label', 'placeholder', 'title'] as const;

function translatePattern(trimmed: string): string | null {
  let m = /^(\d[\d,]*)–(\d[\d,]*) of ([\d,]+)$/.exec(trimmed);
  if (m) return `${m[1]}–${m[2]}，共 ${m[3]} 条`;
  if (trimmed === '0 of 0') return '共 0 条';
  m = /^Page (\d[\d,]*) of ([\d,]+)$/.exec(trimmed);
  if (m) return `第 ${m[1]} 页，共 ${m[2]} 页`;
  m = /^Page (\d[\d,]*)$/.exec(trimmed);
  if (m) return `第 ${m[1]} 页`;
  m = /^(\d[\d,]*) selected$/.exec(trimmed);
  if (m) return `已选 ${m[1]} 项`;
  m = /^Select (.+)$/.exec(trimmed);
  if (m) return `选择 ${m[1]}`;
  m = /^Undo \((.+)\)$/.exec(trimmed);
  if (m) return `撤销（${m[1]}）`;
  m = /^Redo \((.+)\)$/.exec(trimmed);
  if (m) return `重做（${m[1]}）`;
  return null;
}

function translateText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return raw;

  // 优先级最高：字面量覆盖（含库内硬编码中文）
  const literal = LITERAL_REPLACE[trimmed];
  if (literal !== undefined) return raw.replace(trimmed, literal);

  const direct = ZH_CN_TEXT[trimmed];
  if (direct !== undefined) {
    // 保留原有首尾空白，避免破坏行内排版
    return raw.replace(trimmed, direct);
  }

  for (const [prefix, replacement] of ZH_CN_PREFIX) {
    if (trimmed.startsWith(prefix)) {
      return raw.replace(prefix, replacement);
    }
  }
  const pattern = translatePattern(trimmed);
  if (pattern !== null) return raw.replace(trimmed, pattern);
  return raw;
}

function applyToNode(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) {
    const parent = root.parentElement;
    if (parent && SKIP_TAGS.has(parent.tagName)) return;
    const next = translateText(root.nodeValue ?? '');
    if (next !== root.nodeValue) root.nodeValue = next;
    return;
  }

  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const el = root as Element;
  if (SKIP_TAGS.has(el.tagName)) return;

  for (const attr of ATTRS) {
    const value = el.getAttribute(attr);
    if (value === null) continue;
    const trimmed = value.trim();
    const literal = LITERAL_REPLACE[trimmed];
    if (literal !== undefined) {
      el.setAttribute(attr, literal);
      continue;
    }
    const dict = attr === 'aria-label' ? ZH_CN_ARIA : ZH_CN_TEXT;
    const hit = dict[trimmed];
    if (hit !== undefined) {
      el.setAttribute(attr, hit);
      continue;
    }
    const pattern = translatePattern(trimmed);
    if (pattern !== null) el.setAttribute(attr, pattern);
  }

  for (const child of Array.from(el.childNodes)) applyToNode(child);
}

export interface LocaleScopeProps {
  readonly children: ReactNode;
  /** 关闭后不再做 DOM 替换（用于对照排查） */
  readonly enabled?: boolean;
  readonly className?: string;
}

export function LocaleScope({ children, enabled = true, className }: LocaleScopeProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;

    applyToNode(root);

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'characterData') {
          applyToNode(record.target);
        } else if (record.type === 'attributes') {
          applyToNode(record.target);
        } else {
          for (const added of Array.from(record.addedNodes)) applyToNode(added);
        }
      }
    });

    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...ATTRS],
    });

    return () => observer.disconnect();
  }, [enabled]);

  return (
    <div ref={ref} className={className} data-locale-scope="zh-CN">
      {children}
    </div>
  );
}
