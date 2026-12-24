/**
 * item 9 联调 · 第 2 项：MRP-13 库存快照页「快照号 / 快照日期」列消费服务端纯增量字段。
 *
 * 无 jsdom：`MRP13InventoryView` 静态渲染 + 列 / 行断言 + 源码机检。
 * 服务端字段来自 `GET /api/v1/supply/inventory`（顶层 + 每条现存批次行 `snapshotNo`/`snapshotDate`，
 * 本组织最新快照头；无快照时为 null → 页面诚实「—」）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ResourceState } from '@mrp/ui';
import { MRP13InventoryView } from '@mrp/screens/mrp/MRP13Inventory';
import type { MaterialRow } from '@mrp/screens/mrp/masterDataModel';

const SCREENS_DIR = resolve(import.meta.dirname, '../src/mrp');
const readSource = (name: string): string => readFileSync(join(SCREENS_DIR, name), 'utf8');

function ready<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: () => undefined };
}

const MATERIALS: MaterialRow[] = [
  {
    materialId: 'FG-1',
    code: 'FG-1',
    name: '大灯总成',
    materialType: 'finished',
    acquisition: 'self-made',
    baseUnit: '台',
    purchaseLeadTimeDays: null,
    manufacturingLeadTimeDays: 10,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    status: 'enabled',
  },
];

/** doc 57 · O8b1 之后本屏多了一张快照卡：清单为空时也要正常渲染（诚实空态，不报错） */
const EMPTY_SNAPSHOTS = { snapshots: [], notes: [] };

function renderView(
  onHandBatches: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): string {
  return renderToStaticMarkup(
    createElement(MRP13InventoryView as never, {
      state: ready({
        onHandBatches: { items: onHandBatches, total: onHandBatches.length },
        inTransit: { items: [], total: 0 },
      }),
      canWrite: false,
      materials: MATERIALS,
      timeZone: 'Asia/Shanghai',
      notice: null,
      onOpenCreate: () => undefined,
      snapshots: ready(EMPTY_SNAPSHOTS),
      onOpenCapture: () => undefined,
      onOpenImport: () => undefined,
      ...overrides,
    } as never),
  );
}

describe('item 9 · MRP-13 快照号 / 快照日期展示消费服务端字段（UX S0 文案迁移）', () => {
  it('后端返回最新快照头 / 日期时，行内显示业务化快照标识与真实日期（不裸出内部快照号）', () => {
    const html = renderView([
      {
        batchId: 'SB-6',
        materialId: 'FG-1',
        batchNo: 'OH-FG-1',
        supplyType: 'on-hand',
        qty: 1800,
        expectedDate: null,
        sourceDocNo: null,
        snapshotNo: '4c9f6d3ebf214c7daef801b2c3d4e5f',
        snapshotDate: '2026-12-04',
      },
    ]);
    expect(html).toContain('快照号');
    expect(html).toContain('快照日期');
    expect(html).toContain('最近快照');
    expect(html).not.toContain('4c9f6d3ebf214c7daef801b2c3d4e5f');
    expect(html).toContain('2026-12-04');
    expect(html).toContain('FG-1 · 大灯总成');
  });

  it('无快照头（服务端 snapshotNo/snapshotDate = null）→ 诚实显示「—」，不伪造快照号/日期', () => {
    const html = renderView([
      {
        batchId: 'SB-NOSNAP',
        materialId: 'FG-1',
        batchNo: 'OH-NOSNAP',
        supplyType: 'on-hand',
        qty: 12,
        expectedDate: null,
        sourceDocNo: null,
        snapshotNo: null,
        snapshotDate: null,
      },
    ]);
    expect(html).toContain('—');
    expect(html).toContain('OH-NOSNAP');
    expect(html).not.toContain('4c9f6d3ebf214c7daef801b2c3d4e5f');
  });

  it('源码机检：MRP13 读取行内 snapshotNo/snapshotDate 并格式化；列定义保留', () => {
    const src = readSource('MRP13Inventory.tsx');
    expect(src).toContain("label: '快照号'");
    expect(src).toContain("label: '快照日期'");
    expect(src).toContain("b.snapshotNo ? '最近快照' : '—'");
    expect(src).toContain('b.snapshotDate');
    expect(src).toContain('formatOrgBusinessDate(b.snapshotDate, timeZone)');
  });
});
