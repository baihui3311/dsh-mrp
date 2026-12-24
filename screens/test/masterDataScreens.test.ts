/**
 * item 26 · 主数据维护面 9 屏（MRP-06–MRP-14）屏级测试（Node 无 jsdom）。
 *
 * 手法沿用仓库既有分层（同 docs/72 / docs/98）：
 *  - `react-dom/server` 静态渲染（容器权限位 / 视图数据 / 表单弹窗 / 确认弹窗）；
 *  - 元素树直调 `onClick` / `onChange` / `onValueChange` / `onConfirm`（无 hook 视图与弹窗）；
 *  - 源码机检（标题 / 列 / 权限位 / `@mrp/ui Select` / 无原生 select / 无硬编码错误色 / 无「删除」文案）；
 *  - 合成反向探针（把约束改坏 → 机检判红）。
 *
 * 口径：Q1–Q5 + e123 修正（详见 docs/100）：
 *  - 9 屏按权限位渲染写入口 / 不渲染 + 页内说明；
 *  - Q2 void-impact 预取 → 弹窗 N/M → 单次 DELETE；失败诚实回退不编造；
 *  - Q4 周桶非周一禁存 / 后端 400 field=weekBucketStart 红字；同日历同日例外重复拦截 / 409 field=date 红字；
 *  - Q3 存量 0 天黄条提醒但不锁死其他字段；
 *  - MRP-12 只读 + 跳转入口；MRP-13 只读 + 录入现存批次弹窗（on-hand 预选，仅物料/批次号/数量）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@mrp/api-client';
import {
  AlertDialog,
  Button,
  Checkbox,
  DataTable,
  Dialog,
  NumberInput,
  Select,
  TextField,
  type ResourceState,
} from '@mrp/ui';
import { MRP06Materials, MRP06MaterialsView, MaterialFormDialog, MaterialStopDialog } from '@mrp/screens/mrp/MRP06Materials';
import {
  MRP07Bom,
  MRP07BomView,
  BomVersionFormDialog,
  BomLineFormDialog,
  BomStopDialog,
} from '@mrp/screens/mrp/MRP07Bom';
import {
  MRP08Partners,
  MRP08PartnersView,
  SupplierFormDialog,
  CustomerFormDialog,
  PartnerStopDialog,
} from '@mrp/screens/mrp/MRP08Partners';
import {
  MRP09Calendar,
  MRP09CalendarView,
  CalendarFormDialog,
  CalendarExceptionFormDialog,
  CalendarStopDialog,
} from '@mrp/screens/mrp/MRP09Calendar';
import {
  MRP10Forecasts,
  MRP10ForecastsView,
  ForecastBatchFormDialog,
  ForecastBatchStopDialog,
  ForecastLineFormDialog,
} from '@mrp/screens/mrp/MRP10Forecasts';
import {
  MRP11SalesOrders,
  MRP11SalesOrdersView,
  OrderLineFormDialog,
} from '@mrp/screens/mrp/MRP11SalesOrders';
import { permissionLabel } from '@mrp/ui';
import { MRP12DemandPool } from '@mrp/screens/mrp/MRP12DemandPool';
import { MRP13Inventory, MRP13InventoryView, OnHandBatchFormDialog } from '@mrp/screens/mrp/MRP13Inventory';
import { MRP14SupplyBatch, MRP14SupplyBatchView, SupplyBatchFormDialog } from '@mrp/screens/mrp/MRP14SupplyBatch';
import { NavEntry } from '@mrp/screens/mrp/masterDataUi';
import {
  EMPTY_BOM_LINE_FORM,
  EMPTY_BOM_VERSION_FORM,
  EMPTY_CALENDAR_EXCEPTION_FORM,
  EMPTY_CALENDAR_FORM,
  EMPTY_CUSTOMER_FORM,
  EMPTY_FORECAST_BATCH_FORM,
  EMPTY_FORECAST_LINE_FORM,
  EMPTY_MATERIAL_FORM,
  EMPTY_ON_HAND_BATCH_FORM,
  EMPTY_ORDER_LINE_FORM,
  EMPTY_SUPPLIER_FORM,
  EMPTY_SUPPLY_BATCH_FORM,
  materialToFormValues,
  prefetchForecastBatchVoidImpact,
  stopForecastBatch,
  type ApiRequester,
  type BomLineRow,
  type BomVersionRow,
  type CalendarExceptionRow,
  type CalendarRow,
  type CustomerRow,
  type ForecastBatchRow,
  type ForecastLineRow,
  type MaterialRow,
  type OrderLineRow,
  type SupplierRow,
  type SupplyBatchRow,
} from '@mrp/screens/mrp/masterDataModel';

/* ───────────── 测试工具 ───────────── */

const SCREENS_DIR = resolve(import.meta.dirname, '../src/mrp');
const readSource = (name: string): string => readFileSync(join(SCREENS_DIR, name), 'utf8');

function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes('*/')) {
        inBlock = true;
        continue;
      }
      line = line.replace(/^\s*\/\*.*?\*\//, '');
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*\/\//.test(line)) continue;
    const at = line.indexOf('//');
    if (at > 0 && line[at - 1] !== ':' && line[at - 1] !== '/') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

function ready<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: () => undefined };
}

function render(component: unknown, props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(component as never, props as never));
}

const HOOK_BOUNDARY: ReadonlySet<unknown> = new Set([
  Button,
  Dialog,
  AlertDialog,
  Select,
  TextField,
  NumberInput,
  Checkbox,
  DataTable,
]);

function collectAll(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectAll(child, predicate, out);
    return out;
  }
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.type === Fragment) {
    collectAll(el.props.children as ReactNode, predicate, out);
    return out;
  }
  if (typeof el.type === 'function') {
    if (!HOOK_BOUNDARY.has(el.type)) {
      collectAll((el.type as (p: unknown) => ReactNode)(el.props), predicate, out);
      return out;
    }
  }
  collectAll(el.props.children as ReactNode, predicate, out);
  collectAll(el.props.footer as ReactNode, predicate, out);
  const rows = el.props.rows as readonly Record<string, unknown>[] | undefined;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      for (const value of Object.values(row)) collectAll(value as ReactNode, predicate, out);
    }
  }
  return out;
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return '';
}

function buttons(root: ReactNode): ReactElement<Record<string, unknown>>[] {
  return collectAll(root, (el) => el.type === Button);
}

function buttonByLabel(root: ReactNode, label: string): ReactElement<Record<string, unknown>> {
  const found = buttons(root).filter((b) => textOf(b.props.children as ReactNode).includes(label));
  if (found.length !== 1) {
    throw new Error(`期望 1 个「${label}」按钮，实际 ${found.length} 个（全部：${buttons(root)
      .map((b) => textOf(b.props.children as ReactNode))
      .join('、')}）`);
  }
  return found[0]!;
}

function fireClick(el: ReactElement<Record<string, unknown>>): void {
  (el.props.onClick as ((e?: unknown) => void) | undefined)?.({ preventDefault: () => undefined });
}

function fireChange(el: ReactElement<Record<string, unknown>>, value: string): void {
  (el.props.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
    target: { value },
  });
}

function fireValueChange(el: ReactElement<Record<string, unknown>>, value: number | null): void {
  (el.props.onValueChange as ((v: number | null) => void) | undefined)?.(value);
}

function byLabel(root: ReactNode, type: unknown, labelPart: string): ReactElement<Record<string, unknown>> {
  const found = collectAll(root, (el) => el.type === type).filter((el) =>
    textOf(el.props.label as ReactNode).includes(labelPart),
  );
  if (found.length !== 1) throw new Error(`期望 1 个 label 含「${labelPart}」的 ${String(type)}，实际 ${found.length}`);
  return found[0]!;
}

function dataTables(root: ReactNode): ReactElement<Record<string, unknown>>[] {
  return collectAll(root, (el) => el.type === DataTable);
}

function columnLabels(table: ReactElement<Record<string, unknown>>): string[] {
  return (table.props.columns as readonly { label: string }[]).map((c) => c.label);
}

/* ───────────── 测试夹具 ───────────── */

const ADMIN_PERMS = ['read', 'write-masterdata', 'write-demand', 'write-supply'];
const READONLY_PERMS = ['read'];

const MATERIALS: MaterialRow[] = [
  {
    materialId: 'M-1',
    code: 'M-1',
    name: '螺栓',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '个',
    purchaseLeadTimeDays: 5,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    status: 'enabled',
  },
  {
    materialId: 'M-2',
    code: 'M-2',
    name: '旧件',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '个',
    purchaseLeadTimeDays: 0,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    status: 'disabled',
  },
];

const BOM_VERSIONS: BomVersionRow[] = [
  {
    versionId: 'BV-1',
    parentMaterialId: 'M-1',
    versionNo: 'A',
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
  },
];
const BOM_LINES: BomLineRow[] = [
  {
    lineId: 'BL-1',
    versionId: 'BV-1',
    childMaterialId: 'M-2',
    usage: 2,
    scrapRate: 0.01,
    substituteMaterialId: null,
    substituteRatio: null,
  },
];

const SUPPLIERS: SupplierRow[] = [
  { supplierId: 'S-1', code: 'S-1', name: '供一', status: 'active' },
  { supplierId: 'S-2', code: 'S-2', name: '供二', status: 'suspended' },
  { supplierId: 'S-3', code: 'S-3', name: '供三', status: 'blacklisted' },
];
const CUSTOMERS: CustomerRow[] = [{ customerId: 'C-1', code: 'C-1', name: '客一', priority: 1 }];

const CALENDARS: CalendarRow[] = [{ calendarId: 'CAL-1', code: 'CAL-STD', name: '标准日历' }];
const EXCEPTIONS: CalendarExceptionRow[] = [
  { exceptionId: 'CE-1', calendarId: 'CAL-1', date: '2027-02-05', isWorkingDay: false, name: '春节' },
];

const FORECAST_BATCHES: ForecastBatchRow[] = [
  { batchId: 'FB-1', batchNo: 'FB-1', source: 'erp', sourceBatch: 'K3-1', operator: 'planner' },
];
const FORECAST_LINES: ForecastLineRow[] = [
  {
    lineId: 'FL-1',
    batchId: 'FB-1',
    materialId: 'M-1',
    weekBucketStart: '2026-12-14',
    qty: 10,
    offsetQty: 2,
    remainingQty: 8,
  },
];

const ORDER_LINES: OrderLineRow[] = [
  {
    lineId: 'OL-1',
    orderNo: 'SO-1',
    lineNo: 1,
    materialId: 'M-1',
    qty: 10,
    deliveryDate: '2026-12-31',
    customerId: 'C-1',
    status: 'approved',
    offsetQty: 3,
    remainingQty: 7,
  },
];

const SUPPLY_BATCHES: SupplyBatchRow[] = [
  {
    batchId: 'SB-1',
    materialId: 'M-1',
    batchNo: 'SB-1',
    supplyType: 'purchase-in-transit',
    qty: 100,
    expectedDate: '2027-01-01',
    sourceDocNo: 'PO-1',
  },
];

/* ───────────── ① 9 屏权限位显隐 + 页内说明 ───────────── */

describe('① 9 屏按权限位渲染写入口 / 不渲染 + 页内说明', () => {
  const PERMISSION_CASES: readonly {
    name: string;
    component: unknown;
    entryTexts: readonly string[];
    permission: string;
  }[] = [
    { name: 'MRP-06 物料档案', component: MRP06Materials, entryTexts: ['新增物料'], permission: 'write-masterdata' },
    {
      name: 'MRP-07 BOM 版本与行',
      component: MRP07Bom,
      entryTexts: ['新增 BOM 版本', '新增 BOM 行'],
      permission: 'write-masterdata',
    },
    {
      name: 'MRP-08 供应商与客户',
      component: MRP08Partners,
      entryTexts: ['新增供应商', '新增客户'],
      permission: 'write-masterdata',
    },
    {
      name: 'MRP-09 工作日历',
      component: MRP09Calendar,
      entryTexts: ['新增日历', '新增例外'],
      permission: 'write-masterdata',
    },
    {
      name: 'MRP-10 预测批次与行',
      component: MRP10Forecasts,
      entryTexts: ['新增预测批次', '新增预测行'],
      permission: 'write-demand',
    },

    { name: 'MRP-13 库存快照', component: MRP13Inventory, entryTexts: ['录入现存批次'], permission: 'write-supply' },
    { name: 'MRP-14 供应批次', component: MRP14SupplyBatch, entryTexts: ['新增供应批次'], permission: 'write-supply' },
  ];

describe('doc 78 · MRP-11 销售订单（View 形状，canWrite 布尔 prop）', () => {
  it('有 write-demand（canWrite=true）→ 渲染「新增订单行」写入口', () => {
    const html = render(MRP11SalesOrdersView as never, {
      state: ready({ items: [], total: 0 }),
      canWrite: true,
      materials: [],
      notice: null,
      onNavigate: () => undefined,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
    });
    expect(html).toContain('新增订单行');
    expect(html).toContain('销售订单');
  });

  it('无 write-demand（canWrite=false）→ 不渲染写入口，给页内说明', () => {
    const html = render(MRP11SalesOrdersView as never, {
      state: ready({ items: [], total: 0 }),
      canWrite: false,
      materials: [],
      notice: null,
    });
    expect(html).not.toContain('新增订单行');
    expect(html).toContain('当前账号没有');
  });
});

  for (const c of PERMISSION_CASES) {
    it(`${c.name}：有 ${c.permission} → 渲染写入口；无权限 → 不渲染 + 页内说明`, () => {
      const allowed = render(c.component, { permissions: ADMIN_PERMS, ...(c.props ?? {}) });
      for (const text of c.entryTexts) expect(allowed, `${c.name} 有权限应渲染「${text}」`).toContain(text);
      const label = permissionLabel(c.permission);
      expect(allowed).not.toContain(`当前账号没有${label}权限`);

      const denied = render(c.component, { permissions: READONLY_PERMS, ...(c.props ?? {}) });
      for (const text of c.entryTexts) expect(denied, `${c.name} 无权限不应渲染「${text}」`).not.toContain(text);
      expect(denied).toContain(`当前账号没有${label}权限；请联系管理员为你的角色开通，写入口不显示。`);

      // 未传 permissions 按无权限处理
      const missing = render(c.component, {});
      expect(missing).toContain(`当前账号没有${label}权限`);
      for (const text of c.entryTexts) expect(missing).not.toContain(text);
    });
  }

  it('权限位不串域：写需求权限不能打开主数据写入口，写供应权限不能打开需求写入口', () => {
    const masterWithDemand = render(MRP06Materials, { permissions: ['write-demand', 'write-supply'] });
    expect(masterWithDemand).not.toContain('新增物料');
    expect(masterWithDemand).toContain('当前账号没有维护主数据权限');
    const demandWithSupply = render(MRP10Forecasts, { permissions: ['write-supply'] });
    expect(demandWithSupply).not.toContain('新增预测批次');
    expect(demandWithSupply).toContain('当前账号没有维护需求权限');
    const supplyWithDemand = render(MRP13Inventory, { permissions: ['write-demand'] });
    expect(supplyWithDemand).not.toContain('录入现存批次');
    expect(supplyWithDemand).toContain('当前账号没有维护供应权限');

  });

  it('9 屏页内标题与导航 / 附录 D 对齐', () => {
    const expected: readonly [unknown, string][] = [
      [MRP06Materials, '物料档案'],
      [MRP07Bom, 'BOM 版本与行'],
      [MRP08Partners, '供应商与客户'],
      [MRP09Calendar, '工作日历'],
      [MRP10Forecasts, '预测批次与行'],
      [MRP11SalesOrders, '销售订单'],
      [MRP12DemandPool, '需求池'],
      [MRP13Inventory, '库存快照'],
      [MRP14SupplyBatch, '供应批次'],
    ];
    for (const [component, title] of expected) {
      const html = render(component, { permissions: ADMIN_PERMS });
      expect(html, String(title)).toContain(`<h1 class="mrp-page__title">${title}</h1>`);
    }
  });
});

/* ───────────── ② 视图数据渲染 / 操作列 / e123 可读性修正 ───────────── */

describe('② 列表视图：数据列 / 操作列 / e123 可读性修正', () => {
  it('MRP-06 物料：启用/停用状态分别给「停用」/「启用」，编辑不出现「删除」', () => {
    const tree = createElement(MRP06MaterialsView as never, {
      state: ready({ items: MATERIALS, total: 2 }),
      canWrite: true,
      notice: null,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
      onOpenEnable: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('物料编码');
    expect(html).toContain('提前期（工作日）');
    expect(html).toContain('5 天（采购）');
    expect(html).toContain('停用');
    expect(html).not.toContain('删除');
    const labels = buttons(tree).map((b) => textOf(b.props.children as ReactNode));
    expect(labels.filter((t) => t === '停用')).toHaveLength(1);
    expect(labels.filter((t) => t === '启用')).toHaveLength(1);
    expect(labels.filter((t) => t === '编辑')).toHaveLength(2);
  });

  it('MRP-06 无写权限：不渲染操作列与写按钮', () => {
    const tree = createElement(MRP06MaterialsView as never, {
      state: ready({ items: MATERIALS, total: 2 }),
      canWrite: false,
      notice: null,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
      onOpenEnable: () => undefined,
    } as never);
    expect(columnLabels(dataTables(tree)[0]!)).not.toContain('操作');
    expect(buttons(tree)).toEqual([]);
  });

  it('MRP-07 BOM 版本与行：行表补「所属版本 / 父件」列，物料按「编码 · 名称」', () => {
    const tree = createElement(MRP07BomView as never, {
      state: ready({
        versions: { items: BOM_VERSIONS, total: 1 },
        lines: { items: BOM_LINES, total: 1 },
      }),
      canWrite: true,
      materials: MATERIALS,
      notice: null,
      onOpenVersionCreate: () => undefined,
      onOpenVersionEdit: () => undefined,
      onOpenVersionStop: () => undefined,
      onOpenLineCreate: () => undefined,
      onOpenLineEdit: () => undefined,
      onOpenLineStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('BOM 版本与行');
    const tables = dataTables(tree);
    expect(tables).toHaveLength(2);
    const lineCols = columnLabels(tables[1]!);
    expect(lineCols).toContain('所属版本');
    expect(lineCols).toContain('父件');
    expect(lineCols).toContain('子件');
    expect(html).toContain('M-1 · 螺栓');
    expect(html).toContain('M-2 · 旧件');
    expect(html).toContain('>A<');
  });

  it('MRP-08 供应商与客户：suspended 留列表可启用；客户停用不可恢复文案在确认弹窗', () => {
    const tree = createElement(MRP08PartnersView as never, {
      state: ready({
        suppliers: { items: SUPPLIERS, total: 3 },
        customers: { items: CUSTOMERS, total: 1 },
      }),
      canWrite: true,
      notice: null,
      onOpenSupplierCreate: () => undefined,
      onOpenSupplierEdit: () => undefined,
      onOpenSupplierStop: () => undefined,
      onOpenSupplierEnable: () => undefined,
      onOpenCustomerCreate: () => undefined,
      onOpenCustomerEdit: () => undefined,
      onOpenCustomerStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('合作中');
    expect(html).toContain('暂停');
    expect(html).toContain('黑名单');
    const supplierTable = dataTables(tree)[0]!;
    const rows = supplierTable.props.rows as readonly { id: string; actions: ReactNode }[];
    const suspendedActions = buttons(rows.find((r) => r.id === 'S-2')!.actions).map((b) =>
      textOf(b.props.children as ReactNode),
    );
    expect(suspendedActions).toContain('启用');
    expect(suspendedActions).not.toContain('停用');
    const activeActions = buttons(rows.find((r) => r.id === 'S-1')!.actions).map((b) =>
      textOf(b.props.children as ReactNode),
    );
    expect(activeActions).toContain('停用');
    expect(html).not.toContain('删除');
  });

  it('MRP-09 工作日历：例外补「所属日历」列；日历列表展示默认工作日（旧数据缺省回显周一至周五）', () => {
    const tree = createElement(MRP09CalendarView as never, {
      state: ready({
        calendars: { items: CALENDARS, total: 1 },
        exceptions: { items: EXCEPTIONS, total: 1 },
      }),
      canWrite: true,
      notice: null,
      onOpenCalendarCreate: () => undefined,
      onOpenCalendarEdit: () => undefined,
      onOpenCalendarStop: () => undefined,
      onOpenExceptionCreate: () => undefined,
      onOpenExceptionEdit: () => undefined,
      onOpenExceptionStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    const tables = dataTables(tree);
    expect(columnLabels(tables[1]!)).toContain('所属日历');
    expect(html).toContain('CAL-STD · 标准日历');
    expect(html).toContain('非工作日');
    expect(columnLabels(tables[0]!)).toContain('默认工作日');
    // item 9 联调：旧数据未配置 defaultWorkingDays → 列表回显周一至周五
    expect(html).toContain('周一至周五');
    const code = stripComments(readSource('MRP09Calendar.tsx'));
    expect(code).toContain('defaultWorkingDays');
    expect(code).toContain('CALENDAR_WEEKDAY_LABELS');
  });

  it('MRP-10 预测批次与行：物料标识显示「编码 · 名称」，批次/行操作列齐', () => {
    const tree = createElement(MRP10ForecastsView as never, {
      state: ready({
        batches: { items: FORECAST_BATCHES, total: 1 },
        lines: { items: FORECAST_LINES, total: 1 },
      }),
      canWrite: true,
      materials: MATERIALS,
      notice: null,
      onOpenBatchCreate: () => undefined,
      onOpenBatchEdit: () => undefined,
      onOpenBatchStop: () => undefined,
      onOpenLineCreate: () => undefined,
      onOpenLineEdit: () => undefined,
      onOpenLineStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('预测批次与行');
    expect(html).toContain('M-1 · 螺栓');
    const tables = dataTables(tree);
    expect(columnLabels(tables[1]!).find((l) => l === '物料标识')).toBe('物料标识');
    expect(columnLabels(tables[0]!)).toContain('操作');
  });

  it('MRP-11 销售订单：补「剩余量」列，物料标识「编码 · 名称」', () => {
    const tree = createElement(MRP11SalesOrdersView as never, {
      state: ready({ items: ORDER_LINES, total: 1 }),
      canWrite: true,
      materials: MATERIALS,
      notice: null,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('销售订单');
    expect(html).toContain('剩余量');
    expect(html).toContain('M-1 · 螺栓');
    expect(html).toContain('>7<');
    expect(columnLabels(dataTables(tree)[0]!)).toContain('操作');
  });

  it('MRP-13 库存快照：快照号 / 快照日期列 + 物料「编码 · 名称」；无权限不渲染录入入口 + 说明', () => {
    const data = {
      onHandBatches: {
        items: [
          { ...SUPPLY_BATCHES[0]!, batchId: 'SB-1', supplyType: 'on-hand', snapshotNo: 'SN-1', snapshotDate: '2026-12-01' },
          { ...SUPPLY_BATCHES[0]!, batchId: 'SB-2', batchNo: 'OH-2', supplyType: 'on-hand', snapshotNo: null, snapshotDate: null },
        ],
        total: 2,
      },
      inTransit: { items: [{ materialId: 'M-1', qty: 5, expectedDate: '2027-01-01' }], total: 1 },
    };
    const allowedTree = createElement(MRP13InventoryView as never, {
      state: ready(data),
      canWrite: true,
      materials: MATERIALS,
      timeZone: 'Asia/Shanghai',
      notice: null,
      onOpenCreate: () => undefined,
    
      snapshots: { data: { snapshots: [], notes: [] }, loading: false, unavailable: false, error: null, reload: () => undefined },
      onOpenCapture: () => undefined,
      onOpenImport: () => undefined,
    } as never);
    const html = renderToStaticMarkup(allowedTree);
    const tables = dataTables(allowedTree);
    expect(columnLabels(tables[0]!)).toEqual(
      expect.arrayContaining(['快照号', '快照日期', '批次号', '物料标识', '即时库存']),
    );
    expect(html).toContain('最近快照');
    expect(html).not.toContain('SN-1');
    expect(html).toContain('2026-12-01');
    expect(html).toContain('M-1 · 螺栓');
    expect(html).toContain('—');
    const mrp13Buttons = buttons(allowedTree).map((b) => textOf(b.props.children as ReactNode));
    expect(mrp13Buttons).toContain('录入现存批次');
    /**
     * doc 57 · O8b1：本屏按钮全集钉住（快照两条入口 + 现存批次录入）。
     * 关键纪律没变：**行内不出现编辑 / 停用入口**——快照落库后不可编辑（PRD 5.5.1），
     * 所以这里既不许出现「编辑 / 停用 / 修改快照」，也不许多出第四个入口。
     */
    expect(mrp13Buttons).toEqual(['录入库存快照', 'Excel 导入', '录入现存批次']);
    for (const banned of ['编辑', '停用', '修改快照', '删除']) {
      expect(mrp13Buttons.join('｜'), `屏面出现改删入口 ${banned}`).not.toContain(banned);
    }

    const deniedTree = createElement(MRP13InventoryView as never, {
      state: ready(data),
      canWrite: false,
      materials: MATERIALS,
      timeZone: 'Asia/Shanghai',
      notice: null,
      onOpenCreate: () => undefined,
    
      snapshots: { data: { snapshots: [], notes: [] }, loading: false, unavailable: false, error: null, reload: () => undefined },
      onOpenCapture: () => undefined,
      onOpenImport: () => undefined,
    } as never);
    expect(buttons(deniedTree)).toEqual([]);
  });

  it('MRP-14 供应批次：物料标识「编码 · 名称」、在途/在制展示、物料列', () => {
    const tree = createElement(MRP14SupplyBatchView as never, {
      state: ready({
        batches: { items: SUPPLY_BATCHES, total: 1 },
        wip: { items: [{ materialId: 'M-1', qty: 9, expectedDate: '2027-02-01' }], total: 1 },
      }),
      canWrite: true,
      materials: MATERIALS,
      timeZone: 'Asia/Shanghai',
      notice: null,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('供应批次');
    expect(html).toContain('采购在途');
    expect(html).toContain('M-1 · 螺栓');
    expect(html).toContain('2027-01-01');
    expect(columnLabels(dataTables(tree)[0]!)).toContain('操作');
  });

  /* 元素树直调 onClick：列表操作列触发对应回调 */

  it('元素树直调：MRP-06 新增 / 行内编辑 / 停用 / 启用按钮触发对应回调', () => {
    const onOpenCreate = vi.fn();
    const onOpenEdit = vi.fn();
    const onOpenStop = vi.fn();
    const onOpenEnable = vi.fn();
    const tree = createElement(MRP06MaterialsView as never, {
      state: ready({ items: MATERIALS, total: 2 }),
      canWrite: true,
      notice: null,
      onOpenCreate,
      onOpenEdit,
      onOpenStop,
      onOpenEnable,
    } as never);
    fireClick(buttonByLabel(tree, '新增物料'));
    expect(onOpenCreate).toHaveBeenCalledTimes(1);
    const rows = dataTables(tree)[0]!.props.rows as readonly { id: string; actions: ReactNode }[];
    fireClick(buttonByLabel(rows.find((r) => r.id === 'M-1')!.actions, '编辑'));
    expect(onOpenEdit).toHaveBeenCalledWith(MATERIALS[0]);
    fireClick(buttonByLabel(rows.find((r) => r.id === 'M-1')!.actions, '停用'));
    expect(onOpenStop).toHaveBeenCalledWith(MATERIALS[0]);
    fireClick(buttonByLabel(rows.find((r) => r.id === 'M-2')!.actions, '启用'));
    expect(onOpenEnable).toHaveBeenCalledWith(MATERIALS[1]);
  });

  it('元素树直调：MRP-07 / MRP-09 / MRP-10 / MRP-11 / MRP-14 行内停用回调', () => {
    const onStopVersion = vi.fn();
    const bom = createElement(MRP07BomView as never, {
      state: ready({
        versions: { items: BOM_VERSIONS, total: 1 },
        lines: { items: BOM_LINES, total: 1 },
      }),
      canWrite: true,
      materials: MATERIALS,
      notice: null,
      onOpenVersionCreate: () => undefined,
      onOpenVersionEdit: () => undefined,
      onOpenVersionStop: onStopVersion,
      onOpenLineCreate: () => undefined,
      onOpenLineEdit: () => undefined,
      onOpenLineStop: () => undefined,
    } as never);
    const bomRows = dataTables(bom)[0]!.props.rows as readonly { actions: ReactNode }[];
    fireClick(buttonByLabel(bomRows[0]!.actions, '停用'));
    expect(onStopVersion).toHaveBeenCalledWith(BOM_VERSIONS[0]);

    const onStopException = vi.fn();
    const cal = createElement(MRP09CalendarView as never, {
      state: ready({
        calendars: { items: CALENDARS, total: 1 },
        exceptions: { items: EXCEPTIONS, total: 1 },
      }),
      canWrite: true,
      notice: null,
      onOpenCalendarCreate: () => undefined,
      onOpenCalendarEdit: () => undefined,
      onOpenCalendarStop: () => undefined,
      onOpenExceptionCreate: () => undefined,
      onOpenExceptionEdit: () => undefined,
      onOpenExceptionStop: onStopException,
    } as never);
    const excRows = dataTables(cal)[1]!.props.rows as readonly { actions: ReactNode }[];
    fireClick(buttonByLabel(excRows[0]!.actions, '停用'));
    expect(onStopException).toHaveBeenCalledWith(EXCEPTIONS[0]);

    const onStopLine = vi.fn();
    const fc = createElement(MRP10ForecastsView as never, {
      state: ready({
        batches: { items: FORECAST_BATCHES, total: 1 },
        lines: { items: FORECAST_LINES, total: 1 },
      }),
      canWrite: true,
      materials: MATERIALS,
      notice: null,
      onOpenBatchCreate: () => undefined,
      onOpenBatchEdit: () => undefined,
      onOpenBatchStop: () => undefined,
      onOpenLineCreate: () => undefined,
      onOpenLineEdit: () => undefined,
      onOpenLineStop: onStopLine,
    } as never);
    const flRows = dataTables(fc)[1]!.props.rows as readonly { actions: ReactNode }[];
    fireClick(buttonByLabel(flRows[0]!.actions, '停用'));
    expect(onStopLine).toHaveBeenCalledWith(FORECAST_LINES[0]);

    const onStopOrder = vi.fn();
    const so = createElement(MRP11SalesOrdersView as never, {
      state: ready({ items: ORDER_LINES, total: 1 }),
      canWrite: true,
      materials: MATERIALS,
      notice: null,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: onStopOrder,
    } as never);
    const soRows = dataTables(so)[0]!.props.rows as readonly { actions: ReactNode }[];
    fireClick(buttonByLabel(soRows[0]!.actions, '停用'));
    expect(onStopOrder).toHaveBeenCalledWith(ORDER_LINES[0]);

    const onStopSupply = vi.fn();
    const sb = createElement(MRP14SupplyBatchView as never, {
      state: ready({
        batches: { items: SUPPLY_BATCHES, total: 1 },
        wip: { items: [], total: 0 },
      }),
      canWrite: true,
      materials: MATERIALS,
      timeZone: 'Asia/Shanghai',
      notice: null,
      onOpenCreate: () => undefined,
      onOpenEdit: () => undefined,
      onOpenStop: onStopSupply,
    } as never);
    const sbRows = dataTables(sb)[0]!.props.rows as readonly { actions: ReactNode }[];
    fireClick(buttonByLabel(sbRows[0]!.actions, '停用'));
    expect(onStopSupply).toHaveBeenCalledWith(SUPPLY_BATCHES[0]);
  });
});

/* ───────────── ③ MRP-12 只读 + 跳转入口 ───────────── */

describe('③ Q1：MRP-12 需求池只读 + 跳转维护销售订单 / 预测批次入口', () => {
  it('静态渲染：只读说明 + 两个跳转入口（onNavigate → Button；无回调 → 普通链接）', () => {
    const withNav = render(MRP12DemandPool, { onNavigate: () => undefined });
    expect(withNav).toContain('需求池');
    expect(withNav).toContain('维护销售订单');
    expect(withNav).toContain('维护预测批次');
    expect(withNav).toContain('需求池只读展示，不提供写入口');
    expect(withNav).toContain('ui-button');
    expect(withNav).not.toContain('新增');
    expect(withNav).not.toContain('编辑');
    expect(withNav).not.toContain('停用');
    expect(withNav).not.toContain('删除');

    const link = render(MRP12DemandPool, {});
    expect(link).toContain('href="/demand/orders"');
    expect(link).toContain('href="/demand/forecasts"');
    // 元素树直调跳转回调（NavEntry 为 MRP-12 入口的共享实现）
    const onNavigate = vi.fn();
    const entryTree = createElement(NavEntry as never, {
      to: '/demand/orders',
      label: '维护销售订单',
      onNavigate,
    } as never);
    fireClick(buttonByLabel(entryTree, '维护销售订单'));
    expect(onNavigate).toHaveBeenCalledWith('/demand/orders');
    const code = stripComments(readSource('MRP12DemandPool.tsx'));
    expect(code).toContain('<NavEntry to="/demand/orders" label="维护销售订单" onNavigate={onNavigate} />');
    expect(code).toContain('<NavEntry to="/demand/forecasts" label="维护预测批次" onNavigate={onNavigate} />');
  });

  it('源码机检：MRP-12 只有读请求，无写端点调用 / 无写模型导入', () => {
    const code = stripComments(readSource('MRP12DemandPool.tsx'));
    expect(code).toContain('/api/v1/demand/pool');
    expect(code).not.toContain('submit');
    expect(code).not.toContain('stop');
    expect(code).not.toMatch(/method:\s*'(POST|PUT|DELETE)'/);
    // 反向探针：塞入一个写按钮 → 机检判红
    const corrupted = `${code}\n<Button onClick={() => request('/api/v1/demand/orders/lines', { method: 'DELETE' })}>删除</Button>`;
    const hasWrite = (src: string): boolean =>
      /删除|新增|编辑|停用/.test(src) || /method:\s*'(POST|PUT|DELETE)'/.test(src);
    expect(hasWrite(code)).toBe(false);
    expect(hasWrite(corrupted)).toBe(true);
  });
});

/* ───────────── ④ Q1 MRP-13 录入现存批次弹窗 ───────────── */

describe('④ Q1：MRP-13 录入现存批次弹窗（on-hand 预选，仅物料 / 批次号 / 数量）', () => {
  it('弹窗静态渲染：供应类型固定预选 on-hand 且禁用；仅有 3 个可编辑字段；提交按钮可点', () => {
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    const tree = createElement(OnHandBatchFormDialog as never, {
      open: true,
      values: EMPTY_ON_HAND_BATCH_FORM,
      fieldErrors: {},
      error: null,
      submitting: false,
      materials: MATERIALS,
      onChange,
      onCancel: () => undefined,
      onSubmit,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('录入现存批次');
    expect(html).toContain('现存');
    expect(html).not.toContain('on-hand');
    expect(html).toContain('物料（必填）');
    expect(html).toContain('批次号（必填，组织内唯一，≤64）');
    expect(html).toContain('数量（必填，大于 0）');
    expect(html).not.toContain('预计到货');
    expect(html).not.toContain('源单据号');

    const selects = collectAll(tree, (el) => el.type === Select);
    const supplyTypeSelect = selects.find((el) => textOf(el.props.label as ReactNode).includes('供应类型'));
    expect(supplyTypeSelect?.props.value).toBe('on-hand');
    expect(supplyTypeSelect?.props.disabled).toBe(true);
    const editableSelects = selects.filter((el) => textOf(el.props.label as ReactNode).includes('物料（必填）'));
    expect(editableSelects).toHaveLength(1);
    fireChange(byLabel(tree, TextField, '批次号'), ' OH-9 ');
    expect(onChange).toHaveBeenCalledWith('batchNo', ' OH-9 ');
    const qty = byLabel(tree, NumberInput, '数量（必填');
    fireValueChange(qty, 12);
    expect(onChange).toHaveBeenCalledWith('qty', 12);
    byLabel(tree, Select, '物料（必填）').props.onChange;
    (
      byLabel(tree, Select, '物料（必填）').props.onChange as (value: string, option: unknown) => void
    )('M-1', { value: 'M-1', label: 'M-1 · 螺栓' });
    expect(onChange).toHaveBeenCalledWith('materialId', 'M-1');
    fireClick(buttonByLabel(tree, '保存现存批次'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('错误经 CreateFormError → LicenseErrorState 漏斗；字段错误落红字', () => {
    const html = render(OnHandBatchFormDialog, {
      open: true,
      values: EMPTY_ON_HAND_BATCH_FORM,
      fieldErrors: { batchNo: '批次号必填。' },
      error: new ApiError('/api/v1/supply/batches', 403, 'FORBIDDEN', '无权限', {
        requiredPermission: 'write-supply',
      }),
      submitting: false,
      materials: MATERIALS,
      onChange: () => undefined,
      onCancel: () => undefined,
      onSubmit: () => undefined,
    });
    expect(html).toContain('批次号必填。');
    expect(html).toContain('role="alert"');
    expect(html).toContain('当前账号没有此操作权限');
    expect(html).toContain('维护供应');
    expect(html).not.toContain('write-supply');
    expect(html).not.toContain('暂无');
  });

  it('MRP-13 源码：唯一写调用是 POST /api/v1/supply/batches（无编辑 / 停用）', () => {
    const code = stripComments(readSource('MRP13Inventory.tsx'));
    expect(code).toContain('submitOnHandBatch');
    expect(code).not.toContain('stopSupplyBatch');
    expect(code).not.toContain('enableMaterial');
    expect(code).not.toContain('orderLinePath');
  });
});

/* ───────────── ⑤ 表单字段映射 / 错误漏斗 / Q2 弹窗 / Q4 字段红字 / Q3 黄条 ───────────── */

describe('⑤ 表单弹窗字段映射与错误漏斗', () => {
  it('MaterialFormDialog：字段 onChange 映射、「创建物料」/「取消」回调、403 四码结构化提示', () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const tree = createElement(MaterialFormDialog as never, {
      open: true,
      mode: 'create',
      values: EMPTY_MATERIAL_FORM,
      fieldErrors: { code: '物料编码必填。' },
      error: new ApiError('/api/v1/master/materials', 403, 'FEATURE_NOT_ENTITLED', '不含', {
        edition: 'personal',
        feature: 'multi-org',
      }),
      submitting: false,
      suppliers: [{ supplierId: 'S-1', code: 'S-1', name: '供一', status: 'active' }],
      editingRow: null,
      onChange,
      onCancel,
      onSubmit,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('新增物料');
    expect(html).toContain('物料编码（必填，组织内唯一，≤64）');
    expect(html).toContain('物料编码必填。');
    expect(html).toContain('当前许可版本不包含此能力');
    expect(html).toContain('多组织');
    expect(html).not.toContain('multi-org');
    fireChange(byLabel(tree, TextField, '物料编码'), ' M-9 ');
    expect(onChange).toHaveBeenCalledWith('code', ' M-9 ');
    const select = byLabel(tree, Select, '取得方式（必填）');
    (select.props.onChange as (value: string, option: unknown) => void)('self-made', {
      value: 'self-made',
      label: '自制',
    });
    expect(onChange).toHaveBeenCalledWith('acquisition', 'self-made');
    const lead = byLabel(tree, NumberInput, '采购提前期');
    fireValueChange(lead, 7);
    expect(onChange).toHaveBeenCalledWith('purchaseLeadTimeDays', 7);
    fireClick(buttonByLabel(tree, '创建物料'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireClick(buttonByLabel(tree, '取消'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('MaterialFormDialog：存量 0 天黄条提醒在场且不锁死保存按钮', () => {
    const legacyRow: MaterialRow = {
      ...MATERIALS[0]!,
      materialId: 'M-LEGACY',
      code: 'M-LEGACY',
      name: '历史物料',
      purchaseLeadTimeDays: 0,
    };
    const html = render(MaterialFormDialog, {
      open: true,
      mode: 'edit',
      values: materialToFormValues(legacyRow),
      fieldErrors: {},
      error: null,
      submitting: false,
      suppliers: [],
      editingRow: legacyRow,
      onChange: () => undefined,
      onCancel: () => undefined,
      onSubmit: () => undefined,
    });
    expect(html).toContain('历史值为 0 天');
    expect(html).toContain('role="status"');
    expect(html).toContain('保存修改');
    expect(html).not.toContain('disabled=""');
  });

  it('BomLineFormDialog：子件=父件 / 替代料=子件 字段红字 + 字段映射', () => {
    const onChange = vi.fn();
    const tree = createElement(BomLineFormDialog as never, {
      open: true,
      mode: 'create',
      values: EMPTY_BOM_LINE_FORM,
      fieldErrors: {
        childMaterialId: '子件物料不能与父件物料相同（BOM 不允许自引用）。',
        substituteMaterialId: '替代料不能与子件物料相同。',
      },
      error: null,
      submitting: false,
      versions: BOM_VERSIONS,
      materials: MATERIALS,
      onChange,
      onCancel: () => undefined,
      onSubmit: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('子件物料不能与父件物料相同');
    expect(html).toContain('替代料不能与子件物料相同');
    const child = byLabel(tree, Select, '子件物料（必填）');
    (child.props.onChange as (value: string, option: unknown) => void)('M-2', { value: 'M-2', label: 'M-2 · 旧件' });
    expect(onChange).toHaveBeenCalledWith('childMaterialId', 'M-2');
    fireValueChange(byLabel(tree, NumberInput, '用量（必填'), 3);
    expect(onChange).toHaveBeenCalledWith('usage', 3);
    expect(html).toContain('创建 BOM 行');
  });

  it('CalendarExceptionFormDialog：Q4 日期字段红字 + 是否工作日 Checkbox 映射', () => {
    const onChange = vi.fn();
    const tree = createElement(CalendarExceptionFormDialog as never, {
      open: true,
      mode: 'create',
      values: EMPTY_CALENDAR_EXCEPTION_FORM,
      fieldErrors: { date: '工作日历 CAL-1 在 2027-02-05 已存在活动例外日，不能重复录入；请先停用原例外日再重建。' },
      error: null,
      submitting: false,
      calendars: CALENDARS,
      onChange,
      onCancel: () => undefined,
      onSubmit: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('已存在活动例外日');
    fireChange(byLabel(tree, TextField, '日期'), '2027-02-06');
    expect(onChange).toHaveBeenCalledWith('date', '2027-02-06');
    const checkbox = byLabel(tree, Checkbox, '是否工作日');
    (checkbox.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    expect(onChange).toHaveBeenCalledWith('isWorkingDay', true);
    const calSelect = byLabel(tree, Select, '所属日历（必填）');
    (calSelect.props.onChange as (value: string, option: unknown) => void)('CAL-1', {
      value: 'CAL-1',
      label: 'CAL-STD · 标准日历',
    });
    expect(onChange).toHaveBeenCalledWith('calendarId', 'CAL-1');
  });

  it('ForecastLineFormDialog：Q4 weekBucketStart 红字 + 字段映射 + 已冲销行提示', () => {
    const onChange = vi.fn();
    const tree = createElement(ForecastLineFormDialog as never, {
      open: true,
      mode: 'edit',
      values: { batchId: 'FB-1', materialId: 'M-1', weekBucketStart: '2026-12-15', qty: 10 },
      fieldErrors: { weekBucketStart: '周桶起始日 2026-12-15 不是周一；周桶必须从周一开始（PRD 7.1）。' },
      error: null,
      submitting: false,
      batches: FORECAST_BATCHES,
      materials: MATERIALS,
      editingRow: FORECAST_LINES[0]!,
      onChange,
      onCancel: () => undefined,
      onSubmit: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('不是周一');
    expect(html).toContain('已被冲销 2');
    fireChange(byLabel(tree, TextField, '周桶起始日'), '2026-12-21');
    expect(onChange).toHaveBeenCalledWith('weekBucketStart', '2026-12-21');
    fireValueChange(byLabel(tree, NumberInput, '预测数量'), 11);
    expect(onChange).toHaveBeenCalledWith('qty', 11);
    expect(html).toContain('保存修改');
  });

  it('其余表单弹窗：Supplier / Customer / Calendar / ForecastBatch / OrderLine / SupplyBatch 字段与提交按钮齐', () => {
    const cases: readonly [unknown, Record<string, unknown>, readonly string[], string][] = [
      [
        SupplierFormDialog,
        { values: EMPTY_SUPPLIER_FORM, fieldErrors: {}, error: null, submitting: false },
        ['供应商编码（必填，组织内唯一，≤64）', '供应商名称（必填）'],
        '创建供应商',
      ],
      [
        CustomerFormDialog,
        { values: EMPTY_CUSTOMER_FORM, fieldErrors: {}, error: null, submitting: false },
        ['客户编码（必填，组织内唯一，≤64）', '客户名称（必填）', '冲销优先级（必填，整数 ≥1，越小越优先）'],
        '创建客户',
      ],
      [
        CalendarFormDialog,
        {
          values: EMPTY_CALENDAR_FORM,
          fieldErrors: {},
          error: null,
          submitting: false,
          onToggleWorkingDay: () => undefined,
        },
        [
          '日历编码（必填，组织内唯一，≤64）',
          '日历名称（必填）',
          '默认周工作模式（周一至周日逐日配置，至少一天工作日）',
        ],
        '创建日历',
      ],
      [
        ForecastBatchFormDialog,
        { values: EMPTY_FORECAST_BATCH_FORM, fieldErrors: {}, error: null, submitting: false },
        ['预测批次号（必填，组织内唯一，≤64）', '来源（必填）', '来源批次（可选，≤64）'],
        '创建批次',
      ],
      [
        OrderLineFormDialog,
        {
          values: EMPTY_ORDER_LINE_FORM,
          fieldErrors: {},
          error: null,
          submitting: false,
          materials: MATERIALS,
          customers: CUSTOMERS,
          editingRow: null,
        },
        ['订单号（必填，≤64）', '行号（必填，整数 ≥1）', '物料（必填）', '客户（必填）', '订单数量（必填，大于 0）', '交付日期（YYYY-MM-DD，必填）', '订单状态（必填）'],
        '创建订单行',
      ],
      [
        SupplyBatchFormDialog,
        {
          values: EMPTY_SUPPLY_BATCH_FORM,
          fieldErrors: {},
          error: null,
          submitting: false,
          materials: MATERIALS,
        },
        ['供应批次号（必填，组织内唯一，≤64）', '物料（必填）', '供应类型（必填）', '供应数量（必填，大于 0）'],
        '创建供应批次',
      ],
      [
        BomVersionFormDialog,
        {
          values: EMPTY_BOM_VERSION_FORM,
          fieldErrors: {},
          error: null,
          submitting: false,
          materials: MATERIALS,
        },
        ['父件物料（必填，创建后不可改）', '版本号（必填，同一父件下唯一，≤64）', '生效起（YYYY-MM-DD，必填）', '生效止（YYYY-MM-DD，可选，留空长期有效）'],
        '创建版本',
      ],
    ];
    for (const [component, props, labels, submitLabel] of cases) {
      const html = render(component, { open: true, mode: 'create', onChange: () => undefined, onCancel: () => undefined, onSubmit: () => undefined, ...props });
      for (const label of labels) expect(html, `${String(component)} 字段 ${label}`).toContain(label);
      expect(html).toContain(submitLabel);
    }
  });

  it('403 四码分别走 LicenseErrorState 结构化漏斗（非空态、文案互异）', () => {
    const errors = [
      new ApiError('/x', 403, 'LICENSE_LIMIT_EXCEEDED', '额度', {
        subject: 'orgCount',
        label: '组织数',
        limit: 1,
        current: 1,
        prospective: 2,
        edition: 'personal',
        licenseStatus: 'active',
      }),
      new ApiError('/x', 403, 'FEATURE_NOT_ENTITLED', '不含', { edition: 'personal', feature: 'multi-org' }),
      new ApiError('/x', 403, 'LICENSE_READ_ONLY', '只读', { reasonCode: 'LICENSE_EXPIRED' }),
      new ApiError('/x', 403, 'FORBIDDEN', '无权限', { requiredPermission: 'write-masterdata' }),
    ];
    const required = ['组织数', '多组织', '已到期', '维护主数据'];
    const forbiddenRaw = ['multi-org', 'LICENSE_EXPIRED', 'write-masterdata'];
    for (let i = 0; i < errors.length; i += 1) {
      const html = render(MaterialFormDialog, {
        open: true,
        mode: 'create',
        values: EMPTY_MATERIAL_FORM,
        fieldErrors: {},
        error: errors[i]!,
        submitting: false,
        suppliers: [],
        editingRow: null,
        onChange: () => undefined,
        onCancel: () => undefined,
        onSubmit: () => undefined,
      });
      expect(html).toContain('role="alert"');
      expect(html).toContain(required[i]!);
      expect(html).not.toContain(forbiddenRaw[i]!);
      expect(html).not.toContain('暂无');
    }
  });
});

/* ───────────── ⑥ Q2 弹窗流程 + 失败回退 ───────────── */

describe('⑥ Q2：预测批次停用弹窗显示 N/M → 单次 DELETE；impact 失败诚实回退', () => {
  it('impact 成功：显示「将停用 N 条未冲销预测行、保留 M 条已冲销行」；确认按钮经 AlertDialog 回调', () => {
    const onConfirm = vi.fn();
    const tree = createElement(ForecastBatchStopDialog as never, {
      open: true,
      batch: FORECAST_BATCHES[0]!,
      impactLoading: false,
      impact: { batchId: 'FB-1', willVoidCount: 2, retainCount: 3 },
      impactError: null,
      error: null,
      onCancel: () => undefined,
      onConfirm,
    } as never);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('停用预测批次');
    expect(html).toContain('将停用 2 条未冲销预测行、保留 3 条已冲销行。');
    expect(html).toContain('不可恢复');
    const alert = collectAll(tree, (el) => el.type === AlertDialog)[0]!;
    expect(alert.props.confirmLabel).toBe('确认停用');
    expect(alert.props.danger).toBe(true);
    (alert.props.onConfirm as () => void)();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('impact 加载中：显示「正在计算停用影响…」，不显示数字', () => {
    const html = render(ForecastBatchStopDialog, {
      open: true,
      batch: FORECAST_BATCHES[0]!,
      impactLoading: true,
      impact: null,
      impactError: null,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(html).toContain('正在计算停用影响');
    expect(html).not.toMatch(/将停用\s*\d+\s*条/);
  });

  it('impact 失败：诚实回退——不编造 N/M，说明仍由服务端同事务连带停用；不循环逐行停用', () => {
    const html = render(ForecastBatchStopDialog, {
      open: true,
      batch: FORECAST_BATCHES[0]!,
      impactLoading: false,
      impact: null,
      impactError: '批次不存在或已停用',
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(html).toContain('未能取得停用影响');
    expect(html).toContain('批次不存在或已停用');
    expect(html).toContain('无法给出具体停用 / 保留行数');
    expect(html).toContain('确认后系统会同时停用未冲销的预测行，有冲销记录的行保留');
    expect(html).not.toMatch(/将停用\s*\d+\s*条/);
    expect(html).not.toMatch(/保留\s*\d+\s*条/);
  });

  it('Q2 端到端（隔离桩）：prefetch impact → 弹窗 N/M → 确认只发一次 DELETE /batches/{id}', async () => {
    const calls: { path: string; method: string }[] = [];
    const request = (async (path: string, options?: { method?: string }) => {
      const method = options?.method ?? 'GET';
      calls.push({ path, method });
      if (method === 'GET') return { batchId: 'FB-1', willVoidCount: 2, retainCount: 3 };
      return { voided: true, id: 'FB-1' };
    }) as ApiRequester['request'];
    const reload = vi.fn();
    const requester: ApiRequester = { request };
    const prefetched = await prefetchForecastBatchVoidImpact(requester, 'FB-1');
    expect(prefetched.impact).toEqual({ batchId: 'FB-1', willVoidCount: 2, retainCount: 3 });
    const tree = createElement(ForecastBatchStopDialog as never, {
      open: true,
      batch: FORECAST_BATCHES[0]!,
      impactLoading: false,
      impact: prefetched.impact,
      impactError: null,
      error: null,
      onCancel: () => undefined,
      onConfirm: async () => {
        await stopForecastBatch({ request: requester, batchId: 'FB-1', reload });
      },
    } as never);
    expect(renderToStaticMarkup(tree)).toContain('将停用 2 条未冲销预测行、保留 3 条已冲销行。');
    const alert = collectAll(tree, (el) => el.type === AlertDialog)[0]!;
    await (alert.props.onConfirm as () => Promise<void>)();
    expect(calls).toEqual([
      { path: '/api/v1/demand/forecasts/batches/FB-1/void-impact', method: 'GET' },
      { path: '/api/v1/demand/forecasts/batches/FB-1', method: 'DELETE' },
    ]);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

/* ───────────── ⑦ 停用确认弹窗文案（可逆 vs 不可恢复） ───────────── */

describe('⑦ 软删两类文案分开：可逆停用 vs 不可恢复；按钮统一「停用」无「删除」', () => {
  it('物料：停用说可随时重新启用；启用弹窗独立', () => {
    const stopHtml = render(MaterialStopDialog, {
      open: true,
      action: 'stop',
      row: MATERIALS[0]!,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(stopHtml).toContain('停用物料');
    expect(stopHtml).toContain('可随时重新启用');
    expect(stopHtml).toContain('确认停用');
    expect(stopHtml).not.toContain('不可恢复');
    const enableHtml = render(MaterialStopDialog, {
      open: true,
      action: 'enable',
      row: MATERIALS[1]!,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(enableHtml).toContain('启用物料');
    expect(enableHtml).toContain('确认启用');
  });

  it('供应商 suspended 可逆；客户 voided=1 不可恢复', () => {
    const supplierStop = render(PartnerStopDialog, {
      open: true,
      kind: 'supplier-stop',
      supplier: SUPPLIERS[0]!,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(supplierStop).toContain('可随时重新启用');
    expect(supplierStop).toContain('暂停');
    expect(supplierStop).not.toContain('不可恢复');
    const supplierEnable = render(PartnerStopDialog, {
      open: true,
      kind: 'supplier-enable',
      supplier: SUPPLIERS[1]!,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(supplierEnable).toContain('确认启用');
    const customerStop = render(PartnerStopDialog, {
      open: true,
      kind: 'customer-stop',
      customer: CUSTOMERS[0]!,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(customerStop).toContain('从列表消失且不可恢复');
    expect(customerStop).toContain('确认停用');
    expect(customerStop).not.toContain('删除');
  });

  it('BOM 版本 / 行与日历 / 例外的停用确认弹窗：说明连带后果与不可恢复', () => {
    const versionHtml = render(BomStopDialog, {
      open: true,
      kind: 'version',
      version: BOM_VERSIONS[0]!,
      materials: MATERIALS,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(versionHtml).toContain('其 BOM 行将从列表消失且不可恢复');
    const lineHtml = render(BomStopDialog, {
      open: true,
      kind: 'line',
      line: BOM_LINES[0]!,
      versions: BOM_VERSIONS,
      materials: MATERIALS,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(lineHtml).toContain('停用后该行从列表消失且不可恢复');
    const calHtml = render(CalendarStopDialog, {
      open: true,
      kind: 'calendar',
      calendar: CALENDARS[0]!,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(calHtml).toContain('其例外日将从列表消失且不可恢复');
    const excHtml = render(CalendarStopDialog, {
      open: true,
      kind: 'exception',
      exception: EXCEPTIONS[0]!,
      calendars: CALENDARS,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    });
    expect(excHtml).toContain('停用后该例外从列表消失且不可恢复');
  });

  it('不可恢复类确认弹窗均为 danger AlertDialog 且确认按钮文案统一「确认停用」', () => {
    const tree = createElement(BomStopDialog as never, {
      open: true,
      kind: 'version',
      version: BOM_VERSIONS[0]!,
      materials: MATERIALS,
      error: null,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    } as never);
    const alert = collectAll(tree, (el) => el.type === AlertDialog)[0]!;
    expect(alert.props.danger).toBe(true);
    expect(alert.props.confirmLabel).toBe('确认停用');
  });
});

/* ───────────── ⑧ 源码机检 + 反向探针 ───────────── */

describe('⑧ 源码机检：标题 / 列 / 权限位 / Select / 错误色 / 无「删除」/ 漏斗唯一', () => {
  const ALL_SCREEN_FILES = [
    'MRP06Materials.tsx',
    'MRP07Bom.tsx',
    'MRP08Partners.tsx',
    'MRP09Calendar.tsx',
    'MRP10Forecasts.tsx',
    'MRP11SalesOrders.tsx',
    'MRP12DemandPool.tsx',
    'MRP13Inventory.tsx',
    'MRP14SupplyBatch.tsx',
    'masterDataModel.ts',
    'masterDataUi.tsx',
  ] as const;
  const WRITE_SCREEN_FILES = [
    'MRP06Materials.tsx',
    'MRP07Bom.tsx',
    'MRP08Partners.tsx',
    'MRP09Calendar.tsx',
    'MRP10Forecasts.tsx',
    'MRP11SalesOrders.tsx',
    'MRP13Inventory.tsx',
    'MRP14SupplyBatch.tsx',
  ] as const;

  it('9 屏与共享模块：无原生 <select>、无硬编码错误色 #b42318、无「删除 / 物理删除」文案（去注释后）', () => {
    for (const file of ALL_SCREEN_FILES) {
      const code = stripComments(readSource(file));
      expect(code, `${file} 不应使用原生 <select>`).not.toMatch(/<select\b/);
      expect(code, `${file} 不应硬编码 #b42318`).not.toContain('#b42318');
      expect(code, `${file} 不应出现「删除」`).not.toContain('删除');
    }
    // 反向探针：合成违规版本被同一判据判红
    const bad = stripComments(readSource('MRP06Materials.tsx')).replace(
      '<Select',
      '<select',
    ) + "\n<span style={{ color: '#b42318' }}>删除</span>";
    const violates = (src: string): boolean =>
      /<select\b/.test(src) || src.includes('#b42318') || src.includes('删除');
    expect(violates(stripComments(readSource('MRP06Materials.tsx')))).toBe(false);
    expect(violates(bad)).toBe(true);
  });

  it('8 个写屏经共享弹窗外壳 / CreateFormError 漏斗（有下拉的屏使用 @mrp/ui Select），不自写四码文案', () => {
    const selectScreens = WRITE_SCREEN_FILES.filter((f) => f !== 'MRP08Partners.tsx');
    for (const file of WRITE_SCREEN_FILES) {
      const code = stripComments(readSource(file));
      if (selectScreens.includes(file)) expect(code, `${file} 应引用 @mrp/ui Select`).toContain('Select');
      expect(code, `${file} 不应自写四码文案`).not.toMatch(/已达许可数量上限|当前许可版本不包含此能力/);
      // 弹窗外壳统一走 masterDataUi（FormDialog / StopConfirmDialog）
      expect(code, `${file} 弹窗应走共享外壳`).toMatch(/FormDialog|StopConfirmDialog/);
    }
    const uiCode = stripComments(readSource('masterDataUi.tsx'));
    expect(uiCode).toContain('<CreateFormError error={error} />');
    expect(uiCode).toContain('var(--aui-danger)');
    expect(uiCode).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('9 屏权限位按屏分组固定（master / demand / supply）', () => {
    const expected: readonly [string, string][] = [
      ['MRP06Materials.tsx', 'PERM_WRITE_MASTERDATA'],
      ['MRP07Bom.tsx', 'PERM_WRITE_MASTERDATA'],
      ['MRP08Partners.tsx', 'PERM_WRITE_MASTERDATA'],
      ['MRP09Calendar.tsx', 'PERM_WRITE_MASTERDATA'],
      ['MRP10Forecasts.tsx', 'PERM_WRITE_DEMAND'],
      ['MRP11SalesOrders.tsx', 'PERM_WRITE_DEMAND'],
      ['MRP13Inventory.tsx', 'PERM_WRITE_SUPPLY'],
      ['MRP14SupplyBatch.tsx', 'PERM_WRITE_SUPPLY'],
    ];
    for (const [file, perm] of expected) {
      const code = stripComments(readSource(file));
      expect(code, file).toContain(perm);
      expect(code, file).toContain('canWrite(');
    }
  });

  it('e123 可读性修正源码指纹（标题 / 列 / 物料标识 / 无原生 select / 无 hex / 无硬编码错误色）', () => {
    expect(readSource('MRP07Bom.tsx')).toContain('title="BOM 版本与行"');
    expect(readSource('MRP07Bom.tsx')).toContain("label: '所属版本'");
    expect(readSource('MRP07Bom.tsx')).toContain("label: '父件'");
    expect(readSource('MRP09Calendar.tsx')).toContain("label: '所属日历'");
    expect(readSource('MRP10Forecasts.tsx')).toContain('title="预测批次与行"');
    expect(readSource('MRP11SalesOrders.tsx')).toContain("label: '剩余量'");
    expect(readSource('MRP13Inventory.tsx')).toContain("label: '快照号'");
    expect(readSource('MRP13Inventory.tsx')).toContain("label: '快照日期'");
    expect(readSource('MRP13Inventory.tsx')).toContain('materialLabel(');
    expect(readSource('MRP14SupplyBatch.tsx')).toContain('materialLabel(');
    for (const file of [
      'MRP07Bom.tsx',
      'MRP09Calendar.tsx',
      'MRP10Forecasts.tsx',
      'MRP11SalesOrders.tsx',
      'MRP13Inventory.tsx',
      'MRP14SupplyBatch.tsx',
    ] as const) {
      expect(stripComments(readSource(file)), `${file} 应使用 @mrp/ui Select`).toContain('Select');
    }
    // MRP-08 的两个表单没有枚举下拉（全是文本 / 数字输入），不存在原生 select
    expect(stripComments(readSource('MRP08Partners.tsx'))).not.toMatch(/<select\b/);
    // 反向探针：把标题改回旧标题 / 把 Select 换回原生 select → 指纹判红
    const brokenTitle = readSource('MRP10Forecasts.tsx').replace('title="预测批次与行"', 'title="预测导入"');
    expect(brokenTitle).not.toBe(readSource('MRP10Forecasts.tsx'));
    expect(brokenTitle).not.toContain('title="预测批次与行"');
    const brokenSelect = stripComments(readSource('MRP07Bom.tsx')).replace(/<Select/g, '<select');
    expect(brokenSelect).not.toContain('<Select');
  });

  it('反向探针：删掉共享外壳的 CreateFormError 漏斗 → 机检判红', () => {
    const uiCode = stripComments(readSource('masterDataUi.tsx'));
    const corrupted = uiCode.replaceAll('<CreateFormError error={error} />', '<span>提交失败</span>');
    expect(corrupted).not.toBe(uiCode);
    const funnelOk = (src: string): boolean => src.includes('<CreateFormError error={error} />');
    expect(funnelOk(uiCode)).toBe(true);
    expect(funnelOk(corrupted)).toBe(false);
  });

  it('反向探针：把 MRP-12 只读判据改坏（塞入写请求）→ 判红', () => {
    const code = stripComments(readSource('MRP12DemandPool.tsx'));
    const readOnlyOk = (src: string): boolean =>
      src.includes('/api/v1/demand/pool') &&
      !/method:\s*'(POST|PUT|DELETE)'/.test(src) &&
      !src.includes('submit') &&
      !src.includes('stop');
    expect(readOnlyOk(code)).toBe(true);
    const corrupted = code.replace(
      "const res = useResource<PoolData>(() => client.request('/api/v1/demand/pool?page=1&pageSize=200'), []);",
      "const res = useResource<PoolData>(() => client.request('/api/v1/demand/pool?page=1&pageSize=200'), []);\n  const bad = () => client.request('/api/v1/demand/orders/lines', { method: 'DELETE' });",
    );
    expect(corrupted).not.toBe(code);
    expect(readOnlyOk(corrupted)).toBe(false);
  });
});
