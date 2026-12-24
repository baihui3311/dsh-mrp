/**
 * 布局级联求解器（docs/61 起，docs/88 抽成共享模块供顶栏 / 侧栏两组断言共用）。
 *
 * 背景（docs/61 的教训）：只断言「变量字面值」钉不住元素上真正生效的声明 ——
 * 真实视口出现过「变量全对、顶栏却被压进 264px 侧栏网格、卡内只剩 4px」而测试全绿。
 * 这里按 `apps/preview/src/main.tsx` 的真实样式表加载顺序解析规则、算特异性与源码顺序，
 * 求出目标元素上**生效的那条声明**再断言；测试据此写「结果式」断言 + 反向探针。
 *
 * 本模块只搬实现，不改口径；`topbarBaseline.test.ts` 的本地副本由此改为从这里导入（断言一字未动）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Rule {
  selector: string;
  decls: Record<string, string>;
  /** [特异性的类/伪类数, 元素数] */
  spec: [number, number];
  /** 样式表序号（加载顺序），同表内为规则序号 */
  sheet: number;
  order: number;
}

/** 从 CSS 文本里抠出「选择器 { 声明 }」，跳过注释 */
export function parseRules(css: string, sheet: number): Rule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const out: Rule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  let index = 0;
  while ((m = re.exec(clean)) !== null) {
    const selectorText = m[1]!.trim();
    const body = m[2]!;
    if (selectorText === '' || selectorText.startsWith('@')) continue;
    const decls: Record<string, string> = {};
    for (const line of body.split(';')) {
      const at = line.indexOf(':');
      if (at < 0) continue;
      decls[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    for (const selector of selectorText.split(',')) {
      const sel = selector.trim();
      if (sel === '') continue;
      const classes = (sel.match(/\.[A-Za-z_-]/g) ?? []).length + (sel.match(/\[[^\]]+\]/g) ?? []).length;
      const elements = (sel.match(/(^|[\s>+~])[a-zA-Z][\w-]*/g) ?? []).length;
      out.push({ selector: sel, decls, spec: [classes, elements], sheet, order: index });
      index += 1;
    }
  }
  return out;
}

/** 选择器是否命中目标（目标 = 自身 class 集合 + 祖先 class 集合） */
export function selectorMatches(selector: string, target: Set<string>, ancestors: Set<string>): boolean {
  const parts = selector.split(/\s+/);
  const last = parts[parts.length - 1]!;
  const lastClasses = last.match(/\.([A-Za-z0-9_-]+)/g) ?? [];
  if (lastClasses.length === 0) return false;
  if (!lastClasses.every((c) => target.has(c.slice(1)))) return false;
  for (const part of parts.slice(0, -1)) {
    const need = (part.match(/\.([A-Za-z0-9_-]+)/g) ?? []).map((c) => c.slice(1));
    if (need.length === 0) continue;
    if (!need.every((c) => ancestors.has(c))) return false;
  }
  return true;
}

/** 级联求解：同属性取「特异性优先，其次源码顺序」 */
export function resolver(rules: Rule[]) {
  return (prop: string, target: string[], ancestors: string[] = []): string | undefined => {
    const targetSet = new Set(target);
    const ancestorSet = new Set([...ancestors, ...target]);
    let best: Rule | null = null;
    let value: string | undefined;
    for (const rule of rules) {
      if (rule.decls[prop] === undefined) continue;
      if (!selectorMatches(rule.selector, targetSet, ancestorSet)) continue;
      if (
        best === null ||
        rule.spec[0] > best.spec[0] ||
        (rule.spec[0] === best.spec[0] &&
          (rule.sheet > best.sheet || (rule.sheet === best.sheet && rule.order >= best.order)))
      ) {
        best = rule;
        value = rule.decls[prop];
      }
    }
    return value;
  };
}

/** 解析 `var(--x)` / `var(--x, fallback)` 链，直到拿到 px 数值 */
export function resolveLength(raw: string | undefined, rules: Rule[], depth = 0): number | null {
  if (raw === undefined || depth > 8) return null;
  const varMatch = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*(.+?)\s*)?\)$/.exec(raw);
  if (varMatch) {
    const name = varMatch[1]!;
    const defined = rules
      .filter((r) => r.decls[name] !== undefined)
      .sort((a, b) => b.sheet - a.sheet || b.order - a.order)[0];
    const fromRoot = rules.find((r) => r.selector === ':root' && r.decls[name] !== undefined);
    const next = fromRoot?.decls[name] ?? defined?.decls[name] ?? varMatch[2];
    return resolveLength(next, rules, depth + 1);
  }
  const px = /^(-?\d+(?:\.\d+)?)(px)?$/.exec(raw);
  return px ? Number(px[1]) : null;
}

/** 真实样式表加载顺序（`apps/preview/src/main.tsx`）；vendor 卡片样式由组件注入，按 (0,1,0) 参与比较 */
export function loadRules(): Rule[] {
  const root = join(import.meta.dirname, '..');
  const sheets = [
    'src/styles/tokens.css',
    'src/styles/kevinui.css',
    'src/styles/overrides.css',
    'src/styles/layout.css',
    '../../../apps/preview/src/styles.css',
  ];
  const rules: Rule[] = [];
  sheets.forEach((file, sheet) => {
    let text = '';
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      text = '';
    }
    rules.push(...parseRules(text, sheet + 1));
  });
  // vendor 卡片 CSS（只读，不修改）：`.ui-crd { --ui-crd-pad: 16px }` / `.ui-crd__card { padding: var(--ui-crd-pad) }`
  const vendorCard = readFileSync(join(root, 'src/vendor/kevinui/card.tsx'), 'utf8');
  rules.push(...parseRules(vendorCard.slice(vendorCard.indexOf('.ui-crd {')), 99));
  return rules;
}
