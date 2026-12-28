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
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
/** 批33：stripComments 后的 App 装配源（沿用原文件「剥注释再断言」口径——注释里的词不算接线） */
const CODE = stripComments(APP_SRC);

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


describe('批33 · 任务 1：引导常驻横幅退役 + 个人进度弹窗接管（旧 setupIncomplete 装配机检改写）', () => {
  it('① App 装配不再派生/传递 setupIncomplete（常驻横幅退役）', () => {
    expect(CODE).not.toContain('setupIncomplete');
    expect(CODE).not.toContain('deriveSetupIncomplete');
  });

  it('② /setup 装配退役：回 AI 总览；首账号创建路径保留', () => {
    expect(CODE).not.toContain('element={<MRP02Setup');
    expect(CODE).toContain('Navigate to="/" replace');
    expect(CODE).toContain('path="/setup-account"');
  });

  it('③ 组织就绪取数保留（sampleDataLoaded 仍由组织级 getProgress 驱动）——底层校验不删', () => {
    expect(CODE).toContain('getProgress(orgId)');
    expect(CODE).toContain('setSampleDataLoaded(');
    // 底层清理保护：purge-preview / sample-data:load 端点与调用仍装配
    expect(CODE).toContain('sampleDataLoaded={sampleDataLoaded}');
  });

  it('④ 个人引导接管：总览挂载弹窗向导（消费批32 个人进度契约）', () => {
    expect(CODE).toContain('OnboardingWizardDialog');
    const wizard = readFileSync(join(REPO, 'apps/preview/src/OnboardingWizardDialog.tsx'), 'utf8');
    expect(wizard).toContain('/api/v1/setup/progress/user');
  });
});
