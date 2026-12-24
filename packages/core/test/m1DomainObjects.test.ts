/**
 * M1 · A-1 —— 主数据与供应批次领域对象单测（PRD 4.1 / 4.4 / 5.5.2 / 7.6）。
 *
 * 改造前 `domain/masterdata/` 只有 `types.ts`（裸接口），`domain/supply/` 是空目录：
 * 「谁负责校验、谁负责选版本、谁负责判工作日」无主，判定散落在接入层与内核私有函数里。
 * 本文件钉住三块补齐后的领域能力：
 *  ① **物料值对象**：编码 / 名称 / 计量单位必填，类型与取得方式在枚举内，
 *     提前期按取得方式必填，数量型字段非负（0 = 未配置），采购件无默认供应商是**提示级**；
 *     停用物料不参与运算（4.1）。
 *  ② **工作日历**：例外优先于默认逐日配置，默认逐日配置优先于「周一至周五」兜底；
 *     **倒排必须应用日历例外**（7.6，演示库差异 4 个工作日）；
 *     默认工作日至少一天为真，否则倒排无解（配置期就拦住）。
 *  ③ **供应批次**：在途与在制的「预计到货日 / 来源单号」条件必填（5.5.2）；
 *     预计入库 = 采购在途 + 生产在制，**内部已确认计划不计入预计入库**，
 *     但计入齐套供应（7.5）—— 两个口径不得混用。
 */
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors/codes';
import type { CalendarException, Material, WorkCalendar } from '../src/domain/masterdata/types';
import {
  ACQUISITION_LABELS,
  ACQUISITION_METHODS,
  MATERIAL_STATUSES,
  MATERIAL_TYPES,
  MATERIAL_TYPE_LABELS,
  assertMaterialValid,
  hasLotConstraints,
  indexMaterialsByCode,
  isMaterialValid,
  isPlannable,
  isSupplierAvailable,
  lotConstraintsOf,
  plannableMaterials,
  requiresSupplier,
  requiredLeadTimeField,
  validateMaterial,
} from '../src/domain/masterdata/material';
import {
  DEFAULT_WORKING_DAYS,
  WEEKDAY_LABELS,
  assertWorkCalendarValid,
  classifyExceptions,
  effectiveException,
  isCalendarWorkingDay,
  latestOrderDateFor,
  toEngineCalendar,
  validateWorkCalendar,
  weekdayIndex,
  workingDaysBetween,
} from '../src/domain/masterdata/workCalendar';
import {
  SUPPLY_TYPE_LABELS,
  SUPPLY_TYPES,
  assertSupplyBatchValid,
  batchTotalsByMaterial,
  countsAsExpectedReceipt,
  countsAsKittingSupply,
  expectedReceiptQty,
  kittingSupplyQty,
  requiresExpectedDate,
  requiresSourceDocNo,
  sumSupplyByType,
  validateSupplyBatch,
  type SupplyBatch,
} from '../src/domain/supply/supplyBatch';

/* ─────────────  fixtures  ───────────── */

function material(overrides: Partial<Material> = {}): Material {
  return {
    materialId: 'M-1',
    orgId: 'ORG-A',
    code: 'PCB-A',
    name: '大灯驱动板',
    materialType: 'semi-finished',
    acquisition: 'self-made',
    baseUnit: 'PCS',
    purchaseLeadTimeDays: null,
    manufacturingLeadTimeDays: 5,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: false,
    status: 'enabled',
    ...overrides,
  };
}

function calendar(overrides: Partial<WorkCalendar> = {}): WorkCalendar {
  return {
    calendarId: 'CAL-STD',
    orgId: 'ORG-A',
    code: 'CAL-STD',
    name: '标准日历',
    isSample: false,
    ...overrides,
  };
}

function exception(overrides: Partial<CalendarException> = {}): CalendarException {
  return {
    exceptionId: 'EX-1',
    calendarId: 'CAL-STD',
    date: '2026-12-11',
    isWorkingDay: false,
    name: '法定节假日',
    isSample: false,
    ...overrides,
  };
}

function batch(overrides: Partial<SupplyBatch> = {}): SupplyBatch {
  return {
    batchId: 'B-1',
    organizationId: 'ORG-A',
    materialId: 'M-1',
    batchNo: 'BN-001',
    supplyType: 'on-hand',
    qty: 10,
    expectedDate: null,
    sourceDocNo: null,
    isSample: false,
    ...overrides,
  };
}

/* ───────────── 1 · 物料值对象 ───────────── */

describe('物料值对象（PRD 4.1 / 8.3）', () => {
  it('枚举与标签用 PRD 原词', () => {
    expect([...MATERIAL_TYPES]).toEqual(['finished', 'semi-finished', 'purchased']);
    expect([...ACQUISITION_METHODS]).toEqual(['self-made', 'purchase', 'subcontract']);
    expect([...MATERIAL_STATUSES]).toEqual(['enabled', 'disabled']);
    expect(MATERIAL_TYPE_LABELS).toEqual({ finished: '成品', 'semi-finished': '半成品', purchased: '采购件' });
    expect(ACQUISITION_LABELS).toEqual({ 'self-made': '自制', purchase: '采购', subcontract: '委外' });
  });

  it('合规自制件零违规', () => {
    expect(validateMaterial(material())).toEqual([]);
    expect(isMaterialValid(material())).toBe(true);
    expect(() => assertMaterialValid(material())).not.toThrow();
  });

  it('必填项与枚举违规逐条报出（不短路）', () => {
    const issues = validateMaterial(
      material({
        code: '  ',
        name: '',
        baseUnit: '',
        materialType: 'unknown' as Material['materialType'],
        acquisition: 'rent' as Material['acquisition'],
        status: 'archived' as Material['status'],
      }),
    );
    expect(issues.map((i) => `${i.field}:${i.code}`)).toEqual([
      'code:REQUIRED',
      'name:REQUIRED',
      'baseUnit:REQUIRED',
      'materialType:ENUM',
      'acquisition:ENUM',
      'status:ENUM',
    ]);
  });

  it('编码组织内唯一（8.3），自身占用不算重复', () => {
    const dup = validateMaterial(material(), { existingCodes: ['PCB-A', 'PCB-B'] });
    expect(dup.map((i) => i.code)).toContain('DUPLICATE');
    // 校验自身时排除自己
    expect(validateMaterial(material(), { existingCodes: ['PCB-A'], selfCode: 'PCB-A' })).toEqual([]);
  });

  it('提前期按取得方式必填：自制→制造，采购/委外→采购', () => {
    expect(requiredLeadTimeField('self-made')).toBe('manufacturingLeadTimeDays');
    expect(requiredLeadTimeField('purchase')).toBe('purchaseLeadTimeDays');
    expect(requiredLeadTimeField('subcontract')).toBe('purchaseLeadTimeDays');

    expect(
      validateMaterial(material({ acquisition: 'purchase', manufacturingLeadTimeDays: 5 })).map((i) => i.field),
    ).toContain('purchaseLeadTimeDays');
    expect(validateMaterial(material({ acquisition: 'purchase', purchaseLeadTimeDays: 7 })).filter((i) => i.code !== 'NO_SUPPLIER')).toEqual([]);
    expect(validateMaterial(material({ acquisition: 'self-made', manufacturingLeadTimeDays: -1 })).map((i) => i.code)).toContain('NEGATIVE');
  });

  it('数量型字段非负（0 = 未配置）', () => {
    expect(validateMaterial(material({ safetyStock: -1, packMultiple: -2 })).map((i) => i.field)).toEqual([
      'safetyStock',
      'packMultiple',
    ]);
    expect(hasLotConstraints(material())).toBe(false);
    expect(hasLotConstraints(material({ minOrderQty: 100 }))).toBe(true);
    expect(hasLotConstraints(material({ packMultiple: 30 }))).toBe(true);
    expect(hasLotConstraints(material({ fixedLot: 50 }))).toBe(true);
    expect(lotConstraintsOf(material({ safetyStock: 5, minOrderQty: 100, packMultiple: 30, fixedLot: 50 }))).toEqual({
      minOrderQty: 100,
      packMultiple: 30,
      fixedLot: 50,
      safetyStock: 5,
    });
  });

  it('采购 / 委外件无默认供应商是**提示级**：不阻断保存，但会进运算问题清单', () => {
    const issues = validateMaterial(material({ acquisition: 'purchase', purchaseLeadTimeDays: 7 }));
    expect(issues.map((i) => `${i.field}:${i.code}`)).toEqual(['defaultSupplierId:NO_SUPPLIER']);
    // 提示级不算阻断
    expect(isMaterialValid(material({ acquisition: 'purchase', purchaseLeadTimeDays: 7 }))).toBe(true);
    expect(() => assertMaterialValid(material({ acquisition: 'purchase', purchaseLeadTimeDays: 7 }))).not.toThrow();
    // 维护了供应商 → 零违规
    expect(validateMaterial(material({ acquisition: 'purchase', purchaseLeadTimeDays: 7, defaultSupplierId: 'S-1' }))).toEqual([]);
    // 采购与委外件需要供应商，自制件不需要
    expect(requiresSupplier(material({ acquisition: 'purchase', purchaseLeadTimeDays: 7 }))).toBe(true);
    expect(requiresSupplier(material({ acquisition: 'subcontract', purchaseLeadTimeDays: 7 }))).toBe(true);
    expect(requiresSupplier(material({ acquisition: 'self-made', manufacturingLeadTimeDays: 5 }))).toBe(false);
  });

  it('停用物料不参与运算（4.1）；编码索引保留第一条并报重复', () => {
    expect(isPlannable(material())).toBe(true);
    expect(isPlannable(material({ status: 'disabled' }))).toBe(false);
    const list = [material(), material({ materialId: 'M-2', status: 'disabled' }), material({ materialId: 'M-3' })];
    expect(plannableMaterials(list).map((m) => m.materialId)).toEqual(['M-1', 'M-3']);

    const { byCode, duplicates } = indexMaterialsByCode([
      material({ materialId: 'M-1', code: 'SAME' }),
      material({ materialId: 'M-2', code: 'SAME' }),
      material({ materialId: 'M-3', code: 'OTHER' }),
    ]);
    expect([...byCode.keys()]).toEqual(['SAME', 'OTHER']);
    expect(duplicates).toEqual(['SAME']);
    expect(byCode.get('SAME')!.materialId).toBe('M-1');
  });

  it('供应商状态：只有「合作中」可用（主数据就绪校验口径）', () => {
    expect(isSupplierAvailable('active')).toBe(true);
    expect(isSupplierAvailable('suspended')).toBe(false);
    expect(isSupplierAvailable('blacklisted')).toBe(false);
  });
});

/* ───────────── 2 · 工作日历 ───────────── */

describe('工作日历（PRD 4.4 / 7.6）', () => {
  const spec = { calendar: calendar(), exceptions: [] as readonly CalendarException[] };

  it('默认周一至周五为工作日；周末非工作日', () => {
    expect([...DEFAULT_WORKING_DAYS]).toEqual([true, true, true, true, true, false, false]);
    expect(WEEKDAY_LABELS).toEqual(['周一', '周二', '周三', '周四', '周五', '周六', '周日']);
    // 2026-12-14 周一 … 2026-12-13 周日
    expect(isCalendarWorkingDay(spec, '2026-12-14')).toBe(true);
    expect(isCalendarWorkingDay(spec, '2026-12-11')).toBe(true);
    expect(isCalendarWorkingDay(spec, '2026-12-12')).toBe(false);
    expect(isCalendarWorkingDay(spec, '2026-12-13')).toBe(false);
    expect(weekdayIndex('2026-12-14')).toBe(0);
    expect(weekdayIndex('2026-12-13')).toBe(6);
  });

  it('例外优先于默认配置：法定节假日置非工作日、调休上班置工作日（4.4）', () => {
    const holiday = { ...spec, exceptions: [exception({ date: '2026-12-11', name: '法定节假日', isWorkingDay: false })] };
    expect(isCalendarWorkingDay(holiday, '2026-12-11')).toBe(false);

    const makeUp = { ...spec, exceptions: [exception({ exceptionId: 'EX-2', date: '2026-12-12', name: '调休上班', isWorkingDay: true })] };
    expect(isCalendarWorkingDay(makeUp, '2026-12-12')).toBe(true);
  });

  it('同一日期多条例外取**后录入**的一条', () => {
    const both = [
      exception({ exceptionId: 'EX-1', date: '2026-12-12', isWorkingDay: false, name: '先录入：放假' }),
      exception({ exceptionId: 'EX-2', date: '2026-12-12', isWorkingDay: true, name: '后录入：调休上班' }),
    ];
    expect(effectiveException(both, '2026-12-12')!.exceptionId).toBe('EX-2');
    expect(effectiveException(both, '2026-12-11')).toBeNull();
    expect(isCalendarWorkingDay({ ...spec, exceptions: both }, '2026-12-12')).toBe(true);
  });

  it('倒排必须应用日历例外（7.6：演示库差异 4 个工作日）', () => {
    // 2026-12-14 周一；提前期 2 个工作日 → 跳过周末 → 2026-12-10 周四
    expect(latestOrderDateFor(spec, '2026-12-14', 2)).toBe('2026-12-10');
    expect(latestOrderDateFor(spec, '2026-12-14', 0)).toBe('2026-12-14');

    // 12-11（周五）放假 → 再多回推一天 → 2026-12-09 周三
    const holiday = { ...spec, exceptions: [exception({ date: '2026-12-11' })] };
    expect(latestOrderDateFor(holiday, '2026-12-14', 2)).toBe('2026-12-09');

    // 12-12（周六）调休上班 → 12-13 周日仍休、12-12 上班、12-11 休 → 2026-12-10 周四
    const mixed = {
      ...spec,
      exceptions: [exception({ date: '2026-12-11', isWorkingDay: false }), exception({ exceptionId: 'EX-2', date: '2026-12-12', isWorkingDay: true, name: '调休上班' })],
    };
    expect(latestOrderDateFor(mixed, '2026-12-14', 2)).toBe('2026-12-10');
  });

  it('默认逐日配置优先于「周一至周五」兜底；全为否 → 配置期拦住（倒排无解）', () => {
    const allWorking = { ...spec, defaultWorkingDays: [true, true, true, true, true, true, true] };
    expect(isCalendarWorkingDay(allWorking, '2026-12-13')).toBe(true);
    // 7 天全上 → 提前期 2 就是前两个自然日
    expect(latestOrderDateFor(allWorking, '2026-12-14', 2)).toBe('2026-12-12');

    const none = { ...spec, defaultWorkingDays: [false, false, false, false, false, false, false] };
    const issues = validateWorkCalendar({ ...spec, defaultWorkingDays: none.defaultWorkingDays });
    expect(issues.map((i) => `${i.field}:${i.code}`)).toContain('defaultWorkingDays:NO_WORKING_DAY');
    expect(() => assertWorkCalendarValid({ ...spec, defaultWorkingDays: none.defaultWorkingDays })).toThrow(DomainError);

    const short = validateWorkCalendar({ ...spec, defaultWorkingDays: [true, true, true] });
    expect(short.map((i) => `${i.field}:${i.code}`)).toContain('defaultWorkingDays:LENGTH');
  });

  it('转内核形态：例外 + 默认逐日配置一起带上（不复制判定逻辑）', () => {
    const engine = toEngineCalendar({ ...spec, exceptions: [exception()], defaultWorkingDays: DEFAULT_WORKING_DAYS });
    expect(engine.exceptions.get('2026-12-11')).toBe(false);
    expect(engine.defaultWorkingDays).toEqual([...DEFAULT_WORKING_DAYS]);
    // 缺省时不带该字段 → 内核按「周一至周五」兜底（改造前口径）
    expect(toEngineCalendar(spec).defaultWorkingDays).toBeUndefined();
  });

  it('工作日数与例外分类', () => {
    // 12-14（周一）→ 12-18（周五）：中间 15/16/17/18 四个工作日
    expect(workingDaysBetween(spec, '2026-12-14', '2026-12-18')).toBe(4);
    expect(workingDaysBetween({ ...spec, exceptions: [exception({ date: '2026-12-16' })] }, '2026-12-14', '2026-12-18')).toBe(3);

    const { holidays, makeUpWorkdays } = classifyExceptions([
      exception({ exceptionId: 'E1', isWorkingDay: false }),
      exception({ exceptionId: 'E2', isWorkingDay: true }),
      exception({ exceptionId: 'E3', isWorkingDay: false }),
    ]);
    expect(holidays.map((e) => e.exceptionId)).toEqual(['E1', 'E3']);
    expect(makeUpWorkdays.map((e) => e.exceptionId)).toEqual(['E2']);
  });

  it('日历必填项、组织内唯一、例外孤儿与重复日期', () => {
    expect(validateWorkCalendar({ calendar: calendar({ code: '', name: '', orgId: '' }), exceptions: [] }).map((i) => i.field)).toEqual([
      'code',
      'name',
      'orgId',
    ]);
    expect(
      validateWorkCalendar({ calendar: calendar(), exceptions: [] }, { existingCodes: ['CAL-STD'] }).map((i) => i.code),
    ).toContain('DUPLICATE');
    expect(
      validateWorkCalendar({ calendar: calendar(), exceptions: [] }, { existingCodes: ['CAL-STD'], selfCode: 'CAL-STD' }),
    ).toEqual([]);

    const orphan = validateWorkCalendar({
      calendar: calendar(),
      exceptions: [exception({ calendarId: 'CAL-OTHER' })],
    }).map((i) => `${i.field}:${i.code}`);
    expect(orphan).toContain('exceptions:ORPHAN');

    const dupDate = validateWorkCalendar({
      calendar: calendar(),
      exceptions: [exception({ exceptionId: 'E1' }), exception({ exceptionId: 'E2' })],
    }).map((i) => i.code);
    expect(dupDate).toContain('DUPLICATE_DATE');
    // 重复日期是**提示级**：不阻断
    expect(() =>
      assertWorkCalendarValid({
        calendar: calendar(),
        exceptions: [exception({ exceptionId: 'E1' }), exception({ exceptionId: 'E2' })],
      }),
    ).not.toThrow();

    expect(
      validateWorkCalendar({ calendar: calendar(), exceptions: [exception({ date: '20261211' })] }).map((i) => i.code),
    ).toContain('DATE_FORMAT');
    expect(
      validateWorkCalendar({ calendar: calendar(), exceptions: [exception({ name: '' })] }).map((i) => i.code),
    ).toContain('REQUIRED');
  });
});

/* ───────────── 3 · 供应批次 ───────────── */

describe('供应批次（PRD 5.5.2 / 5.7.4 / 7.5）', () => {
  it('四类供应类型与中文标签（PRD 原词）', () => {
    expect([...SUPPLY_TYPES]).toEqual(['on-hand', 'purchase-in-transit', 'production-wip', 'internal-confirmed-plan']);
    expect(SUPPLY_TYPE_LABELS).toEqual({
      'on-hand': '现存',
      'purchase-in-transit': '采购在途',
      'production-wip': '生产在制',
      'internal-confirmed-plan': '内部已确认计划',
    });
  });

  it('在途与在制的「预计到货日 / 来源单号」条件必填（5.5.2）', () => {
    for (const type of ['purchase-in-transit', 'production-wip'] as const) {
      expect(requiresExpectedDate(type), type).toBe(true);
      expect(requiresSourceDocNo(type), type).toBe(true);
      const issues = validateSupplyBatch(batch({ supplyType: type }));
      expect(issues.map((i) => `${i.field}:${i.code}`)).toEqual([
        'expectedDate:CONDITIONAL_REQUIRED',
        'sourceDocNo:CONDITIONAL_REQUIRED',
      ]);
      expect(() => assertSupplyBatchValid(batch({ supplyType: type }))).toThrow(DomainError);
      // 补齐后零违规
      expect(
        validateSupplyBatch(batch({ supplyType: type, expectedDate: '2026-12-20', sourceDocNo: 'PO-1' })),
      ).toEqual([]);
    }
    // 现存与内部已确认计划不要求
    for (const type of ['on-hand', 'internal-confirmed-plan'] as const) {
      expect(requiresExpectedDate(type), type).toBe(false);
      expect(requiresSourceDocNo(type), type).toBe(false);
      expect(validateSupplyBatch(batch({ supplyType: type })), type).toEqual([]);
    }
  });

  it('批次号唯一、类型在枚举内、数量非负', () => {
    expect(validateSupplyBatch(batch({ batchNo: '' })).map((i) => i.code)).toContain('REQUIRED');
    expect(
      validateSupplyBatch(batch({ batchNo: 'BN-001' }), { existingBatchNos: ['BN-001'] }).map((i) => i.code),
    ).toContain('DUPLICATE');
    expect(
      validateSupplyBatch(batch(), { existingBatchNos: ['BN-001'], selfBatchNo: 'BN-001' }),
    ).toEqual([]);
    expect(
      validateSupplyBatch(batch({ supplyType: 'gift' as SupplyBatch['supplyType'] })).map((i) => i.code),
    ).toContain('ENUM');
    expect(validateSupplyBatch(batch({ qty: -5 })).map((i) => `${i.field}:${i.code}`)).toContain('qty:NEGATIVE');
    expect(validateSupplyBatch(batch({ organizationId: '', materialId: '' })).map((i) => i.field)).toEqual([
      'organizationId',
      'materialId',
    ]);
  });

  it('**预计入库**只含采购在途与生产在制；内部已确认计划**不计入**（5.5.1 / 5.5.2）', () => {
    expect(countsAsExpectedReceipt('on-hand')).toBe(false);
    expect(countsAsExpectedReceipt('purchase-in-transit')).toBe(true);
    expect(countsAsExpectedReceipt('production-wip')).toBe(true);
    expect(countsAsExpectedReceipt('internal-confirmed-plan')).toBe(false);

    const batches = [
      batch({ batchId: 'B1', supplyType: 'on-hand', qty: 100 }),
      batch({ batchId: 'B2', supplyType: 'purchase-in-transit', qty: 30, expectedDate: '2026-12-20', sourceDocNo: 'PO-1' }),
      batch({ batchId: 'B3', supplyType: 'production-wip', qty: 20, expectedDate: '2026-12-22', sourceDocNo: 'MO-1' }),
      batch({ batchId: 'B4', supplyType: 'internal-confirmed-plan', qty: 50 }),
    ];
    expect(expectedReceiptQty(batches)).toBe(50);
    expect(expectedReceiptQty(batches, 'M-1')).toBe(50);
    expect(expectedReceiptQty(batches, 'M-OTHER')).toBe(0);
  });

  it('**齐套供应**含四类（7.5），与预计入库口径不得混用', () => {
    expect(countsAsKittingSupply('on-hand')).toBe(true);
    expect(countsAsKittingSupply('internal-confirmed-plan')).toBe(true);
    const batches = [
      batch({ batchId: 'B1', supplyType: 'on-hand', qty: 100 }),
      batch({ batchId: 'B2', supplyType: 'purchase-in-transit', qty: 30, expectedDate: '2026-12-20', sourceDocNo: 'PO-1' }),
      batch({ batchId: 'B3', supplyType: 'production-wip', qty: 20, expectedDate: '2026-12-22', sourceDocNo: 'MO-1' }),
      batch({ batchId: 'B4', supplyType: 'internal-confirmed-plan', qty: 50 }),
    ];
    expect(kittingSupplyQty(batches)).toBe(200);
    expect(sumSupplyByType(batches, 'on-hand')).toBe(100);
    expect(sumSupplyByType(batches, 'internal-confirmed-plan')).toBe(50);
    expect(sumSupplyByType(batches, 'purchase-in-transit')).toBe(30);
  });

  it('按物料分组核对「批次数量之和 == 该行预计入库」（5.7.4）', () => {
    const batches = [
      batch({ batchId: 'B1', materialId: 'M-1', supplyType: 'purchase-in-transit', qty: 30, expectedDate: '2026-12-20', sourceDocNo: 'PO-1' }),
      batch({ batchId: 'B2', materialId: 'M-1', supplyType: 'production-wip', qty: 20, expectedDate: '2026-12-22', sourceDocNo: 'MO-1' }),
      batch({ batchId: 'B3', materialId: 'M-2', supplyType: 'on-hand', qty: 7 }),
    ];
    const totals = batchTotalsByMaterial(batches);
    expect(totals.get('M-1')!.total).toBe(50);
    expect(totals.get('M-1')!.byType['purchase-in-transit']).toBe(30);
    expect(totals.get('M-1')!.byType['production-wip']).toBe(20);
    expect(totals.get('M-2')!.total).toBe(7);
    // 分组合计 == 预计入库合计（一致），不一致时由调用方显式告警
    expect(totals.get('M-1')!.total).toBe(expectedReceiptQty(batches, 'M-1'));
  });
});