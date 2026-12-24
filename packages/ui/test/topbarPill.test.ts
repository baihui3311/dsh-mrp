/**
 * 胶囊式顶栏的验收口径 10–14（IA 规范 §5.2 新增五条）。
 * **docs/88：顶栏模式专用（几何 56/36/28/999/80 已作废为默认形态）** ——
 * MRP 默认装配切回侧栏（layout="side"，见 sideShell.test.ts）；顶栏模式保留为非默认回退路径，
 * 本文件断言钉的是该回退路径的胶囊几何与对比度，模式保留则断言保留（CSS 未删，断言一字未改）。
 *
 * 本机应用内浏览器面板视口为 0×0，几何量出来是假值，
 * 因此这五条全部做成 **CSS / DOM 可判定**的断言：
 *  - 10 胶囊形态成立（容器次级面 + 圆角 999 + 选中实心填充）
 *  - 11 无双重选中态（选中项不再有下划线 / 左边框标记）
 *  - 12 胶囊容器左缘 = 内容区 24px
 *  - 13 两种主题下填充态对比度达 WCAG AA
 *  - 14 密度未放大（顶栏 56 / 单颗 28 / 字号 13–14）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(join(__dirname, '../src/styles/layout.css'), 'utf8');
const TOKENS = readFileSync(join(__dirname, '../src/styles/tokens.css'), 'utf8');
const SHELL = readFileSync(join(__dirname, '../src/components/AppShell.tsx'), 'utf8');

function cssVar(name: string, source = CSS): string {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(source);
  if (!m) throw new Error(`未定义 --${name}`);
  return m[1]!.trim();
}

/**
 * 取「选择器独占一行 + { ... }」的规则块。
 * 必须整行匹配，否则会命中组合选择器里的同名片段
 * （如 `:root.dark .mrp-pillbar {` 也含 `.mrp-pillbar {`）。
 */
function rule(selector: string): string {
  const lines = CSS.split('\n');
  for (let k = 0; k < lines.length; k += 1) {
    if (lines[k]!.trimEnd() === `${selector} {`) {
      const start = CSS.indexOf(lines[k]!, CSS.indexOf(lines[Math.max(0, k - 1)]));
      const open = CSS.indexOf('{', start);
      return CSS.slice(open, CSS.indexOf('}', open) + 1);
    }
  }
  throw new Error(`layout.css 里找不到独占整行的规则 ${selector}`);
}

/* ── WCAG 相对亮度与对比度（口径 13） ── */
function parseColor(value: string): [number, number, number, number] {
  const rgb = /rgba?\(([^)]+)\)/.exec(value);
  if (rgb) {
    const parts = rgb[1]!.split(',').map((x) => Number.parseFloat(x.trim()));
    return [parts[0]!, parts[1]!, parts[2]!, parts.length > 3 ? parts[3]! : 1];
  }
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex) {
    const n = Number.parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  throw new Error(`无法解析颜色：${value}`);
}

/** 半透明色先按给定底色合成，再算相对亮度 */
type Rgb = [number, number, number];
type Rgba = [number, number, number, number];
function composite(fg: Rgba, bg: Rgb | Rgba): Rgb {
  const a = fg[3];
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

function luminance(rgb: [number, number, number]): number {
  const ch = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

function contrast(fgText: string, bgFill: string, pageBg: string): number {
  const bg = parseColor(bgFill);
  const filled = composite(bg, parseColor(pageBg));
  const text = composite(parseColor(fgText), [bg[0], bg[1], bg[2]]);
  const l1 = luminance(filled);
  const l2 = luminance(text);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/** 从 tokens.css 的某个主题块里取值 */
function tokenIn(block: string, name: string): string {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(block);
  if (!m) throw new Error(`tokens.css 的该主题块里没有 ${name}`);
  return m[1]!.trim();
}

// 注意：tokens.css 顶部的注释里也写了 `:root[...]`，必须按「独占一行的 :root {」定位
const lightStart = TOKENS.indexOf('\n:root {');
const darkStart = TOKENS.indexOf('\n:root[data-theme="dark"]');
if (lightStart < 0 || darkStart < 0) throw new Error('tokens.css 主题块定位失败');
const lightBlock = TOKENS.slice(lightStart, darkStart);
const darkBlock = TOKENS.slice(TOKENS.indexOf(':root[data-theme="dark"]'));

describe('口径 10 · 胶囊形态成立', () => {
  it('存在胶囊容器，且带次级面背景与 999px 圆角（不是白底无框）', () => {
    const bar = rule('.mrp-pillbar');
    expect(bar).toContain('border-radius: var(--mrp-pill-radius)');
    expect(bar).toContain('background: var(--mrp-pillbar-bg)');
    expect(bar).toContain('border: 1px solid var(--mrp-pillbar-border)');
    expect(cssVar('mrp-pill-radius')).toBe('999px');
    expect(cssVar('mrp-pillbar-bg')).toMatch(/rgba\(/);
    expect(cssVar('mrp-pillbar-bg')).not.toBe('transparent');
  });

  it('选中项是实心填充胶囊：主色底 + 反色字', () => {
    const active = rule('.mrp-topbar__module.is-active');
    expect(active).toContain('background: var(--aui-primary)');
    expect(active).toContain('color: var(--aui-on-primary)');
    expect(active).toContain('font-weight: 600');
  });

  it('外壳把主模块渲染进 .mrp-pillbar（DOM 侧不是纯文字链接）', () => {
    expect(SHELL).toContain('className="mrp-pillbar"');
    expect(SHELL).toContain('mrp-topbar__module');
  });
});

describe('口径 11 · 无双重选中态', () => {
  it('选中项不再有任何下划线 / 左边框', () => {
    const active = rule('.mrp-topbar__module.is-active');
    expect(active).not.toMatch(/border-bottom/);
    expect(active).not.toMatch(/border-left/);
    expect(active).not.toMatch(/text-decoration:\s*underline/);
    // 基础态也不留 border-bottom 占位（避免布局位移）
    expect(rule('.mrp-topbar__module')).not.toMatch(/border-bottom/);
  });

  it('下拉子项不再有左边标记条（元素本身已移除），当前项只用淡色填充胶囊', () => {
    // 标记条元素与样式都撤掉了，防止它和填充态叠加成双重选中
    expect(SHELL).not.toContain('mrp-topbar__sub-mark');
    expect(CSS).not.toContain('.mrp-topbar__sub-mark');
    const cur = rule(".mrp-topbar__sub[aria-current='page']");
    expect(cur).toContain('background:');
    expect(cur).not.toMatch(/border-left|border-bottom|text-decoration:\s*underline/);
  });

  it('顶栏与下拉的选中语言一致：都是圆角胶囊填充，不用下划线', () => {
    expect(rule('.mrp-topbar__sub')).toContain('border-radius: var(--mrp-pill-radius)');
    expect(rule('.mrp-topbar__sub')).toContain('min-height: var(--mrp-pill-h)');
  });
});

describe('口径 12 · 胶囊容器左缘与内容区同线', () => {
  it('顶栏左内边距 = 内容区左内边距 = 24px', () => {
    expect(cssVar('mrp-gutter')).toBe('24px');
    expect(rule('.mrp-topbar')).toContain('padding: 0 var(--mrp-gutter)');
    expect(rule('.mrp-shell--top .mrp-shell__content')).toContain(
      'padding: var(--mrp-content-top) var(--mrp-gutter)',
    );
  });

  it('胶囊容器是顶栏的第一个子元素（前面不再排品牌/组织，保证左缘落在 24）', () => {
    const header = SHELL.slice(SHELL.indexOf('<header className="mrp-topbar"'), SHELL.indexOf('mrp-topbar__brand'));
    expect(header).toContain('mrp-pillbar');
    expect(header).not.toContain('FrostCloud');
  });

  it('窄屏折叠时最左元素是胶囊化的「菜单」按钮，左缘同样是 24', () => {
    const btn = rule('.mrp-topbar__menu-btn');
    expect(btn).toContain('border-radius: var(--mrp-pill-radius)');
    expect(btn).toContain('height: var(--mrp-pill-h)');
  });
});

describe('口径 13 · 两种主题下填充态对比度（WCAG AA ≥ 4.5）', () => {
  it('浅色主题：主色填充胶囊上的反色字达标', () => {
    const page = tokenIn(lightBlock, '--aui-surface');
    const ratio = contrast(tokenIn(lightBlock, '--aui-on-primary'), tokenIn(lightBlock, '--aui-primary'), page);
    expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(4.5);
  });

  it('深色主题：同样达标（主色为近白、文字为深色）', () => {
    const page = tokenIn(darkBlock, '--aui-surface');
    const ratio = contrast(tokenIn(darkBlock, '--aui-on-primary'), tokenIn(darkBlock, '--aui-primary'), page);
    expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(4.5);
  });

  it('深色主题的胶囊容器次级面有显式覆盖，不退成白底', () => {
    const dark = CSS.slice(CSS.indexOf(":root[data-theme='dark'] .mrp-pillbar"));
    expect(dark).toContain('--mrp-pillbar-bg: rgba(255, 255, 255');
    expect(dark).toContain('--mrp-pillbar-border: rgba(255, 255, 255');
  });
});

describe('口径 14 · 密度未放大', () => {
  it('顶栏 56、容器 36、单颗 28、字号 13', () => {
    expect(cssVar('mrp-topbar-h')).toBe('56px');
    expect(cssVar('mrp-pillbar-h')).toBe('36px');
    expect(cssVar('mrp-pill-h')).toBe('28px');
    expect(Number(cssVar('mrp-pill-font').replace('px', ''))).toBeGreaterThanOrEqual(13);
    expect(Number(cssVar('mrp-pill-font').replace('px', ''))).toBeLessThanOrEqual(14);
    expect(36).toBe(28 + 4 * 2); // 容器高 = 单颗 + 上下内边距 4
    expect(56).toBe(36 + 10 * 2); // 顶栏高 = 容器 + 上下各 10
  });

  it('单颗左右内边距在 12–14px 区间', () => {
    const pad = Number(cssVar('mrp-pill-pad').replace('px', ''));
    expect(pad).toBeGreaterThanOrEqual(12);
    expect(pad).toBeLessThanOrEqual(14);
  });

  it('容器内边距 4、项间距 4（§3）', () => {
    const bar = rule('.mrp-pillbar');
    expect(bar).toContain('gap: 4px');
    expect(bar).toContain('padding: 4px');
  });

  it('内容区上边界 = 56 + 24 = 80', () => {
    expect(Number.parseInt(cssVar('mrp-topbar-h'), 10) + Number.parseInt(cssVar('mrp-content-top'), 10)).toBe(80);
  });
});

describe('红线仍然成立', () => {
  it('hover 不改尺寸（只换底色），避免抖动', () => {
    const hover = rule('.mrp-topbar__module:hover');
    expect(hover).toContain('background: var(--mrp-pill-hover-bg)');
    expect(hover).not.toMatch(/padding|height|width/);
  });

  it('面板内仍显式 white-space: normal；不抹卡片框、不用负 margin', () => {
    expect(CSS).toMatch(/\.mrp-topbar__panel,\s*\.mrp-topbar__drawer\s*\{[\s\S]*?white-space:\s*normal/);
    expect(CSS).not.toMatch(/margin-left:\s*-/);
    expect(CSS).not.toContain('margin: -');
  });

  it('版本门禁项置灰但仍在导航里（不隐式消失）', () => {
    const locked = rule('.mrp-topbar__sub.is-locked');
    expect(locked).toContain('cursor: not-allowed');
    expect(SHELL).toContain('aria-disabled="true"');
    expect(SHELL).toContain('mrp-topbar__sub-tag');
  });
});
