/**
 * item 27 · E：`setupIncomplete` 常驻条 —— 由 `setupApi.getProgress()` 派生并接入 `MrpShell`。
 *
 * 主人已定「显示（接入初始化进度）」：未完成引导时展示壳的常驻提醒条，完成时隐藏；
 * 取不到进度时**不误报**（保持缺省 false；`/setup` 入口仍可达）。
 * 派生与 `sampleDataLoaded` 共用同一份 `getProgress()` 回包，不额外发请求。
 *
 * 「onboarding 提醒条接线批」（测试验收独立复核）补三组缺口守卫，逐条对应实盘风险：
 *  ① 混态隔离 —— 三条状态位共用一个 `<details>` 容器，防「示例数据把引导条顺带顶掉/带出」；
 *  ② 不得写死 —— 装配处只能传变量、初值 false、setter 恰好三处（1 派生 + 2 降级）；
 *  ③ 形状以实盘为准 —— `deriveSetupIncomplete` 吃的 `phase` / `completedAt` 必须真在
 *     服务端 `serializeProgress` 回包与 api-client `SetupProgress` 契约里（改名即判红）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MrpShell } from '@mrp/ui-shell';
import { deriveSetupIncomplete } from '../src/routeActions';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const noop = () => undefined;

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

function shellHtml(props: Record<string, unknown>): string {
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: [],
      session: null,
      verify: null,
      currentPath: '/runs',
      onNavigate: noop,
      children: createElement('div', null, '页面内容'),
      ...props,
    }),
  );
}

describe('deriveSetupIncomplete 纯派生', () => {
  it('未完成（phase-1 / phase-2 且无 completedAt）→ true；完成（completedAt 非空 / phase=completed）→ false', () => {
    expect(deriveSetupIncomplete({ phase: 'phase-1', completedAt: null })).toBe(true);
    expect(deriveSetupIncomplete({ phase: 'phase-2', completedAt: null })).toBe(true);
    expect(deriveSetupIncomplete({ phase: 'phase-2', completedAt: '2026-12-17T00:00:00.000Z' })).toBe(false);
    expect(deriveSetupIncomplete({ phase: 'phase-1', completedAt: '2026-12-17T00:00:00.000Z' })).toBe(false);
    expect(deriveSetupIncomplete({ phase: 'completed', completedAt: null })).toBe(false);
  });

  it('未知 / 取不到 → false（不伪造完成，也不误报未完成）', () => {
    expect(deriveSetupIncomplete(null)).toBe(false);
    expect(deriveSetupIncomplete(undefined)).toBe(false);
    expect(deriveSetupIncomplete({})).toBe(false);
    expect(deriveSetupIncomplete({ phase: null, completedAt: null })).toBe(false);
    expect(deriveSetupIncomplete({ phase: 'something-else', completedAt: null })).toBe(false);
  });
});

describe('MrpShell 常驻条既有分支（show / hide / 关闭回调）', () => {
  it('setupIncomplete=true 且传了 onOpenSetup → 渲染「初始化引导尚未完成」+ 可点的「继续引导」', () => {
    const html = shellHtml({ setupIncomplete: true, onOpenSetup: noop });
    expect(html).toContain('初始化引导尚未完成');
    expect(html).toContain('继续引导');
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>\s*<span[^>]*>继续引导/);
  });

  it('setupIncomplete=false（缺省）→ 不渲染常驻引导条', () => {
    const html = shellHtml({});
    expect(html).not.toContain('初始化引导尚未完成');
    expect(html).not.toContain('继续引导');
  });
});

describe('App.tsx 装配：同一份 getProgress 派生 + 传 prop；KPT 保持缺省', () => {
  const code = stripComments(APP_SRC);

  it('派生在 setupApi.getProgress 回调内（不重复请求），否则设 false；只传一次 setupIncomplete', () => {
    // getProgress 只有一处调用（与 sampleDataLoaded 共用回包，避免双请求）
    expect(code.match(/getProgress\(orgId\)/g)).toHaveLength(1);
    expect(code).toContain('setSetupIncomplete(deriveSetupIncomplete(p))');
    expect(code).toContain('setSampleDataLoaded(p.sampleDataLoaded === true)');
    // 取不到 / 组织未知时不误报
    expect(code).toContain('setSetupIncomplete(false)');
    expect(code.match(/setupIncomplete=\{setupIncomplete\}/g)).toHaveLength(1);
    // 引导入口已就绪（跳 /setup）
    expect(code).toContain("onOpenSetup={() => navigate('/setup')}");
    // 确认弹窗的 AlertDialog 不抢 setupIncomplete 的派生
    expect(code).toContain('<MrpShell');
  });

  // doc 86 · 开源子集：KPT 不在 staging，其对照断言剔除（个人版装配断言保留）
  it('反向探针：抹掉 setupIncomplete 传参 → 装配断言判红', () => {
    const corrupted = code.replace('setupIncomplete={setupIncomplete}', '');
    expect(corrupted).not.toBe(code);
    expect(corrupted.match(/setupIncomplete=\{setupIncomplete\}/g)).toBeNull();
  });
});

/* ───────── 以下三组是「onboarding 提醒条接线批」补的缺口守卫 ───────── */

const SHELL_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
const ROUTES_SRC = readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8');
const CLIENT_SRC = readFileSync(join(REPO, 'packages/api-client/src/mrp.ts'), 'utf8');

describe('混态隔离：三条状态位共用一个 `<details>` 容器，各管各的', () => {
  it('只 sampleDataLoaded=true（引导已完成）→ 容器仍在，但引导条不得跟着上屏', () => {
    const html = shellHtml({ sampleDataLoaded: true, onOpenSetup: noop, onPurgeSample: noop });
    expect(html).toContain('data-shell-status-details');   // 容器为「含示例数据」而存在
    expect(html).toContain('当前库中仍含示例数据');
    expect(html).not.toContain('初始化引导尚未完成');       // 引导条不能顺带渲染
    expect(html).not.toContain('继续引导');
  });

  it('只 setupIncomplete=true → 引导条上屏，示例数据那条不跟着出现', () => {
    const html = shellHtml({ setupIncomplete: true, onOpenSetup: noop });
    expect(html).toContain('data-shell-status-details');
    expect(html).toContain('初始化引导尚未完成');
    expect(html).toContain('继续引导');
    expect(html).not.toContain('当前库中仍含示例数据');
  });

  it('两态同真 → 两条并列互不顶掉；缺 onOpenSetup 时按钮置灰而非消失', () => {
    const both = shellHtml({
      setupIncomplete: true, sampleDataLoaded: true, onOpenSetup: noop, onPurgeSample: noop,
    });
    expect(both).toContain('初始化引导尚未完成');
    expect(both).toContain('当前库中仍含示例数据');
    const noCb = shellHtml({ setupIncomplete: true });
    expect(noCb).toContain('初始化引导尚未完成');
    expect(noCb).toMatch(/<button[^>]*disabled[^>]*>\s*<span[^>]*>继续引导/);
  });
});

describe('装配处不得写死/伪造（真值只能来自派生，降级只允许回到 false）', () => {
  const code = stripComments(APP_SRC);

  it('传的是变量不是字面量；state 初值 false（未登录/取不到 = 壳的缺省档）', () => {
    expect(code).toContain('setupIncomplete={setupIncomplete}');
    expect(code).not.toMatch(/setupIncomplete=\{(?:true|false)\}/);
    expect(code).toMatch(/const \[setupIncomplete, setSetupIncomplete\] = useState\(false\)/);
  });

  it('setSetupIncomplete 只有三处调用：派生 1 + 降级 false 2（组织未知 / 请求失败），多出任何常量档都判红', () => {
    const calls = code.match(/setSetupIncomplete\(/g) ?? [];
    expect(calls).toHaveLength(3);
    expect((code.match(/setSetupIncomplete\(false\)/g) ?? []).length).toBe(2);
    expect((code.match(/setSetupIncomplete\(deriveSetupIncomplete\(p\)\)/g) ?? []).length).toBe(1);
  });
});

describe('形状以实盘为准：derive 消费的 `phase` / `completedAt` 必须在服务端回包与客户端契约里', () => {
  it('服务端 serializeProgress 返回键含这两键（改名/删键即判红，不让前端拿不存在的字段判完成）', () => {
    const body = ROUTES_SRC.match(/function serializeProgress[\s\S]*?return \{([\s\S]*?)\n  \};/);
    expect(body).not.toBeNull();
    const keys = [...(body![1].matchAll(/^\s*(\w+):/gm) ?? [])].map((x) => x[1]);
    expect(keys).toContain('phase');
    expect(keys).toContain('completedAt');
    // 线上 `phase` 只有两值（领域的 `completed` 被折进 `phase-2`）→ 完成判据只能落在 completedAt 上
    expect(ROUTES_SRC).toContain("progress.phase === 'phase-1' ? 'phase-1' : 'phase-2'");
    expect(ROUTES_SRC).toContain('completedAt: progress.completedAt');
  });

  it('api-client 声明的 SetupProgress 同样带这两键，且 completedAt 允许 null', () => {
    const block = CLIENT_SRC.match(/export interface SetupProgress \{([\s\S]*?)\n\}/);
    expect(block).not.toBeNull();
    expect(block![1]).toMatch(/^\s*phase: SetupPhase;$/m);
    expect(block![1]).toMatch(/^\s*completedAt: string \| null;$/m);
  });

  it('壳契约：prop 是可选 boolean 且解构缺省 false → 降级即回到「不显示」', () => {
    expect(SHELL_SRC).toContain('readonly setupIncomplete?: boolean;');
    expect(SHELL_SRC).toMatch(/\n  setupIncomplete = false,/);
  });
});
