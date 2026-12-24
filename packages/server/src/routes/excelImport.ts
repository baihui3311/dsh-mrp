/**
 * item 10 · M4 · Excel 导入（预测 / 物料 / BOM / 库存快照 / **销售订单**）—— 模板下载 + 预览校验 + 确认写入。
 *
 * 产品口径（2026-12-17 已确认）：
 * - 仅支持 `.xlsx`（沿用仓内 `xlsx` 依赖，不新增依赖）；文件损坏 / 非法 / 缺表头 / 空表 → 400；
 * - 行级错误返回 `{ row, field, message }`，`row` = Excel 行号（1 起始；表头第 1 行、首条数据第 2 行），
 *   `field` = 模板列名（中文，直接对应表头；文件级错误为 `file`）；
 * - **有错误行时整批拒绝**：预览可展示行级错误，确认接口重新完整校验，任何错误 → 400 且不写入任何数据；
 * - 预测：对比同组织最近一个已确认有效预测批次（`listForecastBatches` 已排除 voided，按
 *   `imported_at DESC, batch_no` 取第一条；不含本次），给出 新增 / 增量 / 减量 / 持平；
 *   确认仅一次写入新批次（source='excel'），不改源批次；同事务审计；
 * - 物料：仅新增（文件内重复 + 组织内已存在都报错）；Q3 提前期条件必填
 *   （采购/委外 → 采购提前期 > 0；自制 → 制造提前期 ≥ 0）；状态默认 enabled、isSample=false；
 * - BOM：按「父件编码 + BOM版本号」分组创建版本 + 行；同父件同版本已在库（活动 / 未 voided）
 *   报错不覆盖；同版本内同子件重复报错；全库（既有有效 BOM 图 + 本次导入边）环检测并指出链路；
 *   确认在事务内创建版本 + 行，同事务审计；
 * - **库存快照（doc 57 · O8b1）**：导入 = **生成一份新快照**，落库口径与手工录入口**同一个用例**
 *   （`captureInventorySnapshot`），本文件不写第二份校验或第二份 INSERT——两条路各写一套必然漂。
 *   模板只有四列（物料编码 / 即时库存 / 在途数量 / 已分配数量）：**快照号系统生成**（表里带号
 *   就等于允许覆盖既有快照），**快照日期取服务端按组织时区的当日**（这张表表达的是「今天盘出来的数」，
 *   要补历史日期走手工录入口，那里日期可选）。落库后不可编辑由 PRD 5.5.1 + 数据层只追加触发器保证。
 *
 * - **销售订单（doc 79 · SO-4）**：模板 = 11 必填 + 选填非商务列（收货四件 / 来源四件 / 部门 / 销售员 /
 *   优先级 / 备注）；**商务三件套（金额）不进模板**——金额类只经界面录入（只存录入值口径），导入侧同口径保持简单。
 *   行校验**统一走 `parseOrderLine`**（11 必填 / 日期格式 / 换算率 >0 / 状态枚举自动继承，不另写一份 Excel 专用校验）；
 *   「订单号 + 行号」在库已存在的行**一律拒收**（新建通道不覆盖既有行）：已审核行给**反审核指引**（409 同义文案），
 *   非已审核行提示走界面编辑。预览纯校验零写库；确认重新完整校验后逐行落库（与手工录入口同一份 `saveOrderLine`）。
 *   承诺交付日期 / 客户 PO 号 / 关闭原因不进模板（任务书清单外；字段可经界面 / PATCH 维护），导出侧按「选填非商务列」全量给出。
 *
 * 权限：模板 GET 走既有 `/master/*` `/demand/*` GET → `read`（登录可下）；
 * 预览 / 确认 POST 走既有域写前缀规则（物料 / BOM → `write-masterdata`；预测 → `write-demand`）。
 * 预览是**纯校验**：不写业务行、不写审计；只读许可态由 `licenseGuard` 拦 POST（403 LICENSE_READ_ONLY）。
 */
import * as XLSX from 'xlsx';
import {
  DomainError,
  IDEMPOTENCY_KEY_HEADER,
  INVENTORY_SNAPSHOT_MAX_LINES,
  INVENTORY_SNAPSHOT_NOTES,
  captureInventorySnapshot,
  normalizeIdempotencyKey,
  parseInventorySnapshotRows,
  resolveOrgTimeZoneFor,
  todayInTimeZone,
} from '@mrp/core';
import type {
  AcquisitionMethod,
  BomLine,
  BomRepo,
  BomVersion,
  DemandRepo,
  ForecastBatch,
  ForecastLine,
  IdGenerator,
  InventorySnapshotCaptureResult,
  Material,
  CustomerRepo,
  MaterialRepo,
  MaterialType,
  OrgTimeZoneSource,
  SalesOrderLine,
  SnapshotRepo,
  SupplierRepo,
  UnitOfWork,
} from '@mrp/core';
import type { RequestContext, Router } from '../http/router';
import { parseOrderLine, readBody, type BusinessWriteDeps } from './businessWrites';
import { writeAuditedIfEnabled, type AuditTrail } from './audit';

export interface ExcelImportDeps {
  readonly materialRepo: MaterialRepo;
  readonly bomRepo: BomRepo;
  readonly supplierRepo: SupplierRepo;
  readonly customerRepo: CustomerRepo;
  readonly demandRepo: DemandRepo;
  readonly ids: IdGenerator;
  readonly clock: { now(): Date };
  readonly requireWritable: () => Promise<void>;
  readonly audit?: AuditTrail;
  /**
   * doc 57 · item 10 库存快照导入：复用 O8a 的落库用例依赖（同一份守卫、同一个事务边界），
   * 不在本文件另开一条 INSERT 通道。
   */
  readonly snapshotRepo: SnapshotRepo;
  readonly unitOfWork: UnitOfWork;
  readonly hasher: { sha256Hex(value: string): string };
  readonly orgTimeZone: OrgTimeZoneSource;
}

export type ImportKind = 'forecast' | 'material' | 'bom' | 'inventory' | 'sales-order';

export interface ImportRowError {
  /** Excel 行号（1 起始：表头第 1 行、首条数据第 2 行）；全局错误为 null */
  readonly row: number | null;
  /** 模板列名（中文表头）；文件级 / 全局错误为 file / BOM */
  readonly field: string;
  readonly message: string;
  readonly code?: string;
}

type ColumnKind = 'text' | 'date' | 'number';

interface TemplateColumn {
  readonly key: string;
  readonly header: string;
  readonly kind: ColumnKind;
}

export const FORECAST_COLUMNS: readonly TemplateColumn[] = [
  { key: 'materialCode', header: '物料编码', kind: 'text' },
  { key: 'materialName', header: '物料名称', kind: 'text' },
  { key: 'weekBucketStart', header: '期间开始', kind: 'date' },
  { key: 'weekBucketEnd', header: '期间结束', kind: 'date' },
  { key: 'qty', header: '数量', kind: 'number' },
  { key: 'unit', header: '单位', kind: 'text' },
  { key: 'version', header: '版本', kind: 'text' },
];

export const MATERIAL_COLUMNS: readonly TemplateColumn[] = [
  { key: 'code', header: '物料编码', kind: 'text' },
  { key: 'name', header: '物料名称', kind: 'text' },
  { key: 'materialType', header: '物料类型', kind: 'text' },
  { key: 'acquisition', header: '取得方式', kind: 'text' },
  { key: 'baseUnit', header: '基本单位', kind: 'text' },
  { key: 'purchaseLeadTimeDays', header: '采购提前期', kind: 'number' },
  { key: 'manufacturingLeadTimeDays', header: '制造提前期', kind: 'number' },
  { key: 'safetyStock', header: '安全库存', kind: 'number' },
  { key: 'minOrderQty', header: '最小起订量', kind: 'number' },
  { key: 'packMultiple', header: '包装倍数', kind: 'number' },
  { key: 'defaultSupplierCode', header: '默认供应商编码', kind: 'text' },
];

export const BOM_COLUMNS: readonly TemplateColumn[] = [
  { key: 'versionNo', header: 'BOM版本号', kind: 'text' },
  { key: 'parentCode', header: '父件编码', kind: 'text' },
  { key: 'effectiveFrom', header: '生效日期', kind: 'date' },
  { key: 'effectiveTo', header: '失效日期', kind: 'date' },
  { key: 'childCode', header: '子件编码', kind: 'text' },
  { key: 'usage', header: '用量', kind: 'number' },
  { key: 'scrapRate', header: '损耗率', kind: 'number' },
  // doc 38 §1（O2b · 报告 36 未尽①）：BOM 行级偏置期入模板
  { key: 'offsetDays', header: '偏置期(天)', kind: 'number' },
  { key: 'substituteCode', header: '替代料编码', kind: 'text' },
];

/**
 * 库存快照导入列（doc 57 · item 10 / PRD 5.5.1 字段表）。
 *
 * **只有这四列**：快照号是系统生成（导入不许带号，带号就等于覆盖既有快照），
 * 组织只从会话来，**快照日期按服务端当日**（这份表是「今天盘出来的数」；
 * 要补历史日走手工录入口，那里日期可选）。
 * 校验整体复用领域层 `parseInventorySnapshotRows`——屏 / 导入 / 手工三条路必须同一套判据，
 * 另写一份「Excel 专用校验」必然漂。
 */
export const INVENTORY_COLUMNS: readonly TemplateColumn[] = [
  { key: 'materialCode', header: '物料编码', kind: 'text' },
  { key: 'onHand', header: '即时库存', kind: 'number' },
  { key: 'inTransit', header: '在途数量', kind: 'number' },
  { key: 'allocated', header: '已分配数量', kind: 'number' },
];

/** 库存快照模板档位号（新 kind 没有历史档位可容忍；接入方式与 BOM 同一条 profiles 通道） */
export const INVENTORY_TEMPLATE_VERSION = '2026.12-o8b.1';

/**
 * 销售订单导入列（doc 79 · SO-4 / PRD 5.4.2 字段表）。
 *
 * 11 必填（订单号 / 行号 / 物料编码 / 客户编码 / 订单数量 / 请求交付日期 / 订单日期 /
 * 销售单位 / 基本单位 / 换算率 / 订单状态）+ 12 选填非商务列（收货四件 / 来源四件 /
 * 销售部门 / 销售员 / 优先级 / 备注）。**商务三件套（无税金额 / 税额 / 价税合计）不进模板**：
 * 金额类只经界面录入（只存录入值、不校验算术），导入侧同口径保持简单。
 * 行校验统一走服务端 `parseOrderLine`——11 必填 / 日期格式 / 换算率 >0 / 状态枚举自动继承。
 */
export const SALES_ORDER_COLUMNS: readonly TemplateColumn[] = [
  { key: 'orderNo', header: '订单号', kind: 'text' },
  { key: 'lineNo', header: '行号', kind: 'number' },
  { key: 'materialCode', header: '物料编码', kind: 'text' },
  { key: 'customerCode', header: '客户编码', kind: 'text' },
  { key: 'qty', header: '订单数量', kind: 'number' },
  { key: 'deliveryDate', header: '请求交付日期', kind: 'date' },
  { key: 'orderDate', header: '订单日期', kind: 'date' },
  { key: 'salesUnit', header: '销售单位', kind: 'text' },
  { key: 'baseUnit', header: '基本单位', kind: 'text' },
  { key: 'conversionRate', header: '换算率', kind: 'number' },
  { key: 'status', header: '订单状态', kind: 'text' },
  { key: 'receiver', header: '收货方', kind: 'text' },
  { key: 'receiverAddress', header: '收货地址', kind: 'text' },
  { key: 'receiverContact', header: '联系人', kind: 'text' },
  { key: 'receiverPhone', header: '电话', kind: 'text' },
  { key: 'sourceType', header: '源单类型', kind: 'text' },
  { key: 'sourceNo', header: '源单编号', kind: 'text' },
  { key: 'contractNo', header: '合同号', kind: 'text' },
  { key: 'projectNo', header: '项目号', kind: 'text' },
  { key: 'salesDept', header: '销售部门', kind: 'text' },
  { key: 'salesperson', header: '销售员', kind: 'text' },
  { key: 'priority', header: '优先级', kind: 'text' },
  { key: 'note', header: '备注', kind: 'text' },
];

/** 销售订单模板档位号（新 kind 没有历史档位可容忍；接入方式与库存快照同一条 profiles 通道） */
export const SALES_ORDER_TEMPLATE_VERSION = '2026.12-so4.1';

/** 订单状态别名（模板给中文可读值；归一后交 parseOrderLine 的 readEnum 判枚举，同一映射预览/确认共用） */
export const SALES_ORDER_STATUS_ALIASES: Readonly<Record<string, string>> = {
  draft: 'draft',
  草稿: 'draft',
  approved: 'approved',
  已审核: 'approved',
  closed: 'closed',
  已关闭: 'closed',
};

/**
 * **BOM 模板版本与兼容档位**（用户裁决①：模板版本化 + 旧模板缺列容忍 = 默认 0）。 *
 * - 表头校验原先是「列数与次序逐位相等」，加一列就会让**已下发的旧模板整批报「表头不一致」**——
 *   那是把版本变更的成本转嫁给用户。现在按「档位」匹配：先试当前模板，再试登记的旧档位；
 *   命中旧档位时按该档位的列集解析，缺的 `offsetDays` 自然为空 → 校验按 0 处理（与迁移 DEFAULT 0 同义）。
 * - **不放宽成「列名对上就行」**：错位、乱序、多列仍判红，否则一张填错的表会被静默读成脏数据。
 * - 预览与确认响应都回 `templateVersion` / `templateProfile`，用户能看见自己用的是哪一档。
 */
export const IMPORT_TEMPLATE_VERSION = '2026.12-o2b.2';
export const BOM_TEMPLATE_LEGACY_VERSION = '2026.12-o2b.1';

export interface ImportTemplateProfile {
  readonly version: string;
  readonly columns: readonly TemplateColumn[];
}

/** 各导入类型的可接受表头档位（第一项 = 当前模板；旧档位只增不删，删了就等于拒收用户手里的表） */
export const IMPORT_TEMPLATE_PROFILES: Readonly<Partial<Record<ImportKind, readonly ImportTemplateProfile[]>>> = {
  bom: [
    { version: IMPORT_TEMPLATE_VERSION, columns: BOM_COLUMNS },
    {
      version: BOM_TEMPLATE_LEGACY_VERSION,
      columns: BOM_COLUMNS.filter((column) => column.key !== 'offsetDays'),
    },
  ],
  // doc 57 · item 10：库存快照走同一条档位通道（首个档位 = 当前版；日后加列就在这里追加旧档）
  inventory: [{ version: INVENTORY_TEMPLATE_VERSION, columns: INVENTORY_COLUMNS }],
  // doc 79 · SO-4：销售订单同通道（首版无历史档位，不伪造旧版）
  'sales-order': [{ version: SALES_ORDER_TEMPLATE_VERSION, columns: SALES_ORDER_COLUMNS }],
};

const COLUMNS_BY_KIND: Readonly<Record<ImportKind, readonly TemplateColumn[]>> = {
  forecast: FORECAST_COLUMNS,
  material: MATERIAL_COLUMNS,
  bom: BOM_COLUMNS,
  inventory: INVENTORY_COLUMNS,
  'sales-order': SALES_ORDER_COLUMNS,
};

const DATA_SHEET_NAME: Readonly<Record<ImportKind, string>> = {
  forecast: '预测数据',
  material: '物料数据',
  bom: 'BOM数据',
  inventory: '库存快照数据',
  'sales-order': '销售订单数据',
};

const TEMPLATE_FILE_NAME: Readonly<Record<ImportKind, string>> = {
  forecast: '预测导入模板.xlsx',
  material: '物料导入模板.xlsx',
  bom: 'BOM导入模板.xlsx',
  inventory: '库存快照导入模板.xlsx',
  'sales-order': '销售订单导入模板.xlsx',
};

export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** 与业务写接口 / 主数据维护面一致的枚举口径（模板给中文可读值；解析同时接受接口码与中文标签） */
const MATERIAL_TYPE_ALIASES: Readonly<Record<string, MaterialType>> = {
  finished: 'finished',
  成品: 'finished',
  'semi-finished': 'semi-finished',
  半成品: 'semi-finished',
  purchased: 'purchased',
  采购件: 'purchased',
};

const ACQUISITION_ALIASES: Readonly<Record<string, AcquisitionMethod>> = {
  'self-made': 'self-made',
  自制: 'self-made',
  purchase: 'purchase',
  采购: 'purchase',
  subcontract: 'subcontract',
  委外: 'subcontract',
};

function invalid(field: string, message: string): never {
  throw new DomainError('VALIDATION_FAILED', message, { field });
}

/** Excel 行内单元格 → 展示文本（日期列另行规范化） */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) {
    return `${String(value.getUTCFullYear())}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(
      value.getUTCDate(),
    ).padStart(2, '0')}`;
  }
  return String(value);
}

/** 日期列：字符串原样 trim；Excel 日期序列号 / Date 归一为 YYYY-MM-DD（再由校验判真实日期） */
function cellDate(value: unknown): string {
  if (value instanceof Date) {
    return `${String(value.getUTCFullYear())}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(
      value.getUTCDate(),
    ).padStart(2, '0')}`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
    return String(value);
  }
  return cellText(value).trim();
}

export interface ParsedRow {
  readonly row: number;
  readonly values: Readonly<Record<string, unknown>>;
  /** 超出表头列数且非空的单元格（行级错误：列数超出表头） */
  readonly extraCells: readonly string[];
}

export interface ParsedSheet {
  readonly sheetName: string;
  readonly rows: readonly ParsedRow[];
  /** 命中的模板档位（旧模板兼容时与当前版本不同，界面据此提示「按旧模板解析，偏置期按 0」） */
  readonly templateVersion: string;
}

function parseImportBuffer(buffer: Buffer, kind: ImportKind): ParsedSheet {
  const profiles: readonly ImportTemplateProfile[] =
    IMPORT_TEMPLATE_PROFILES[kind] ?? [{ version: IMPORT_TEMPLATE_VERSION, columns: COLUMNS_BY_KIND[kind] }];
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch {
    invalid('file', 'Excel 文件损坏或无法解析，请确认是有效的 .xlsx 文件。');
  }
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) invalid('file', 'Excel 文件没有任何工作表。');
  const sheet = workbook.Sheets[sheetName!];
  if (!sheet) invalid('file', '找不到第一个工作表。');
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: true,
    defval: '',
    blankrows: true,
  });
  if (!Array.isArray(aoa) || aoa.length === 0) {
    invalid('file', '表格为空：缺少表头行。');
  }
  const headerRaw = (aoa[0] ?? []).map((value) => cellText(value).trim());
  let headerEnd = headerRaw.length;
  while (headerEnd > 0 && headerRaw[headerEnd - 1] === '') headerEnd -= 1;
  const actualHeader = headerRaw.slice(0, headerEnd);
  /** 逐档尝试：命中哪一档就用哪一档的列集解析（旧模板缺列 = 该列留空，不是报错） */
  let matched: ImportTemplateProfile | null = null;
  for (const profile of profiles) {
    const expectedHeader = profile.columns.map((column) => column.header);
    if (
      actualHeader.length === expectedHeader.length &&
      expectedHeader.every((name, index) => name === actualHeader[index])
    ) {
      matched = profile;
      break;
    }
  }
  if (matched === null) {
    invalid(
      'file',
      `表头与模板不一致。当前模板列：${profiles[0]!.columns
        .map((column) => column.header)
        .join(' / ')}；实际列：${actualHeader.join(' / ') || '（空）'}。` +
        (profiles.length > 1
          ? `（已兼容的旧模板列：${profiles[profiles.length - 1]!.columns.map((column) => column.header).join(' / ')}）`
          : ''),
    );
  }
  const columns = matched.columns;
  const templateVersion = matched.version;

  const rows: ParsedRow[] = [];
  for (let index = 1; index < aoa.length; index += 1) {
    const raw = aoa[index] ?? [];
    const values: Record<string, unknown> = {};
    let nonEmpty = false;
    columns.forEach((column, colIndex) => {
      const rawValue = raw[colIndex];
      const normalized = column.kind === 'date' ? cellDate(rawValue) : rawValue;
      if (column.kind === 'text') {
        const text = cellText(rawValue).trim();
        values[column.key] = text;
        if (text !== '') nonEmpty = true;
      } else if (column.kind === 'date') {
        const text = String(normalized ?? '').trim();
        values[column.key] = text;
        if (text !== '') nonEmpty = true;
      } else {
        values[column.key] = rawValue;
        if (rawValue !== null && rawValue !== undefined && cellText(rawValue).trim() !== '') nonEmpty = true;
      }
    });
    const extraCells = raw
      .slice(columns.length)
      .map((value) => cellText(value).trim())
      .filter((value) => value !== '');
    if (!nonEmpty && extraCells.length === 0) continue;
    rows.push({ row: index + 1, values, extraCells });
  }
  if (rows.length === 0) invalid('file', '表格为空：没有数据行。');
  return { sheetName: sheetName!, rows, templateVersion };
}

function readNumericCell(value: unknown): { empty: boolean; ok: boolean; value: number } {
  if (value === null || value === undefined) return { empty: true, ok: true, value: 0 };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { empty: false, ok: false, value: 0 };
    return { empty: false, ok: true, value };
  }
  const text = cellText(value).trim();
  if (text === '') return { empty: true, ok: true, value: 0 };
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return { empty: false, ok: false, value: 0 };
  }
  const num = Number(text);
  if (!Number.isFinite(num)) return { empty: false, ok: false, value: 0 };
  return { empty: false, ok: true, value: num };
}

function readUpload(ctx: RequestContext): { fileName: string | null; buffer: Buffer } {
  const body = readBody(ctx);
  const raw = body['fileBase64'];
  if (typeof raw !== 'string' || raw.trim() === '') {
    invalid('file', '请上传 .xlsx 文件内容（fileBase64）。');
  }
  const fileName =
    typeof body['fileName'] === 'string' && body['fileName'].trim() !== ''
      ? body['fileName'].trim().slice(0, 200)
      : null;
  if (fileName !== null && !/\.xlsx$/i.test(fileName)) {
    invalid('file', '仅支持 .xlsx 文件。');
  }
  const cleaned = (raw as string).replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length === 0) invalid('file', '文件内容为空。');
  if (buffer.length > 20 * 1024 * 1024) invalid('file', '文件大小不得超过 20 MB。');
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04)) {
    invalid('file', '文件不是有效的 .xlsx 文件（仅支持 Excel 2007+ .xlsx）。');
  }
  return { fileName, buffer };
}

/* ───────────── 日期工具（UTC，避免本地时区漂移） ───────────── */

function isRealCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function weekdayUtc(value: string): number {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay();
}

function addDaysUtc(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day! + days));
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(
    date.getUTCDate(),
  ).padStart(2, '0')}`;
}

/* ───────────── 模板生成 ───────────── */

export interface TemplateSampleRow {
  readonly forecast: readonly unknown[];
  readonly material: readonly unknown[];
  readonly bom: readonly unknown[];
  readonly inventory: readonly unknown[];
  readonly 'sales-order': readonly unknown[];
}

const TEMPLATE_EXAMPLE_ROWS: TemplateSampleRow = {
  forecast: ['FG-HEADLAMP-L', 'LED 前大灯总成（左）', '2026-12-07', '2026-12-13', 100, '台', 'V1'],
  material: ['MAT-IMPORT-EXAMPLE', '导入示例物料', '采购件', '采购', '件', 5, '', 0, 0, 0, 'SUP-01'],
  bom: ['IMPORT-DEMO', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, ''],
  inventory: ['FG-HEADLAMP-L', 91800, 0, 12000],
  // 示例行在示例组织（seedSampleData）下有效：FG-HEADLAMP-L / CUST-01 均存在；状态留空按草稿
  'sales-order': ['XSDD-IMPORT-DEMO', 1, 'FG-HEADLAMP-L', 'CUST-01', 100, '2027-01-18', '2027-01-05', '台', '台', 1, 'draft', '华东汽车集团（示例）', '杭州市滨江区××路××号', '张三', '0571-88880000', '合同', 'HT-2027-001', 'HT-2027-001', 'PRJ-2027-001', '销售一部', '李四', 'high', '导入示例行，正式导入前请替换'],
};

/** 库存快照模板的填写说明（边界句取领域层 `INVENTORY_SNAPSHOT_NOTES`，与录入口 / 接口同一份文本） */
function inventoryNotes(): unknown[][] {
  return [
    ...commonNotesHead(),
    ['列说明', ''],
    ['物料编码', '必填。必须已存在于本组织物料档案；档案里没有的编码逐行点名，不按编码猜物料。'],
    ['即时库存', '必填。可为 0（真的没有库存），但留空视为「没有数」不导入；不可为负。'],
    ['在途数量', '选填，留空按 0；不可为负。'],
    ['已分配数量', '选填，留空按 0；不可为负。'],
    ['', ''],
    ['写入口径', ''],
    ['1', '一次导入 = **生成一份新快照**（快照号系统生成，表里不接受快照号列）。'],
    ['2', '本表只盘当日：快照日期取服务端按组织时区的当日。需要补历史某天的盘点数，请走界面上的手工录入口（日期可选）。'],
    ['3', '本剖面为首版模板，暂无历史档位可兼容；日后加列会在这里追加旧档位说明（与 BOM 剖面同一套档位机制）。'],
    ['4', '同一颗料在一个文件里只能一行（快照行是物料级汇总，两行会让一份数出现两个版本）。'],
    ['5', '一次最多 ' + String(INVENTORY_SNAPSHOT_MAX_LINES) + ' 行，超限整批拒（行级错误会被淹没）。'],
    ['6', '存在任何错误行时整批拒绝，不写入头表与任何一行。'],
    ['7', '重复上传同一个文件请带同一个 `x-idempotency-key` 请求头：同一把键 + 同一份内容会复用既有快照，不会生成第二份；同一把键换内容会被拒绝。'],
    ['', ''],
    ['落库后', ...INVENTORY_SNAPSHOT_NOTES.map((note) => String(note))],
  ];
}

/** 各 kind 共用的说明段头（模板版本号按 kind 给：库存快照有自己的档位号，不能混印） */
function commonNotesHead(templateVersion: string = IMPORT_TEMPLATE_VERSION): unknown[][] {
  return [
    ['BHMRP Excel 导入填写说明', ''],
    // doc 38 §1：模板版本化——旧版 BOM 模板（缺「偏置期(天)」列）仍可上传，缺列按 0 处理
    ['模板版本', templateVersion],
    ['', ''],
    ['系统要求', ''],
    ['1', '仅支持 .xlsx 格式（Excel 2007+），文件大小不超过 20 MB。'],
    ['2', '数据必须放在第 1 个工作表，表头位于第 1 行，列名与列顺序必须与模板完全一致。'],
    ['3', '不要合并单元格；空行会被忽略；表头之外不得有非空列。'],
    ['4', '上传后先进入预览校验；存在任何错误行时整批拒绝，不支持跳过错误行导入。'],
    ['5', '行号（row）为 Excel 行号：表头第 1 行，首条数据从第 2 行开始。'],
    ['', ''],
  ];
}

function notesFor(kind: ImportKind): unknown[][] {
  if (kind === 'inventory') return inventoryNotes();
  if (kind === 'sales-order') {
    return [
      ...commonNotesHead(),
      ['列说明', ''],
      ['订单号 / 行号', '必填。行号是同一订单内的正整数；「订单号 + 行号」组合在文件内与库内都必须唯一。'],
      ['物料编码 / 客户编码', '必填。必须已存在于本组织物料 / 客户档案；档案里没有的编码逐行点名，不按编码猜。'],
      ['订单数量', '必填，必须是大于 0 的数字（客户下单口径）。'],
      ['请求交付日期', '必填。真实日期 YYYY-MM-DD；运算按该日期落周桶（承诺交付日不进模板，请经界面维护）。'],
      ['订单日期', '必填。真实日期 YYYY-MM-DD（下单日）。'],
      ['销售单位 / 基本单位 / 换算率', '必填。可填物料档案基本单位；换算率必须大于 0（缺省口径 1）；换算率仅记录展示，不改写运算输入。'],
      ['订单状态', '必填。可填：草稿 / 已审核 / 已关闭，或接口码 draft / approved / closed；留空按草稿处理。'],
      ['收货四件 / 来源四件 / 销售部门 / 销售员 / 优先级 / 备注', '选填，只存录入值。'],
      ['商务三件套', '无税金额 / 税额 / 价税合计**不进本模板**：金额类只经界面录入（只存录入值口径），导入不收。'],
      ['', ''],
      ['校验口径', ''],
      ['1', '行校验统一走服务端 parseOrderLine（11 必填 / 日期格式 / 换算率 >0 / 状态枚举），与界面录入同一套判据。'],
      ['2', '「订单号 + 行号」在库已存在的行一律拒收、不覆盖：已审核行请先反审核（反审核回草稿、改完重新审核）；草稿 / 已关闭行走界面编辑。'],
      ['3', '存在任何错误行时整批拒绝，不写入任何一行；确认导入时重新完整校验。'],
    ];
  }
  const common: unknown[][] = commonNotesHead();
  if (kind === 'forecast') {
    return [
      ...common,
      ['列说明', ''],
      ['物料编码', '必填。必须存在于物料档案且未停用（status 非 disabled）。'],
      ['物料名称', '选填，仅作参考。'],
      ['期间开始', '必填。真实日期 YYYY-MM-DD，且必须是周一（周桶起始日）。'],
      ['期间结束', '选填。填写时必须是真实日期，且等于期间开始 + 6 天（留空按周桶处理）。'],
      ['数量', '必填，必须是大于 0 的数字。'],
      ['单位', '选填；填写时必须等于物料基本单位。'],
      ['版本', '选填，仅作参考。'],
      ['', ''],
      ['校验口径', ''],
      ['1', '同一文件内「同物料编码 + 同期间开始（周桶）」重复行报错。'],
      ['2', '确认导入时重新完整校验；全部通过后一次性写入新预测批次（source=excel），不改源批次。'],
      ['3', '预览对比对象：同组织最近一个已确认有效预测批次（排除已停用 / voided），按同物料同周桶给出 新增 / 增量 / 减量 / 持平。'],
      ['4', '示例数据行仅作格式演示，正式导入前请替换为实际数据。'],
    ];
  }
  if (kind === 'material') {
    return [
      ...common,
      ['列说明', ''],
      ['物料编码', '必填，trim 后非空且 ≤64 字符；文件内唯一且组织内不存在（仅新增，不覆盖已有物料）。'],
      ['物料名称', '必填，trim 后非空且 ≤64 字符。'],
      ['物料类型', '必填。可填：成品 / 半成品 / 采购件，或接口码 finished / semi-finished / purchased。'],
      ['取得方式', '必填。可填：自制 / 采购 / 委外，或接口码 self-made / purchase / subcontract。'],
      ['基本单位', '必填，非空。'],
      ['采购提前期', '取得方式为采购 / 委外时必填且必须 > 0（工作日）；自制时可留空。'],
      ['制造提前期', '取得方式为自制时必填且必须 ≥ 0（工作日）；采购 / 委外时可留空。'],
      ['安全库存 / 最小起订量 / 包装倍数', '选填，留空按 0；填写时必须为非负合法数字。'],
      ['默认供应商编码', '选填；填写时必须是供应商档案中存在的编码（不限制供应商状态）。'],
      ['', ''],
      ['写入口径', ''],
      ['1', '状态默认启用（enabled），isSample=false。'],
      ['2', '确认导入时重新完整校验；存在任何错误行时整批拒绝、不写入任何物料。'],
    ];
  }
  return [
    ...common,
    ['列说明', ''],
    ['BOM版本号', '必填，trim 后非空且 ≤64 字符；按「父件编码 + BOM版本号」分组创建版本。'],
    ['父件编码', '必填，必须存在于物料档案。'],
    ['生效日期', '必填，真实日期 YYYY-MM-DD；同组多行必须一致。'],
    ['失效日期', '选填，真实日期 YYYY-MM-DD，且不得早于生效日期；留空表示长期有效；同组多行必须一致。'],
    ['子件编码', '必填，必须存在于物料档案；不得等于父件编码；同一版本内同一子件不得重复。'],
    ['用量', '必填，必须大于 0 的数字。'],
    ['损耗率', '选填，留空按 0；填写时必须 ≥ 0。'],
    [
      '偏置期(天)',
      '选填，留空按 0 = 不启用；填整数，可为负（正 = 子件相对父件开工日晚几天要，负 = 提前要）；取值 -3650 至 3650。子件需求日 = 父件开工日 + 偏置期（PRD 7.6）。',
    ],
    ['替代料编码', '选填；填写时须存在于物料档案，且不得等于子件编码。'],
    ['旧模板兼容', `上一版模板（${BOM_TEMPLATE_LEGACY_VERSION}）没有「偏置期(天)」列，仍可直接上传：该列按留空处理（= 0，不启用偏置），其余列口径不变。`],
    ['', ''],
    ['写入口径', ''],
    ['1', '同父件同版本号在库中已存在（未停用 / 未 voided 的版本）时报错不覆盖。'],
    ['2', '环检测覆盖全库（既有有效 BOM 图 + 本次导入边），发现循环引用会在错误信息中给出链路（如 A → B → A）。'],
    ['3', '确认导入时重新完整校验；存在任何错误行 / 全局错误时整批拒绝、不写入任何版本或行。'],
  ];
}

export interface ImportTemplateResult {
  readonly kind: ImportKind;
  /** 模板版本（doc 38 §1；旧档位兼容时用户可据此判断自己拿的是哪一版） */
  readonly templateVersion: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
  readonly headers: readonly string[];
}

export function buildImportTemplate(kind: ImportKind): ImportTemplateResult {
  const columns = COLUMNS_BY_KIND[kind];
  const templateVersion = IMPORT_TEMPLATE_PROFILES[kind]?.[0]?.version ?? IMPORT_TEMPLATE_VERSION;
  const headers = columns.map((column) => column.header);
  const dataAoa = [headers, [...TEMPLATE_EXAMPLE_ROWS[kind]]];
  const book = XLSX.utils.book_new();
  const dataSheet = XLSX.utils.aoa_to_sheet(dataAoa);
  XLSX.utils.book_append_sheet(book, dataSheet, DATA_SHEET_NAME[kind]);
  const notesSheet = XLSX.utils.aoa_to_sheet(notesFor(kind));
  XLSX.utils.book_append_sheet(book, notesSheet, '填写说明');
  const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return {
    kind,
    fileName: TEMPLATE_FILE_NAME[kind],
    contentType: XLSX_CONTENT_TYPE,
    sizeBytes: buffer.length,
    contentBase64: buffer.toString('base64'),
    headers,
    templateVersion,
  };
}

/* ───────────── 预测导入校验 / 对比 ───────────── */

export type ForecastChangeType = 'added' | 'increased' | 'decreased' | 'unchanged';

export interface ForecastImportRow {
  readonly row: number;
  readonly materialCode: string;
  readonly materialName: string;
  readonly weekBucketStart: string;
  readonly weekBucketEnd: string;
  readonly qty: number | null;
  readonly unit: string;
  readonly version: string;
  readonly materialId: string | null;
}

export interface ForecastComparisonItem {
  readonly row: number;
  readonly materialCode: string;
  readonly materialName: string;
  readonly weekBucketStart: string;
  readonly previousQty: number | null;
  readonly currentQty: number;
  readonly delta: number;
  readonly changeType: ForecastChangeType;
}

export interface ForecastImportComparison {
  readonly previousBatch: Pick<ForecastBatch, 'batchId' | 'batchNo' | 'source' | 'importedAt' | 'operator'> | null;
  readonly items: readonly ForecastComparisonItem[];
  readonly summary: Readonly<Record<ForecastChangeType, number>>;
}

export interface ForecastImportPreview {
  readonly kind: 'forecast';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly rows: readonly ForecastImportRow[];
  readonly errors: readonly ImportRowError[];
  readonly comparison: ForecastImportComparison;
}

function rowError(errors: ImportRowError[], row: number, field: string, message: string, code?: string): void {
  errors.push({ row, field, message, ...(code === undefined ? {} : { code }) });
}

interface ForecastCandidate {
  readonly row: number;
  readonly material: Material | null;
  readonly materialCode: string;
  readonly materialName: string;
  readonly weekBucketStart: string;
  readonly weekBucketEnd: string;
  readonly qty: number | null;
  readonly qtyUsable: boolean;
  readonly unit: string;
  readonly version: string;
  readonly errorCount: number;
}

interface ForecastValidation {
  readonly rows: readonly ForecastImportRow[];
  readonly errors: readonly ImportRowError[];
  readonly candidates: readonly ForecastCandidate[];
  readonly comparison: ForecastImportComparison;
}

async function validateForecastRows(
  deps: ExcelImportDeps,
  ctx: RequestContext,
  parsed: ParsedSheet,
): Promise<ForecastValidation> {
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const byCode = new Map<string, Material>();
  for (const material of materials) byCode.set(material.code.trim(), material);
  const batches = await deps.demandRepo.listForecastBatches(ctx.orgId);
  const previousBatch = batches[0] ?? null;
  const previousByKey = new Map<string, number>();
  if (previousBatch) {
    const lines = (await deps.demandRepo.listForecasts(ctx.orgId)).filter(
      (line) => line.batchId === previousBatch.batchId,
    );
    for (const line of lines) {
      const key = `${line.materialId}|${line.weekBucketStart}`;
      previousByKey.set(key, (previousByKey.get(key) ?? 0) + line.qty);
    }
  }

  const errors: ImportRowError[] = [];
  const candidates: ForecastCandidate[] = [];
  const duplicateGroups = new Map<string, number[]>();

  for (const parsedRow of parsed.rows) {
    const row = parsedRow.row;
    const values = parsedRow.values;
    const startErrors = errors.length;
    if (parsedRow.extraCells.length > 0) {
      rowError(errors, row, '表头', '数据行列数超出表头，请删除多余列内容。', 'EXTRA_COLUMNS');
    }
    const materialCode = String(values.materialCode ?? '').trim();
    const materialName = String(values.materialName ?? '').trim();
    const weekBucketStart = String(values.weekBucketStart ?? '').trim();
    const weekBucketEnd = String(values.weekBucketEnd ?? '').trim();
    const unit = String(values.unit ?? '').trim();
    const version = String(values.version ?? '').trim();
    const qtyCell = readNumericCell(values.qty);

    const material = materialCode === '' ? null : (byCode.get(materialCode) ?? null);
    if (materialCode === '') {
      rowError(errors, row, '物料编码', '物料编码必填。', 'REQUIRED');
    } else if (!material) {
      rowError(errors, row, '物料编码', `物料编码 ${materialCode} 不存在于物料档案。`, 'NOT_FOUND');
    } else if (material.status === 'disabled') {
      rowError(errors, row, '物料编码', `物料编码 ${materialCode} 对应的物料已停用，不能导入预测。`, 'DISABLED');
    }

    let startValid = false;
    if (weekBucketStart === '') {
      rowError(errors, row, '期间开始', '期间开始必填。', 'REQUIRED');
    } else if (!isRealCalendarDate(weekBucketStart)) {
      rowError(errors, row, '期间开始', `期间开始 ${weekBucketStart} 不是有效的日历日期（YYYY-MM-DD）。`, 'INVALID_DATE');
    } else if (weekdayUtc(weekBucketStart) !== 1) {
      rowError(errors, row, '期间开始', `期间开始 ${weekBucketStart} 不是周一；预测周桶必须从周一开始（PRD 7.1）。`, 'NOT_MONDAY');
    } else {
      startValid = true;
    }

    if (weekBucketEnd !== '') {
      if (!isRealCalendarDate(weekBucketEnd)) {
        rowError(errors, row, '期间结束', `期间结束 ${weekBucketEnd} 不是有效的日历日期（YYYY-MM-DD）。`, 'INVALID_DATE');
      } else if (startValid) {
        const expected = addDaysUtc(weekBucketStart, 6);
        if (weekBucketEnd !== expected) {
          rowError(errors, row, '期间结束', `期间结束 ${weekBucketEnd} 必须等于期间开始 + 6 天（${expected}）。`, 'END_MISMATCH');
        }
      }
    }

    let qty: number | null = null;
    let qtyUsable = false;
    if (qtyCell.empty) {
      rowError(errors, row, '数量', '数量必填。', 'REQUIRED');
    } else if (!qtyCell.ok) {
      rowError(errors, row, '数量', '数量必须是数字。', 'NOT_NUMBER');
    } else if (qtyCell.value <= 0) {
      qty = qtyCell.value;
      rowError(errors, row, '数量', '数量必须大于 0。', 'NOT_POSITIVE');
    } else {
      qty = qtyCell.value;
      qtyUsable = true;
    }

    if (unit !== '' && material && unit !== material.baseUnit.trim()) {
      rowError(errors, row, '单位', `单位 ${unit} 与物料基本单位 ${material.baseUnit} 不一致。`, 'UNIT_MISMATCH');
    }

    if (materialCode !== '' && weekBucketStart !== '') {
      const key = `${materialCode}|${weekBucketStart}`;
      const list = duplicateGroups.get(key) ?? [];
      list.push(row);
      duplicateGroups.set(key, list);
    }

    candidates.push({
      row,
      material,
      materialCode,
      materialName,
      weekBucketStart,
      weekBucketEnd,
      qty,
      qtyUsable,
      unit,
      version,
      errorCount: errors.length - startErrors,
    });
  }

  for (const [key, rowsOfKey] of duplicateGroups) {
    if (rowsOfKey.length <= 1) continue;
    const [materialCode, weekBucketStart] = key.split('|');
    for (const row of rowsOfKey) {
      const others = rowsOfKey.filter((other) => other !== row);
      rowError(
        errors,
        row,
        '物料编码',
        `同文件内物料编码 ${materialCode ?? ''} + 周桶 ${weekBucketStart ?? ''} 重复（与第 ${others.join('、')} 行重复）。`,
        'DUPLICATE',
      );
    }
  }

  const items: ForecastComparisonItem[] = [];
  const summary: Record<ForecastChangeType, number> = {
    added: 0,
    increased: 0,
    decreased: 0,
    unchanged: 0,
  };
  for (const candidate of candidates) {
    if (!candidate.material || candidate.weekBucketStart === '' || !candidate.qtyUsable || candidate.qty === null) {
      continue;
    }
    const previousQty =
      previousBatch === null
        ? null
        : (previousByKey.get(`${candidate.material.materialId}|${candidate.weekBucketStart}`) ?? null);
    const currentQty = candidate.qty;
    let changeType: ForecastChangeType;
    if (previousQty === null) changeType = 'added';
    else if (currentQty > previousQty) changeType = 'increased';
    else if (currentQty < previousQty) changeType = 'decreased';
    else changeType = 'unchanged';
    summary[changeType] += 1;
    items.push({
      row: candidate.row,
      materialCode: candidate.materialCode,
      materialName: candidate.materialName || candidate.material.name,
      weekBucketStart: candidate.weekBucketStart,
      previousQty,
      currentQty,
      delta: previousQty === null ? currentQty : currentQty - previousQty,
      changeType,
    });
  }

  const rows: ForecastImportRow[] = candidates.map((candidate) => ({
    row: candidate.row,
    materialCode: candidate.materialCode,
    materialName: candidate.materialName,
    weekBucketStart: candidate.weekBucketStart,
    weekBucketEnd: candidate.weekBucketEnd,
    qty: candidate.qty,
    unit: candidate.unit,
    version: candidate.version,
    materialId: candidate.material?.materialId ?? null,
  }));

  return {
    rows,
    errors,
    candidates,
    comparison: {
      previousBatch: previousBatch
        ? {
            batchId: previousBatch.batchId,
            batchNo: previousBatch.batchNo,
            source: previousBatch.source,
            importedAt: previousBatch.importedAt,
            operator: previousBatch.operator,
          }
        : null,
      items,
      summary,
    },
  };
}

function forecastRejectMessage(errors: readonly ImportRowError[]): string {
  return `导入校验失败：共 ${errors.length} 处错误，整批未写入任何数据。`;
}

/* ───────────── 物料导入校验 ───────────── */

export interface MaterialImportRow {
  readonly row: number;
  readonly code: string;
  readonly name: string;
  readonly materialType: string;
  readonly acquisition: string;
  readonly baseUnit: string;
  readonly purchaseLeadTimeDays: number | null;
  readonly manufacturingLeadTimeDays: number | null;
  readonly safetyStock: number;
  readonly minOrderQty: number;
  readonly packMultiple: number;
  readonly defaultSupplierCode: string;
  readonly defaultSupplierId: string | null;
}

export interface MaterialImportPreview {
  readonly kind: 'material';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly rows: readonly MaterialImportRow[];
  readonly errors: readonly ImportRowError[];
}

interface MaterialCandidate {
  readonly row: number;
  readonly code: string;
  readonly name: string;
  readonly materialType: MaterialType | null;
  readonly acquisition: AcquisitionMethod | null;
  readonly baseUnit: string;
  readonly purchaseLeadTimeDays: number | null;
  readonly manufacturingLeadTimeDays: number | null;
  readonly safetyStock: number;
  readonly minOrderQty: number;
  readonly packMultiple: number;
  readonly defaultSupplierCode: string;
  readonly defaultSupplierId: string | null;
}

interface MaterialValidation {
  readonly rows: readonly MaterialImportRow[];
  readonly errors: readonly ImportRowError[];
  readonly candidates: readonly MaterialCandidate[];
}

async function validateMaterialRows(
  deps: ExcelImportDeps,
  ctx: RequestContext,
  parsed: ParsedSheet,
): Promise<MaterialValidation> {
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const existingCodes = new Set(materials.map((material) => material.code.trim()));
  const suppliers = await deps.supplierRepo.listByOrg(ctx.orgId);
  const supplierByCode = new Map<string, string>();
  for (const supplier of suppliers) {
    if (!supplierByCode.has(supplier.code.trim())) supplierByCode.set(supplier.code.trim(), supplier.supplierId);
  }

  const errors: ImportRowError[] = [];
  const candidates: MaterialCandidate[] = [];
  const rowCodes: { row: number; code: string }[] = [];

  for (const parsedRow of parsed.rows) {
    const row = parsedRow.row;
    const values = parsedRow.values;
    if (parsedRow.extraCells.length > 0) {
      rowError(errors, row, '表头', '数据行列数超出表头，请删除多余列内容。', 'EXTRA_COLUMNS');
    }
    const code = String(values.code ?? '').trim();
    const name = String(values.name ?? '').trim();
    const rawMaterialType = String(values.materialType ?? '').trim();
    const rawAcquisition = String(values.acquisition ?? '').trim();
    const baseUnit = String(values.baseUnit ?? '').trim();
    const defaultSupplierCode = String(values.defaultSupplierCode ?? '').trim();

    if (code === '') {
      rowError(errors, row, '物料编码', '物料编码必填。', 'REQUIRED');
    } else {
      if (code.length > 64) {
        rowError(errors, row, '物料编码', '物料编码不得超过 64 个字符。', 'TOO_LONG');
      }
      if (existingCodes.has(code)) {
        rowError(
          errors,
          row,
          '物料编码',
          `物料编码 ${code} 在当前组织内已存在，不能重复录入（仅支持新增，已有物料请走界面编辑）。`,
          'DUPLICATE_ORG',
        );
      }
      rowCodes.push({ row, code });
    }

    if (name === '') {
      rowError(errors, row, '物料名称', '物料名称必填。', 'REQUIRED');
    } else if (name.length > 64) {
      rowError(errors, row, '物料名称', '物料名称不得超过 64 个字符。', 'TOO_LONG');
    }

    const materialType = MATERIAL_TYPE_ALIASES[rawMaterialType] ?? null;
    if (rawMaterialType === '') {
      rowError(errors, row, '物料类型', '物料类型必填。', 'REQUIRED');
    } else if (materialType === null) {
      rowError(errors, row, '物料类型', `物料类型取值非法：${rawMaterialType}；只能是 成品 / 半成品 / 采购件（或 finished / semi-finished / purchased）。`, 'INVALID_ENUM');
    }

    const acquisition = ACQUISITION_ALIASES[rawAcquisition] ?? null;
    if (rawAcquisition === '') {
      rowError(errors, row, '取得方式', '取得方式必填。', 'REQUIRED');
    } else if (acquisition === null) {
      rowError(errors, row, '取得方式', `取得方式取值非法：${rawAcquisition}；只能是 自制 / 采购 / 委外（或 self-made / purchase / subcontract）。`, 'INVALID_ENUM');
    }

    if (baseUnit === '') rowError(errors, row, '基本单位', '基本单位必填。', 'REQUIRED');

    const purchaseCell = readNumericCell(values.purchaseLeadTimeDays);
    const manufacturingCell = readNumericCell(values.manufacturingLeadTimeDays);
    let purchaseLeadTimeDays: number | null = null;
    let manufacturingLeadTimeDays: number | null = null;

    if (acquisition === 'self-made') {
      if (manufacturingCell.empty) {
        rowError(errors, row, '制造提前期', '制造提前期必填（自制物料）。', 'REQUIRED');
      } else if (!manufacturingCell.ok) {
        rowError(errors, row, '制造提前期', '制造提前期必须是数字。', 'NOT_NUMBER');
      } else if (manufacturingCell.value < 0) {
        rowError(errors, row, '制造提前期', '制造提前期不得小于 0。', 'NEGATIVE');
      } else {
        manufacturingLeadTimeDays = manufacturingCell.value;
      }
      if (!purchaseCell.empty) {
        if (!purchaseCell.ok) {
          rowError(errors, row, '采购提前期', '采购提前期必须是数字。', 'NOT_NUMBER');
        } else if (purchaseCell.value < 0) {
          rowError(errors, row, '采购提前期', '采购提前期不得小于 0。', 'NEGATIVE');
        }
      }
    } else if (acquisition === 'purchase' || acquisition === 'subcontract') {
      if (purchaseCell.empty) {
        rowError(errors, row, '采购提前期', '采购提前期必填（采购 / 委外物料）。', 'REQUIRED');
      } else if (!purchaseCell.ok) {
        rowError(errors, row, '采购提前期', '采购提前期必须是数字。', 'NOT_NUMBER');
      } else if (purchaseCell.value <= 0) {
        rowError(errors, row, '采购提前期', '采购提前期必须大于 0。', 'NOT_POSITIVE');
      } else {
        purchaseLeadTimeDays = purchaseCell.value;
      }
      if (!manufacturingCell.empty) {
        if (!manufacturingCell.ok) {
          rowError(errors, row, '制造提前期', '制造提前期必须是数字。', 'NOT_NUMBER');
        } else if (manufacturingCell.value < 0) {
          rowError(errors, row, '制造提前期', '制造提前期不得小于 0。', 'NEGATIVE');
        }
      }
    } else {
      for (const [cell, field, label] of [
        [purchaseCell, '采购提前期', '采购提前期'],
        [manufacturingCell, '制造提前期', '制造提前期'],
      ] as const) {
        if (!cell.empty) {
          if (!cell.ok) rowError(errors, row, field, `${label}必须是数字。`, 'NOT_NUMBER');
          else if (cell.value < 0) rowError(errors, row, field, `${label}不得小于 0。`, 'NEGATIVE');
        }
      }
    }

    const numericFields = [
      [values.safetyStock, 'safetyStock', '安全库存'],
      [values.minOrderQty, 'minOrderQty', '最小起订量'],
      [values.packMultiple, 'packMultiple', '包装倍数'],
    ] as const;
    const numericValues: Record<string, number> = {};
    for (const [rawValue, key, label] of numericFields) {
      const cell = readNumericCell(rawValue);
      if (cell.empty) {
        numericValues[key] = 0;
      } else if (!cell.ok) {
        rowError(errors, row, label, `${label}必须是数字。`, 'NOT_NUMBER');
        numericValues[key] = 0;
      } else if (cell.value < 0) {
        rowError(errors, row, label, `${label}不得小于 0。`, 'NEGATIVE');
        numericValues[key] = 0;
      } else {
        numericValues[key] = cell.value;
      }
    }

    let defaultSupplierId: string | null = null;
    if (defaultSupplierCode !== '') {
      const found = supplierByCode.get(defaultSupplierCode) ?? null;
      if (found === null) {
        rowError(errors, row, '默认供应商编码', `默认供应商编码 ${defaultSupplierCode} 不存在于供应商档案。`, 'NOT_FOUND');
      } else {
        defaultSupplierId = found;
      }
    }

    candidates.push({
      row,
      code,
      name,
      materialType,
      acquisition,
      baseUnit,
      purchaseLeadTimeDays,
      manufacturingLeadTimeDays,
      safetyStock: numericValues.safetyStock ?? 0,
      minOrderQty: numericValues.minOrderQty ?? 0,
      packMultiple: numericValues.packMultiple ?? 0,
      defaultSupplierCode,
      defaultSupplierId,
    });
  }

  const fileCodeRows = new Map<string, number[]>();
  for (const { row, code } of rowCodes) {
    const list = fileCodeRows.get(code) ?? [];
    list.push(row);
    fileCodeRows.set(code, list);
  }
  for (const [code, rowList] of fileCodeRows) {
    if (rowList.length <= 1) continue;
    for (const row of rowList) {
      const others = rowList.filter((other) => other !== row);
      rowError(errors, row, '物料编码', `同文件内物料编码 ${code} 重复（与第 ${others.join('、')} 行重复）。`, 'DUPLICATE_FILE');
    }
  }

  // 行级错误数按行归集：errorRows 为含至少一条行级错误的行数
  const rows: MaterialImportRow[] = candidates.map((candidate) => ({
    row: candidate.row,
    code: candidate.code,
    name: candidate.name,
    materialType: candidate.materialType ?? String(parsed.rows.find((r) => r.row === candidate.row)?.values.materialType ?? ''),
    acquisition: candidate.acquisition ?? String(parsed.rows.find((r) => r.row === candidate.row)?.values.acquisition ?? ''),
    baseUnit: candidate.baseUnit,
    purchaseLeadTimeDays: candidate.purchaseLeadTimeDays,
    manufacturingLeadTimeDays: candidate.manufacturingLeadTimeDays,
    safetyStock: candidate.safetyStock,
    minOrderQty: candidate.minOrderQty,
    packMultiple: candidate.packMultiple,
    defaultSupplierCode: candidate.defaultSupplierCode,
    defaultSupplierId: candidate.defaultSupplierId,
  }));

  return { rows, errors, candidates };
}

/* ───────────── BOM 导入校验 / 环检测 ───────────── */

export interface BomImportLineRow {
  readonly row: number;
  readonly childCode: string;
  readonly childMaterialId: string | null;
  readonly usage: number | null;
  readonly scrapRate: number;
  /** 行级偏置期（天，可负）；旧模板无该列 → 0 */
  readonly offsetDays: number;
  readonly substituteCode: string;
  readonly substituteMaterialId: string | null;
}

export interface BomImportGroup {
  readonly parentCode: string;
  readonly parentMaterialId: string | null;
  readonly versionNo: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly rowCount: number;
  readonly rows: readonly number[];
  readonly lines: readonly BomImportLineRow[];
}

export interface BomImportPreview {
  readonly kind: 'bom';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly groups: readonly BomImportGroup[];
  readonly errors: readonly ImportRowError[];
}

interface BomCandidate {
  readonly row: number;
  readonly versionNo: string;
  readonly parentCode: string;
  readonly parentMaterialId: string | null;
  readonly effectiveFrom: string;
  readonly effectiveTo: string;
  readonly childCode: string;
  readonly childMaterialId: string | null;
  readonly usage: number | null;
  readonly scrapRate: number;
  readonly offsetDays: number;
  readonly substituteCode: string;
  readonly substituteMaterialId: string | null;
}

interface BomValidation {
  readonly groups: readonly BomImportGroup[];
  readonly errors: readonly ImportRowError[];
  readonly candidates: readonly BomCandidate[];
}

export function findBomCyclePath(
  adjacency: ReadonlyMap<string, Iterable<string>>,
  from: string,
  to: string,
): string[] | null {
  // BFS：找从 from 到 to 的最短路径（用于「本次导入边 parent→child 之后，child 是否能回到 parent」）
  const queue: string[][] = [[from]];
  const visited = new Set<string>([from]);
  while (queue.length > 0) {
    const path = queue.shift()!;
    const last = path[path.length - 1]!;
    if (last === to) return path;
    const nexts = [...(adjacency.get(last) ?? [])].sort();
    for (const next of nexts) {
      if (visited.has(next)) {
        if (next === to) return [...path, next];
        continue;
      }
      visited.add(next);
      queue.push([...path, next]);
    }
  }
  return null;
}

export function findAnyBomCycle(adjacency: ReadonlyMap<string, Iterable<string>>): string[] | null {
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const nodes = [...adjacency.keys()].sort();
  const visit = (node: string): string[] | null => {
    color.set(node, 1);
    stack.push(node);
    const nexts = [...(adjacency.get(node) ?? [])].sort();
    for (const next of nexts) {
      const state = color.get(next) ?? 0;
      if (state === 0) {
        const found = visit(next);
        if (found) return found;
      } else if (state === 1) {
        const index = stack.lastIndexOf(next);
        if (index >= 0) return [...stack.slice(index), next];
      }
    }
    stack.pop();
    color.set(node, 2);
    return null;
  };
  for (const node of nodes) {
    if ((color.get(node) ?? 0) === 0) {
      const found = visit(node);
      if (found) return found;
    }
  }
  return null;
}

async function validateBomRows(
  deps: ExcelImportDeps,
  ctx: RequestContext,
  parsed: ParsedSheet,
): Promise<BomValidation> {
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const byCode = new Map<string, Material>();
  const byId = new Map<string, Material>();
  for (const material of materials) {
    if (!byCode.has(material.code.trim())) byCode.set(material.code.trim(), material);
    byId.set(material.materialId, material);
  }
  const existingVersions = await deps.bomRepo.listVersions(ctx.orgId);
  const existingLines = await deps.bomRepo.listLines(ctx.orgId);
  const existingVersionByKey = new Map<string, BomVersion>();
  const versionById = new Map<string, BomVersion>();
  for (const version of existingVersions) {
    existingVersionByKey.set(`${version.parentMaterialId}|${version.versionNo.trim()}`, version);
    versionById.set(version.versionId, version);
  }
  const existingAdjacency = new Map<string, Set<string>>();
  const addEdge = (adjacency: Map<string, Set<string>>, from: string, to: string): void => {
    const set = adjacency.get(from) ?? new Set<string>();
    set.add(to);
    adjacency.set(from, set);
  };
  for (const line of existingLines) {
    const version = versionById.get(line.versionId);
    if (!version) continue;
    addEdge(existingAdjacency, version.parentMaterialId, line.childMaterialId);
  }

  const errors: ImportRowError[] = [];
  const candidates: BomCandidate[] = [];

  for (const parsedRow of parsed.rows) {
    const row = parsedRow.row;
    const values = parsedRow.values;
    if (parsedRow.extraCells.length > 0) {
      rowError(errors, row, '表头', '数据行列数超出表头，请删除多余列内容。', 'EXTRA_COLUMNS');
    }
    const versionNo = String(values.versionNo ?? '').trim();
    const parentCode = String(values.parentCode ?? '').trim();
    const effectiveFrom = String(values.effectiveFrom ?? '').trim();
    const effectiveTo = String(values.effectiveTo ?? '').trim();
    const childCode = String(values.childCode ?? '').trim();
    const substituteCode = String(values.substituteCode ?? '').trim();

    if (versionNo === '') rowError(errors, row, 'BOM版本号', 'BOM版本号必填。', 'REQUIRED');
    else if (versionNo.length > 64) rowError(errors, row, 'BOM版本号', 'BOM版本号不得超过 64 个字符。', 'TOO_LONG');

    const parent = parentCode === '' ? null : (byCode.get(parentCode) ?? null);
    if (parentCode === '') rowError(errors, row, '父件编码', '父件编码必填。', 'REQUIRED');
    else if (!parent) rowError(errors, row, '父件编码', `父件编码 ${parentCode} 不存在于物料档案。`, 'NOT_FOUND');

    let fromValid = false;
    if (effectiveFrom === '') {
      rowError(errors, row, '生效日期', '生效日期必填。', 'REQUIRED');
    } else if (!isRealCalendarDate(effectiveFrom)) {
      rowError(errors, row, '生效日期', `生效日期 ${effectiveFrom} 不是有效的日历日期（YYYY-MM-DD）。`, 'INVALID_DATE');
    } else {
      fromValid = true;
    }
    if (effectiveTo !== '') {
      if (!isRealCalendarDate(effectiveTo)) {
        rowError(errors, row, '失效日期', `失效日期 ${effectiveTo} 不是有效的日历日期（YYYY-MM-DD）。`, 'INVALID_DATE');
      } else if (fromValid && effectiveTo < effectiveFrom) {
        rowError(errors, row, '失效日期', `失效日期 ${effectiveTo} 不得早于生效日期 ${effectiveFrom}。`, 'DATE_ORDER');
      }
    }

    const child = childCode === '' ? null : (byCode.get(childCode) ?? null);
    if (childCode === '') {
      rowError(errors, row, '子件编码', '子件编码必填。', 'REQUIRED');
    } else if (!child) {
      rowError(errors, row, '子件编码', `子件编码 ${childCode} 不存在于物料档案。`, 'NOT_FOUND');
    } else if (parent && child.materialId === parent.materialId) {
      rowError(errors, row, '子件编码', `子件编码 ${childCode} 不能与父件编码 ${parentCode} 相同（BOM 不允许自引用）。`, 'SELF_REFERENCE');
    }

    const usageCell = readNumericCell(values.usage);
    let usage: number | null = null;
    if (usageCell.empty) {
      rowError(errors, row, '用量', '用量必填。', 'REQUIRED');
    } else if (!usageCell.ok) {
      rowError(errors, row, '用量', '用量必须是数字。', 'NOT_NUMBER');
    } else if (usageCell.value <= 0) {
      usage = usageCell.value;
      rowError(errors, row, '用量', '用量必须大于 0。', 'NOT_POSITIVE');
    } else {
      usage = usageCell.value;
    }

    const scrapCell = readNumericCell(values.scrapRate);
    let scrapRate = 0;
    if (scrapCell.empty) {
      scrapRate = 0;
    } else if (!scrapCell.ok) {
      rowError(errors, row, '损耗率', '损耗率必须是数字。', 'NOT_NUMBER');
    } else if (scrapCell.value < 0) {
      rowError(errors, row, '损耗率', '损耗率不得小于 0。', 'NEGATIVE');
    } else {
      scrapRate = scrapCell.value;
    }

    /**
     * 偏置期（天）：**留空或旧模板无该列 → 0 = 不启用**（与迁移 0019 的 DEFAULT 0 同义）。
     * 填了就必须是 ±3650 内的整数，与单条写接口 `parseBomLine` 同一护栏（两侧不一致会出现
     * 「导入能过、编辑页报错」）。
     */
    const offsetCell = readNumericCell(values.offsetDays);
    let offsetDays = 0;
    if (offsetCell.empty) {
      offsetDays = 0;
    } else if (!offsetCell.ok) {
      rowError(errors, row, '偏置期(天)', '偏置期必须是整数天。', 'NOT_NUMBER');
    } else if (!Number.isInteger(offsetCell.value)) {
      rowError(errors, row, '偏置期(天)', '偏置期必须是整数天（不接受小数）。', 'NOT_INTEGER');
    } else if (offsetCell.value < -3650 || offsetCell.value > 3650) {
      rowError(errors, row, '偏置期(天)', '偏置期必须在 -3650 至 3650 天之间。', 'OUT_OF_RANGE');
    } else {
      offsetDays = offsetCell.value;
    }

    let substitute: Material | null = null;
    if (substituteCode !== '') {
      substitute = byCode.get(substituteCode) ?? null;
      if (!substitute) {
        rowError(errors, row, '替代料编码', `替代料编码 ${substituteCode} 不存在于物料档案。`, 'NOT_FOUND');
      } else if (child && substitute.materialId === child.materialId) {
        rowError(errors, row, '替代料编码', `替代料编码 ${substituteCode} 不能与子件编码 ${childCode} 相同。`, 'SUBSTITUTE_EQUALS_CHILD');
      }
    }

    candidates.push({
      row,
      versionNo,
      parentCode,
      parentMaterialId: parent?.materialId ?? null,
      effectiveFrom,
      effectiveTo,
      childCode,
      childMaterialId: child?.materialId ?? null,
      usage,
      scrapRate,
      offsetDays,
      substituteCode,
      substituteMaterialId: substitute?.materialId ?? null,
    });
  }

  // 分组（父件编码 + BOM版本号）
  const groupsMap = new Map<string, BomCandidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.parentCode}|${candidate.versionNo}`;
    const list = groupsMap.get(key) ?? [];
    list.push(candidate);
    groupsMap.set(key, list);
  }

  for (const [, groupRows] of groupsMap) {
    const first = groupRows[0]!;
    const dateKeys = new Set(groupRows.map((row) => `${row.effectiveFrom}|${row.effectiveTo}`));
    if (dateKeys.size > 1) {
      for (const row of groupRows) {
        rowError(
          errors,
          row.row,
          '生效日期',
          `同一「父件编码 + BOM版本号」分组（${first.parentCode} / ${first.versionNo}）内生效日期与失效日期必须一致。`,
          'GROUP_DATE_MISMATCH',
        );
      }
    }
    if (first.parentMaterialId !== null && first.versionNo !== '') {
      const existing = existingVersionByKey.get(`${first.parentMaterialId}|${first.versionNo}`);
      if (existing) {
        for (const row of groupRows) {
          rowError(
            errors,
            row.row,
            'BOM版本号',
            `父件 ${first.parentCode} 的 BOM 版本 ${first.versionNo} 已存在（未停用 / 未作废），不能覆盖；请修改版本号或先停用原版本。`,
            'VERSION_EXISTS',
          );
        }
      }
    }
    const childGroups = new Map<string, number[]>();
    for (const row of groupRows) {
      if (row.childCode === '') continue;
      const key = row.childMaterialId ?? row.childCode;
      const list = childGroups.get(key) ?? [];
      list.push(row.row);
      childGroups.set(key, list);
    }
    for (const [childKey, rowList] of childGroups) {
      if (rowList.length <= 1) continue;
      for (const row of rowList) {
        const others = rowList.filter((other) => other !== row);
        const code = groupRows.find((item) => item.row === row)?.childCode ?? childKey;
        rowError(
          errors,
          row,
          '子件编码',
          `同一版本（${first.parentCode} / ${first.versionNo}）内子件 ${code} 重复（与第 ${others.join('、')} 行重复）。`,
          'DUPLICATE_CHILD',
        );
      }
    }
  }

  // 全库环检测：既有有效 BOM 图 + 本次导入边
  const fullAdjacency = new Map<string, Set<string>>();
  for (const [from, tos] of existingAdjacency) {
    for (const to of tos) addEdge(fullAdjacency, from, to);
  }
  for (const candidate of candidates) {
    if (candidate.parentMaterialId && candidate.childMaterialId) {
      addEdge(fullAdjacency, candidate.parentMaterialId, candidate.childMaterialId);
    }
  }
  const codeOf = (materialId: string): string => byId.get(materialId)?.code ?? materialId;
  const formatChain = (ids: readonly string[]): string => ids.map(codeOf).join(' → ');
  const attachedCycleKeys = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.parentMaterialId || !candidate.childMaterialId) continue;
    const path = findBomCyclePath(fullAdjacency, candidate.childMaterialId, candidate.parentMaterialId);
    if (!path) continue;
    const chainIds = [candidate.parentMaterialId, ...path];
    const chain = formatChain(chainIds);
    const attachedKey = `${candidate.row}|${chain}`;
    if (attachedCycleKeys.has(attachedKey)) continue;
    attachedCycleKeys.add(attachedKey);
    rowError(
      errors,
      candidate.row,
      '子件编码',
      `检测到 BOM 循环引用：${chain}（本次导入边：${candidate.parentCode} → ${candidate.childCode}）。`,
      'CYCLE',
    );
  }
  const existingCycle = findAnyBomCycle(existingAdjacency);
  if (existingCycle) {
    errors.push({
      row: null,
      field: 'BOM',
      message: `现有 BOM 存在循环引用：${formatChain(existingCycle)}。`,
      code: 'CYCLE',
    });
  }

  const groups: BomImportGroup[] = [];
  for (const [, groupRows] of groupsMap) {
    const first = groupRows[0]!;
    groups.push({
      parentCode: first.parentCode,
      parentMaterialId: first.parentMaterialId,
      versionNo: first.versionNo,
      effectiveFrom: first.effectiveFrom,
      effectiveTo: first.effectiveTo === '' ? null : first.effectiveTo,
      rowCount: groupRows.length,
      rows: groupRows.map((row) => row.row),
      lines: groupRows.map((row) => ({
        row: row.row,
        childCode: row.childCode,
        childMaterialId: row.childMaterialId,
        usage: row.usage,
        scrapRate: row.scrapRate,
        offsetDays: row.offsetDays,
        substituteCode: row.substituteCode,
        substituteMaterialId: row.substituteMaterialId,
      })),
    });
  }

  return { groups, errors, candidates };
}

/* ───────────── 汇总：错误归集与预览响应 ───────────── */

function errorSummary(parsed: ParsedSheet, errors: readonly ImportRowError[]): {
  errorCount: number;
  errorRows: number;
  validRows: number;
  totalRows: number;
  valid: boolean;
} {
  const rowSet = new Set<number>();
  for (const error of errors) {
    if (error.row !== null) rowSet.add(error.row);
  }
  const totalRows = parsed.rows.length;
  const hasGlobalError = errors.some((error) => error.row === null);
  const errorRows = hasGlobalError ? totalRows : rowSet.size;
  return {
    errorCount: errors.length,
    errorRows,
    validRows: Math.max(0, totalRows - errorRows),
    totalRows,
    valid: errors.length === 0,
  };
}

/* ───────────── 库存快照导入（doc 57 · item 10 / PRD 5.5.1） ───────────── */

export interface InventoryImportRow {
  /** Excel 行号（表头第 1 行、首条数据第 2 行） */
  readonly row: number;
  readonly materialCode: string;
  /** 换不到物料标识时为 null（该行必进错误清单，不静默丢行） */
  readonly materialId: string | null;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
}

export interface InventoryImportPreview {
  readonly kind: 'inventory';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  /** 命中的模板档位 + 本次将生成的快照日期（服务端按组织时区当日，界面照念不另算） */
  readonly templateVersion: string;
  readonly snapshotDate: string;
  readonly rows: readonly InventoryImportRow[];
  readonly totals: { readonly onHand: number; readonly inTransit: number; readonly allocated: number };
  readonly errors: readonly ImportRowError[];
  /** 边界句由服务端直发（同一份 `INVENTORY_SNAPSHOT_NOTES`，屏侧不写第二份「可编辑」口径） */
  readonly notes: readonly string[];
}

interface InventoryValidation {
  readonly rows: readonly InventoryImportRow[];
  readonly errors: readonly ImportRowError[];
  readonly totals: { readonly onHand: number; readonly inTransit: number; readonly allocated: number };
}

/**
 * 领域层 `parseInventorySnapshotRows` 的行号是**数据行序号**（1 起始，文件级为 0），
 * 而导入错误要回**Excel 行号**（表头占第 1 行）⇒ 统一在这里 +1 换算，别处不再各算一遍。
 */
function toExcelRow(domainRow: number): number | null {
  return domainRow === 0 ? null : domainRow + 1;
}

async function validateInventoryRows(
  deps: ExcelImportDeps,
  ctx: RequestContext,
  parsed: ParsedSheet,
): Promise<InventoryValidation> {
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const materialIdByCode = new Map(materials.map((material) => [material.code, material.materialId]));
  const rawRows = parsed.rows.map((row) => row.values);
  const result = parseInventorySnapshotRows({ rows: rawRows, materialIdByCode });
  const errors: ImportRowError[] = result.issues.map((issue) => ({
    row: toExcelRow(issue.row),
    field: issue.field,
    message: issue.message,
  }));
  const rows: InventoryImportRow[] = result.rows.map((row) => {
    // 领域层已保证「一颗料一行」：留下的那一行必然是文件里该编码首次出现的位置
    const index = parsed.rows.findIndex(
      (candidate) => String(candidate.values['materialCode'] ?? '').trim() === row.materialCode,
    );
    return {
      row: index + 2,
      materialCode: row.materialCode,
    materialId: row.materialId,
      onHand: row.onHand,
      inTransit: row.inTransit,
      allocated: row.allocated,
    };
  });
  return { rows, errors, totals: result.totals };
}

/* ───────────── 销售订单导入校验（doc 79 · SO-4） ───────────── */

export interface SalesOrderImportRow {
  readonly row: number;
  readonly orderNo: string;
  readonly lineNo: number;
  readonly materialCode: string;
  readonly materialName: string;
  readonly customerCode: string;
  readonly customerId: string;
  readonly qty: number;
  readonly deliveryDate: string;
  readonly status: string;
}

export interface SalesOrderImportPreview {
  readonly kind: 'sales-order';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly templateVersion: string;
  readonly rows: readonly SalesOrderImportRow[];
  readonly errors: readonly ImportRowError[];
}

interface SalesOrderValidation {
  readonly rows: readonly SalesOrderImportRow[];
  readonly errors: readonly ImportRowError[];
}

/** 模板列 key → 中文表头（行错误 field 与既有剖面同口径给表头名；解析层报的英文键在这里翻译） */
const SALES_ORDER_HEADER_BY_KEY: Readonly<Record<string, string>> = Object.fromEntries(
  SALES_ORDER_COLUMNS.map((column) => [column.key, column.header]),
);

/** 数值列空单元格剔除后再交 parseOrderLine：缺列走「必填」分支，而不是「必须是数字」 */
const SALES_ORDER_NUMERIC_KEYS: readonly string[] = ['lineNo', 'qty', 'conversionRate'];

/**
 * 行校验**统一走 `parseOrderLine`**（屏 / 接口 / 导入三条路同一套判据）：
 * 11 必填、日期格式、换算率 >0、状态枚举、approved 守卫全部自动继承；
 * deps 只喂 material / customer 两仓的当次快照（一次拉全量、逐行同料，不逐行打库）。
 */
async function validateSalesOrderRows(
  deps: ExcelImportDeps,
  ctx: RequestContext,
  parsed: ParsedSheet,
): Promise<SalesOrderValidation> {
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const customers = await deps.customerRepo.listByOrg(ctx.orgId);
  const materialByCode = new Map(materials.map((material) => [material.code, material]));
  const customerByCode = new Map(customers.map((customer) => [customer.code, customer]));
  const existingLines = await deps.demandRepo.listOrders(ctx.orgId);
  const existingByKey = new Map<string, SalesOrderLine>(existingLines.map((line) => [`${line.orderNo}#${line.lineNo}`, line]));
  const lineDeps = {
    materialRepo: { async listByOrg() { return materials; } },
    customerRepo: { async listByOrg() { return customers; } },
  } as unknown as BusinessWriteDeps;
  const errors: ImportRowError[] = [];
  const rows: SalesOrderImportRow[] = [];
  const seenInFile = new Set<string>();
  for (const parsedRow of parsed.rows) {
    const values = parsedRow.values;
    const excelRow = parsedRow.row;
    const orderNo = String(values['orderNo'] ?? '').trim();
    const lineNoRaw = values['lineNo'];
    const lineNo = typeof lineNoRaw === 'number' && Number.isFinite(lineNoRaw) ? lineNoRaw : null;
    const key = lineNo === null ? '' : `${orderNo}#${lineNo}`;
    if (key !== '') {
      if (seenInFile.has(key)) {
        rowError(errors, excelRow, '订单号', `文件内「订单号 + 行号」重复（${orderNo} 第 ${lineNo} 行）；同一行只能出现一次。`);
      }
      seenInFile.add(key);
    }
    // 新建通道不覆盖既有行：已审核行给反审核指引（与 :unapprove / 409 守卫同一口径），其余状态指回界面编辑
    const existing = existingByKey.get(key);
    if (existing) {
      if (existing.status === 'approved') {
        rowError(
          errors,
          excelRow,
          '订单号',
          `销售订单 ${orderNo} 行 ${lineNo} 已审核且已在库：改动前请先反审核（POST /api/v1/demand/orders/lines/{lineId}:unapprove → draft，改完重新审核）；导入不覆盖既有行。`,
          'CONFLICT',
        );
      } else {
        rowError(
          errors,
          excelRow,
          '订单号',
          `销售订单 ${orderNo} 行 ${lineNo} 已存在（当前状态 ${existing.status}）：导入不覆盖既有行，请走界面编辑。`,
          'CONFLICT',
        );
      }
    }
    // 编码 → ID：查不到逐行点名，不按编码猜（与库存快照物料映射同一手法）
    const materialCode = String(values['materialCode'] ?? '').trim();
    const material = materialByCode.get(materialCode);
    if (material === undefined) {
      rowError(errors, excelRow, '物料编码', materialCode === '' ? '物料编码必填。' : `物料编码 ${materialCode} 不存在于物料档案。`);
    }
    const customerCode = String(values['customerCode'] ?? '').trim();
    const customer = customerByCode.get(customerCode);
    if (customer === undefined) {
      rowError(errors, excelRow, '客户编码', customerCode === '' ? '客户编码必填。' : `客户编码 ${customerCode} 不存在于客户档案。`);
    }
    // 状态别名归一（中文标签 → 接口码）；预览与确认共用同一映射
    const statusRaw = String(values['status'] ?? '').trim();
    const status = SALES_ORDER_STATUS_ALIASES[statusRaw] ?? statusRaw;
    const body: Record<string, unknown> = { ...values, status, materialId: material?.materialId ?? '', customerId: customer?.customerId ?? '' };
    for (const numericKey of SALES_ORDER_NUMERIC_KEYS) {
      const raw = body[numericKey];
      if (raw === '' || raw === null || raw === undefined) delete body[numericKey];
    }
    let parsedLine: SalesOrderLine | null = null;
    try {
      // 编码未知的行不再叠加 parseOrderLine 的引用报错（该行已有确定性错误，一行一条、逐行点名）
      parsedLine =
        material === undefined || customer === undefined
          ? null
          : await parseOrderLine(lineDeps, { orgId: ctx.orgId, body } as unknown as RequestContext, 'IMPORT', null);
    } catch (error) {
      const domain = error as { code?: string; message?: string; details?: { field?: string } };
      const fieldKey = domain.details?.field;
      rowError(errors, excelRow, (fieldKey !== undefined ? SALES_ORDER_HEADER_BY_KEY[fieldKey] : undefined) ?? fieldKey ?? 'BOM', domain.message ?? '行校验失败。', domain.code);
    }
    if (parsedLine !== null) {
      rows.push({
        row: excelRow,
        orderNo: parsedLine.orderNo,
        lineNo: parsedLine.lineNo,
        materialCode,
        materialName: material?.name ?? '',
        customerCode,
        customerId: parsedLine.customerId,
        qty: parsedLine.qty,
        deliveryDate: parsedLine.deliveryDate,
        status: parsedLine.status,
      });
    }
  }
  return { rows, errors };
}

/* ───────────── 路由注册 ───────────── */

export function registerExcelImportRoutes(router: Router, deps: ExcelImportDeps): void {
  const respondPreview = async (
    ctx: RequestContext,
    kind: ImportKind,
    parseAndValidate: (
      parsed: ParsedSheet,
      upload: { fileName: string | null; buffer: Buffer },
    ) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> => {
    const upload = readUpload(ctx);
    const parsed = parseImportBuffer(upload.buffer, kind);
    const result = await parseAndValidate(parsed, upload);
    // 命中的模板档位随预览回给界面（旧档位要能让用户看见「按旧模板解析，偏置期按 0」）
    return { templateVersion: parsed.templateVersion, ...result };
  };

  /* ── 模板下载（GET；登录即可读，按既有 master/demand GET → read 规则） ── */
  router.get('/api/v1/master/materials/import/template', async () => buildImportTemplate('material'));
  router.get('/api/v1/master/bom/import/template', async () => buildImportTemplate('bom'));
  router.get('/api/v1/demand/forecasts/import/template', async () => buildImportTemplate('forecast'));
  router.get('/api/v1/supply/inventory-snapshots/import/template', async () => buildImportTemplate('inventory'));

  /* ── 预测导入 ── */
  router.post('/api/v1/demand/forecasts/import/preview', async (ctx) => {
    return respondPreview(ctx, 'forecast', async (parsed, upload) => {
      const validation = await validateForecastRows(deps, ctx, parsed);
      const counts = errorSummary(parsed, validation.errors);
      const preview: ForecastImportPreview = {
        kind: 'forecast',
        fileName: upload.fileName,
        ...counts,
        rows: validation.rows,
        errors: validation.errors,
        comparison: validation.comparison,
      };
      return preview as unknown as Record<string, unknown>;
    });
  });

  router.post('/api/v1/demand/forecasts/import', async (ctx) => {
    await deps.requireWritable();
    const body = readBody(ctx);
    const upload = readUpload(ctx);
    const parsed = parseImportBuffer(upload.buffer, 'forecast');
    const validation = await validateForecastRows(deps, ctx, parsed);
    if (validation.errors.length > 0) {
      throw new DomainError('VALIDATION_FAILED', forecastRejectMessage(validation.errors), {
        field: validation.errors[0]!.field,
        errors: validation.errors,
        errorCount: validation.errors.length,
      });
    }
    const now = deps.clock.now();
    const nowIso = now.toISOString();
    const day = nowIso.slice(0, 10).replace(/-/g, '');
    const time = nowIso.slice(11, 19).replace(/:/g, '');
    const existingBatchNos = new Set(
      (await deps.demandRepo.listForecastBatches(ctx.orgId)).map((batch) => batch.batchNo),
    );
    let batchNo = `EXCEL-${day}-${time}`;
    let suffix = 2;
    while (existingBatchNos.has(batchNo)) {
      batchNo = `EXCEL-${day}-${time}-${suffix}`;
      suffix += 1;
    }
    const sourceBatchRaw = typeof body['sourceBatch'] === 'string' ? body['sourceBatch'].trim() : '';
    const sourceBatch = sourceBatchRaw === '' ? null : sourceBatchRaw.slice(0, 64);
    const batchId = deps.ids.next('FCB');
    const batch: ForecastBatch = {
      batchId,
      orgId: ctx.orgId,
      batchNo,
      source: 'excel',
      sourceBatch,
      importedAt: nowIso,
      operator: ctx.operator,
      isSample: false,
    };
    const lines: ForecastLine[] = validation.candidates.map((candidate) => {
      const qty = candidate.qty ?? 0;
      return {
        lineId: deps.ids.next('FCL'),
        batchId,
        orgId: ctx.orgId,
        materialId: candidate.material!.materialId,
        weekBucketStart: candidate.weekBucketStart,
        qty,
        offsetQty: 0,
        remainingQty: qty,
        isSample: false,
      };
    });
    const result = await writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'forecast-import',
        objectId: batchId,
        beforeValue: () => null,
        afterValue: () => ({
          kind: 'forecast',
          batchId,
          batchNo,
          source: 'excel',
          sourceBatch,
          fileName: upload.fileName,
          rowCount: validation.rows.length,
          lineCount: lines.length,
          comparisonSummary: validation.comparison.summary,
        }),
      },
      async () => {
        await deps.demandRepo.saveForecastBatch(batch);
        for (const line of lines) await deps.demandRepo.saveForecastLine(line);
        return {
          kind: 'forecast' as const,
          fileName: upload.fileName,
          batch,
          batchId,
          batchNo,
          lineCount: lines.length,
          rowCount: validation.rows.length,
          comparison: validation.comparison,
        };
      },
    );
    return result;
  });

  /* ── 物料导入 ── */
  router.post('/api/v1/master/materials/import/preview', async (ctx) => {
    return respondPreview(ctx, 'material', async (parsed, upload) => {
      const validation = await validateMaterialRows(deps, ctx, parsed);
      const counts = errorSummary(parsed, validation.errors);
      const preview: MaterialImportPreview = {
        kind: 'material',
        fileName: upload.fileName,
        ...counts,
        rows: validation.rows,
        errors: validation.errors,
      };
      return preview as unknown as Record<string, unknown>;
    });
  });

  router.post('/api/v1/master/materials/import', async (ctx) => {
    await deps.requireWritable();
    const upload = readUpload(ctx);
    const parsed = parseImportBuffer(upload.buffer, 'material');
    const validation = await validateMaterialRows(deps, ctx, parsed);
    if (validation.errors.length > 0) {
      throw new DomainError('VALIDATION_FAILED', forecastRejectMessage(validation.errors), {
        field: validation.errors[0]!.field,
        errors: validation.errors,
        errorCount: validation.errors.length,
      });
    }
    const importId = deps.ids.next('IMP');
    const createdMaterials: Material[] = [];
    const result = await writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'material-import',
        objectId: importId,
        beforeValue: () => null,
        afterValue: () => ({
          kind: 'material',
          importId,
          fileName: upload.fileName,
          rowCount: validation.rows.length,
          importedCount: createdMaterials.length,
          materialIds: createdMaterials.map((material) => material.materialId),
          codes: createdMaterials.map((material) => material.code),
        }),
      },
      async () => {
        createdMaterials.length = 0;
        for (const candidate of validation.candidates) {
          const material: Material = {
            materialId: deps.ids.next('MAT'),
            orgId: ctx.orgId,
            code: candidate.code,
            name: candidate.name,
            materialType: candidate.materialType!,
            acquisition: candidate.acquisition!,
            baseUnit: candidate.baseUnit,
            purchaseLeadTimeDays: candidate.purchaseLeadTimeDays,
            manufacturingLeadTimeDays: candidate.manufacturingLeadTimeDays,
            safetyStock: candidate.safetyStock,
            minOrderQty: candidate.minOrderQty,
            packMultiple: candidate.packMultiple,
            fixedLot: 0,
            defaultSupplierId: candidate.defaultSupplierId,
            isSample: false,
            status: 'enabled',
          };
          await deps.materialRepo.upsert(material);
          createdMaterials.push(material);
        }
        return {
          kind: 'material' as const,
          fileName: upload.fileName,
          importId,
          rowCount: validation.rows.length,
          importedCount: createdMaterials.length,
          materialIds: createdMaterials.map((material) => material.materialId),
          materials: [...createdMaterials],
        };
      },
    );
    return result;
  });

  /* ── BOM 导入 ── */
  router.post('/api/v1/master/bom/import/preview', async (ctx) => {
    return respondPreview(ctx, 'bom', async (parsed, upload) => {
      const validation = await validateBomRows(deps, ctx, parsed);
      const counts = errorSummary(parsed, validation.errors);
      const preview: BomImportPreview = {
        kind: 'bom',
        fileName: upload.fileName,
        ...counts,
        groups: validation.groups,
        errors: validation.errors,
      };
      return preview as unknown as Record<string, unknown>;
    });
  });

  router.post('/api/v1/master/bom/import', async (ctx) => {
    await deps.requireWritable();
    const upload = readUpload(ctx);
    const parsed = parseImportBuffer(upload.buffer, 'bom');
    const validation = await validateBomRows(deps, ctx, parsed);
    if (validation.errors.length > 0) {
      throw new DomainError('VALIDATION_FAILED', forecastRejectMessage(validation.errors), {
        field: validation.errors[0]!.field,
        errors: validation.errors,
        errorCount: validation.errors.length,
      });
    }
    const importId = deps.ids.next('IMP');
    const createdVersionIds: string[] = [];
    const createdLines: BomLine[] = [];
    const result = await writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'bom-import',
        objectId: importId,
        beforeValue: () => null,
        afterValue: () => ({
          kind: 'bom',
          importId,
          fileName: upload.fileName,
          rowCount: validation.candidates.length,
          versionCount: createdVersionIds.length,
          lineCount: createdLines.length,
          versionIds: [...createdVersionIds],
        }),
      },
      async () => {
        createdVersionIds.length = 0;
        createdLines.length = 0;
        const versions: BomVersion[] = [];
        for (const group of validation.groups) {
          const version: BomVersion = {
            versionId: deps.ids.next('BOMV'),
            orgId: ctx.orgId,
            parentMaterialId: group.parentMaterialId!,
            versionNo: group.versionNo,
            effectiveFrom: group.effectiveFrom,
            effectiveTo: group.effectiveTo,
            isSample: false,
          };
          await deps.bomRepo.upsertVersion(version);
          versions.push(version);
          createdVersionIds.push(version.versionId);
          for (const line of group.lines) {
            const record: BomLine = {
              lineId: deps.ids.next('BOML'),
              versionId: version.versionId,
              childMaterialId: line.childMaterialId!,
              usage: line.usage ?? 0,
              scrapRate: line.scrapRate,
              substituteMaterialId: line.substituteMaterialId,
              substituteRatio: null,
              isSample: false,
              // doc 38 §1：模板已含「偏置期(天)」列；旧档位模板无该列 → 解析时即为 0
              offsetDays: line.offsetDays,
            };
            await deps.bomRepo.upsertLine(record);
            createdLines.push(record);
          }
        }
        return {
          kind: 'bom' as const,
          fileName: upload.fileName,
          // doc 38 §1：确认响应也回命中档位（旧模板导入后能核对「这一批偏置期按 0 落库」）
          templateVersion: parsed.templateVersion,
          importId,
          rowCount: validation.candidates.length,
          importedCount: versions.length,
          versionCount: versions.length,
          lineCount: createdLines.length,
          versionIds: createdVersionIds,
          versions,
          lines: createdLines,
        };
      },
    );
    return result;
  });

  /* ── 库存快照导入（doc 57 · item 10）：预览纯校验，确认走 O8a 同一个落库用例 ── */
  router.post('/api/v1/supply/inventory-snapshots/import/preview', async (ctx) => {
    return respondPreview(ctx, 'inventory', async (parsed, upload) => {
      const validation = await validateInventoryRows(deps, ctx, parsed);
      const counts = errorSummary(parsed, validation.errors);
      const snapshotDate = todayInTimeZone(
        await resolveOrgTimeZoneFor(deps.orgTimeZone, ctx.orgId),
        deps.clock.now(),
      );
      const preview: InventoryImportPreview = {
        kind: 'inventory',
        fileName: upload.fileName,
        ...counts,
        templateVersion: parsed.templateVersion,
        snapshotDate,
        rows: validation.rows,
        totals: validation.totals,
        errors: validation.errors,
        notes: INVENTORY_SNAPSHOT_NOTES,
      };
      return preview as unknown as Record<string, unknown>;
    });
  });

  router.post('/api/v1/supply/inventory-snapshots/import', async (ctx) => {
    await deps.requireWritable();
    /**
     * 裁决②（doc 59）：导入这一条路**必须带 `x-idempotency-key`**。
     * 缺键直接 400 并说清怎么给——不是悄悄生成两份，也不是"看着成功但没记键"：
     * Excel 重复上传同一份文件是常态，没键就会攒出一串内容相同、号不同的快照，
     * 而哪一份被下一轮用上将取决于随机号的字典序 —— 那正是「两份数同时存在」的形状。
     */
    const rawKey = ctx.headers[IDEMPOTENCY_KEY_HEADER];
    if (typeof rawKey !== 'string' || rawKey.trim() === '') {
      invalid(
        IDEMPOTENCY_KEY_HEADER,
        '缺少幂等键：库存快照导入必须带 `x-idempotency-key` 请求头（同一份文件重复上传请用同一个值，换文件请换新值）。',
      );
    }
    const idempotencyKey = normalizeIdempotencyKey(rawKey);
    const upload = readUpload(ctx);
    const parsed = parseImportBuffer(upload.buffer, 'inventory');
    const validation = await validateInventoryRows(deps, ctx, parsed);
    if (validation.errors.length > 0) {
      throw new DomainError('VALIDATION_FAILED', forecastRejectMessage(validation.errors), {
        field: validation.errors[0]!.field,
        errors: validation.errors,
        errorCount: validation.errors.length,
      });
    }
    const snapshotDate = todayInTimeZone(
      await resolveOrgTimeZoneFor(deps.orgTimeZone, ctx.orgId),
      deps.clock.now(),
    );
    const captured = await writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'inventory-snapshot',
        objectId: (result: InventorySnapshotCaptureResult) => result.snapshotNo,
        // 与手工录入口同一条审计口径：只落合计与行数，逐行数值已在那份不可变快照里
        afterValue: (result) =>
          `导入 ${upload.fileName ?? '未命名文件'}｜即时库存 ${result.totals.onHand}｜在途 ${result.totals.inTransit}｜已分配 ${result.totals.allocated}｜${String(result.lineCount)} 行`,
      },
      async () =>
        await captureInventorySnapshot(
          {
            snapshotRepo: deps.snapshotRepo,
            materialRepo: deps.materialRepo,
            ids: deps.ids,
            clock: deps.clock,
            unitOfWork: deps.unitOfWork,
            hasher: deps.hasher,
          },
          {
            orgId: ctx.orgId,
            operator: ctx.operator,
            snapshotDate,
            idempotencyKey,
            // 原样把表里的行交给用例：**校验只有领域层那一份**，本文件不复算也不兜默认值
            rows: parsed.rows.map((row) => row.values),
          },
        ),
    );
    return {
      kind: 'inventory' as const,
      fileName: upload.fileName,
      templateVersion: parsed.templateVersion,
      ...(captured as InventorySnapshotCaptureResult),
    };
  });

  /* ── 销售订单导入（doc 79 · SO-4）：预览纯校验零写库，确认重新完整校验后逐行落库 ── */
  router.get('/api/v1/demand/orders/lines/import/template', async () => buildImportTemplate('sales-order'));

  router.post('/api/v1/demand/orders/lines/import/preview', async (ctx) => {
    return respondPreview(ctx, 'sales-order', async (parsed, upload) => {
      const validation = await validateSalesOrderRows(deps, ctx, parsed);
      const counts = errorSummary(parsed, validation.errors);
      const preview: SalesOrderImportPreview = {
        kind: 'sales-order',
        fileName: upload.fileName,
        ...counts,
        templateVersion: parsed.templateVersion,
        rows: validation.rows,
        errors: validation.errors,
      };
      return preview as unknown as Record<string, unknown>;
    });
  });

  router.post('/api/v1/demand/orders/lines/import', async (ctx) => {
    await deps.requireWritable();
    const upload = readUpload(ctx);
    const parsed = parseImportBuffer(upload.buffer, 'sales-order');
    const validation = await validateSalesOrderRows(deps, ctx, parsed);
    if (validation.errors.length > 0) {
      throw new DomainError('VALIDATION_FAILED', forecastRejectMessage(validation.errors), {
        field: validation.errors[0]!.field,
        errors: validation.errors,
        errorCount: validation.errors.length,
      });
    }
    const imported = await writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'sales-order-import',
        objectId: (result: { firstLineId: string }) => result.firstLineId,
        afterValue: (result: { lineCount: number; orderNos: string[] }) =>
          `导入 ${upload.fileName ?? '未命名文件'}｜${String(result.lineCount)} 行｜订单号 ${result.orderNos.slice(0, 5).join(' / ')}${result.orderNos.length > 5 ? ' 等' : ''}`,
      },
      async () => {
        const materials = await deps.materialRepo.listByOrg(ctx.orgId);
        const customers = await deps.customerRepo.listByOrg(ctx.orgId);
        const materialByCode = new Map(materials.map((material) => [material.code, material]));
        const customerByCode = new Map(customers.map((customer) => [customer.code, customer]));
        const lineDeps = {
          materialRepo: { async listByOrg() { return materials; } },
          customerRepo: { async listByOrg() { return customers; } },
        } as unknown as BusinessWriteDeps;
        const orderNos = new Set<string>();
        let firstLineId = '';
        for (const parsedRow of parsed.rows) {
          const values = parsedRow.values;
          const material = materialByCode.get(String(values['materialCode'] ?? '').trim());
          const customer = customerByCode.get(String(values['customerCode'] ?? '').trim());
          const statusRaw = String(values['status'] ?? '').trim();
          const body: Record<string, unknown> = {
            ...values,
            status: SALES_ORDER_STATUS_ALIASES[statusRaw] ?? statusRaw,
            materialId: material?.materialId ?? '',
            customerId: customer?.customerId ?? '',
          };
          for (const numericKey of SALES_ORDER_NUMERIC_KEYS) {
            const raw = body[numericKey];
            if (raw === '' || raw === null || raw === undefined) delete body[numericKey];
          }
          const line = await parseOrderLine(lineDeps, { orgId: ctx.orgId, body } as unknown as RequestContext, 'IMPORT', null);
          const lineId = deps.ids.next('SOL');
          await deps.demandRepo.saveOrderLine({ ...line, lineId });
          if (firstLineId === '') firstLineId = lineId;
          orderNos.add(line.orderNo);
        }
        return { lineCount: parsed.rows.length, firstLineId, orderNos: [...orderNos] };
      },
    );
    return {
      kind: 'sales-order' as const,
      fileName: upload.fileName,
      templateVersion: parsed.templateVersion,
      ...(imported as { lineCount: number; firstLineId: string; orderNos: string[] }),
    };
  });
}

/** 供测试直接调用：把上传的 base64 解析为结构化行（不经过路由） */
export function parseImportUpload(
  kind: ImportKind,
  fileBase64: string,
  fileName?: string | null,
): ParsedSheet {
  const cleaned = fileBase64.replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(cleaned, 'base64');
  if (fileName !== undefined && fileName !== null && !/\.xlsx$/i.test(fileName)) {
    invalid('file', '仅支持 .xlsx 文件。');
  }
  if (buffer.length === 0) invalid('file', '文件内容为空。');
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04)) {
    invalid('file', '文件不是有效的 .xlsx 文件（仅支持 Excel 2007+ .xlsx）。');
  }
  return parseImportBuffer(buffer, kind);
}
