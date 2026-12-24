/**
 * docs/88 · MRP 默认装配切回左侧栏的接线机检。
 *
 * 决策：`11-顶栏导航IA规范.md` 顶部「决策撤销」声明 —— 用户撤销胶囊顶栏，
 * MRP 线默认形态 = 左侧栏（264 常驻 + PRD 分组）。
 *
 * 防的是：装配层漏传 `layout`（可选 prop → 静默回顶栏，撤销决策静默失效）——
 * 与 docs/80「props 可选 → 静默哑按钮」同一缺陷类，故按 topbarWiring 的机检口径钉住。
 *
 * **2026-12-16 换壳订正（S02 统一壳迁移第 1 批）**：装配点的壳从 `MRP05AppShell` 换成
 * `@mrp/ui-shell` 的 `MrpShell`，新壳**不提供 `layout` prop**（只有侧栏一档）。
 * 于是「漏传 layout」这个缺陷类在新壳上**结构上不存在**了 —— 机检随之从
 * 「区间接线里有 `layout="side"` 字符串」升级为「新壳源码里没有 layout 字段 + 装配区用的是新壳」，
 * 防的东西不变（撤销决策不得静默失效），抓手换成更硬的那个（类型/结构 > 字符串）。
 *
 * **2026-12-16 旧壳收口（第 2 批）**：顶栏胶囊模式与两份旧壳（`MRP05AppShell` 转发层、
 * `AppShell` 实体）**已退出装配路径**，本入口只有 `MrpShell` 一档、无回退分支。
 * 于是断言分两层，各管一件事：
 *   · 「旧壳源码仍在场」（第 3 条）—— 管 docs/88「代码与样式不删」条款，**不再**宣称它是活回退路径；
 *   · 「旧壳零接线」（第 4 条，本批加硬）—— 管收口本身：装配层去注释后**一个旧壳 token 都不许有**
 *     （import / JSX / `lazy()` 都算）。抓手从「字符串不在 JSX 里」换成「整个装配层源码里不存在」，
 *     谁把旧壳接回来当回退，这里先红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_TSX = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const SHELL_PKG_TSX = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');

/** 去注释（与 topbarWiring.test.ts 同款加固版） */
function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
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

describe('docs/88 · MRP 装配用侧栏壳（撤销决策不得静默失效）', () => {
  it('正向：App.tsx 的壳装配区是 <MrpShell>（侧栏壳），且区间里不再有 layout 开关', () => {
    const code = stripComments(APP_TSX);
    const at = code.indexOf('<MrpShell');
    const end = code.indexOf('</MrpShell>');
    expect(at, 'App.tsx 里找不到 <MrpShell>（换壳后装配点丢了？）').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(at);
    const region = code.slice(at, end);
    expect(region).not.toContain('layout=');
    // 旧壳不再是本入口的装配点（它保留为回退路径，见下一条）
    expect(code).not.toContain('<MRP05AppShell');
  });

  it('结构保证：新壳没有 layout prop、没有顶栏胶囊 —— 「默认侧栏」由类型而非字符串保证', () => {
    const shell = stripComments(SHELL_PKG_TSX);
    expect(shell).toContain('interface MrpShellProps');
    const iface = shell.slice(
      shell.indexOf('interface MrpShellProps'),
      shell.indexOf('export function MrpShell'),
    );
    expect(iface).not.toContain('layout');
    expect(shell).not.toContain("layout = 'top'");
    expect(shell).not.toContain('mrp-pillbar');
    // 侧栏形态的抓手在场（Rail / 分组 / 收起图标条）
    expect(shell).toContain('shellGroups');
    expect(shell).toContain('railNav');
  });

  it('docs/88「代码与样式不删」条款：旧壳源码仍在场（但它已不是本入口的回退路径）', () => {
    const shell = stripComments(readFileSync(join(REPO, 'packages/ui/src/components/AppShell.tsx'), 'utf8'));
    expect(shell).toContain("layout = 'top'");
    expect(shell).toContain("if (layout === 'side' || !topBar)");
    // 顶栏专有代码未删（模式保留则断言保留）
    expect(shell).toContain('className="mrp-pillbar"');
    expect(shell).toContain('LegacySideShell');
    // 转发层也在场：收口批只断「源码保留」，不断「在用」——在用的是第 1 条的 `MrpShell`
    expect(readFileSync(join(REPO, 'screens/src/mrp/MRP05AppShell.tsx'), 'utf8')).toContain(
      'export function MRP05AppShell',
    );
  });

  it('旧壳零接线：装配层源码里不存在任何旧壳 token（import / JSX / lazy() 都算）', () => {
    const code = stripComments(APP_TSX);
    // 抓手是整个装配层源码，不只是 JSX 区间；`MrpShell` 不含子串 `AppShell`，故不会误伤新壳
    expect(code, 'App.tsx 里又出现了旧壳引用（收口被回退？）').not.toContain('AppShell');
    expect(code).not.toContain('MRP05');
    // 反向探针：把旧壳接回来当回退路径 → 同样两个 token 立刻在场（证明上一条不是空转）
    const rewired = `${code}\nconst Legacy = lazy(() => import('screens/src/mrp/MRP05AppShell'));\n<MRP05AppShell layout="top" />`;
    expect(rewired).toContain('AppShell');
    expect(rewired).toContain('MRP05');
  });

  /**
   * doc 68 · Agent 页 S02 对齐批：助手路由**不得再绕过统一壳**。
   *
   * 改造前助手页由 `screens/src/agent/AgentShell.tsx` 自成一档壳（装配写成「是助手路由就直接渲染页面、
   * 否则才挂 MrpShell」两档），于是没有图标 rail、没有顶栏搜索⌘K/组织/时区/主题/账号——
   * 这就是用户双截图对照后说「一点也不像」的根因。本条把「只有 MrpShell 一档」从业务屏
   * 扩到助手路由：`AgentShell` token 必须为 0、助手两条路由必须落在 `<MrpShell>…</MrpShell>` 区间内。
   */
  it('doc 68：助手路由在同一档壳内（AgentShell 零接线 + 无绕过分支 + 反向探针）', () => {
    const code = stripComments(APP_TSX);
    expect(code, '装配层又引用了退役的 AgentShell（助手页会重新长出第二档壳）').not.toContain('AgentShell');
    expect(code.match(/<MrpShell/g)?.length, '装配层出现多于一处 <MrpShell>').toBe(1);
    const at = code.indexOf('<MrpShell');
    const end = code.indexOf('</MrpShell>');
    const region = code.slice(at, end);
    // 助手页作为**路由内容**挂在壳里：`agentElement`（内含 AgentWorkspace）被两条路由复用
    const agentDef = /const agentElement = \(([\s\S]*?)\n  \);/.exec(code);
    expect(agentDef?.[1], '装配层找不到 agentElement 定义').toBeDefined();
    expect(agentDef?.[1]).toContain('<AgentWorkspace');
    expect((region.match(/element=\{agentElement\}/g) ?? []).length).toBe(2);
    expect(region).toContain('path="/"');
    expect(region).toContain('path="/agent/sessions/:sessionId"');
    // 绕过分支的语法形状本身不许存在（不是靠字符串巧合）
    expect(code).not.toMatch(/isAgentRoute\s*\?[\s\S]{0,120}<AgentWorkspace/);
    // 反向探针：把「助手路由跳过壳」写回去 → 上一条立刻判红（证明不是空转）
    const bypass = code.replace(
      'const agentElement = (',
      'const agentElement = isAgentRoute ? (<AgentWorkspace agentApi={agentApi} />) : (',
    );
    expect(bypass).not.toBe(code);
    expect(bypass).toMatch(/isAgentRoute\s*\?[\s\S]{0,120}<AgentWorkspace/);
  });

  it('反向探针：抹掉壳装配区（换壳被回退掉、壳没接上）→ 机检判红', () => {
    const code = stripComments(APP_TSX);
    const at = code.indexOf('<MrpShell');
    expect(at).toBeGreaterThan(-1);
    const lineStart = code.lastIndexOf('\n', at) + 1;
    const corrupted = code.slice(0, lineStart) + code.slice(code.indexOf('\n', at) + 1);
    expect(corrupted.length).toBeLessThan(code.length);
    // 抹掉开标签后，正向断言的抓手立刻找不到 → 判红（证明第 1 条不是空转）
    expect(corrupted.indexOf('<MrpShell')).toBe(-1);
  });
});
