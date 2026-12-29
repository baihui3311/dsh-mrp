/**
 * 批37 · 顶栏降噪（用户测试第二波）——机检（先写失败，再最小改动）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批37 · 顶栏降噪', () => {
  const shell = read('packages/ui-shell/src/MrpShell.tsx');
  it('① 徽标删除：含示例数据 / 查看状态说明 / 许可徽标（未激活）/ 时区文字 顶栏清零', () => {
    expect(shell).not.toContain('>含示例数据<');
    expect(shell).not.toContain('查看状态说明');
    expect(shell).not.toContain('renderLicenseBadge()');
    expect(shell).not.toContain('时区 {timezoneLabel}');
  });
  it('② 组织长条精简：去掉「组织：」前缀（短名 + 点击详情/切换）', () => {
    const appShell = read('packages/ui/src/components/AppShell.tsx');
    expect(appShell).not.toContain('组织：{');
    expect(appShell).not.toContain('>组织：</span>');
  });
  it('③ 面包屑去重：大类名=屏名时折叠（AI 助手 / AI 助手 → 一个）', () => {
    expect(shell).toContain('active.group !== active.label');
  });
  it('④ 保留项仍在：搜索/语言/主题/头像 与 只读模式徽标', () => {
    expect(shell).toContain('data-shell-search');
    expect(shell).toContain('只读');
  });
});
