/**
 * 供应批次值对象 —— PRD 5.5.2（生产在制与供应批次）/ 5.7.4（供应批次追溯）/ 7.5（齐套）。
 *
 * **A-1 缺口**：`domain/supply/` 改造前是空目录，供应批次只有一个裸接口
 * `SupplyBatchRecord`（在应用层端口里），于是 5.5.2 表里的「条件必填」规则
 * （预计到货日、来源单号在途与在制必填）与 5.7.4 的「批次数量之和必须等于该行预计入库」
 * 都没有归属，只能靠界面文案与接入层各自解释。
 *
 * 本模块把供应批次收成纯函数值对象：
 *  - 四种供应类型（现存 / 采购在途 / 生产在制 / 内部已确认计划）与中文标签；
 *  - 条件必填判定（在途与在制 → 预计到货日与来源单号必填）；
 *  - 取值校验（数量非负、批次号非空且组织内唯一、物料编码非空）；
 *  - 合计口径：预计入库（在途 + 在制）、齐套供应（四类合计，7.5）。
 *
 * **不复制内核口径**：齐套的供应合计与缺口计算仍在 `engine/kitting.ts`，
 * 这里只提供「按类型求和」的原子能力供其与界面共用（附录 C：禁止重复实现第二套口径）。
 */
import { q4 } from '../../shared/decimal';
import { DomainError } from '../errors/codes';
import type { ValidationIssue } from '../masterdata/material';

/** PRD 5.5.2「供应类型」四值（与端口 `SupplyBatchRecord['supplyType']` 同集合） */
export const SUPPLY_TYPES = ['on-hand', 'purchase-in-transit', 'production-wip', 'internal-confirmed-plan'] as const;
export type SupplyType = (typeof SUPPLY_TYPES)[number];

/** 中文标签（PRD 原词：现存 / 采购在途 / 生产在制 / 内部已确认计划） */
export const SUPPLY_TYPE_LABELS: Readonly<Record<SupplyType, string>> = {
  'on-hand': '现存',
  'purchase-in-transit': '采购在途',
  'production-wip': '生产在制',
  'internal-confirmed-plan': '内部已确认计划',
};

/** 供应批次值对象（字段与 5.5.2 表逐行对应） */
export interface SupplyBatch {
  readonly batchId: string;
  readonly organizationId: string;
  readonly materialId: string;
  readonly batchNo: string;
  readonly supplyType: SupplyType;
  readonly qty: number;
  /** 预计到货日；在途与在制必填 */
  readonly expectedDate: string | null;
  /** 来源单号，指向采购订单或生产订单；在途与在制必填 */
  readonly sourceDocNo: string | null;
  readonly isSample: boolean;
}

/** 预计到货日与来源单号「在途与在制必填」（5.5.2 条件列） */
export function requiresExpectedDate(supplyType: SupplyType): boolean {
  return supplyType === 'purchase-in-transit' || supplyType === 'production-wip';
}

export function requiresSourceDocNo(supplyType: SupplyType): boolean {
  return supplyType === 'purchase-in-transit' || supplyType === 'production-wip';
}

/**
 * 是否计入「预计入库」（5.5.1 / 5.5.2：在制按物料与组织汇总计入预计入库，
 * 采购在途汇总为预计入库）。**内部已确认计划不计入预计入库**，
 * 它只在齐套（7.5）里计入供应数量。
 */
export function countsAsExpectedReceipt(supplyType: SupplyType): boolean {
  return supplyType === 'purchase-in-transit' || supplyType === 'production-wip';
}

/** 是否计入齐套供应数量（7.5：现存 + 采购在途 + 生产在制 + 内部已确认计划） */
export function countsAsKittingSupply(supplyType: SupplyType): boolean {
  return (SUPPLY_TYPES as readonly string[]).includes(supplyType);
}

export interface SupplyBatchValidationContext {
  /** 同组织既有批次号（不含自身），用于「供应批次号全局唯一」（5.5.2 / 8.3） */
  readonly existingBatchNos?: readonly string[];
  readonly selfBatchNo?: string;
}

/**
 * 供应批次取值校验 —— 返回全部违规（不短路）。
 * 规则：① 批次号非空且组织内唯一；② 供应类型在枚举内；③ 物料标识非空；
 * ④ 供应数量为非负有限数值（按基本单位）；⑤ 在途与在制的预计到货日与来源单号必填。
 */
export function validateSupplyBatch(
  batch: SupplyBatch,
  context: SupplyBatchValidationContext = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (field: string, code: string, message: string) => issues.push({ field, code, message });

  if (batch.batchNo.trim() === '') push('batchNo', 'REQUIRED', '供应批次号必填（展开到批次级，全局唯一）。');
  if (batch.organizationId.trim() === '') push('organizationId', 'REQUIRED', '供应批次必须归属组织。');
  if (batch.materialId.trim() === '') push('materialId', 'REQUIRED', '物料编码必填（必须存在于物料档案）。');

  if (!(SUPPLY_TYPES as readonly string[]).includes(batch.supplyType)) {
    push('supplyType', 'ENUM', `供应类型只能是 ${SUPPLY_TYPES.join(' / ')}（收到「${batch.supplyType}」）。`);
  }

  if (!Number.isFinite(batch.qty)) {
    push('qty', 'NAN', '供应数量必须是有限数值。');
  } else if (batch.qty < 0) {
    push('qty', 'NEGATIVE', `供应数量不允许为负：${batch.qty}。`);
  }

  const existing = (context.existingBatchNos ?? []).filter((no) => no !== context.selfBatchNo);
  if (batch.batchNo.trim() !== '' && existing.includes(batch.batchNo)) {
    push('batchNo', 'DUPLICATE', `供应批次号 ${batch.batchNo} 已存在（5.5.2：批次级全局唯一）。`);
  }

  if (requiresExpectedDate(batch.supplyType) && (batch.expectedDate === null || batch.expectedDate.trim() === '')) {
    push('expectedDate', 'CONDITIONAL_REQUIRED', `${SUPPLY_TYPE_LABELS[batch.supplyType]}必须填写预计到货日（5.5.2 条件必填）。`);
  }
  if (requiresSourceDocNo(batch.supplyType) && (batch.sourceDocNo === null || batch.sourceDocNo.trim() === '')) {
    push('sourceDocNo', 'CONDITIONAL_REQUIRED', `${SUPPLY_TYPE_LABELS[batch.supplyType]}必须填写来源单号，指向采购订单或生产订单（5.5.2 条件必填）。`);
  }

  return issues;
}

/** 阻断级校验：不通过抛 `VALIDATION_FAILED` */
export function assertSupplyBatchValid(
  batch: SupplyBatch,
  context: SupplyBatchValidationContext = {},
): void {
  const issues = validateSupplyBatch(batch, context);
  if (issues.length > 0) {
    throw new DomainError('VALIDATION_FAILED', issues[0]!.message, { issues });
  }
}

/** 按类型求和（原子能力；齐套与追溯共用，不各自再写一遍 reduce） */
export function sumSupplyByType(batches: readonly SupplyBatch[], supplyType: SupplyType): number {
  return q4(batches.filter((b) => b.supplyType === supplyType).reduce((sum, b) => sum + b.qty, 0));
}

/** 预计入库合计 = 采购在途 + 生产在制（5.5.1 / 5.5.2） */
export function expectedReceiptQty(batches: readonly SupplyBatch[], materialId?: string): number {
  const scoped = materialId === undefined ? batches : batches.filter((b) => b.materialId === materialId);
  return q4(
    scoped.filter((b) => countsAsExpectedReceipt(b.supplyType)).reduce((sum, b) => sum + b.qty, 0),
  );
}

/** 齐套供应合计 = 四类合计（7.5：现存 + 采购在途 + 生产在制 + 内部已确认计划） */
export function kittingSupplyQty(batches: readonly SupplyBatch[], materialId?: string): number {
  const scoped = materialId === undefined ? batches : batches.filter((b) => b.materialId === materialId);
  return q4(scoped.filter((b) => countsAsKittingSupply(b.supplyType)).reduce((sum, b) => sum + b.qty, 0));
}

/**
 * 按物料分组的批次合计 —— 5.7.4「批次数量之和必须等于该行预计入库」的核对入口。
 * `consistent = false` 时调用方必须显式告警，不得静默返回矛盾数据。
 */
export function batchTotalsByMaterial(
  batches: readonly SupplyBatch[],
): ReadonlyMap<string, { readonly total: number; readonly byType: Readonly<Record<SupplyType, number>> }> {
  const result = new Map<string, { total: number; byType: Record<SupplyType, number> }>();
  for (const batch of batches) {
    let entry = result.get(batch.materialId);
    if (!entry) {
      entry = {
        total: 0,
        byType: { 'on-hand': 0, 'purchase-in-transit': 0, 'production-wip': 0, 'internal-confirmed-plan': 0 },
      };
      result.set(batch.materialId, entry);
    }
    entry.total = q4(entry.total + batch.qty);
    if ((SUPPLY_TYPES as readonly string[]).includes(batch.supplyType)) {
      entry.byType[batch.supplyType] = q4(entry.byType[batch.supplyType] + batch.qty);
    }
  }
  return result;
}

/** 与端口记录形态互转（端口在应用层，领域层不反向依赖它，故用结构化入参） */
export function supplyBatchFromRecord<T extends SupplyBatch>(record: T): SupplyBatch {
  return {
    batchId: record.batchId,
    organizationId: record.organizationId,
    materialId: record.materialId,
    batchNo: record.batchNo,
    supplyType: record.supplyType,
    qty: record.qty,
    expectedDate: record.expectedDate,
    sourceDocNo: record.sourceDocNo,
    isSample: record.isSample,
  };
}