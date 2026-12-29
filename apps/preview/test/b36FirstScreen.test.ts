/**
 * 批36 · 首屏假件清理与标题修复——机检（先写失败，再最小改动）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批36 · 首屏假件清理', () => {
  it('① 演示假件关闭参数在场且宿主已启用（模型选择器/权限徽标/链接器/英文 placeholder 全清）', () => {
    const home = read('packages/ui/src/vendor/kevinui/assistant-home.tsx');
    const composer = read('packages/ui/src/vendor/kevinui/chat-composer-clean.tsx');
    const entry = read('screens/src/agent/AgentEntry.tsx');
    // 关闭参数（缺省 = 原装演示行为不变）
    expect(home).toContain('hideComposerDemo');
    expect(home).toContain('placeholder?: string');
    expect(composer).toContain('hideApproval');
    // 宿主启用 + 中文 placeholder
    expect(entry).toContain('hideComposerDemo');
    expect(entry).toContain('hideApproval');
    expect(entry).toContain('问计划、缺料、交期');
  });
  it('② 标题修复：brand 大标题删除，问候单行不再拼接', () => {
    const entry = read('screens/src/agent/AgentEntry.tsx');
    expect(entry).not.toContain('BHMRP 计划助手');
    expect(entry).not.toContain('ui-ov-brand');
  });
  it('④ rail 顶部「工作区」分组标签清零（入口链接保留，导航不造第二套）', () => {
    for (const f of ['screens/src/agent/AgentSessionPanel.tsx', 'screens/src/agent/AgentShell.tsx']) {
      expect(read(f), `${f} 仍有「工作区」分组标签`).not.toContain('>工作区</div>');
    }
  });

  it('⑤ 批36b：composer 内部硬编码假件字串清零（vendor + screens 全仓）', () => {
    const files = [
      'packages/ui/src/vendor/kevinui/chat-composer-clean.tsx',
      'packages/ui/src/vendor/kevinui/assistant-home.tsx',
      'screens/src/agent/vendor/affectui/chat-composer.tsx',
      'screens/src/agent/AgentComposer.tsx',
    ];
    for (const f of files) {
      const src = read(f);
      expect(src, `${f} 仍含 Work in a folder`).not.toContain('Work in a folder');
      expect(src, `${f} 仍含 Connect apps`).not.toContain('Connect apps');
    }
  });

  it('③ 渲染路径上英文 placeholder 不再硬编码回潮（assistant-home 透传 props）', () => {
    const home = read('packages/ui/src/vendor/kevinui/assistant-home.tsx');
    expect(home).toContain('placeholder={placeholder');
  });
});
