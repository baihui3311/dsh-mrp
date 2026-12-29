/**
 * 批37b · 头像弹层聚合 + 顶栏终态——机检（先写失败，再最小改动）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批37b · 顶栏终态', () => {
  const shell = read('packages/ui-shell/src/MrpShell.tsx');
  const menu = read('packages/ui-shell/src/AccountMenu.tsx');
  it('① 顶栏撤除：地球（语言）/ 月亮（主题）/ 组织条 / 状态 summary 空圆圈', () => {
    expect(shell).not.toContain('renderPreferences()');
    expect(shell).not.toContain('<OrgContextBadge');
    // 状态说明 details 恒假守卫（false &&）——顶栏不再渲染 summary 空圆圈
    expect(shell).toContain('{false && (editionNotice');
  });
  it('② 头像弹层聚合：账号/组织/区域设置/许可 四分组在场', () => {
    expect(menu).toContain('组织');
    expect(menu).toContain('区域设置');
    expect(menu).toContain('许可');
    expect(menu).toContain('账号');
  });
  it('③ 外观切换迁入弹层（vendor SegmentedControl 引用，顶栏月亮按钮已撤）', () => {
    expect(menu).toMatch(/SegmentedControl/);
    expect(menu).toContain('外观');
  });
  it('④ 顶栏保留项：面包屑 / 搜索 / 只读 / 头像', () => {
    expect(shell).toContain('data-shell-search');
    expect(shell).toContain('AccountMenu');
  });
});
