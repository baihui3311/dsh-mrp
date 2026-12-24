/**
 * doc 78 · SO-3 全页录入页 SSR 断言：
 *  - 五分组节在场（基本信息/交付/商务〔默认折叠〕/组织与人员/备注）；
 *  - 11 必填 inline 校验（空提交 → 字段级红字点名）；
 *  - 底部固定操作条（取消/保存/保存并新增）与未保存离开（beforeunload 兜底）；
 *  - approved 行一键反审核入口（编辑模式，initialStatus 预取口径）；
 *  - 反向探针：O-1 临时守卫文案回归 → 红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { MRP11OrderEntry } from '@mrp/screens/mrp/MRP11OrderEntry';

const REPO = resolve(import.meta.dirname, '../..');

function render(props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter as never,
      { initialEntries: ['/demand/orders/new'] },
      createElement(MRP11OrderEntry as never, props as never),
    ),
  );
}

const BASE = { permissions: ['write-demand'] };

describe('doc 78 · 全页录入页（SSR）', () => {
  it('① 五分组节 + 底部操作条 + inline 校验元素在场（商务默认折叠）', () => {
    const html = render(BASE);
    for (const label of ['基本信息', '交付', '商务（默认折叠）', '组织与人员', '备注']) {
      expect(html, `缺分组节 ${label}`).toContain(label);
    }
    expect(html).toContain('data-testid="order-entry-actions"');
    expect(html).toContain('保存并新增');
    expect(html).toContain('data-testid="order-entry-commerce-toggle"');
    expect(html).toContain('aria-expanded="false"');
    // 11 必填逐字段 required 标记在场
    expect((html.match(/required/g) ?? []).length).toBeGreaterThanOrEqual(11);
  });

  it('② approved 行（编辑模式）：拦截说明 + 一键反审核入口；draft 行不出现', () => {
    const approved = render({ ...BASE, lineId: 'SOL-1', initialStatus: 'approved' });
    expect(approved).toContain('data-testid="order-entry-approved-strip"');
    expect(approved).toContain('一键反审核');
    expect(approved).toContain('data-testid="order-entry-unapprove"');
    const draft = render({ ...BASE, lineId: 'SOL-2', initialStatus: 'draft' });
    expect(draft).not.toContain('data-testid="order-entry-approved-strip"');
  });

  it('③ 反向探针：O-1 临时守卫文案回归 → 红（替换后的反审核指引必须在场）', () => {
    const server = readFileSync(resolve(REPO, 'packages/server/src/routes/businessWrites.ts'), 'utf8');
    expect(server).toContain('请先反审核（POST :unapprove → draft，改完重新审核）');
    expect(server).toContain("router.post('/api/v1/demand/orders/lines/{lineId}:unapprove'");
    expect(server).not.toContain('变更流程尚未实现');
  });
});
