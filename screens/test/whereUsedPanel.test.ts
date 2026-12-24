/**
 * doc 50 · P1-3（A-9）—— 向上反查面板的屏侧验收（SSR 静态渲染 + 源码机检 + 反向探针）。
 *
 * 钉三件：
 *  ① **生效引用与未生效引用分列**，未生效那份带原因显示（混列的后果是把历史版本也算成「在用」）；
 *  ② 追到顶 / 触到链深上限两种结论要说得不一样（后者不能让人以为已经看全）；
 *  ③ 环如实告警，链路文本用响应给的那份（屏侧不另拼）。
 * 面板只读：源码里不许出现任何写请求与 BOM 修改口。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BomWhereUsed, WhereUsedReferenceView } from '@mrp/api-client';
import {
  WhereUsedPanel,
  WhereUsedResultView,
  chainText,
  referenceText,
  whereUsedSummary,
} from '@mrp/screens/mrp/whereUsedPanel';

const BOM_SCREEN = readFileSync(resolve(import.meta.dirname, '../src/mrp/MRP07Bom.tsx'), 'utf8');

function ref(over: Partial<WhereUsedReferenceView> = {}): WhereUsedReferenceView {
  return {
    parentMaterialId: 'SA-HEAD-DRV',
    versionId: 'BV-HEAD-A',
    versionNo: 'A',
    lineId: 'BL-HEAD-RES',
    usage: 25,
    scrapRate: 0,
    offsetDays: 0,
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    effective: true,
    reason: null,
    ...over,
  };
}

const SAMPLE: BomWhereUsed = {
  materialId: 'RM-RES-0603',
  materialCode: 'RM-RES-0603',
  materialName: '贴片电阻 0603',
  asOfDate: '2026-12-04',
  references: [ref(), ref({ parentMaterialId: 'SA-TAIL-DRV', versionId: 'BV-TAIL-A', lineId: 'BL-TAIL-RES', usage: 20 })],
  parentCount: 2,
  chains: [
    { path: ['RM-RES-0603', 'SA-HEAD-DRV', 'FG-HEADLAMP-L'], depth: 2, cumulativeUsage: 25, references: [ref()], reachedTop: true },
    { path: ['RM-RES-0603', 'SA-TAIL-DRV'], depth: 1, cumulativeUsage: 20, references: [], reachedTop: true },
  ],
  inactiveReferences: [
    ref({
      lineId: 'BL-OLD',
      versionId: 'BV-HEAD-B',
      versionNo: 'B',
      effective: false,
      reason: '父件 SA-HEAD-DRV 在 2026-12-04 实际选用版本 A，本引用挂在版本 B 上，不参与运算。',
    }),
  ],
  cycles: [],
  cycleTexts: [],
  truncated: false,
  unused: false,
};

const MATERIALS = [
  { value: 'RM-RES-0603', label: '贴片电阻 0603' },
  { value: 'SA-HEAD-DRV', label: '大灯驱动板 PCBA' },
  { value: 'SA-TAIL-DRV', label: '尾灯驱动板' },
  { value: 'FG-HEADLAMP-L', label: 'LED 前大灯总成（左）' },
];

describe('doc 50 · 向上反查面板', () => {
  it('① 生效引用成表、链逐条列出，未生效那份带原因单列', () => {
    const html = renderToStaticMarkup(createElement(WhereUsedResultView, { data: SAMPLE, materials: MATERIALS }));
    expect(html).toContain('贴片电阻 0603：2 个直接父件、向上追出 2 条链（生效基准日 2026-12-04）');
    expect(html).toContain('大灯驱动板 PCBA');
    expect(html).toContain('尾灯驱动板');
    expect(html).toContain('25');
    expect(html).toContain('LED 前大灯总成（左）');
    expect(html).toContain('单件累计用量 25');
    expect(html).toContain('另有 1 条引用不参与运算');
    expect(html).toContain('实际选用版本 A');
    // 未生效那份不能混进「直接父件」表
    expect(html.indexOf('版本 B')).toBeGreaterThan(html.indexOf('另有 1 条引用不参与运算'));
  });

  it('② 链深截断要说「未追到顶」，不能让人以为看全了', () => {
    const truncated: BomWhereUsed = {
      ...SAMPLE,
      truncated: true,
      chains: [{ ...SAMPLE.chains[0]!, reachedTop: false }],
    };
    const html = renderToStaticMarkup(createElement(WhereUsedResultView, { data: truncated, materials: MATERIALS }));
    expect(html).toContain('链深达上限已截断，未追到顶');
    expect(html).toContain('未追到顶（达链深上限）');
    const normal = renderToStaticMarkup(createElement(WhereUsedResultView, { data: SAMPLE, materials: MATERIALS }));
    expect(normal).not.toContain('已截断');
  });

  it('③ 无人使用与有环各自如实说，环用响应的链路文本不自己拼', () => {
    const unusedHtml = renderToStaticMarkup(
      createElement(WhereUsedResultView, {
        data: { ...SAMPLE, references: [], parentCount: 0, chains: [], unused: true },
        materials: MATERIALS,
      }),
    );
    expect(unusedHtml).toContain('没有被任何生效 BOM 行引用');
    const cyclic: BomWhereUsed = {
      ...SAMPLE,
      cycles: [['SA-HEAD-DRV', 'RM-RES-0603', 'SA-HEAD-DRV']],
      cycleTexts: ['SA-HEAD-DRV → RM-RES-0603 → SA-HEAD-DRV'],
    };
    const cycleHtml = renderToStaticMarkup(createElement(WhereUsedResultView, { data: cyclic, materials: MATERIALS }));
    expect(cycleHtml).toContain('检测到循环引用');
    expect(cycleHtml).toContain('SA-HEAD-DRV → RM-RES-0603 → SA-HEAD-DRV');
    expect(cycleHtml).toContain('role="alert"');
  });

  it('纯函数文案：摘要 / 链 / 引用三种文本都可脱离渲染核对', () => {
    const label = (id: string) => MATERIALS.find((item) => item.value === id)?.label ?? id;
    expect(whereUsedSummary(SAMPLE, label)).toBe('贴片电阻 0603：2 个直接父件、向上追出 2 条链（生效基准日 2026-12-04）');
    expect(chainText(SAMPLE.chains[0]!, label)).toContain('贴片电阻 0603 ← 大灯驱动板 PCBA ← LED 前大灯总成（左）');
    expect(chainText(SAMPLE.chains[0]!, label)).toContain('级数 2');
    expect(referenceText(SAMPLE.inactiveReferences[0]!, label)).toContain('不参与运算');
    expect(whereUsedSummary({ ...SAMPLE, asOfDate: null }, label)).toContain('全部版本都算候选');
  });

  it('④ 屏机检：入口只读可用、不触发引擎、也不允许在屏上算用量', () => {
    expect(BOM_SCREEN).toContain('<WhereUsedPanel');
    expect(BOM_SCREEN).toContain('loadWhereUsed=');
    // 反查入口不受写权限控制（只读账号也要能问「这颗料被谁用」）
    expect(BOM_SCREEN).toMatch(/loadWhereUsed \? \(\s*<WhereUsedPanel/);
    const panelSrc = readFileSync(resolve(import.meta.dirname, '../src/mrp/whereUsedPanel.tsx'), 'utf8');
    expect(panelSrc).not.toMatch(/submitBom|stopBom|method: 'POST'|method: 'PUT'|DELETE/);
    // 累计用量来自响应，屏侧不做乘法
    expect(panelSrc).not.toMatch(/usage\s*\*/);
  });
});
