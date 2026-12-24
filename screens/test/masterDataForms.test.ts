/**
 * item 26 · 主数据维护面 9 屏（MRP-06–MRP-14）纯逻辑测试（无 jsdom）。
 *
 * 覆盖：
 *  - 每类实体（物料 / BOM 版本 / BOM 行 / 供应商 / 客户 / 日历 / 日历例外 / 预测批次 / 预测行 /
 *    订单行 / 供应批次 / 现存批次）新增（POST）/ 编辑（PUT）/ 停用（DELETE）的 payload 映射、
 *    前端校验不过不发请求、成功刷新列表、400/409 `details.field` → 字段级红字、403 → 全局结构化错误；
 *  - Q2：void-impact 预取 → 弹窗显示 N/M → 单次 DELETE（不循环停行）；impact 失败诚实回退不编造；
 *  - Q3：采购 / 委外提前期必填 >0；存量 0 天可保存其他字段，改提前期须 >0；
 *  - Q4：预测行周桶必须周一（前端拦截 + 后端 400 field=weekBucketStart）；
 *        同日历同日例外重复前端拦截 + 后端 409 field=date；
 *  - Q5：编码 trim / 非空 / ≤64 / 组织内唯一；BOM 子件=父件 / 替代料=子件拦截。
 */
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@mrp/api-client';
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
  CODE_MAX_LENGTH,
  buildMaterialPayload,
  buildOnHandBatchPayload,
  enableMaterial,
  fetchForecastBatchVoidImpact,
  legacyLeadTimeWarning,
  prefetchForecastBatchVoidImpact,
  stopForecastBatch,
  submitBomLine,
  submitBomVersion,
  submitCalendar,
  submitCalendarException,
  submitCustomer,
  submitForecastBatch,
  submitForecastLine,
  submitMaterial,
  submitOnHandBatch,
  submitOrderLine,
  submitSupplier,
  submitSupplyBatch,
  validateBomLineForm,
  validateCalendarExceptionForm,
  validateCodeField,
  validateForecastLineForm,
  validateMaterialForm,
  type ApiRequester,
  type BomLineFormValues,
  type BomVersionFormValues,
  type CalendarExceptionFormValues,
  type CalendarFormValues,
  type CustomerFormValues,
  type ForecastBatchFormValues,
  type ForecastLineFormValues,
  type MaterialFormValues,
  type MaterialRow,
  type OnHandBatchFormValues,
  type OrderLineFormValues,
  type SupplierFormValues,
  type SupplyBatchFormValues,
  type WriteOutcome,
} from '@mrp/screens/mrp/masterDataModel';

interface RecordedCall {
  readonly path: string;
  readonly options: { method?: string; body?: unknown } | undefined;
}

function createRequester(
  handler?: (path: string, options: { method?: string; body?: unknown } | undefined) => Promise<unknown>,
): { requester: ApiRequester; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const request = (async (path: string, options?: { method?: string; body?: unknown }) => {
    calls.push({ path, options });
    if (handler) return handler(path, options);
    return {};
  }) as ApiRequester['request'];
  return { requester: { request }, calls };
}

interface EntityFlow {
  readonly name: string;
  readonly submit: (
    requester: ApiRequester,
    values: unknown,
    editingId: string | null,
    reload: () => void,
  ) => Promise<WriteOutcome>;
  readonly stop: (requester: ApiRequester, reload: () => void) => Promise<WriteOutcome>;
  readonly invalidValues: unknown;
  readonly validValues: unknown;
  readonly expectedPayload: Record<string, unknown>;
  readonly expectedEditPayload?: Record<string, unknown>;
  readonly collectionPath: string;
  readonly itemPath: string;
  readonly stopPath: string;
  readonly fieldName: string;
  readonly fieldStatus: 400 | 409;
}

const EDIT_ID = 'ID-1';

const FLOWS: readonly EntityFlow[] = [
  {
    name: '物料',
    submit: (request, values, editingId, reload) =>
      submitMaterial({
        request,
        reload,
        values: values as MaterialFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/materials', 'M-1', request, reload),
    invalidValues: EMPTY_MATERIAL_FORM,
    validValues: {
      ...EMPTY_MATERIAL_FORM,
      code: ' M-NEW ',
      name: ' 新物料 ',
      materialType: 'purchased',
      acquisition: 'purchase',
      baseUnit: ' PC ',
      purchaseLeadTimeDays: 5,
    },
    expectedPayload: {
      code: 'M-NEW',
      name: '新物料',
      materialType: 'purchased',
      acquisition: 'purchase',
      baseUnit: 'PC',
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
      purchaseLeadTimeDays: 5,
    },
    collectionPath: '/api/v1/master/materials',
    stopPath: '/api/v1/master/materials/M-1',
    itemPath: `/api/v1/master/materials/${EDIT_ID}`,
    fieldName: 'code',
    fieldStatus: 409,
  },
  {
    name: 'BOM 版本',
    submit: (request, values, editingId, reload) =>
      submitBomVersion({
        request,
        reload,
        values: values as BomVersionFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/bom/versions', 'BV-1', request, reload),
    invalidValues: EMPTY_BOM_VERSION_FORM,
    validValues: {
      parentMaterialId: 'M-PARENT',
      versionNo: ' B ',
      effectiveFrom: '2026-01-01',
      effectiveTo: '',
    },
    expectedPayload: {
      parentMaterialId: 'M-PARENT',
      versionNo: 'B',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
    },
    expectedEditPayload: {
      versionNo: 'B',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
    },
    collectionPath: '/api/v1/master/bom/versions',
    stopPath: '/api/v1/master/bom/versions/BV-1',
    itemPath: `/api/v1/master/bom/versions/${EDIT_ID}`,
    fieldName: 'versionNo',
    fieldStatus: 409,
  },
  {
    name: 'BOM 行',
    submit: (request, values, editingId, reload) =>
      submitBomLine({
        request,
        reload,
        values: values as BomLineFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/bom/lines', 'BL-1', request, reload),
    invalidValues: EMPTY_BOM_LINE_FORM,
    validValues: {
      versionId: 'BV-1',
      childMaterialId: 'M-CHILD',
      usage: 2,
      scrapRate: 0.01,
      substituteMaterialId: ' M-SUB ',
      substituteRatio: 0.5,
      // doc 33 · A-1：偏置期必须真的进 payload（填 7 就发 7，不是悄悄发 0）
      offsetDays: 7,
    },
    expectedPayload: {
      versionId: 'BV-1',
      childMaterialId: 'M-CHILD',
      usage: 2,
      scrapRate: 0.01,
      substituteMaterialId: 'M-SUB',
      substituteRatio: 0.5,
      offsetDays: 7,
    },
    collectionPath: '/api/v1/master/bom/lines',
    stopPath: '/api/v1/master/bom/lines/BL-1',
    itemPath: `/api/v1/master/bom/lines/${EDIT_ID}`,
    fieldName: 'usage',
    fieldStatus: 400,
  },
  {
    name: '供应商',
    submit: (request, values, editingId, reload) =>
      submitSupplier({
        request,
        reload,
        values: values as SupplierFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/partners/suppliers', 'SUP-1', request, reload),
    invalidValues: EMPTY_SUPPLIER_FORM,
    validValues: { code: ' S-1 ', name: ' 供应商一 ' },
    expectedPayload: { code: 'S-1', name: '供应商一' },
    collectionPath: '/api/v1/master/partners/suppliers',
    stopPath: '/api/v1/master/partners/suppliers/SUP-1',
    itemPath: `/api/v1/master/partners/suppliers/${EDIT_ID}`,
    fieldName: 'code',
    fieldStatus: 409,
  },
  {
    name: '客户',
    submit: (request, values, editingId, reload) =>
      submitCustomer({
        request,
        reload,
        values: values as CustomerFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/partners/customers', 'CUS-1', request, reload),
    invalidValues: EMPTY_CUSTOMER_FORM,
    validValues: { code: ' C-1 ', name: ' 客户一 ', priority: 2 },
    expectedPayload: { code: 'C-1', name: '客户一', priority: 2 },
    collectionPath: '/api/v1/master/partners/customers',
    stopPath: '/api/v1/master/partners/customers/CUS-1',
    itemPath: `/api/v1/master/partners/customers/${EDIT_ID}`,
    fieldName: 'priority',
    fieldStatus: 400,
  },
  {
    name: '工作日历',
    submit: (request, values, editingId, reload) =>
      submitCalendar({
        request,
        reload,
        values: values as CalendarFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/calendar', 'CAL-1', request, reload),
    invalidValues: EMPTY_CALENDAR_FORM,
    validValues: {
      code: ' CAL-2 ',
      name: ' 新日历 ',
      defaultWorkingDays: [true, true, true, true, true, true, false],
    },
    expectedPayload: {
      code: 'CAL-2',
      name: '新日历',
      defaultWorkingDays: [true, true, true, true, true, true, false],
    },
    collectionPath: '/api/v1/master/calendar',
    stopPath: '/api/v1/master/calendar/CAL-1',
    itemPath: `/api/v1/master/calendar/${EDIT_ID}`,
    fieldName: 'code',
    fieldStatus: 409,
  },
  {
    name: '日历例外',
    submit: (request, values, editingId, reload) =>
      submitCalendarException({
        request,
        reload,
        values: values as CalendarExceptionFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/master/calendar/exceptions', 'CE-1', request, reload),
    invalidValues: EMPTY_CALENDAR_EXCEPTION_FORM,
    validValues: { calendarId: 'CAL-1', date: '2027-02-05', isWorkingDay: false, name: ' 春节假期 ' },
    expectedPayload: { calendarId: 'CAL-1', date: '2027-02-05', isWorkingDay: false, name: '春节假期' },
    collectionPath: '/api/v1/master/calendar/exceptions',
    stopPath: '/api/v1/master/calendar/exceptions/CE-1',
    itemPath: `/api/v1/master/calendar/exceptions/${EDIT_ID}`,
    fieldName: 'date',
    fieldStatus: 409,
  },
  {
    name: '预测批次',
    submit: (request, values, editingId, reload) =>
      submitForecastBatch({
        request,
        reload,
        values: values as ForecastBatchFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/demand/forecasts/batches', 'FB-1', request, reload),
    invalidValues: EMPTY_FORECAST_BATCH_FORM,
    validValues: { batchNo: ' FB-1 ', source: 'erp', sourceBatch: ' K3-1 ' },
    expectedPayload: { batchNo: 'FB-1', source: 'erp', sourceBatch: 'K3-1' },
    collectionPath: '/api/v1/demand/forecasts/batches',
    stopPath: '/api/v1/demand/forecasts/batches/FB-1',
    itemPath: `/api/v1/demand/forecasts/batches/${EDIT_ID}`,
    fieldName: 'batchNo',
    fieldStatus: 409,
  },
  {
    name: '预测行',
    submit: (request, values, editingId, reload) =>
      submitForecastLine({
        request,
        reload,
        values: values as ForecastLineFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/demand/forecasts/lines', 'FL-1', request, reload),
    invalidValues: EMPTY_FORECAST_LINE_FORM,
    validValues: {
      batchId: 'FB-1',
      materialId: 'M-1',
      weekBucketStart: '2026-12-14',
      qty: 10,
    },
    expectedPayload: {
      batchId: 'FB-1',
      materialId: 'M-1',
      weekBucketStart: '2026-12-14',
      qty: 10,
    },
    collectionPath: '/api/v1/demand/forecasts/lines',
    stopPath: '/api/v1/demand/forecasts/lines/FL-1',
    itemPath: `/api/v1/demand/forecasts/lines/${EDIT_ID}`,
    fieldName: 'weekBucketStart',
    fieldStatus: 400,
  },
  {
    name: '销售订单行',
    submit: (request, values, editingId, reload) =>
      submitOrderLine({
        request,
        reload,
        values: values as OrderLineFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/demand/orders/lines', 'OL-1', request, reload),
    invalidValues: EMPTY_ORDER_LINE_FORM,
    validValues: {
      orderNo: ' SO-1 ',
      lineNo: 1,
      materialId: 'M-1',
      qty: 5,
      deliveryDate: '2026-12-31',
      customerId: 'CUS-1',
      status: 'approved',
      orderDate: '2026-12-30',
      salesUnit: 'PC',
      baseUnit: 'PC',
      conversionRate: 1,
    },
    expectedPayload: {
      orderNo: 'SO-1',
      lineNo: 1,
      materialId: 'M-1',
      qty: 5,
      deliveryDate: '2026-12-31',
      customerId: 'CUS-1',
      status: 'approved',
      orderDate: '2026-12-30',
      salesUnit: 'PC',
      baseUnit: 'PC',
      conversionRate: 1,
    },
    collectionPath: '/api/v1/demand/orders/lines',
    stopPath: '/api/v1/demand/orders/lines/OL-1',
    itemPath: `/api/v1/demand/orders/lines/${EDIT_ID}`,
    fieldName: 'lineNo',
    fieldStatus: 400,
  },
  {
    name: '供应批次',
    submit: (request, values, editingId, reload) =>
      submitSupplyBatch({
        request,
        reload,
        values: values as SupplyBatchFormValues,
        editingId,
      }),
    stop: (request, reload) => stopEntityForTest('/api/v1/supply/batches', 'SB-1', request, reload),
    invalidValues: EMPTY_SUPPLY_BATCH_FORM,
    validValues: {
      materialId: 'M-1',
      batchNo: ' SB-1 ',
      supplyType: 'purchase-in-transit',
      qty: 100,
      expectedDate: '2027-01-01',
      sourceDocNo: ' PO-1 ',
    },
    expectedPayload: {
      materialId: 'M-1',
      batchNo: 'SB-1',
      supplyType: 'purchase-in-transit',
      qty: 100,
      expectedDate: '2027-01-01',
      sourceDocNo: 'PO-1',
    },
    collectionPath: '/api/v1/supply/batches',
    stopPath: '/api/v1/supply/batches/SB-1',
    itemPath: `/api/v1/supply/batches/${EDIT_ID}`,
    fieldName: 'sourceDocNo',
    fieldStatus: 400,
  },
];

async function stopEntityForTest(
  collectionPath: string,
  id: string,
  requester: ApiRequester,
  reload: () => void,
): Promise<WriteOutcome> {
  // 统一走与屏内相同的 stopEntity 语义（DELETE = 停用 / 软删）
  const { stopEntity } = await import('@mrp/screens/mrp/masterDataModel');
  return stopEntity({ request: requester, path: `${collectionPath}/${id}`, reload });
}

describe('① 每类实体：新增 / 编辑 / 停用表单流程（payload、刷新、错误映射）', () => {
  for (const flow of FLOWS) {
    describe(flow.name, () => {
      it('前端校验不过 → 不发请求、不刷新列表', async () => {
        const { requester, calls } = createRequester();
        const reload = vi.fn();
        const outcome = await flow.submit(requester, flow.invalidValues, null, reload);
        expect(outcome.ok).toBe(false);
        expect(outcome.error).toBeNull();
        expect(Object.keys(outcome.fieldErrors).length).toBeGreaterThan(0);
        expect(calls).toEqual([]);
        expect(reload).not.toHaveBeenCalled();
      });

      it('新增 → POST 集合路径 + 字段映射 payload；成功才 reload()', async () => {
        const { requester, calls } = createRequester();
        const reload = vi.fn();
        const outcome = await flow.submit(requester, flow.validValues, null, reload);
        expect(outcome).toEqual({ ok: true, fieldErrors: {}, error: null });
        expect(calls).toEqual([
          { path: flow.collectionPath, options: { method: 'POST', body: flow.expectedPayload } },
        ]);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it('编辑 → PUT 单条路径；成功刷新（不重复请求）', async () => {
        const { requester, calls } = createRequester();
        const reload = vi.fn();
        const outcome = await flow.submit(requester, flow.validValues, EDIT_ID, reload);
        expect(outcome).toEqual({ ok: true, fieldErrors: {}, error: null });
        expect(calls).toEqual([
          {
            path: flow.itemPath,
            options: { method: 'PUT', body: flow.expectedEditPayload ?? flow.expectedPayload },
          },
        ]);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it('停用 → DELETE 单条路径（停用 / 软删语义）；成功刷新一次', async () => {
        const { requester, calls } = createRequester();
        const reload = vi.fn();
        const outcome = await flow.stop(requester, reload);
        expect(outcome).toEqual({ ok: true, fieldErrors: {}, error: null });
        expect(calls).toEqual([{ path: flow.stopPath, options: { method: 'DELETE' } }]);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it(`400/409 details.field=${flow.fieldName} → 字段级红字（error 为 null，不刷新）`, async () => {
        const { requester } = createRequester(async () => {
          throw new ApiError(flow.collectionPath, flow.fieldStatus, 'FIELD_ERROR', '字段被服务端拒绝', {
            field: flow.fieldName,
          });
        });
        const reload = vi.fn();
        const outcome = await flow.submit(requester, flow.validValues, null, reload);
        expect(outcome.ok).toBe(false);
        expect(outcome.error).toBeNull();
        expect(outcome.fieldErrors).toEqual({ [flow.fieldName]: '字段被服务端拒绝' });
        expect(reload).not.toHaveBeenCalled();
      });

      it('403 四码 / 通用错误 → 全局 ApiError（走 CreateFormError 漏斗），不刷新', async () => {
        const { requester } = createRequester(async () => {
          throw new ApiError(flow.collectionPath, 403, 'FORBIDDEN', '无权限', {
            requiredPermission: 'write-masterdata',
          });
        });
        const reload = vi.fn();
        const outcome = await flow.submit(requester, flow.validValues, null, reload);
        expect(outcome.ok).toBe(false);
        expect(outcome.fieldErrors).toEqual({});
        expect(outcome.error?.code).toBe('FORBIDDEN');
        expect(outcome.error?.details?.requiredPermission).toBe('write-masterdata');
        expect(reload).not.toHaveBeenCalled();
      });
    });
  }
});

/* 为停用断言提供真实路径（上表 stop 用测试内 id；这里校验路径构造规则） */
describe('①b 停用路径规则（DELETE 单条路径）', () => {
  it('每个实体 DELETE 都打到各自单条路径且只发一次请求', async () => {
    const cases: readonly { name: string; stop: (r: ApiRequester, reload: () => void) => Promise<WriteOutcome>; path: string }[] = [
      { name: '物料', stop: (r, reload) => FLOWS[0]!.stop(r, reload), path: '/api/v1/master/materials/M-1' },
      { name: 'BOM 版本', stop: (r, reload) => FLOWS[1]!.stop(r, reload), path: '/api/v1/master/bom/versions/BV-1' },
      { name: 'BOM 行', stop: (r, reload) => FLOWS[2]!.stop(r, reload), path: '/api/v1/master/bom/lines/BL-1' },
      { name: '供应商', stop: (r, reload) => FLOWS[3]!.stop(r, reload), path: '/api/v1/master/partners/suppliers/SUP-1' },
      { name: '客户', stop: (r, reload) => FLOWS[4]!.stop(r, reload), path: '/api/v1/master/partners/customers/CUS-1' },
      { name: '工作日历', stop: (r, reload) => FLOWS[5]!.stop(r, reload), path: '/api/v1/master/calendar/CAL-1' },
      { name: '日历例外', stop: (r, reload) => FLOWS[6]!.stop(r, reload), path: '/api/v1/master/calendar/exceptions/CE-1' },
      { name: '预测批次', stop: (r, reload) => FLOWS[7]!.stop(r, reload), path: '/api/v1/demand/forecasts/batches/FB-1' },
      { name: '预测行', stop: (r, reload) => FLOWS[8]!.stop(r, reload), path: '/api/v1/demand/forecasts/lines/FL-1' },
      { name: '销售订单行', stop: (r, reload) => FLOWS[9]!.stop(r, reload), path: '/api/v1/demand/orders/lines/OL-1' },
      { name: '供应批次', stop: (r, reload) => FLOWS[10]!.stop(r, reload), path: '/api/v1/supply/batches/SB-1' },
    ];
    for (const c of cases) {
      const { requester, calls } = createRequester();
      const reload = vi.fn();
      const outcome = await c.stop(requester, reload);
      expect(outcome.ok, c.name).toBe(true);
      expect(calls, c.name).toEqual([{ path: c.path, options: { method: 'DELETE' } }]);
      expect(reload, c.name).toHaveBeenCalledTimes(1);
    }
  });
});

describe('①c MRP-13 录入现存批次（只新增 POST，无编辑 / 停用入口）', () => {
  it('校验不过零请求；成功 POST /api/v1/supply/batches（payload 固定 on-hand）；错误映射一致', async () => {
    const emptyReq = createRequester();
    const reload = vi.fn();
    const invalid = await submitOnHandBatch({
      request: emptyReq.requester,
      reload,
      values: EMPTY_ON_HAND_BATCH_FORM,
    });
    expect(invalid.ok).toBe(false);
    expect(Object.keys(invalid.fieldErrors).length).toBeGreaterThan(0);
    expect(emptyReq.calls).toEqual([]);
    expect(reload).not.toHaveBeenCalled();

    const okReq = createRequester();
    const ok = await submitOnHandBatch({
      request: okReq.requester,
      reload,
      values: { materialId: 'M-1', batchNo: ' OH-1 ', qty: 8 },
    });
    expect(ok).toEqual({ ok: true, fieldErrors: {}, error: null });
    expect(okReq.calls).toEqual([
      {
        path: '/api/v1/supply/batches',
        options: {
          method: 'POST',
          body: { materialId: 'M-1', batchNo: 'OH-1', supplyType: 'on-hand', qty: 8 },
        },
      },
    ]);
    expect(reload).toHaveBeenCalledTimes(1);

    const fieldReq = createRequester(async () => {
      throw new ApiError('/api/v1/supply/batches', 400, 'VALIDATION_FAILED', '数量必须大于 0', { field: 'qty' });
    });
    const fieldOutcome = await submitOnHandBatch({
      request: fieldReq.requester,
      reload,
      values: { materialId: 'M-1', batchNo: 'OH-2', qty: 1 },
    });
    expect(fieldOutcome.fieldErrors).toEqual({ qty: '数量必须大于 0' });

    const forbiddenReq = createRequester(async () => {
      throw new ApiError('/api/v1/supply/batches', 403, 'FORBIDDEN', '无权限', { requiredPermission: 'write-supply' });
    });
    const forbidden = await submitOnHandBatch({
      request: forbiddenReq.requester,
      reload,
      values: { materialId: 'M-1', batchNo: 'OH-3', qty: 1 },
    });
    expect(forbidden.error?.code).toBe('FORBIDDEN');
    expect(forbidden.fieldErrors).toEqual({});
  });
});

/* ───────────── Q2 ───────────── */

describe('② Q2：void-impact 预取 → 弹窗 N/M → 单次 DELETE；失败诚实回退', () => {
  it('fetchForecastBatchVoidImpact：GET void-impact 并解析 { batchId, willVoidCount, retainCount }', async () => {
    const { requester, calls } = createRequester(async () => ({
      batchId: 'FB-1',
      willVoidCount: 2,
      retainCount: 3,
    }));
    const impact = await fetchForecastBatchVoidImpact(requester, 'FB-1');
    expect(impact).toEqual({ batchId: 'FB-1', willVoidCount: 2, retainCount: 3 });
    expect(calls).toEqual([
      { path: '/api/v1/demand/forecasts/batches/FB-1/void-impact', options: undefined },
    ]);
  });

  it('impact 返回缺计数 / 非对象 → 判为无效响应（不编造数字）', async () => {
    for (const body of [{ batchId: 'FB-1' }, { willVoidCount: '2', retainCount: 3 }, null]) {
      const { requester } = createRequester(async () => body);
      await expect(fetchForecastBatchVoidImpact(requester, 'FB-1')).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    }
  });

  it('预取成功 → 返回 impact；失败（404/网络）→ impact=null + impactError，绝不编造 N/M', async () => {
    const ok = createRequester(async () => ({ batchId: 'FB-1', willVoidCount: 1, retainCount: 4 }));
    await expect(prefetchForecastBatchVoidImpact(ok.requester, 'FB-1')).resolves.toEqual({
      batchId: 'FB-1',
      impact: { batchId: 'FB-1', willVoidCount: 1, retainCount: 4 },
      impactError: null,
    });

    const notFound = createRequester(async () => {
      throw new ApiError('/api/v1/demand/forecasts/batches/FB-1/void-impact', 404, 'NOT_FOUND', '批次不存在或已停用');
    });
    const failed = await prefetchForecastBatchVoidImpact(notFound.requester, 'FB-1');
    expect(failed.impact).toBeNull();
    expect(failed.impactError).toContain('批次不存在或已停用');
  });

  it('停用预测批次只调一次 DELETE（不循环调停行接口），成功刷新一次', async () => {
    const { requester, calls } = createRequester();
    const reload = vi.fn();
    const outcome = await stopForecastBatch({ request: requester, batchId: 'FB-1', reload });
    expect(outcome.ok).toBe(true);
    expect(calls).toEqual([
      { path: '/api/v1/demand/forecasts/batches/FB-1', options: { method: 'DELETE' } },
    ]);
    expect(calls.some((c) => c.path.includes('/forecasts/lines'))).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('Q2 全链路：预取 impact 后确认停用 = 先 GET void-impact 再单次 DELETE', async () => {
    const { requester, calls } = createRequester(async (path, options) => {
      if (!options || options.method === undefined) {
        return { batchId: 'FB-1', willVoidCount: 1, retainCount: 2 };
      }
      return { voided: true, id: 'FB-1' };
    });
    const reload = vi.fn();
    const prefetched = await prefetchForecastBatchVoidImpact(requester, 'FB-1');
    expect(prefetched.impact).toEqual({ batchId: 'FB-1', willVoidCount: 1, retainCount: 2 });
    const outcome = await stopForecastBatch({ request: requester, batchId: 'FB-1', reload });
    expect(outcome.ok).toBe(true);
    expect(calls.map((c) => [c.options?.method ?? 'GET', c.path])).toEqual([
      ['GET', '/api/v1/demand/forecasts/batches/FB-1/void-impact'],
      ['DELETE', '/api/v1/demand/forecasts/batches/FB-1'],
    ]);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

/* ───────────── Q3 ───────────── */

describe('③ Q3：采购 / 委外提前期必填 >0；存量 0 天黄条提醒但不锁死其他字段', () => {
  const base: MaterialFormValues = {
    ...EMPTY_MATERIAL_FORM,
    code: 'M-1',
    name: '物料一',
    materialType: 'purchased',
    acquisition: 'purchase',
  };

  it('新建采购 / 委外物料：提前期缺失 / 0 / 负数 / 非数字均拦截', () => {
    expect(validateMaterialForm({ ...base, purchaseLeadTimeDays: null }).purchaseLeadTimeDays).toContain('必填');
    expect(validateMaterialForm({ ...base, purchaseLeadTimeDays: 0 }).purchaseLeadTimeDays).toContain('必须大于 0');
    expect(validateMaterialForm({ ...base, purchaseLeadTimeDays: -1 }).purchaseLeadTimeDays).toContain('必须大于 0');
    expect(validateMaterialForm({ ...base, acquisition: 'subcontract', purchaseLeadTimeDays: 0 }).purchaseLeadTimeDays).toContain('必须大于 0');
    expect(validateMaterialForm({ ...base, purchaseLeadTimeDays: 3 })).toEqual({});
  });

  it('自制物料：制造提前期必填（可为 0），采购提前期不参与校验', () => {
    const selfMade: MaterialFormValues = {
      ...base,
      acquisition: 'self-made',
      purchaseLeadTimeDays: null,
      manufacturingLeadTimeDays: null,
    };
    expect(validateMaterialForm(selfMade).manufacturingLeadTimeDays).toContain('必填');
    expect(validateMaterialForm({ ...selfMade, manufacturingLeadTimeDays: 0 })).toEqual({});
  });

  it('存量 0 天编辑：黄条提醒在场，但其它字段可保存；改提前期为 0/负数才判红', () => {
    const legacyRow: MaterialRow = {
      materialId: 'M-LEGACY',
      code: 'M-1',
      name: '历史物料',
      materialType: 'purchased',
      acquisition: 'purchase',
      baseUnit: 'PC',
      purchaseLeadTimeDays: 0,
      manufacturingLeadTimeDays: null,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
      defaultSupplierId: null,
      status: 'enabled',
    };
    const values: MaterialFormValues = {
      ...base,
      name: '改过的名称',
      purchaseLeadTimeDays: 0,
    };
    // 名称改动 + 提前期保持历史 0 → 不阻断保存
    expect(validateMaterialForm(values, { editingRow: legacyRow })).toEqual({});
    // 改提前期为负数 → 判红
    expect(validateMaterialForm({ ...values, purchaseLeadTimeDays: -2 }, { editingRow: legacyRow }).purchaseLeadTimeDays).toContain('必须大于 0');
    // 黄条提醒
    expect(legacyLeadTimeWarning('purchase', legacyRow)).toContain('历史值为 0 天');
    expect(legacyLeadTimeWarning('purchase', { ...legacyRow, purchaseLeadTimeDays: 5 })).toBeNull();
    expect(legacyLeadTimeWarning('self-made', legacyRow)).toBeNull();
  });

  it('存量 0 天编辑经 submitMaterial 不发请求判红、合法保存发 PUT 保留 0 天', async () => {
    const legacyRow: MaterialRow = {
      materialId: 'M-LEGACY',
      code: 'M-1',
      name: '历史物料',
      materialType: 'purchased',
      acquisition: 'purchase',
      baseUnit: 'PC',
      purchaseLeadTimeDays: 0,
      manufacturingLeadTimeDays: null,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
      defaultSupplierId: null,
      status: 'enabled',
    };
    const values: MaterialFormValues = { ...base, purchaseLeadTimeDays: 0 };
    const { requester, calls } = createRequester();
    await expect(
      submitMaterial({
        request: requester,
        reload: () => undefined,
        values,
        editingId: 'M-LEGACY',
        editingRow: legacyRow,
      }),
    ).resolves.toEqual({ ok: true, fieldErrors: {}, error: null });
    expect(calls[0]?.options).toMatchObject({ method: 'PUT', body: { purchaseLeadTimeDays: 0 } });
  });
});

/* ───────────── Q4 ───────────── */

describe('④ Q4：周桶周一强校验 + 同日历同日例外唯一（前端拦截 + 后端字段红字）', () => {
  it('预测行周桶：非周一 / 假日期 / 缺省拦截；周一通过', () => {
    const base: ForecastLineFormValues = {
      batchId: 'FB-1',
      materialId: 'M-1',
      weekBucketStart: '2026-12-14',
      qty: 10,
    };
    expect(validateForecastLineForm(base)).toEqual({});
    expect(validateForecastLineForm({ ...base, weekBucketStart: '2026-12-15' }).weekBucketStart).toContain('不是周一');
    expect(validateForecastLineForm({ ...base, weekBucketStart: '2026-12-20' }).weekBucketStart).toContain('不是周一');
    expect(validateForecastLineForm({ ...base, weekBucketStart: '2026-02-30' }).weekBucketStart).toContain('YYYY-MM-DD');
    expect(validateForecastLineForm({ ...base, weekBucketStart: '' }).weekBucketStart).toContain('必填');
  });

  it('预测行非周一：submitForecastLine 前端拦截、零请求；后端 400 field=weekBucketStart 落字段红字', async () => {
    const base: ForecastLineFormValues = {
      batchId: 'FB-1',
      materialId: 'M-1',
      weekBucketStart: '2026-12-15',
      qty: 10,
    };
    const { requester, calls } = createRequester();
    const reload = vi.fn();
    const res = await submitForecastLine({ request: requester, reload, values: base, editingId: null });
    expect(res.ok).toBe(false);
    expect(res.fieldErrors.weekBucketStart).toContain('不是周一');
    expect(calls).toEqual([]);
    expect(reload).not.toHaveBeenCalled();

    const server = createRequester(async () => {
      throw new ApiError('/api/v1/demand/forecasts/lines', 400, 'VALIDATION_FAILED', '周桶起始日不是周一', {
        field: 'weekBucketStart',
      });
    });
    const res2 = await submitForecastLine({
      request: server.requester,
      reload,
      values: { ...base, weekBucketStart: '2026-12-14' },
      editingId: null,
    });
    expect(res2.ok).toBe(false);
    expect(res2.error).toBeNull();
    expect(res2.fieldErrors).toEqual({ weekBucketStart: '周桶起始日不是周一' });
    expect(reload).not.toHaveBeenCalled();
  });

  it('日历例外同日历同日重复：前端拦截零请求；编辑自身放行；不同日历放行', async () => {
    const existing = [
      { exceptionId: 'CE-1', calendarId: 'CAL-1', date: '2027-02-05', isWorkingDay: false, name: '春节' },
    ];
    const values: CalendarExceptionFormValues = {
      calendarId: 'CAL-1',
      date: '2027-02-05',
      isWorkingDay: true,
      name: '调休',
    };
    expect(validateCalendarExceptionForm(values, { exceptions: existing }).date).toContain('已存在活动例外日');
    expect(
      validateCalendarExceptionForm(values, {
        exceptions: existing,
        editingRow: existing[0],
      }),
    ).toEqual({});
    expect(
      validateCalendarExceptionForm({ ...values, calendarId: 'CAL-2' }, { exceptions: existing }),
    ).toEqual({});

    const { requester, calls } = createRequester();
    const reload = vi.fn();
    const res = await submitCalendarException({
      request: requester,
      reload,
      values,
      editingId: null,
      exceptions: existing,
    });
    expect(res.ok).toBe(false);
    expect(res.fieldErrors.date).toContain('已存在活动例外日');
    expect(calls).toEqual([]);
    expect(reload).not.toHaveBeenCalled();
  });

  it('日历例外后端 409 field=date → 日期字段红字（不刷新）', async () => {
    const { requester } = createRequester(async () => {
      throw new ApiError('/api/v1/master/calendar/exceptions', 409, 'CONFLICT', '已存在活动例外日', {
        field: 'date',
        calendarId: 'CAL-1',
        date: '2027-02-05',
      });
    });
    const reload = vi.fn();
    const res = await submitCalendarException({
      request: requester,
      reload,
      values: { calendarId: 'CAL-1', date: '2027-02-05', isWorkingDay: false, name: '春节' },
      editingId: null,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBeNull();
    expect(res.fieldErrors).toEqual({ date: '已存在活动例外日' });
    expect(reload).not.toHaveBeenCalled();
  });
});

/* ───────────── Q5 ───────────── */

describe('⑤ Q5：编码 trim / 非空 / ≤64 / 组织内唯一；BOM 自引用与替代料拦截', () => {
  it('validateCodeField：trim、非空、≤64、组织内唯一（编辑自身不算重复）', () => {
    expect(validateCodeField('   ', '物料编码')).toBe('物料编码必填。');
    expect(validateCodeField('A'.repeat(CODE_MAX_LENGTH + 1), '物料编码')).toContain('不得超过 64');
    expect(validateCodeField('A'.repeat(CODE_MAX_LENGTH), '物料编码')).toBe('');
    expect(validateCodeField(' M-1 ', '物料编码', { existingCodes: ['M-1'] })).toContain('已存在');
    expect(validateCodeField(' M-1 ', '物料编码', { existingCodes: ['M-1'], currentCode: 'M-1' })).toBe('');
    expect(validateCodeField(' M-2 ', '物料编码', { existingCodes: ['M-1'] })).toBe('');
  });

  it('物料 / 供应商 / 客户 / 日历 / 预测批次 / 供应批次：前端唯一性拦截，零请求', async () => {
    const cases: readonly {
      name: string;
      run: (requester: ApiRequester, reload: () => void) => Promise<WriteOutcome>;
    }[] = [
      {
        name: '物料',
        run: (requester, reload) =>
          submitMaterial({
            request: requester,
            reload,
            editingId: null,
            materials: [
              {
                materialId: 'M-1',
                code: 'M-1',
                name: '一',
                materialType: 'purchased',
                acquisition: 'purchase',
                baseUnit: 'PC',
                purchaseLeadTimeDays: 1,
                manufacturingLeadTimeDays: null,
                safetyStock: 0,
                minOrderQty: 0,
                packMultiple: 0,
                fixedLot: 0,
                defaultSupplierId: null,
                status: 'enabled',
              },
            ],
            values: { ...EMPTY_MATERIAL_FORM, code: ' M-1 ', name: '二', purchaseLeadTimeDays: 1 },
          }),
      },
      {
        name: '供应商',
        run: (requester, reload) =>
          submitSupplier({
            request: requester,
            reload,
            editingId: null,
            suppliers: [{ supplierId: 'S-1', code: 'S-1', name: '一', status: 'active' }],
            values: { code: ' S-1 ', name: '二' },
          }),
      },
      {
        name: '客户',
        run: (requester, reload) =>
          submitCustomer({
            request: requester,
            reload,
            editingId: null,
            customers: [{ customerId: 'C-1', code: 'C-1', name: '一', priority: 1 }],
            values: { code: ' C-1 ', name: '二', priority: 1 },
          }),
      },
      {
        name: '日历',
        run: (requester, reload) =>
          submitCalendar({
            request: requester,
            reload,
            editingId: null,
            calendars: [{ calendarId: 'CAL-1', code: 'CAL-1', name: '一' }],
            values: {
              code: ' CAL-1 ',
              name: '二',
              defaultWorkingDays: [true, true, true, true, true, false, false],
            },
          }),
      },
      {
        name: '预测批次',
        run: (requester, reload) =>
          submitForecastBatch({
            request: requester,
            reload,
            editingId: null,
            batches: [{ batchId: 'FB-1', batchNo: 'FB-1', source: 'excel', sourceBatch: null }],
            values: { batchNo: ' FB-1 ', source: 'excel', sourceBatch: '' },
          }),
      },
      {
        name: '供应批次',
        run: (requester, reload) =>
          submitSupplyBatch({
            request: requester,
            reload,
            editingId: null,
            batches: [
              {
                batchId: 'SB-1',
                materialId: 'M-1',
                batchNo: 'SB-1',
                supplyType: 'on-hand',
                qty: 1,
                expectedDate: null,
                sourceDocNo: null,
              },
            ],
            values: { ...EMPTY_SUPPLY_BATCH_FORM, materialId: 'M-1', batchNo: ' SB-1 ', qty: 1 },
          }),
      },
      {
        name: '现存批次',
        run: (requester, reload) =>
          submitOnHandBatch({
            request: requester,
            reload,
            onHandBatches: [
              {
                batchId: 'SB-1',
                materialId: 'M-1',
                batchNo: 'OH-1',
                supplyType: 'on-hand',
                qty: 1,
                expectedDate: null,
                sourceDocNo: null,
              },
            ],
            values: { materialId: 'M-1', batchNo: ' OH-1 ', qty: 1 },
          }),
      },
      {
        name: 'BOM 版本（同父件下版本号唯一）',
        run: (requester, reload) =>
          submitBomVersion({
            request: requester,
            reload,
            editingId: null,
            versions: [
              {
                versionId: 'BV-1',
                parentMaterialId: 'M-1',
                versionNo: 'A',
                effectiveFrom: '2026-01-01',
                effectiveTo: null,
              },
            ],
            values: { parentMaterialId: 'M-1', versionNo: ' A ', effectiveFrom: '2026-02-01', effectiveTo: '' },
          }),
      },
    ];
    for (const c of cases) {
      const { requester, calls } = createRequester();
      const reload = vi.fn();
      const outcome = await c.run(requester, reload);
      expect(outcome.ok, c.name).toBe(false);
      expect(outcome.fieldErrors, c.name).toBeTruthy();
      expect(calls, c.name).toEqual([]);
      expect(reload, c.name).not.toHaveBeenCalled();
    }
  });

  it('BOM 前端拦截「子件=父件」「替代料=子件」', () => {
    const versions = [
      {
        versionId: 'BV-1',
        parentMaterialId: 'M-PARENT',
        versionNo: 'A',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      },
    ];
    const materials = [
      { materialId: 'M-PARENT', code: 'P', name: '父件' },
      { materialId: 'M-CHILD', code: 'C', name: '子件' },
    ];
    const base: BomLineFormValues = {
      versionId: 'BV-1',
      childMaterialId: 'M-PARENT',
      usage: 1,
      scrapRate: 0,
      substituteMaterialId: '',
      substituteRatio: null,
    };
    expect(validateBomLineForm(base, { versions, materials }).childMaterialId).toContain('不能与父件物料相同');
    expect(
      validateBomLineForm(
        { ...base, childMaterialId: 'M-CHILD', substituteMaterialId: 'M-CHILD' },
        { versions, materials },
      ).substituteMaterialId,
    ).toContain('不能与子件物料相同');
    expect(
      validateBomLineForm(
        { ...base, childMaterialId: 'M-CHILD', substituteMaterialId: '' },
        { versions, materials },
      ),
    ).toEqual({});
  });

  it('启用物料 / 启用供应商：PUT 完整行并带目标状态（可逆停用留列表可启用）', async () => {
    const materialRow: MaterialRow = {
      materialId: 'M-1',
      code: 'M-1',
      name: '物料一',
      materialType: 'purchased',
      acquisition: 'purchase',
      baseUnit: 'PC',
      purchaseLeadTimeDays: 5,
      manufacturingLeadTimeDays: null,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      fixedLot: 0,
      defaultSupplierId: null,
      status: 'disabled',
    };
    const { requester, calls } = createRequester();
    const reload = vi.fn();
    const res = await enableMaterial(requester, materialRow, reload);
    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      {
        path: '/api/v1/master/materials/M-1',
        options: {
          method: 'PUT',
          body: {
            code: 'M-1',
            name: '物料一',
            materialType: 'purchased',
            acquisition: 'purchase',
            baseUnit: 'PC',
            safetyStock: 0,
            minOrderQty: 0,
            packMultiple: 0,
            fixedLot: 0,
            purchaseLeadTimeDays: 5,
            status: 'enabled',
          },
        },
      },
    ]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(buildMaterialPayload({ ...EMPTY_MATERIAL_FORM, code: ' X ', name: 'Y', purchaseLeadTimeDays: 2 }, null).code).toBe('X');
  });

  it('MRP-13 现存批次 payload 固定 supplyType=on-hand，仅物料 / 批次号 / 数量', () => {
    expect(buildOnHandBatchPayload({ materialId: ' M-1 ', batchNo: ' OH-1 ', qty: 6 })).toEqual({
      materialId: 'M-1',
      batchNo: 'OH-1',
      supplyType: 'on-hand',
      qty: 6,
    });
  });
});

describe('A-1 · BOM 行偏置期的表单校验与空值口径', () => {
  const base = { versionId: 'BV-1', childMaterialId: 'M-CHILD', usage: 2, scrapRate: 0, substituteMaterialId: '', substituteRatio: null };

  it('留空 / 0 都是合法值（= 不启用），与迁移默认值同义', async () => {
    const { validateBomLineForm } = await import('@mrp/screens/mrp/masterDataModel');
    expect(validateBomLineForm({ ...base, offsetDays: null })).toEqual({});
    expect(validateBomLineForm({ ...base, offsetDays: 0 })).toEqual({});
    expect(validateBomLineForm({ ...base, offsetDays: -12 })).toEqual({});
  });

  it('非整数与超 ±3650 被判红并落在 offsetDays 字段上（与服务端 parseBomLine 同护栏）', async () => {
    const { validateBomLineForm, BOM_OFFSET_DAYS_RANGE } = await import('@mrp/screens/mrp/masterDataModel');
    expect(Object.keys(validateBomLineForm({ ...base, offsetDays: 1.5 }))).toContain('offsetDays');
    expect(Object.keys(validateBomLineForm({ ...base, offsetDays: BOM_OFFSET_DAYS_RANGE.max + 1 }))).toContain('offsetDays');
    expect(Object.keys(validateBomLineForm({ ...base, offsetDays: BOM_OFFSET_DAYS_RANGE.min - 1 }))).toContain('offsetDays');
    expect(validateBomLineForm({ ...base, offsetDays: BOM_OFFSET_DAYS_RANGE.max })).toEqual({});
  });

  it('行转表单：库里缺 offsetDays（旧数据）回落 0，不让界面出现 undefined', async () => {
    const { bomLineToFormValues } = await import('@mrp/screens/mrp/masterDataModel');
    const form = bomLineToFormValues({
      lineId: 'BL-1',
      versionId: 'BV-1',
      childMaterialId: 'M-CHILD',
      usage: 2,
      scrapRate: 0,
      substituteMaterialId: null,
    });
    expect(form.offsetDays).toBe(0);
  });
});
