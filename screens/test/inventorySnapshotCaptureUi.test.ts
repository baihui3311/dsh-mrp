/**
 * doc 57 · O8b1 —— MRP-13 库存快照**录入 / 导入入口**与模型层纯逻辑（无 jsdom：静态渲染 + 源码机检）。
 *
 * 服务端那一半在 `apps/personal/test/inventorySnapshotHttp.test.ts`（录入口）与
 * `apps/personal/test/item10ExcelImportHttp.test.ts`（导入口）；本文件只管界面才证得到的事：
 *  ① 有权限才出现两个入口，无权限出现权限说明（不是把按钮摆在那里等 403）；
 *  ② 快照清单显示的是**服务端算好的行数 / 合计 / 来源标记**，屏侧不自己加总；
 *  ③ 「生成后不可编辑」这句话来自服务端 `notes`，屏内不出现任何改删口与「修改快照」措辞；
 *  ④ 录入弹窗一行一颗料、加行删行、提交按钮叫「生成快照」（不叫「保存」，语义就是新建）；
 *  ⑤ 模型层校验与载荷构造（编码口径 + 留空不带键）与提交通道（成功刷新 / 400 红字）；
 *  ⑥ 屏规格：本屏所有数据表 ≤6 列。
 */
import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ResourceState } from '@mrp/ui';
import {
  InventorySnapshotFormDialog,
  MRP13InventoryView,
  INVENTORY_SNAPSHOTS_READ_PATH,
} from '@mrp/screens/mrp/MRP13Inventory';
import {
  EMPTY_INVENTORY_SNAPSHOT_FORM,
  SUPPLY_INVENTORY_SNAPSHOTS_PATH,
  buildInventorySnapshotPayload,
  submitInventorySnapshot,
  validateInventorySnapshotForm,
  type InventorySnapshotFormValues,
  type MaterialRow,
} from '@mrp/screens/mrp/masterDataModel';

const SCREENS_DIR = resolve(import.meta.dirname, '../src/mrp');
const readSource = (name: string): string => readFileSync(join(SCREENS_DIR, name), 'utf8');

function ready<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: () => undefined };
}

const MATERIALS: MaterialRow[] = [
  {
    materialId: 'FG-1',
    code: 'FG-LAMP',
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
  {
    materialId: 'RM-1',
    code: 'RM-IC',
    name: '驱动芯片',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: 'pcs',
    purchaseLeadTimeDays: 30,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    status: 'enabled',
  },
];

const SNAPSHOT_LIST = {
  snapshots: [
    {
      snapshotNo: 'SNAP-REAL-OLD',
      snapshotDate: '2026-01-05',
      lineCount: 3,
      totals: { onHand: 96400, inTransit: 300, allocated: 12000 },
      sourceKind: 'manual' as const,
      // 真实那份日期更旧，却是「下一轮取数」那一份（doc 59 · 必须修 #2 的排序即结论）
      willBeUsedByNextRun: true,
      sampleOnly: false,
    },
    {
      snapshotNo: '4c9f6d3ebf214c7daef801b2c3d4e5f',
      snapshotDate: '2026-12-04',
      lineCount: 7,
      totals: { onHand: 301900, inTransit: 0, allocated: 22200 },
      sourceKind: 'sample' as const,
      willBeUsedByNextRun: false,
      sampleOnly: true,
    },
  ],
  notes: [
    '库存快照落库后不可修改：改库存的办法是再录入或再导入一份新快照，重算只引用快照。',
    '即时库存可为 0 但必填；在途与已分配可不填，不填按 0 计，三者都不可为负。',
  ],
};

function renderView(overrides: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(MRP13InventoryView as never, {
      state: ready({ onHandBatches: { items: [], total: 0 }, inTransit: { items: [], total: 0 } }),
      canWrite: true,
      readOnly: false,
      materials: MATERIALS,
      timeZone: 'Asia/Shanghai',
      notice: null,
      onOpenCreate: () => undefined,
      snapshots: ready(SNAPSHOT_LIST),
      onOpenCapture: () => undefined,
      onOpenImport: () => undefined,
      ...overrides,
    } as never),
  );
}

describe('doc 57 · O8b1 MRP-13 库存快照入口', () => {
  it('① 有录入权限：两个入口都在，快照清单念服务端的行数 / 合计 / 来源标记', () => {
    const html = renderView();
    expect(html).toContain('录入库存快照');
    expect(html).toContain('Excel 导入');
    // 列名（业务口径，不出现内部字段名）
    for (const label of ['快照号', '快照日期', '库存行数', '即时库存合计', '已分配合计', '数据来源']) {
      expect(html, `缺列 ${label}`).toContain(label);
    }
    // 数值来自服务端字段，原样呈现
    expect(html).toContain('SNAP-REAL-OLD');
    // 「下一轮取数」直接标在真实那份的号后面；示例那份没有这个标记
    // 标记只跟着「会被下一轮用上」那一份（示例那份日期更新但没有标记）；
    // 计数不钉 occurrences —— DataTable 会把标题列同时写进 aria-label / title / 文本三处
    expect(html).toContain('SNAP-REAL-OLD · 下一轮取数');
    expect(html).not.toContain('4c9f6d3ebf214c7daef801b2c3d4e5f · 下一轮取数');
    expect(html).toContain('96,400');
    expect(html).toContain('12,000');
    expect(html).toContain('人工录入 / 导入');
    expect(html).toContain('示例数据');
    // 2026-12-04 按组织时区格式化后仍是那一天（不出现 UTC 偏移导致的错日）
    expect(html).toContain('2026-12-04');
    // 边界句由服务端直发，屏面出现且只有一份
    expect(html).toContain('落库后不可修改');
    expect(html.match(/再录入或再导入一份新快照/g)).toHaveLength(1);
  });

  it('② 无录入权限 / 只读许可：入口不渲染，改为权限说明（按钮不摆在那儿等 403）', () => {
    const noPerm = renderView({ canWrite: false });
    expect(noPerm).not.toContain('>录入库存快照<');
    expect(noPerm).not.toContain('>Excel 导入<');
    expect(noPerm).toContain('write-supply');
    expect(noPerm).toContain('只读展示');
    // 清单仍然可读：只读账号也要能核对「哪一份会被下一轮选中」
    expect(noPerm).toContain('SNAP-REAL-OLD');
    /**
     * 只读许可那一档的判定在**容器**里（`writable = canWrite(...) && !readOnly`），
     * 视图只接已经算好的 `canWrite`——所以这里钉容器源码那一行，不在视图上假装测过。
     */
    const container = readSource('MRP13Inventory.tsx');
    expect(container).toContain('canWrite(permissions, PERM_WRITE_SUPPLY) && !readOnly');
  });

  it('③ 空清单：诚实空态并说明下一轮后果，不显示 0 冒充有数', () => {
    const html = renderView({ snapshots: ready({ snapshots: [], notes: [] }) });
    expect(html).toContain('还没有带库存行的快照');
    expect(html).toContain('按 0 计');
    expect(html).not.toContain('SNAP-REAL-OLD');
  });

  it('④ 录入弹窗：一行一颗料 + 加行删行 + 提交叫「生成快照」，无任何「修改 / 保存既有」措辞', () => {
    const values: InventorySnapshotFormValues = {
      snapshotDate: '',
      rows: [
        { materialId: 'FG-1', onHand: 0, inTransit: null, allocated: null },
        { materialId: 'RM-1', onHand: 1200, inTransit: 30, allocated: 5 },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(InventorySnapshotFormDialog as never, {
        open: true,
        values,
        fieldErrors: { 'row1.onHand': '即时库存不可为负（可为 0）。' },
        error: null,
        submitting: false,
        materials: MATERIALS,
        notes: SNAPSHOT_LIST.notes,
        onDateChange: () => undefined,
        onRowChange: () => undefined,
        onAddRow: () => undefined,
        onRemoveRow: () => undefined,
        onCancel: () => undefined,
        onSubmit: () => undefined,
      } as never),
    );
    expect(html).toContain('录入库存快照');
    expect(html).toContain('生成快照');
    expect(html).toContain('第 1 行');
    expect(html).toContain('第 2 行');
    expect(html).toContain('添加一行');
    expect(html).toContain('移除这一行');
    // 0 与留空两种形状都在字段标签里说清（PRD 5.5.1 字段表口径）
    expect(html).toContain('即时库存（必填，可为 0，不可为负）');
    expect(html).toContain('在途数量（可不填，不填按 0；不可为负）');
    expect(html).toContain('即时库存不可为负（可为 0）。');
    // 服务端边界句照念
    expect(html).toContain('重算只引用快照');
    // 措辞纪律：不许出现「改这份快照」的暗示
    for (const banned of ['保存修改', '编辑快照', '修改快照', '删除']) {
      expect(html, `弹窗出现误导措辞 ${banned}`).not.toContain(banned);
    }
  });

  it('⑤ 模型层：校验判据与载荷口径（编码换行、留空不带键、0 合法）', () => {
    const dup = validateInventorySnapshotForm(
      {
        snapshotDate: '',
        rows: [
          { materialId: 'FG-1', onHand: 1, inTransit: null, allocated: null },
          { materialId: 'FG-1', onHand: 2, inTransit: null, allocated: null },
        ],
      },
      { materials: MATERIALS },
    );
    // 措辞与领域层同一句（「一份快照一颗料只能一行」），两条路各写一套说法迟早让人以为是两件事
    expect(dup['row1.materialId']).toContain('一颗料只能一行');
    expect(dup['row1.materialId']).toContain('第 1 行');

    const blankOnHand = validateInventorySnapshotForm(
      { snapshotDate: '', rows: [{ materialId: 'FG-1', onHand: null, inTransit: null, allocated: null }] },
      { materials: MATERIALS },
    );
    expect(blankOnHand['row0.onHand']).toContain('留空表示没有数');
    // 在途留空是合法的（否填 = 0），不许跟着报错
    expect(blankOnHand['row0.inTransit']).toBeUndefined();

    const zeroOk = validateInventorySnapshotForm(
      { snapshotDate: '2026-12-16', rows: [{ materialId: 'FG-1', onHand: 0, inTransit: 0, allocated: 0 }] },
      { materials: MATERIALS },
    );
    expect(Object.keys(zeroOk)).toEqual([]);

    const badMaterial = validateInventorySnapshotForm(
      { snapshotDate: '', rows: [{ materialId: 'GHOST', onHand: 1, inTransit: null, allocated: null }] },
      { materials: MATERIALS },
    );
    expect(badMaterial['row0.materialId']).toContain('不属于当前组织');

    const badDate = validateInventorySnapshotForm(
      { snapshotDate: '20261216', rows: EMPTY_INVENTORY_SNAPSHOT_FORM.rows },
      { materials: MATERIALS },
    );
    expect(badDate.snapshotDate).toContain('YYYY-MM-DD');

    const payload = buildInventorySnapshotPayload(
      {
        snapshotDate: '',
        rows: [
          { materialId: 'FG-1', onHand: 0, inTransit: null, allocated: 7 },
          { materialId: 'RM-1', onHand: 5, inTransit: 2, allocated: null },
        ],
      },
      MATERIALS,
    );
    const rows = payload.rows as Record<string, unknown>[];
    // 提交体走业务侧**编码**（标识由服务端按档案换），且不写 snapshotDate（留空 = 服务端当日）
    expect(payload.snapshotDate).toBeUndefined();
    expect(rows[0]).toEqual({ materialCode: 'FG-LAMP', onHand: 0, allocated: 7 });
    expect(rows[1]).toEqual({ materialCode: 'RM-IC', onHand: 5, inTransit: 2 });
  });

  it('⑥ 提交通道：本地拦截不发请求；成功只 POST 一次并刷新；400 落红字或结构化错误', async () => {
    const calls: { path: string; method?: string; body?: unknown }[] = [];
    const request = {
      async request(path: string, init?: { method?: string; body?: unknown }) {
        calls.push({ path, method: init?.method, body: init?.body });
        return { snapshotNo: 'SNAP-OK' };
      },
    };
    let reloaded = 0;
    const ok = await submitInventorySnapshot({
      request,
      reload: () => {
        reloaded += 1;
      },
      values: { snapshotDate: '', rows: [{ materialId: 'FG-1', onHand: 10, inTransit: null, allocated: null }] },
      materials: MATERIALS,
    });
    expect(ok.ok).toBe(true);
    // 响应体带回来了（界面据此才能说「下一轮会不会用上这份」，而不是让用户自己猜）
    expect(ok.captured).toEqual({ snapshotNo: 'SNAP-OK' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe(SUPPLY_INVENTORY_SNAPSHOTS_PATH);
    expect(calls[0]!.method).toBe('POST');
    expect(reloaded).toBe(1);

    // 本地校验先挡：不发请求（避免把明知非法的表推给服务端）
    const before = calls.length;
    const blocked = await submitInventorySnapshot({
      request,
      reload: () => undefined,
      values: { snapshotDate: '', rows: [{ materialId: '', onHand: null, inTransit: null, allocated: null }] },
      materials: MATERIALS,
    });
    expect(blocked.ok).toBe(false);
    expect(calls).toHaveLength(before);

    // 服务端 400（快照号冲突 / 行级校验）走结构化错误漏斗，不静默
    const rejecting = {
      async request(): Promise<unknown> {
        const error = new Error('快照号 SNAP-1 已存在') as Error & { status?: number; details?: unknown };
        error.name = 'ApiError';
        throw error;
      },
    };
    const failed = await submitInventorySnapshot({
      request: rejecting,
      reload: () => undefined,
      values: { snapshotDate: '', rows: [{ materialId: 'FG-1', onHand: 10, inTransit: null, allocated: null }] },
      materials: MATERIALS,
    });
    expect(failed.ok).toBe(false);
    expect(failed.error !== null || Object.keys(failed.fieldErrors).length > 0).toBe(true);
  });

  it('⑥b 采购在途卡与供应批次同源：权威数取批次，台账只说明不充数', () => {
    const html = renderToStaticMarkup(
      createElement(MRP13InventoryView as never, {
        state: ready({
          onHandBatches: { items: [], total: 0 },
          inTransitTotal: 1800,
          inTransit: {
            items: [
              {
                batchId: 'SB-T1',
                batchNo: 'OB-T-1',
                materialId: 'RM-1',
                qty: 1800,
                expectedDate: '2026-12-28',
                sourceDocNo: 'PO-2026-1223',
                isSample: false,
              },
            ],
            total: 1,
          },
          inTransitLedger: {
            rows: 4,
            totalQty: 9999,
            authoritative: false,
            consistent: false,
            note: '在途台账只有示例数据装载、系统未开放写入通道，因此不作为本屏权威数。',
            warning: '台账合计 9999 与供应批次合计 1800 不一致（历史数据差异，不影响权威数）',
          },
        }),
        canWrite: true,
        materials: MATERIALS,
        notice: null,
        onOpenCreate: () => undefined,
        snapshots: ready(SNAPSHOT_LIST),
        onOpenCapture: () => undefined,
        onOpenImport: () => undefined,
      } as never),
    );
    expect(html).toContain('采购在途（取供应批次）');
    expect(html).toContain('OB-T-1');
    expect(html).toContain('PO-2026-1223');
    expect(html).toContain('在途合计');
    // 台账那段必须自带「不作权威数」的说明，且不一致时把差异说出来（不静默取其一）
    expect(html).toContain('不作为本屏权威数');
    expect(html).toContain('不一致');
    // 同源后在途卡按批次呈现，列数仍守 ≤6
    const src = readSource('MRP13Inventory.tsx');
    const transit = src.slice(src.indexOf('const transitColumns'), src.indexOf('];', src.indexOf('const transitColumns')));
    expect((transit.match(/\{\s*key:/g) ?? []).length).toBeLessThanOrEqual(6);
  });

  it('⑦ 机检 + 屏规格：本屏数据表全部 ≤6 列；无改删口；清单路径与契约同源', () => {
    const src = readSource('MRP13Inventory.tsx');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const columnsBlocks = [...code.matchAll(/const \w+Columns: DataColumn\[\] = \[([\s\S]*?)\];/g)].map((m) => m[1]!);
    expect(columnsBlocks.length).toBeGreaterThanOrEqual(3);
    for (const block of columnsBlocks) {
      const count = (block.match(/\{\s*key:/g) ?? []).length;
      expect(count, `某张表有 ${String(count)} 列，破屏规格`);
      expect(count).toBeLessThanOrEqual(6);
    }
    // 反空转：解析器读得出列数（否则上面的 ≤6 是恒真）
    expect((columnsBlocks[0]!.match(/\{\s*key:/g) ?? []).length).toBeGreaterThan(0);

    // 只追加：屏侧不许出现改删口
    for (const banned of ["method: 'PUT'", "method: 'PATCH'", "method: 'DELETE'"]) {
      expect(code, `屏面出现改删调用 ${banned}`).not.toContain(banned);
    }
    expect(code).toContain('SUPPLY_INVENTORY_SNAPSHOTS_PATH');
    expect(INVENTORY_SNAPSHOTS_READ_PATH).toBe(SUPPLY_INVENTORY_SNAPSHOTS_PATH);
    // 导入入口挂的是 item 10 的 inventory 剖面（不是新开一条上传通道）
    expect(code).toContain('kind="inventory"');
    expect(code).toContain('<ExcelImportDialog');
  });
});
