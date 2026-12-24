/**
 * 物料值对象 —— PRD 4.1（`shared/ch04_masterdata.md`）/ 5.3 主数据 / 8.2「物料」行。
 *
 * **为什么单独一层**：改造前 `Material` 只是 `masterdata/types.ts` 里的裸接口，
 * 取值规则（提前期按取得方式必填、批量参数 0 = 未配置、停用物料不参与运算、
 * 编码组织内唯一）散落在引导校验与界面文案里，运算内核直接读字段、不做判定。
 * 本模块把这些规则收成**纯函数**一份实现，供运算编排、主数据校验与界面共用
 * （附录 C：禁止重复实现第二套口径）。
 *
 * 口径来源（逐条对应，不改字）：
 *  - 4.1 标识/计量/取得方式/周期/批量/供应/计划参数/归属 八组字段；
 *  - 「编码组织内唯一，保留外部系统原码」（8.3 编码规则）；
 *  - 「停用物料不参与运算」（4.1）；
 *  - 「最小起订量 / 包装倍数 / 固定批量：未配置为 0」（7.4 表）；
 *  - 「采购或委外必须有可建议的供应商」（4.3「合作中才可被建议」）。
 */
import type { AcquisitionMethod, Material, MaterialType } from './types';
import { q4 } from '../../shared/decimal';
import { DomainError } from '../errors/codes';

/** 一条取值违规；`field` 用**字段名**（不是中文标签），便于界面定位与机检断言 */
export interface ValidationIssue {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export const MATERIAL_TYPES: readonly MaterialType[] = ['finished', 'semi-finished', 'purchased'];
export const ACQUISITION_METHODS: readonly AcquisitionMethod[] = ['self-made', 'purchase', 'subcontract'];
export const MATERIAL_STATUSES: readonly ('enabled' | 'disabled')[] = ['enabled', 'disabled'];

/** 中文标签（PRD 原词）：界面与问题清单消息共用，不在各处另写一份 */
export const MATERIAL_TYPE_LABELS: Readonly<Record<MaterialType, string>> = {
  finished: '成品',
  'semi-finished': '半成品',
  purchased: '采购件',
};

export const ACQUISITION_LABELS: Readonly<Record<AcquisitionMethod, string>> = {
  'self-made': '自制',
  purchase: '采购',
  subcontract: '委外',
};

/**
 * 提前期（工作日）—— PRD 4.1「周期」：取得方式决定必填哪一列。
 * 自制取制造提前期，采购与委外取采购提前期；未配置按 0 处理（与运算内核同口径）。
 */
export function leadTimeDaysFor(material: Pick<Material, 'acquisition' | 'manufacturingLeadTimeDays' | 'purchaseLeadTimeDays'>): number {
  const raw = material.acquisition === 'self-made' ? material.manufacturingLeadTimeDays : material.purchaseLeadTimeDays;
  return raw ?? 0;
}

/** 该取得方式下「应当配置」的提前期列名（用于校验消息） */
export function requiredLeadTimeField(acquisition: AcquisitionMethod): 'manufacturingLeadTimeDays' | 'purchaseLeadTimeDays' {
  return acquisition === 'self-made' ? 'manufacturingLeadTimeDays' : 'purchaseLeadTimeDays';
}

/**
 * 是否参与运算 —— PRD 4.1「停用物料不参与运算」。
 * 运算编排用它筛掉停用件；界面用它置灰。
 */
export function isPlannable(material: Pick<Material, 'status'>): boolean {
  return material.status === 'enabled';
}

/** 是否配置了任一批量约束（7.4「未配置任何批量参数」= 按需） */
export function hasLotConstraints(material: Pick<Material, 'minOrderQty' | 'packMultiple' | 'fixedLot'>): boolean {
  return material.minOrderQty > 0 || material.packMultiple > 0 || material.fixedLot > 0;
}

/**
 * 是否需要供应商才能出建议 —— PRD 4.3「合作中才可被建议」。
 * 采购与委外件没有默认供应商时，运算按 5.7.5 报「缺少供应商」问题。
 */
export function requiresSupplier(material: Pick<Material, 'acquisition' | 'defaultSupplierId'>): boolean {
  // 显式列举而不是「非自制即需要」：取得方式非法时不该顺带触发供应商规则
  // （非法值由 `validateMaterial` 的 ENUM 违规单独报出）
  return (material.acquisition === 'purchase' || material.acquisition === 'subcontract') && material.defaultSupplierId === null;
}

/** 供应商状态是否「合作中」（4.3：暂停与黑名单都不可被建议） */
export function isSupplierAvailable(status: 'active' | 'suspended' | 'blacklisted'): boolean {
  return status === 'active';
}

export interface MaterialValidationContext {
  /**
   * 同组织内既有的物料编码（**不含待校验件自身**）。
   * 不传 = 不做唯一性判定（例如批量导入时由调用方先聚合）。
   */
  readonly existingCodes?: readonly string[];
  /** 校验自身占用的编码（与 `existingCodes` 同时给出时从唯一性比对里排除） */
  readonly selfCode?: string;
}

/**
 * 物料档案取值校验 —— 返回**全部**违规（不短路），便于一次把问题报全。
 *
 * 规则（PRD 4.1 / 8.2 / 8.3）：
 *  ① 编码与名称非空，编码组织内唯一（8.3）；
 *  ② 基本计量单位非空（4.1「计量」）；
 *  ③ 类型与取得方式在枚举内；
 *  ④ 提前期按取得方式必填且为非负工作日（自制→制造提前期；采购/委外→采购提前期）；
 *  ⑤ 安全库存 / 最小起订量 / 包装倍数 / 固定批量为非负，0 表示未配置；
 *  ⑥ 采购与委外件未维护默认供应商时给出**提示级**违规（`code = 'NO_SUPPLIER'`）——
 *     它不阻断主数据保存，但运算会按 5.7.5 报问题，故在保存时就提前暴露。
 */
export function validateMaterial(material: Material, context: MaterialValidationContext = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (field: string, code: string, message: string) => issues.push({ field, code, message });

  if (material.code.trim() === '') push('code', 'REQUIRED', '物料编码必填。');
  if (material.name.trim() === '') push('name', 'REQUIRED', '物料名称必填。');
  if (material.baseUnit.trim() === '') push('baseUnit', 'REQUIRED', '基本计量单位必填。');

  if (!MATERIAL_TYPES.includes(material.materialType)) {
    push('materialType', 'ENUM', `物料类型只能是 ${MATERIAL_TYPES.join(' / ')}（收到「${material.materialType}」）。`);
  }
  if (!ACQUISITION_METHODS.includes(material.acquisition)) {
    push('acquisition', 'ENUM', `取得方式只能是 ${ACQUISITION_METHODS.join(' / ')}（收到「${material.acquisition}」）。`);
  }
  if (!MATERIAL_STATUSES.includes(material.status)) {
    push('status', 'ENUM', `物料状态只能是 ${MATERIAL_STATUSES.join(' / ')}（收到「${material.status}」）。`);
  }

  // ① 编码组织内唯一（8.3：组织内唯一，保留外部系统原码）
  const existing = (context.existingCodes ?? []).filter((code) => code !== context.selfCode);
  if (material.code.trim() !== '' && existing.includes(material.code)) {
    push('code', 'DUPLICATE', `物料编码 ${material.code} 在本组织内已存在（8.3 编码规则：组织内唯一）。`);
  }

  // ④ 提前期按取得方式必填
  if (ACQUISITION_METHODS.includes(material.acquisition)) {
    const field = requiredLeadTimeField(material.acquisition);
    const value = field === 'manufacturingLeadTimeDays' ? material.manufacturingLeadTimeDays : material.purchaseLeadTimeDays;
    if (value === null || value === undefined) {
      push(field, 'REQUIRED', `${ACQUISITION_LABELS[material.acquisition]}件必须维护${field === 'manufacturingLeadTimeDays' ? '制造' : '采购'}提前期（工作日）。`);
    } else if (value < 0) {
      push(field, 'NEGATIVE', `提前期不允许为负：${value}。`);
    }
  }

  // ⑤ 数量型字段非负（0 = 未配置）
  const quantities: readonly ['safetyStock' | 'minOrderQty' | 'packMultiple' | 'fixedLot', number, string][] = [
    ['safetyStock', material.safetyStock, '安全库存'],
    ['minOrderQty', material.minOrderQty, '最小起订量'],
    ['packMultiple', material.packMultiple, '包装倍数'],
    ['fixedLot', material.fixedLot, '固定批量'],
  ];
  for (const [field, value, label] of quantities) {
    if (!Number.isFinite(value)) {
      push(field, 'NAN', `${label}必须是有限数值。`);
    } else if (value < 0) {
      push(field, 'NEGATIVE', `${label}不允许为负：${value}（未配置填 0）。`);
    }
  }

  // ⑥ 采购/委外无默认供应商：提示级（不阻断保存，运算会报「缺少供应商」）
  if (requiresSupplier(material)) {
    push('defaultSupplierId', 'NO_SUPPLIER', '采购与委外件未维护默认供应商，运算将按 5.7.5 报「缺少供应商」问题。');
  }

  return issues;
}

/** 校验是否通过（提示级 `NO_SUPPLIER` 不算阻断项，见下） */
export function isMaterialValid(material: Material, context: MaterialValidationContext = {}): boolean {
  return !validateMaterial(material, context).some((issue) => issue.code !== 'NO_SUPPLIER');
}

/**
 * 阻断级校验：不通过即抛 `VALIDATION_FAILED`（主数据保存与引导校验用）。
 * `NO_SUPPLIER` 是提示级，不进阻断判定（与 `isMaterialValid` 同口径）。
 */
export function assertMaterialValid(material: Material, context: MaterialValidationContext = {}): void {
  const blocking = validateMaterial(material, context).filter((issue) => issue.code !== 'NO_SUPPLIER');
  if (blocking.length > 0) {
    const first = blocking[0]!;
    throw new DomainError('VALIDATION_FAILED', first.message, { issues: blocking });
  }
}

/**
 * 参与运算的物料筛选 —— PRD 4.1「停用物料不参与运算」。
 * 传入全量物料，返回可参与运算的子集（保持原顺序）。
 */
export function plannableMaterials(materials: readonly Material[]): readonly Material[] {
  return materials.filter(isPlannable);
}

/**
 * 物料编码 → 物料 的索引（运算编排用）。
 * 编码重复时**保留第一条**并在 `duplicates` 里列出，不静默丢弃。
 */
export function indexMaterialsByCode(
  materials: readonly Material[],
): { byCode: ReadonlyMap<string, Material>; duplicates: readonly string[] } {
  const byCode = new Map<string, Material>();
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const material of materials) {
    if (byCode.has(material.code)) {
      if (!seen.has(material.code)) {
        seen.add(material.code);
        duplicates.push(material.code);
      }
      continue;
    }
    byCode.set(material.code, material);
  }
  return { byCode, duplicates };
}

/** 建议量口径下的批量参数快照（与 `applyLotSizing` 的入参同形，便于直接传入） */
export function lotConstraintsOf(material: Pick<Material, 'minOrderQty' | 'packMultiple' | 'fixedLot' | 'safetyStock'>): {
  readonly minOrderQty: number;
  readonly packMultiple: number;
  readonly fixedLot: number;
  readonly safetyStock: number;
} {
  return {
    minOrderQty: q4(material.minOrderQty),
    packMultiple: q4(material.packMultiple),
    fixedLot: q4(material.fixedLot),
    safetyStock: q4(material.safetyStock),
  };
}