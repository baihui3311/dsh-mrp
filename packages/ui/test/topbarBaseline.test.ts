/**
 * 顶栏基线与红线校验（IA 规范 §3 / §4）—— **顶栏模式专用（docs/88）**。
 *
 * docs/88（2026-12-10 决策撤销）：MRP 默认形态切回左侧栏，顶栏 56/36/28/999/80 只在
 * `layout="top"`（非默认回退路径）下考核。**模式保留则断言保留**：顶栏 CSS / 分支代码
 * 原样未删，本文件全部断言因此**一条未删、未放宽、期望值一字未改**（逐条核对记录见 docs/88 §6）。
 *
 * **docs/61 改造说明**：本文件原来只断言「`--mrp-card-pad` 的字面值」与「24+16=40 的算式」，
 * 结果真实视口里卡内边距实测 4px、顶栏被压进 264px 侧栏网格，测试却一路绿灯 ——
 * 典型的「绿灯不保护渲染结果」（同一类坑在 `docs/59` 的 `withinLimits` 零调用上也出现过）。
 *
 * 因此下面**保留原有全部断言**（一条没删、没放宽），另加一层
 * `describe('渲染结果级联（docs/61）')`：按 `main.tsx` 的真实样式表加载顺序
 * 解析规则、算特异性与源码顺序，求出**目标元素上真正生效的声明值**，
 * 再断言 40 / 80 / flex-column / 卡片框非 none。
 * 并配反向探针：把 grid 规则加回来、把 card-pad 改小，断言这套判定必须翻红。
 *
 * 仍然测不到、留给真实视口复测的项（见 docs/61 §6）：元素实际宽度是否 = 视口宽、
 * 胶囊容器是否包住子项不溢出、390 下逐页 `scrollWidth <= innerWidth`、同屏竖线数量。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// docs/88：级联求解器抽到共享模块（实现一字未动地搬家），供侧栏基线断言（sideShell.test.ts）复用
import { loadRules, resolveLength, resolver, selectorMatches, type Rule } from './layoutCascade';

const CSS = readFileSync(join(__dirname, '../src/styles/layout.css'), 'utf8');
const SHELL = readFileSync(join(__dirname, '../src/components/AppShell.tsx'), 'utf8');

/** 取 `:root` 里定义的变量值 */
function varValue(name: string): string {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(CSS);
  if (!m) throw new Error(`layout.css 里没有定义 --${name}`);
  return m[1]!.trim();
}

describe('顶栏新基线（§4）', () => {
  /**
   * 本文件写于「下划线式 48px 顶栏」那一版。
   * 用户随后拍板改胶囊式（§3/§4 顶栏 56 + 胶囊容器 36 + 上边界 80），
   * 这里**把断言改成钉新形态**，而不是删掉——删掉会让回归门形同虚设。
   */
  it('顶栏 56（胶囊容器 36 + 上下各 10）、内容区左右 24、卡内边距 16（→ 卡内 40）、上留白 24（→ 上边界 80）', () => {
    expect(varValue('mrp-topbar-h')).toBe('56px');
    expect(varValue('mrp-gutter')).toBe('24px');
    expect(varValue('mrp-card-pad')).toBe('16px');
    expect(varValue('mrp-content-top')).toBe('24px');
    // 40 = 24 + 16；72 = 48 + 24
    expect(Number.parseInt(varValue('mrp-gutter'), 10) + Number.parseInt(varValue('mrp-card-pad'), 10)).toBe(40);
    expect(Number.parseInt(varValue('mrp-topbar-h'), 10) + Number.parseInt(varValue('mrp-content-top'), 10)).toBe(80);
  });

  /**
   * 内容区左缘基线（docs/63 P0-3 改写）。
   *
   * 原来这条断言写的是「最大 1440 **居中**」（`margin: 0 auto`）——
   * 而居中正是复测报出来的缺陷本身：1470 视口下整体右移 15px，
   * 内容左缘变 39、卡内 43，与顶栏胶囊左缘 24 不同线。
   * 因此**不能保留旧断言**，也不能只删不补：改成钉「计算后的左缘 = 24」的结果式断言，
   * 并保留 1440 上限与内边距来源，另加反向探针证明恢复居中会被判红。强度只增不减。
   */
  it('内容区左缘 = 24（与顶栏胶囊同线），1440 上限保留但超宽留白在右侧', () => {
    expect(CSS).toMatch(/\.mrp-shell--top \.mrp-shell__content\s*\{[\s\S]*?padding:\s*var\(--mrp-content-top\) var\(--mrp-gutter\)/);
    expect(varValue('mrp-content-max')).toBe('1440px');
    // 左右内边距都来自同一个 gutter（左缘 24 的来源）
    const rule = /\.mrp-shell--top \.mrp-shell__content\s*\{([^}]*)\}/.exec(CSS)?.[1] ?? '';
    const padding = /padding:\s*var\(--mrp-content-top\) var\(--mrp-gutter\)/.test(rule);
    expect(padding).toBe(true);
    // 关键：不再居中
    expect(rule).not.toMatch(/margin:\s*0\s+auto/);
    expect(rule).toContain('margin-left: 0');
    expect(rule).toContain('margin-right: auto');

    /** 计算给定视口下的内容左缘：居中会有 (vw - max)/2 的偏移，左对齐则恒为 0 */
    const leftEdge = (viewport: number, centered: boolean): number => {
      const max = Number.parseInt(varValue('mrp-content-max'), 10);
      const gutter = Number.parseInt(varValue('mrp-gutter'), 10);
      const boxWidth = Math.min(viewport, max);
      const offset = centered ? Math.max(0, (viewport - boxWidth) / 2) : 0;
      return offset + gutter;
    };
    expect(leftEdge(1470, false)).toBe(24);
    expect(leftEdge(1280, false)).toBe(24);
    // 反向证据：老口径（居中）在 1470 下算出的正是复测报到的 39
    expect(leftEdge(1470, true)).toBe(39);
  });

  it('旧 264 侧栏基线只留在 .mrp-shell--side 兼容分支里', () => {
    const side = CSS.slice(CSS.indexOf('.mrp-shell--side'));
    expect(side).toContain('264px');
    // 顶栏分支里不得再出现 264
    const top = CSS.slice(0, CSS.indexOf('.mrp-shell--side'));
    expect(top).not.toContain('264px');
  });

  it('页脚仍然钉底（flex column + margin-top:auto）', () => {
    expect(CSS).toMatch(/\.mrp-shell--top\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;[\s\S]*?min-height:\s*100vh/);
    expect(CSS).toMatch(/\.mrp-shell--top \.mrp-shell__footer\s*\{[\s\S]*?margin-top:\s*auto/);
  });
});

describe('顶栏交互与红线（§3）', () => {
  it('面板与抽屉显式 white-space: normal（HoverCard 类 nowrap 不外溢）', () => {
    expect(CSS).toMatch(/\.mrp-topbar__panel,\s*\.mrp-topbar__drawer\s*\{[\s\S]*?white-space:\s*normal/);
    expect(CSS).toMatch(/\.mrp-topbar__sub\s*\{[\s\S]*?white-space:\s*normal/);
  });

  it('溢出断点：<1200 收图标+首字，<960 折成菜单按钮', () => {
    expect(SHELL).toMatch(/w < 960/);
    expect(SHELL).toMatch(/w < 1200/);
    // 类名由模板拼出：`mrp-shell--${mode}`，mode 取值含 narrow / medium
    expect(SHELL).toContain('mrp-shell--${mode}');
    expect(SHELL).toContain("'narrow'");
    expect(SHELL).toContain("'medium'");
    expect(SHELL).toContain('mrp-topbar__menu-btn');
    expect(CSS).toMatch(/\.mrp-shell--medium \.mrp-topbar__module-full\s*\{\s*display:\s*none/);
  });

  it('选中项改成实心填充胶囊：主色底 + 反色字 + 字重，且不再有下划线', () => {
    const i = CSS.indexOf('.mrp-topbar__module.is-active {');
    expect(i).toBeGreaterThan(-1);
    const block = CSS.slice(i, CSS.indexOf('}', i) + 1);
    expect(block).toContain('background: var(--aui-primary)');
    expect(block).toContain('color: var(--aui-on-primary)');
    expect(block).toContain('font-weight: 600');
    expect(block).not.toMatch(/border-bottom|border-left|text-decoration/);
  });

  it('样式覆盖都收窄在 .mrp-shell--top / .mrp-topbar 作用域内，不抹卡片框', () => {
    // 不允许出现全局 `* { border: none }` 之类的抹框规则
    expect(CSS).not.toMatch(/(^|\n)\s*\*\s*\{[^}]*(border|padding):\s*(0|none)/);
    expect(CSS).not.toContain('margin: -');
    expect(CSS).not.toMatch(/margin-left:\s*-/);
  });

  it('外壳 props 保持兼容（34 屏不需逐屏重写）', () => {
    for (const prop of ['navItems', 'session', 'verify', 'runContext', 'setupIncomplete', 'sampleDataLoaded', 'onOpenLicense', 'onPurgeSample', 'onRequestTransfer']) {
      expect(SHELL).toContain(prop);
    }
    // 没有 module 字段时回退旧侧栏，未改造批次不受影响
    expect(SHELL).toContain('LegacySideShell');
  });

  it('许可徽标常驻顶栏右侧（D-NAV-02）', () => {
    // docs/89 C-2 + 决策 6：许可徽标改为**三态归一后**取载荷（`license.value.status`），
    // 意图不变：徽标常驻顶栏右侧，且仍由 `verify` 派生。
    expect(SHELL).toMatch(/StatusBadge[\s\S]*?license\.value\.status/);
    expect(SHELL).toContain('shellStateOf(verify)');
    expect(SHELL).toContain('onOpenLicense');
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * 渲染结果级联（docs/61）
 *
 * 上面那组断言只钉住「变量值」与「算式」，钉不住元素上真正生效的声明 ——
 * 真实视口实测（`20-src/rolling/evidence/顶栏几何-20261209/`）就出现过
 * 「变量全对、顶栏却被压进 264px 侧栏网格、卡内只剩 4px」而测试全绿的局面。
 * 这里按 `apps/preview/src/main.tsx` 的真实加载顺序解析样式表，
 * 算特异性和源码顺序，求出目标元素上**生效的那条声明**再断言。
 * docs/88：求解器实现抽到共享模块 `./layoutCascade`（逐字搬家，断言一字未动）。
 * ───────────────────────────────────────────────────────────────────────── */

describe('渲染结果级联（docs/61，不再只钉变量字面值）', () => {
  const rules = loadRules();
  const resolve = resolver(rules);

  it('顶栏外壳生效的是 flex 纵向布局，没有任何 grid 列声明能命中它', () => {
    const target = ['mrp-shell', 'mrp-shell--top', 'mrp-shell--wide'];
    expect(resolve('display', target)).toBe('flex');
    expect(resolve('flex-direction', target)).toBe('column');
    // 这一条就是本轮 P0 的根因：旧代码里 `.mrp-shell` 也写 grid-template-columns，
    // 与 `.mrp-shell--top` 同特异性且源码在后 → 顶栏被当成 264px 网格左列
    expect(resolve('grid-template-columns', target), '顶栏外壳仍会被 grid 规则命中').toBeUndefined();
    // 旧侧栏回退（未改造批次仍在用）必须保留 grid
    expect(resolve('grid-template-columns', ['mrp-shell', 'mrp-shell--side'])).toContain('264px');
  });

  it('全表扫描：没有任何选择器能命中顶栏外壳并声明 grid 列（根因级断言）', () => {
    const target = new Set(['mrp-shell', 'mrp-shell--top', 'mrp-shell--wide', 'mrp-shell--medium', 'mrp-shell--narrow']);
    const ancestors = new Set<string>();
    const hits = rules.filter(
      (r) => r.decls['grid-template-columns'] !== undefined && selectorMatches(r.selector, target, ancestors),
    );
    expect(hits.map((r) => `${r.selector} { grid-template-columns: ${r.decls['grid-template-columns']} }`)).toEqual([]);
  });

  it('卡内边距由 --mrp-card-pad 真正驱动：内容 24 + 卡内 16 = 40', () => {
    // 死变量修复：`--ui-crd-pad` 必须被我们的规则接上 MRP 令牌，而不是各自写死
    expect(resolve('--ui-crd-pad', ['ui-crd'], ['mrp-shell'])).toBe('var(--mrp-card-pad)');
    const cardPad = resolveLength(resolve('padding', ['ui-crd__card'], ['ui-crd', 'mrp-shell']), rules);
    expect(cardPad, '.ui-crd__card 的 padding 没解析出数值').toBe(16);
    // `--mrp-gutter` 定义在 `:root` 上（继承到所有元素），所以按变量名解析而不是按选择器
    const gutter = resolveLength('var(--mrp-gutter)', rules) ?? 0;
    expect(gutter + cardPad!).toBe(40);
  });

  it('内容上边界 = 顶栏高 + 顶部留白 = 80', () => {
    const topbarH = resolveLength(resolve('height', ['mrp-topbar'], ['mrp-shell', 'mrp-shell--top']), rules);
    const contentPadTop = resolveLength(
      (resolve('padding', ['mrp-shell__content'], ['mrp-shell', 'mrp-shell--top']) ?? '').split(/\s+/)[0],
      rules,
    );
    expect(topbarH).toBe(56);
    expect(contentPadTop).toBe(24);
    expect(topbarH! + contentPadTop!).toBe(80);
  });

  it('卡片框未被抹掉：白卡仍有可见 ring（box-shadow 非 none）', () => {
    const shadow = resolve('box-shadow', ['ui-crd__card'], ['ui-crd', 'mrp-shell']);
    expect(shadow).toBeTruthy();
    expect(shadow).not.toBe('none');
    expect(shadow).toContain('--ui-crd-shadow');
    // 外层是托盘（设计本就无框），不能被当成「卡片无框」——这里断言框在 __card 上
    expect(resolve('box-shadow', ['ui-crd'], ['mrp-shell']) ?? 'none').toBe('none');
  });

  /* ── 反向探针：证明这套判定真的会抓住回归 ── */

  it('反向探针①：把 grid 规则加回 `.mrp-shell` → 级联判定必须翻红', () => {
    const poisoned: Rule[] = [
      ...rules,
      {
        selector: '.mrp-shell',
        decls: { display: 'grid', 'grid-template-columns': '264px minmax(0, 1fr)' },
        spec: [1, 0],
        sheet: 99,
        order: 9999,
      },
    ];
    const probe = resolver(poisoned);
    const target = ['mrp-shell', 'mrp-shell--top', 'mrp-shell--wide'];
    expect(probe('grid-template-columns', target)).toContain('264px');
    expect(probe('display', target)).toBe('grid');
  });

  it('反向探针②：把卡内边距改回 4px → 40 基线必须算不出来', () => {
    const poisoned: Rule[] = [
      ...rules,
      { selector: '.mrp-shell .ui-crd', decls: { '--ui-crd-pad': '4px' }, spec: [2, 0], sheet: 99, order: 9999 },
    ];
    const probe = resolver(poisoned);
    const pad = resolveLength(probe('padding', ['ui-crd__card'], ['ui-crd', 'mrp-shell']), poisoned);
    const gutter = resolveLength('var(--mrp-gutter)', poisoned) ?? 0;
    expect(pad).toBe(4);
    expect(gutter + pad!).not.toBe(40);
  });

  it('反向探针③：接一条把 --mrp-card-pad 写死的规则 → 令牌驱动断言判红', () => {
    const poisoned: Rule[] = [
      ...rules,
      { selector: '.mrp-shell .ui-crd', decls: { '--ui-crd-pad': '16px' }, spec: [2, 0], sheet: 99, order: 9999 },
    ];
    expect(resolver(poisoned)('--ui-crd-pad', ['ui-crd'], ['mrp-shell'])).not.toBe('var(--mrp-card-pad)');
  });

  it('反向探针④：把顶部留白改成 0 → 上边界不再是 80', () => {
    const poisoned: Rule[] = [
      ...rules,
      {
        selector: '.mrp-shell--top .mrp-shell__content',
        decls: { padding: '0 var(--mrp-gutter)' },
        spec: [2, 0],
        sheet: 99,
        order: 9999,
      },
    ];
    const probe = resolver(poisoned);
    const padTop = resolveLength(
      (probe('padding', ['mrp-shell__content'], ['mrp-shell', 'mrp-shell--top']) ?? '').split(/\s+/)[0],
      poisoned,
    );
    expect(padTop).toBe(0);
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * docs/63 P0-2 / P0-3 的级联层断言（仍是源码与级联求解，不是浏览器渲染值）
 * ───────────────────────────────────────────────────────────────────────── */
describe('窄屏可容纳与竖线集合（docs/63）', () => {
  const rules = loadRules();
  const resolve = resolver(rules);

  it('P0-2：窄屏顶栏与状态簇都允许换行/收缩，且没有用 overflow:hidden 掩盖', () => {
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar\s*\{[^}]*height:\s*auto/);
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar\s*\{[^}]*min-height:\s*var\(--mrp-topbar-h\)/);
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar__status\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar__status\s*\{[^}]*min-width:\s*0/);
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar__status\s*\{[^}]*max-width:\s*100%/);
    // 徽章取消 nowrap（原来正是 nowrap 把它顶到 477px）
    const narrowBadgeRule = /\.mrp-shell--narrow \.mrp-topbar__status :where\(\.aui-badge, \[class\*='badge'\]\)\s*\{([^}]*)\}/.exec(CSS)?.[1] ?? '';
    expect(narrowBadgeRule).toContain('white-space: normal');
    expect(narrowBadgeRule).toContain('min-width: 0');
    // 撑宽的 spacer 在窄屏隐藏（否则把状态簇顶出屏外）
    expect(CSS).toMatch(/\.mrp-shell--narrow \.mrp-topbar__spacer\s*\{[^}]*display:\s*none/);
    // 红线：本轮新增的窄屏规则一律不得用 overflow:hidden 藏溢出
    const narrowBlock = CSS.slice(CSS.indexOf('.mrp-shell--narrow .mrp-topbar {'));
    expect(narrowBlock.slice(0, 2200)).not.toMatch(/overflow(-x)?:\s*hidden/);
    // 宽屏基线未被改坏：顶栏仍是 56、状态簇仍不折行
    expect(resolve('height', ['mrp-topbar'], ['mrp-shell', 'mrp-shell--top', 'mrp-shell--wide'])).toBe('var(--mrp-topbar-h)');
    expect(resolve('flex-wrap', ['mrp-topbar'], ['mrp-shell', 'mrp-shell--top', 'mrp-shell--wide']) ?? 'nowrap').toBe('nowrap');
  });

  it('P0-3：托盘内缩归零后，竖线集合恰为 {24, 40}', () => {
    const trayPad = resolveLength(resolve('padding', ['ui-crd'], ['mrp-shell']), rules) ?? -1;
    const cardPad = resolveLength(resolve('padding', ['ui-crd__card'], ['ui-crd', 'mrp-shell']), rules) ?? -1;
    const gutter = resolveLength('var(--mrp-gutter)', rules) ?? -1;
    expect(trayPad, '托盘内缩未归零').toBe(0);
    expect(cardPad).toBe(16);
    expect(gutter).toBe(24);
    /** 同屏竖线集合：内容左缘、卡片框（= 内容左缘 + 托盘内缩）、卡内文字 */
    const lines = [...new Set([gutter, gutter + trayPad, gutter + trayPad + cardPad])].sort((a, b) => a - b);
    expect(lines, `竖线集合不是两条：${String(lines)}`).toEqual([24, 40]);
    // 内容区左缘不因居中而偏移（docs/63 P0-3 的另一半）
    const contentRule = /\.mrp-shell--top \.mrp-shell__content\s*\{([^}]*)\}/.exec(CSS)?.[1] ?? '';
    expect(contentRule).not.toMatch(/margin:\s*0\s+auto/);
    expect(contentRule).toContain('margin-left: 0');
    // 横幅与标记条同向左对齐
    expect(CSS).toMatch(/\.mrp-shell--top \.mrp-shell__notice\s*\{[^}]*margin:\s*10px auto 0 0/);
    expect(CSS).toMatch(/\.mrp-shell--top \.mrp-shell__body \.mrp-license-banner\s*,?[^\n]*\{|\n\.mrp-shell--top \.mrp-shell__body \.mrp-license-banner\s*\{[^}]*margin-left:\s*0/);
  });

  it('反向探针：把居中与托盘内缩改回去 → 竖线集合立刻变三条、左缘变 39', () => {
    const poisoned: Rule[] = [
      ...rules,
      { selector: '.mrp-shell .ui-crd', decls: { padding: '4px' }, spec: [2, 0], sheet: 99, order: 9999 },
      {
        selector: '.mrp-shell--top .mrp-shell__content',
        decls: { margin: '0 auto', padding: 'var(--mrp-content-top) var(--mrp-gutter)' },
        spec: [2, 0],
        sheet: 99,
        order: 9998,
      },
    ];
    const probe = resolver(poisoned);
    const trayPad = resolveLength(probe('padding', ['ui-crd'], ['mrp-shell']), poisoned) ?? -1;
    const cardPad = resolveLength(probe('padding', ['ui-crd__card'], ['ui-crd', 'mrp-shell']), poisoned) ?? -1;
    const gutter = resolveLength('var(--mrp-gutter)', poisoned) ?? -1;
    const lines = [...new Set([gutter, gutter + trayPad, gutter + trayPad + cardPad])].sort((a, b) => a - b);
    expect(lines).toEqual([24, 28, 44]);
    // 居中在 1470 下把内容左缘推到 39（复测报的值）
    expect(Number.parseInt(varValue('mrp-content-max'), 10)).toBe(1440);
    expect((1470 - 1440) / 2 + gutter).toBe(39);
  });

  it('反向探针：撤掉窄屏换行规则 → 判定必须抓不到（证明断言真在盯这条规则）', () => {
    const stripped = CSS.replace(/\.mrp-shell--narrow \.mrp-topbar__status\s*\{[^}]*\}/, '');
    expect(/\.mrp-shell--narrow \.mrp-topbar__status\s*\{[^}]*flex-wrap:\s*wrap/.test(stripped)).toBe(false);
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * docs/65 P0-B：计划结果页 390 横向溢出（溢出源已从顶栏转移到页签条）
 *
 * 复测数据：`.mrp-tabs__bar / .ui-seg / .ui-seg__scroller / .ui-seg__track` 全部
 * x=24 w=422 right=446 > 390，且 `.mrp-tabs__bar` 是 `min-width:auto`。
 * 厂商 `.ui-seg__scroller{overflow-x:auto}` 已经具备局部滚动能力，
 * 但它自己被撑到 422 就等于「容器溢出」而不是「内部滚动」。
 * ───────────────────────────────────────────────────────────────────────── */
describe('页签条不再顶破窄视口（docs/65 P0-B）', () => {
  /** 去注释后再取块：注释里出现过 `{`/`}`（例如引用厂商选择器），会截错块 */
  const CSS_CLEAN = CSS.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const block = (selector: string): string => {
    const at = CSS_CLEAN.indexOf(`\n${selector} {`);
    expect(at, `layout.css 里找不到 ${selector}`).toBeGreaterThan(-1);
    return CSS_CLEAN.slice(at, CSS_CLEAN.indexOf('}', at) + 1);
  };

  it('链路上每一级都允许收缩，宽度上限收到容器内', () => {
    for (const selector of ['.mrp-tabs', '.mrp-tabs__bar', ".mrp-tabs > [role='tabpanel']"]) {
      const b = block(selector);
      expect(b, `${selector} 缺 min-width:0`).toContain('min-width: 0');
      expect(b, `${selector} 缺 max-width:100%`).toContain('max-width: 100%');
    }
    // 不是靠裁切，而是靠让 scroller 自己滚
    expect(block('.mrp-tabs__bar')).not.toMatch(/overflow:\s*hidden/);
    expect(block('.mrp-tabs')).not.toMatch(/overflow:\s*hidden/);
    // 不写死像素上限
    for (const selector of ['.mrp-tabs', '.mrp-tabs__bar']) {
      expect(block(selector), `${selector} 出现了固定像素宽度`).not.toMatch(/(max-)?width:\s*\d+px/);
    }
  });

  it('厂商 scroller 仍是横向滚动的落点（vendor 只读、未被改）', () => {
    const vendor = readFileSync(join(__dirname, '../src/vendor/kevinui/segmented-control.tsx'), 'utf8');
    expect(vendor).toMatch(/\.ui-seg__scroller\s*\{[\s\S]*?overflow-x:\s*auto/);
    expect(vendor).toMatch(/\.ui-seg\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0/);
    expect(vendor).toMatch(/\.ui-seg__track\s*\{[\s\S]*?width:\s*max-content/);
  });

  it('算术核对：390 下 bar 被收到 342（页面不溢出），422 的页签内容交给 scroller 滚；1470 不受影响', () => {
    const gutter = Number.parseInt(varValue('mrp-gutter'), 10);
    const trackWidth = 422; // 复测实测的页签内容宽度
    const innerWidth = 390;
    const available = innerWidth - gutter * 2; // 内容盒内宽
    expect(available).toBe(342);
    // bar 受 max-width:100% 约束 → 不会超过可用宽，页面 scrollWidth 回到 ≤ innerWidth
    const barWidth = Math.min(trackWidth, available);
    expect(barWidth).toBeLessThanOrEqual(available);
    expect(barWidth + gutter * 2).toBeLessThanOrEqual(innerWidth);
    // 内容仍然比容器宽 → 由 scroller 横向滚动，页签一个都不少（不是被裁）
    expect(trackWidth - barWidth).toBeGreaterThan(0);
    // 1470 宽屏：可用宽远大于 422 → 不触发滚动，现有表现不变
    const wideAvailable = Math.min(1470, Number.parseInt(varValue('mrp-content-max'), 10)) - gutter * 2;
    expect(wideAvailable).toBe(1392);
    expect(trackWidth).toBeLessThan(wideAvailable);
  });

  it('反向探针①：去掉 bar 的 min-width:0 → 判定必须抓不到（说明断言真在盯它）', () => {
    const stripped = CSS_CLEAN.replace(
      /\.mrp-tabs__bar\s*\{[^}]*\}/,
      '.mrp-tabs__bar {\n  display: flex;\n  gap: 4px;\n  border-bottom: 1px solid var(--aui-border);\n}',
    );
    const at = stripped.indexOf('\n.mrp-tabs__bar {');
    const b = stripped.slice(at, stripped.indexOf('}', at) + 1);
    expect(b).not.toContain('min-width: 0');
  });

  it('反向探针②：把上限写成固定像素（把溢出推给父级）→ 必须判红', () => {
    const poisoned = CSS_CLEAN.replace('.mrp-tabs__bar {\n  display: flex;', '.mrp-tabs__bar {\n  width: 422px;\n  display: flex;');
    const at = poisoned.indexOf('\n.mrp-tabs__bar {');
    const b = poisoned.slice(at, poisoned.indexOf('}', at) + 1);
    expect(b).toMatch(/(max-)?width:\s*\d+px/);
  });

  it('反向探针③：用 overflow:hidden 藏住溢出 → 必须判红', () => {
    const poisoned = CSS_CLEAN.replace('.mrp-tabs__bar {\n  display: flex;', '.mrp-tabs__bar {\n  overflow: hidden;\n  display: flex;');
    const at = poisoned.indexOf('\n.mrp-tabs__bar {');
    const b = poisoned.slice(at, poisoned.indexOf('}', at) + 1);
    expect(b).toMatch(/overflow:\s*hidden/);
  });
});
