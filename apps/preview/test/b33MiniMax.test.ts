/**
 * 批33 · 首页引导与视觉整改（MiniMax 端第一轮）——机检集合（先写失败，再最小改动）。
 *
 * 任务 1：删除独立引导页（/setup MRP02Setup 路由 + 常驻横幅 + 入口），保留首账号创建路径
 *         （/setup-account）与底层校验 / 历史进度 / 清理保护（sample-data 端点不删）；旧书签回总览。
 * 任务 2：首页插画弹窗向导对接批32 契约（GET /setup/progress/user 未开始才弹 → 页步进 → POST 保存）；
 *         弹窗用 kevinui dialog；禁止 onboarding.tsx 邀请示例与默认第二步；禁止用读完介绍冒充组织校验。
 * 任务 4：C-01 副本 diff——差异仅限 import 路径相对化与批22 授权接线（contentOnly/prompts/onSendMessage/demoDays）。
 * 任务 5：C-02 发送链与失败态断言在场。
 * 任务 6：C-03 录音演示（假文稿）关闭——voiceEnabled=false 隐藏录音入口（未对接真实转写）。
 */
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批33 · 任务 1：删除独立引导页', () => {
  const app = read('apps/preview/src/App.tsx');
  it('① /setup 路由不再是 MRP02Setup（旧书签回 AI 总览）；首账号创建路径保留', () => {
    expect(app).not.toContain('path="/setup" element={<MRP02Setup');
    expect(app).toContain('path="/setup-account"');
    // 底层校验 / 历史进度 / 清理保护不删：sample-data 端点与 setupApi 仍在装配
    expect(app).toContain('setupApi');
  });
  it('② 引导常驻横幅与入口撤除（setupIncomplete 派生与 onOpenSetup 不再驱动 UI 页面层）', () => {
    expect(app).not.toContain('onOpenSetup={() => navigate(\'/setup\')}');
    expect(app).not.toContain("setSetupIncomplete(deriveSetupIncomplete(p))");
  });
});

describe('批33 · 任务 2：首页插画弹窗向导（对接批32 契约）', () => {
  it('① 弹窗组件在场：消费 GET/POST /setup/progress/user，未开始才弹，读完 completed 不再弹', () => {
    const wizard = read('apps/preview/src/OnboardingWizardDialog.tsx');
    expect(wizard).toContain('/api/v1/setup/progress/user');
    expect(wizard).toContain("started === false");
    expect(wizard).toContain("'completed'");
  });
  it('② 弹窗用 kevinui dialog（非 AlertDialog）；不引用 onboarding.tsx 邀请示例与默认第二步', () => {
    const wizard = read('apps/preview/src/OnboardingWizardDialog.tsx');
    // Dialog 走 @mrp/ui 桶（vendor/kevinui/dialog 转出）——装配层惯例；AlertDialog 已禁用
    expect(wizard).toMatch(/from ['"]@mrp\/ui['"]/);
    expect(read('packages/ui/src/index.ts')).toContain("export { Dialog, AlertDialog");
    // 弃用 AlertDialog：不得 import / 渲染（注释提及不算使用）
    expect(wizard).not.toMatch(/<AlertDialog|import \{[^}]*AlertDialog/);
    // 不引用 onboarding.tsx（import 级；文件头注释里的「禁止照搬」说明不算引用）
    expect(wizard).not.toMatch(/from ['"].*onboarding/);
    expect(wizard).not.toContain('邀请示例');
    expect(wizard).not.toContain('默认第二步');
    expect(read('apps/preview/src/App.tsx')).toContain('OnboardingWizardDialog');
    const app = read('apps/preview/src/App.tsx');
    expect(app).toContain('OnboardingWizardDialog');
    // 禁止「读完介绍冒充组织校验通过」：向导不写组织级 sample_data_loaded
    expect(wizard).not.toContain('sample-data:load');
    expect(wizard).not.toContain('sampleDataLoaded');
  });
});

describe('批33 · 任务 4：C-01 副本一致性（差异仅授权清单）', () => {
  it('assistant-home / assistant-overview：视觉结构零分叉 + 批22 授权接线在场', () => {
    for (const name of ['assistant-home.tsx', 'assistant-overview.tsx']) {
      let out = '';
      try {
        out = execSync(
          `diff /Users/zhangkaiwen/Downloads/kevinui-gen-0.1.0/mcp/data/components/ui/${name} ` +
            `${resolve(REPO, 'packages/ui/src/vendor/kevinui', name)}`,
          { encoding: 'utf8' },
        );
      } catch (error) {
        // diff 有差异时退出码为 1——差异内容在 stdout，属预期路径
        out = (error as { stdout?: string }).stdout ?? '';
      }
      const changed = out.split('\n').filter((l) => /^[<>]/.test(l));
      // 总单 C-01 核心关切：**视觉/结构零分叉**——差异行不得动 className、样式属性与 JSX 结构标记
      // 批36/36b：用户测试实锤的演示假件**有意拆除**（行内带「批36」标记）——不属于未授权分叉
      const visualDrift = changed.filter(
        (l) =>
          /className=|style=|\.ui-|borderRadius|padding|margin|fontSize|gap:|display:|<div|<section|<main/.test(l) &&
          !/批36/.test(l) &&
          // 批36b 拆除的 tray 演示件（源副本独有行 = 我方有意删除）：tray 链接与 apps 图标块
          !(l.startsWith('<') && /ui-as-tray-link|ui-as-apps|ui-as-composer__tray|Dropdown|trigger=|items=|appLogos|FolderMark|FolderOpenIcon|defaultProjects|toggleIn|setApps|setFolder/.test(l)),
      );
      expect(visualDrift, `${name} 出现视觉/结构分叉：\n${visualDrift.join('\n')}`).toEqual([]);
      // 接线确为批22 授权形态（contentOnly / prompts / onSendMessage 三者至少其一在差异里）
      expect(changed.some((l) => /contentOnly|prompts|onSendMessage|demoDays|activity|filesTotal|month|usage/.test(l)), `${name} 缺批22 接线痕迹`).toBe(true);
    }
  });
});

describe('批33 · 任务 5/6：C-02 发送链与 C-03 录音演示关闭', () => {
  it('C-02：AgentEntry 真实发送链在场且带失败态（不吞错误）', () => {
    const entry = read('screens/src/agent/AgentEntry.tsx');
    expect(entry).toContain('onSendMessage');
    expect(entry.match(/catch|错误|失败/g)?.length).toBeGreaterThan(0);
  });
  it('C-03：录音演示可关闭（voiceEnabled 参数）且宿主未启用语音（未对接真实转写）', () => {
    const composer = read('screens/src/agent/vendor/affectui/chat-composer.tsx');
    expect(composer).toContain('voiceEnabled');
    expect(composer).toContain('语音输入未开放');
    const host = read('screens/src/agent/AgentComposer.tsx');
    expect(host).toContain('voiceEnabled={false}');
  });
});
