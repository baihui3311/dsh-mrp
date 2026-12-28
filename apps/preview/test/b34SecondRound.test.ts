/**
 * 批34 · 第二轮——MRP11 源码级断言四条 + 弹窗插画结构（先写失败，再最小改动）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批34 · 任务 4：MRP11 源码级断言四条', () => {
  const src = read('screens/src/mrp/MRP11SalesOrders.tsx');
  it('① 单表题：卡题唯一（DataTable 不再重复一层「订单行」题）', () => {
    expect((src.match(/title="订单行"/g) ?? []).length).toBeLessThanOrEqual(1);
  });
  it('② 数量右对齐：qty 列为 number 类型列（kevinui 数字列承载右对齐与分组数字）', () => {
    expect(src).toContain("{ key: 'qty', label: '订单数量', type: 'number' }");
  });
  it('③ 组织全名可聚焦查看：结构支持（可选 orgName + tabIndex 0 徽标）', () => {
    expect(src).toContain('orgName');
    expect(src).toContain('tabIndex={0}');
  });
  it('④ 筛选导出同范围：导出取当前过滤结果', () => {
    expect(src).toContain('当前过滤结果');
    expect(src).toContain('onExportCsv()');
  });
});

describe('批34 · 任务 5：弹窗插画结构支持替换图片', () => {
  it('每页一图：img 结构在场（src 可替换，先以几何 SVG data-URI 占位）', () => {
    const wizard = read('apps/preview/src/OnboardingWizardDialog.tsx');
    expect(wizard).toContain('illustration');
    expect(wizard).toMatch(/<img[\s\S]*src=/);
    expect(wizard).toContain('data:image/svg');
  });
});
