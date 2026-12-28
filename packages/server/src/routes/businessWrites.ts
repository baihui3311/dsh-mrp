/**
 * A-15 · 主数据 / 需求 / 供应的**写端点**（docs/91 · M2；用户裁决提前纳入）。
 *
 * ## 为什么要有这个文件
 *
 * 14 号清单 A-15（2026-12-15 新增，团长复核证实）：`/master/*`、`/demand/*`、`/supply/*`
 * 下**写端点为零** —— 主数据 / 需求 / 供应共 10 项功能只能看与导出，
 * **不能录入 / 编辑 / 删除**，库内数据只来自种子与示例载入；
 * 与 PRD 3.4「本库维护 + Excel 导入」定位直接冲突。原路线图只在 M4 排了导入（A-7），
 * **用户已裁决把写端点提前入 M2**。
 *
 * ## 口径
 *
 * - **接入层只做路由 / 鉴权 / 参数校验**（PRD 2.6）：本文件不含业务规则，
 *   只做「必填 / 类型 / 取值域 / 编码唯一 / 引用存在」四类**入参校验**，
 *   校验不过一律 `VALIDATION_FAILED`（→ 400），并在 `details.field` 指明是哪一字段。
 * - **组织标识一律取 `ctx.orgId`（服务端会话）**，不信任请求体里传的 `orgId`；
 *   停用的组织范围由数据层写进 `WHERE`（见 `repositories/base.ts` 的 `voidById` / `disableByStatus`）。
 * - **11 条 DELETE 端点一律是「停用 / 软删」，不是物理删除**（docs/92 · 第 4 项，用户裁决见 `18` 号 §6④）：
 *   方法与路径不变，落库改成 `UPDATE`；行留在库里，读通道不再返回它。
 *   于是「删除不拦截快照引用」「删除抹掉批次追溯与冲销回指」这两个缺口**自然消解**，不需要再建拦截。
 *   响应体随之从 `{ deleted: true }` 改成 `{ voided: true }`（见 `assertVoided`）—— 名字必须说实话。
 * - **只读态双保险**：每条写路由先过 `deps.requireWritable()`（许可功能位，
 *   只读态 403 `LICENSE_READ_ONLY`），再由 `roleGuard` 按权限位拦截
 *   （`write-masterdata` / `write-demand` / `write-supply`，登记在 `apps/personal/server/guardRules.ts`）。
 *   两层都不可省：守卫是最终防线，这里只是让只读态在落库前就停下来。
 * - **`isSample` 一律写 `false`**：人工录入的行**不是**示例数据。
 *   示例标记是运算「输入含示例数据」告警的依据（PRD 5.6 / `RunTask.inputContainsSampleData`），
 *   把人工录入标成示例会让真实运算被误判为不可信。
 * - **审计（docs/97 · M3 · A-11 补齐）**：33 条写端点全部经 `write()` → `writeAuditedIfEnabled()`
 *   在**同一事务**内追加 `audit_log`（`objectType` 为实体类型、`objectId` 为实体主键、
 *   `beforeValue` 为写前完整行（新增为 null）、`afterValue` 为写后 / 停用后视图）；
 *   审计写失败 → 业务写整体回滚。只读 GET 端点不写审计（`GET /api/v1/audit` 自身也不写）。
 *   计划订单七条写路径的审计在 `application/usecases/planLifecycle.ts`，两者不要混。
 * - **item 6（2026-12-16）主数据维护面后端口径**：
 *   - Q2：`DELETE /api/v1/demand/forecasts/batches/{batchId}` 在同一停用动作内连带停用
 *     未冲销活动行（`offset_qty = 0` 且无 `offset_detail`；有冲销记录的行保留）；
 *     新增只读预查询 `GET /api/v1/demand/forecasts/batches/{batchId}/void-impact`；
 *     审计 afterValue 记 `cascadeLinesVoided: true` + `voidedLineCount` / `retainedLineCount`。
 *   - Q4：预测行 `weekBucketStart` 必须是真实日期且为周一（400 `field='weekBucketStart'`）；
 *     日历例外同一 `calendarId + date` 只允许一条活动例外（409 `CONFLICT`，`field='date'`）。
 *
 * ## 路由与机检
 *
 * 每条写路由都用**字面量路径**注册（三种形态：post、put、add 显式带 DELETE 方法名），
 * 不用变量路径 —— `packages/server/test/roleGuardCoverage.test.ts` 靠源码正则扫写路由，
 * 变量路径会让它**扫不到**（扫不到 = 机检空转，正是 fail-closed 看门狗要防的事）。
 *
 * ⚠️ **改这段注释前先读这一条**：那个看门狗是**纯正则扫源码文本**，注释也照扫不误。
 * 本注释原先举了「注册方法 + 引号包住的省略号」的例子，结果正则从**注释里**
 * 抠出三条路径为省略号的假路由，机检直接红（2026-12-15 实测）。
 * 所以这里**不得出现**「路由注册方法名紧跟左括号、括号里是带引号的字面量」这种形状；
 * 要举例子就用上面那种不带引号、不带括号的写法。
 */
import {
  DEFAULT_WORKING_DAYS,
  DomainError,
  IDEMPOTENCY_KEY_HEADER,
  INVENTORY_SNAPSHOT_NOTES,
  selectInventorySourceSnapshot,
  assertNoSampleConflict,
  captureInventorySnapshot,
  normalizeIdempotencyKey,
  realChildrenOf,
  todayInTimeZone,
  CALENDAR_VOID_WORDING,
  VERSION_VOID_WORDING,
  validateWorkCalendar,
  resolveOrgTimeZoneFor,
} from '@mrp/core';
import type {
  BomLine,
  BomRepo,
  BomVersion,
  CalendarException,
  CalendarRepo,
  Customer,
  CustomerRepo,
  DemandRepo,
  ForecastBatch,
  ForecastLine,
  IdGenerator,
  Material,
  InventorySnapshotCaptureResult,
  InventorySnapshotInputRow,
  MaterialRepo,
  SalesOrderLine,
  Supplier,
  SupplierRepo,
  SnapshotRepo,
  OrgTimeZoneSource,
  SupplyBatchRecord,
  SupplyRepo,
  UnitOfWork,
  WorkCalendar,
} from '@mrp/core';
import type { RequestContext, Router } from '../http/router';
import { writeAuditedIfEnabled, type AuditTrail, type AuditedWriteMeta } from './audit';

export interface BusinessWriteDeps {
  readonly materialRepo: MaterialRepo;
  readonly bomRepo: BomRepo;
  readonly supplierRepo: SupplierRepo;
  readonly customerRepo: CustomerRepo;
  readonly calendarRepo: CalendarRepo;
  readonly demandRepo: DemandRepo;
  readonly supplyRepo: SupplyRepo;
  /** doc 54 · O8a：库存快照写通道（只追加 + 整份新快照创建口） */
  readonly snapshotRepo: SnapshotRepo;
  readonly unitOfWork: UnitOfWork;
  readonly hasher: { sha256Hex(input: string): string };
  /** 组织时区（PRD 7.7）：快照日期缺省按组织当日，不拿 UTC 顶替；与其余路由同一类型 */
  readonly orgTimeZone: OrgTimeZoneSource;
  readonly ids: IdGenerator;
  readonly clock: { now(): Date };
  /** 只读态判定（许可功能位）；由 `buildRouter` 注入，与既有写路径同一口径 */
  readonly requireWritable: () => Promise<void>;
  /**
   * docs/97 · M3 · A-11：写端点审计（业务写与审计写同一事务）。
   * 可选仅为了兼容历史内存假件；`buildRouter` 与两版装配必定注入（机检钉住）。
   */
  readonly audit?: AuditTrail;
}

/* ───────────── 入参校验（纯函数，导出给单测） ───────────── */

type Body = Record<string, unknown>;

/** 请求体必须是对象；数组 / 字符串 / null 一律判红（不静默当成空对象） */
export function readBody(ctx: RequestContext): Body {
  const raw = ctx.body;
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_FAILED', '请求体必须是 JSON 对象。', { field: 'body' });
  }
  return raw as Body;
}

function invalid(field: string, message: string): never {
  throw new DomainError('VALIDATION_FAILED', message, { field });
}

function has(body: Body, field: string): boolean {
  const v = body[field];
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
}

/** 文本：必填时非空且去首尾空白；可选时返回 `null` */
export function readText(body: Body, field: string, label: string, required = true): string | null {
  if (!has(body, field)) {
    if (required) invalid(field, `${label}必填。`);
    return null;
  }
  const value = body[field];
  if (typeof value !== 'string') invalid(field, `${label}必须是字符串。`);
  const trimmed = (value as string).trim();
  if (trimmed === '') {
    if (required) invalid(field, `${label}必填。`);
    return null;
  }
  if (trimmed.length > 200) invalid(field, `${label}不得超过 200 字。`);
  return trimmed;
}

/**
 * 数值：必填时必须是有限数。
 * `min` 是**下界**（含）；`minExclusive` 为 `true` 时把下界改成**开区间**（必须严格大于 `min`，
 * 未给 `min` 即严格大于 0）—— 数量 / 用量这类「必须为正」的字段用它，避免「等于 0 也算合法」。
 */
export function readNumber(
  body: Body,
  field: string,
  label: string,
  options: { required?: boolean; min?: number; minExclusive?: boolean; integer?: boolean; max?: number } = {},
): number | null {
  const required = options.required === true;
  if (!has(body, field)) {
    if (required) invalid(field, `${label}必填。`);
    return null;
  }
  const value = body[field];
  const num = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(num)) invalid(field, `${label}必须是数字。`);
  if (options.integer === true && !Number.isInteger(num)) invalid(field, `${label}必须是整数。`);
  if (options.min !== undefined) {
    const strict = options.minExclusive === true;
    const violated = strict ? num <= options.min : num < options.min;
    if (violated) invalid(field, strict ? `${label}必须大于 ${options.min}。` : `${label}不得小于 ${options.min}。`);
    return num;
  }
  if (options.max !== undefined && num > options.max) invalid(field, `${label}不得大于 ${options.max}。`);
  if (options.minExclusive === true && num <= 0) invalid(field, `${label}必须大于 0。`);
  return num;
}

/** 必填数值（缺省值由调用方给） */
export function readNumberOrDefault(
  body: Body,
  field: string,
  label: string,
  fallback: number,
  options: { min?: number; minExclusive?: boolean; integer?: boolean } = {},
): number {
  const value = readNumber(body, field, label, options);
  return value === null ? fallback : value;
}

export function readBool(body: Body, field: string, label: string, required = true): boolean | null {
  if (!has(body, field)) {
    if (required) invalid(field, `${label}必填。`);
    return null;
  }
  const value = body[field];
  if (typeof value !== 'boolean') invalid(field, `${label}必须是布尔值。`);
  return value as boolean;
}

/** 取值域：只接受清单里的词，**不自创枚举值**（落库是 SQLite ENUM，越界会直接写失败） */
export function readEnum<T extends string>(
  body: Body,
  field: string,
  label: string,
  allowed: readonly T[],
  options: { required?: boolean; fallback?: T } = {},
): T | null {
  if (!has(body, field)) {
    if (options.fallback !== undefined) return options.fallback;
    if (options.required === true) invalid(field, `${label}必填。`);
    return null;
  }
  const value = body[field];
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalid(field, `${label}取值非法，只能是：${allowed.join(' / ')}。`);
  }
  return value as T;
}

/** 日期：`YYYY-MM-DD`（PRD 8.4 各表的日期列口径） */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function readDate(body: Body, field: string, label: string, required = true): string | null {
  if (!has(body, field)) {
    if (required) invalid(field, `${label}必填。`);
    return null;
  }
  const value = body[field];
  if (typeof value !== 'string' || !DATE_PATTERN.test(value.trim())) {
    invalid(field, `${label}格式必须是 YYYY-MM-DD。`);
  }
  return (value as string).trim();
}

/**
 * 真实日历日期（item 6 · Q4）：按 **UTC** 解析并回查年月日，避免本地时区偏移与
 * `2026-02-30` / `2026-13-01` 这类被 `Date.UTC` 静默归一化的假日期。
 */
export function isRealCalendarDate(value: string): boolean {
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

/**
 * 周桶起始日校验（item 6 · Q4）：必须是真实日历日期且为**周一**（PRD 7.1「同物料、同周桶（周一起始）」）。
 * 用 UTC 的 `getUTCDay()` 判断星期，不随服务器本地时区漂移；违规一律 400 `VALIDATION_FAILED`
 * 且 `details.field = 'weekBucketStart'`。
 */
export function assertWeekBucketStart(value: string): void {
  if (!isRealCalendarDate(value)) {
    invalid('weekBucketStart', `周桶起始日 ${value} 不是有效的日历日期（YYYY-MM-DD）。`);
  }
  const [year, month, day] = value.split('-').map(Number);
  const dow = new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay();
  if (dow !== 1) {
    invalid('weekBucketStart', `周桶起始日 ${value} 不是周一；周桶必须从周一开始（PRD 7.1）。`);
  }
}

/** 引用存在性：外键指向的行必须在本组织内（不存在 → VALIDATION_FAILED，不是 404） */
export function assertReference(field: string, label: string, found: boolean): void {
  if (!found) invalid(field, `${label}不存在或不属于当前组织。`);
}

/** 编码唯一：组织内重复 → CONFLICT（409），与「必填缺失」的 400 区分开 */
export function assertUniqueCode(field: string, label: string, duplicate: boolean): void {
  if (duplicate) throw new DomainError('CONFLICT', `${label}在当前组织内已存在，不能重复录入。`, { field });
}

/**
 * 停用通道共用：0 行 = 不存在 / 不属于本组织 / **已经停用过了** → 404（不谎报停用成功）。
 *
 * ⚠️ **docs/92 · 第 4 项（用户裁决，`18` 号 §6④）：本函数原为 `assertDeleted`，返回 `{ deleted: true }`。**
 * 11 条 DELETE 端点已收敛为停用 / 软删语义（行留在库里，读通道不再返回它），
 * 所以响应体不再说 `deleted` —— 说 `voided`。名字必须说实话：
 * 返回 `{ deleted: true }` 而库里行还在，是在对调用方说谎，也会让界面按「已删除」去做清理。
 *
 * 404 的口径**没变**（旧口径也是「重复删除 404，不谎报成功」），只是第三种成因
 * 「已停用」并进了同一个 404 —— 对调用方而言「这条已经不可用了」是同一个结论。
 * 消息文案随之改成诚实的三种成因，不再说「未删除任何行」。
 */
export function assertVoided(id: string, affected: number): { voided: true; id: string } {
  if (affected <= 0) {
    throw new DomainError('NOT_FOUND', `${id} 不存在、不属于当前组织，或已停用，未停用任何行。`, { id });
  }
  return { voided: true, id };
}

/* ───────────── 各实体的入参校验（模块级纯函数，导出给单测） ───────────── */

const MATERIAL_TYPES = ['finished', 'semi-finished', 'purchased'] as const;
const ACQUISITIONS = ['self-made', 'purchase', 'subcontract'] as const;
const MATERIAL_STATUS = ['enabled', 'disabled'] as const;

/**
 * 物料入参（新建与编辑共用）。
 * `materialId` / `orgId` / `isSample` **不由请求体决定**：
 * 标识来自路径与会话，示例标记恒为 `false`（人工录入不是示例数据）。
 */
export function parseMaterial(
  body: Body,
  options: { orgId: string; materialId: string; existing?: Material | null },
): Material {
  const acquisition = readEnum(body, 'acquisition', '取得方式', ACQUISITIONS, {
    fallback: options.existing?.acquisition ?? 'self-made',
  }) as Material['acquisition'];
  return {
    materialId: options.materialId,
    orgId: options.orgId,
    code: readText(body, 'code', '物料编码') as string,
    name: readText(body, 'name', '物料名称') as string,
    materialType: readEnum(body, 'materialType', '物料类型', MATERIAL_TYPES, {
      fallback: options.existing?.materialType ?? 'purchased',
    }) as Material['materialType'],
    acquisition,
    baseUnit: readText(body, 'baseUnit', '基本单位', false) ?? options.existing?.baseUnit ?? 'PC',
    /*
     * 提前期按取得方式分叉（PRD 5.3.4）。
     *
     * ⚠️ **docs/92 · 决策 20（O-1）订正**：本注释原写「自制必填制造提前期；
     * 采购 / 委外**必填**采购提前期」，与实盘不符 —— 只有**制造**提前期真的是必填
     * （下面 `manufacturingLeadTimeDays` 带 `{ required: true }`），
     * **采购提前期是可缺省的**（`readNumber(..., { min: 0 })` 未传 → 沿用旧值 → 仍无则落 **0**）。
     *
     * 团长裁定（docs/92 §4.3）：**改注释、不改行为**。补 `required` 属行为变更，
     * 会影响既有种子数据与倒排结果，留「主数据维护面」单元（T-3）一并定。
     *
     * 由此带出的**业务风险**（已登记为观察项，见 docs/92 §7）：
     * 新建物料时不填采购提前期 → 落 0 天 → 运算倒排出「下单日 = 需求日」这种
     * **看起来合法但实际不可执行**的日期（零提前期意味着当天下单当天到货）。
     * 界面侧若要把 0 天挡在门外，属 T-3 的范围（要同时定「种子数据里的 0 天怎么办」）。
     */
    purchaseLeadTimeDays:
      acquisition === 'self-made'
        ? (options.existing?.purchaseLeadTimeDays ?? null)
        : (readNumber(body, 'purchaseLeadTimeDays', '采购提前期（工作日）', { min: 0 }) ??
          options.existing?.purchaseLeadTimeDays ??
          0),
    manufacturingLeadTimeDays:
      acquisition === 'self-made'
        ? (readNumber(body, 'manufacturingLeadTimeDays', '制造提前期（工作日）', { required: true, min: 0 }) ?? 0)
        : (options.existing?.manufacturingLeadTimeDays ?? null),
    safetyStock: readNumberOrDefault(body, 'safetyStock', '安全库存', options.existing?.safetyStock ?? 0, { min: 0 }),
    minOrderQty: readNumberOrDefault(body, 'minOrderQty', '起订量', options.existing?.minOrderQty ?? 0, { min: 0 }),
    packMultiple: readNumberOrDefault(body, 'packMultiple', '包装倍数', options.existing?.packMultiple ?? 0, { min: 0 }),
    fixedLot: readNumberOrDefault(body, 'fixedLot', '固定批量', options.existing?.fixedLot ?? 0, { min: 0 }),
    defaultSupplierId:
      readText(body, 'defaultSupplierId', '默认供应商', false) ?? options.existing?.defaultSupplierId ?? null,
    isSample: false,
    status: readEnum(body, 'status', '状态', MATERIAL_STATUS, {
      fallback: options.existing?.status ?? 'enabled',
    }) as Material['status'],
  };
}

/** 物料引用校验：默认供应商必须在本组织内（不自创供应商标识） */
export async function assertMaterialRefs(
  deps: BusinessWriteDeps,
  orgId: string,
  material: Material,
): Promise<void> {
  if (material.defaultSupplierId === null) return;
  const suppliers = await deps.supplierRepo.listByOrg(orgId);
  assertReference(
    'defaultSupplierId',
    '默认供应商',
    suppliers.some((s) => s.supplierId === material.defaultSupplierId),
  );
}

/* ───────────── 注册入口 ───────────── */

export function registerBusinessWrites(router: Router, deps: BusinessWriteDeps): void {
  /**
   * 写路由共用外壳：先过只读态，再执行；回读一条落库结果给界面（不返回「已保存」这种空话）。
   * `_ctx` 保留在形参位上是为了**让 `write(ctx, …)` 的调用点形状统一**（每个路由都要显式交出请求上下文），
   * 外壳本身只用 `deps.requireWritable()`；下划线前缀是 `noUnusedParameters` 的豁免写法，不是占位垃圾。
   */
  const write = async <T>(
    ctx: RequestContext,
    audit: AuditedWriteMeta<T>,
    action: () => Promise<T>,
  ): Promise<T> => {
    await deps.requireWritable();
    return writeAuditedIfEnabled(deps.audit, ctx, audit, action);
  };

  /* ═════════ MRP-06 · 物料档案（PRD 8.4.2 / 5.3.1） ═════════ */

  router.post('/api/v1/master/materials', (ctx) =>
    write(
      ctx,
      { objectType: 'material', objectId: (m: Material) => m.materialId },
      async () => {
        const material = parseMaterial(readBody(ctx), { orgId: ctx.orgId, materialId: deps.ids.next('MAT') });
        assertUniqueCode('code', '物料编码', (await deps.materialRepo.findByCode(ctx.orgId, material.code)) !== null);
        await assertMaterialRefs(deps, ctx.orgId, material);
        await deps.materialRepo.upsert(material);
        return material;
      },
    ),
  );

  router.put('/api/v1/master/materials/{materialId}', (ctx) => {
    const materialId = ctx.params.materialId!;
    let before: Material | null = null;
    return write(
      ctx,
      {
        objectType: 'material',
        objectId: materialId,
        beforeValue: () => before,
      },
      async () => {
        const existing = await deps.materialRepo.findById(ctx.orgId, materialId);
        if (!existing) throw new DomainError('NOT_FOUND', `物料 ${materialId} 不存在或不属于当前组织。`, { materialId });
        before = existing;
        const next = parseMaterial(readBody(ctx), { orgId: ctx.orgId, materialId, existing });
        assertUniqueCode('code', '物料编码', existing.code !== next.code && (await deps.materialRepo.findByCode(ctx.orgId, next.code)) !== null);
        await assertMaterialRefs(deps, ctx.orgId, next);
        await deps.materialRepo.upsert(next);
        return next;
      },
    );
  });

  /*
    ⚠️ **docs/92 · 第 4 项：以下 11 条 DELETE 端点全部是「停用 / 软删」，不是物理删除。**
    方法与路径**一字不改**（33 条写路由表、`roleGuardCoverage` 的守卫机检、只读闸全部照旧），
    落库改成 `UPDATE`：行留在库里，读通道不再返回它。
    每条的注释只写「这一条特有的连带口径」，通用理由见文件头「口径」段与迁移 0014 文件头。
  */

  router.add('DELETE', '/api/v1/master/materials/{materialId}', (ctx) => {
    const materialId = ctx.params.materialId!;
    let before: Material | null = null;
    return write(
      ctx,
      {
        objectType: 'material',
        objectId: materialId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, status: 'disabled' }),
      },
      async () => {
        before = await deps.materialRepo.findById(ctx.orgId, materialId);
        // 落 `status = 'disabled'`（PRD 4.1「停用物料不参与运算」）；**档案列表仍可见**，由运算侧 `isPlannable()` 筛掉
        return assertVoided(materialId, await deps.materialRepo.disable(ctx.orgId, materialId));
      },
    );
  });

  /* ═════════ MRP-07 · BOM 版本与行（PRD 8.4.3 / 8.4.4 / 5.3.2） ═════════ */

  router.post('/api/v1/master/bom/versions', (ctx) =>
    write(
      ctx,
      { objectType: 'bom-version', objectId: (v: BomVersion) => v.versionId },
      async () => {
        const body = readBody(ctx);
        const parentMaterialId = readText(body, 'parentMaterialId', '父件物料') as string;
        const materials = await deps.materialRepo.listByOrg(ctx.orgId);
        assertReference('parentMaterialId', '父件物料', materials.some((m) => m.materialId === parentMaterialId));
        const versionNo = readText(body, 'versionNo', '版本号') as string;
        const existingVersions = (await deps.bomRepo.listVersions(ctx.orgId)).filter(
          (v) => v.parentMaterialId === parentMaterialId,
        );
        assertUniqueCode('versionNo', `父件 ${parentMaterialId} 下的版本号`, existingVersions.some((v) => v.versionNo === versionNo));
        const version: BomVersion = {
          versionId: deps.ids.next('BOMV'),
          orgId: ctx.orgId,
          parentMaterialId,
          versionNo,
          effectiveFrom: readDate(body, 'effectiveFrom', '生效起') as string,
          // 空表示长期有效（PRD 8.4.3）
          effectiveTo: readDate(body, 'effectiveTo', '生效止', false),
          isSample: false,
        };
        if (version.effectiveTo !== null && version.effectiveTo < version.effectiveFrom) {
          throw new DomainError('VALIDATION_FAILED', '生效止不得早于生效起。', { field: 'effectiveTo' });
        }
        await deps.bomRepo.upsertVersion(version);
        return version;
      },
    ),
  );

  router.put('/api/v1/master/bom/versions/{versionId}', (ctx) => {
    const versionId = ctx.params.versionId!;
    let before: BomVersion | null = null;
    return write(
      ctx,
      { objectType: 'bom-version', objectId: versionId, beforeValue: () => before },
      async () => {
        const versions = await deps.bomRepo.listVersions(ctx.orgId);
        const existing = versions.find((v) => v.versionId === versionId);
        if (!existing) throw new DomainError('NOT_FOUND', `BOM 版本 ${versionId} 不存在或不属于当前组织。`, { versionId });
        before = existing;
        const body = readBody(ctx);
        const next: BomVersion = {
          ...existing,
          versionNo: readText(body, 'versionNo', '版本号', false) ?? existing.versionNo,
          effectiveFrom: readDate(body, 'effectiveFrom', '生效起', false) ?? existing.effectiveFrom,
          effectiveTo:
            body.effectiveTo === undefined ? existing.effectiveTo : (readDate(body, 'effectiveTo', '生效止', false) ?? null),
          isSample: false,
        };
        if (next.effectiveTo !== null && next.effectiveTo < next.effectiveFrom) {
          throw new DomainError('VALIDATION_FAILED', '生效止不得早于生效起。', { field: 'effectiveTo' });
        }
        await deps.bomRepo.upsertVersion(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/master/bom/versions/{versionId}', (ctx) => {
    const versionId = ctx.params.versionId!;
    let before: BomVersion | null = null;
    return write(
      ctx,
      {
        objectType: 'bom-version',
        objectId: versionId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true, cascadeLinesVoided: true }),
      },
      async () => {
        before = (await deps.bomRepo.listVersions(ctx.orgId)).find((v) => v.versionId === versionId) ?? null;
        /*
         * doc 46 · O6a（fail-closed）：**示例版本底下挂着真实录入的行时拒绝停用**。
         * 数据层的停用会连带停用该版本下的全部行（`repositories/masterdata.ts:214`），
         * 于是「停一个示例版本」变成「连带停掉用户的真实 BOM 行」——与清除示例数据同一个坏形状。
         * 只挡「示例父 + 真实子」这一混合形状：真实版本停用照旧（那是用户自己的数据与业务）。
         */
        if (before?.isSample === true) {
          const lines = (await deps.bomRepo.listLines(ctx.orgId)).filter((line) => line.versionId === versionId);
          const real = realChildrenOf(lines);
          assertNoSampleConflict(
            real.length === 0
              ? []
              : [{ childTable: 'bom_line', parentTable: 'bom_version', parentId: versionId, realChildCount: real.length }],
            VERSION_VOID_WORDING,
            { versionId, realLineIds: real.map((line) => line.lineId) },
          );
        }
        // 数据层连带停用该版本下的行（不留「版本停用、行还进展开」的半截结构）
        return assertVoided(versionId, await deps.bomRepo.voidVersion(ctx.orgId, versionId));
      },
    );
  });

  router.post('/api/v1/master/bom/lines', (ctx) =>
    write(
      ctx,
      { objectType: 'bom-line', objectId: (line: BomLine) => line.lineId },
      async () => {
        const line = await parseBomLine(deps, ctx, deps.ids.next('BOML'), null);
        await deps.bomRepo.upsertLine(line);
        return line;
      },
    ),
  );

  router.put('/api/v1/master/bom/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: BomLine | null = null;
    return write(
      ctx,
      { objectType: 'bom-line', objectId: lineId, beforeValue: () => before },
      async () => {
        const lines = await deps.bomRepo.listLines(ctx.orgId);
        const existing = lines.find((l) => l.lineId === lineId);
        if (!existing) throw new DomainError('NOT_FOUND', `BOM 行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        before = existing;
        const next = await parseBomLine(deps, ctx, lineId, existing);
        await deps.bomRepo.upsertLine(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/master/bom/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: BomLine | null = null;
    return write(
      ctx,
      {
        objectType: 'bom-line',
        objectId: lineId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true }),
      },
      async () => {
        // `bom_line` 没有 organization_id 列 → 先按本组织的版本清单确认归属，再停
        const owned = (await deps.bomRepo.listLines(ctx.orgId)).find((l) => l.lineId === lineId);
        if (!owned) throw new DomainError('NOT_FOUND', `BOM 行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        before = owned;
        return assertVoided(lineId, await deps.bomRepo.voidLine(lineId));
      },
    );
  });

  /* ═════════ MRP-08 · 伙伴：供应商与客户（PRD 8.4.4 伙伴 / D-02 补表） ═════════ */

  router.post('/api/v1/master/partners/suppliers', (ctx) =>
    write(
      ctx,
      { objectType: 'supplier', objectId: (sup: Supplier) => sup.supplierId },
      async () => {
        const supplier = parseSupplier(readBody(ctx), { orgId: ctx.orgId, supplierId: deps.ids.next('SUP') });
        const all = await deps.supplierRepo.listByOrg(ctx.orgId);
        assertUniqueCode('code', '供应商编码', all.some((s) => s.code === supplier.code));
        await deps.supplierRepo.upsert(supplier);
        return supplier;
      },
    ),
  );

  router.put('/api/v1/master/partners/suppliers/{supplierId}', (ctx) => {
    const supplierId = ctx.params.supplierId!;
    let before: Supplier | null = null;
    return write(
      ctx,
      { objectType: 'supplier', objectId: supplierId, beforeValue: () => before },
      async () => {
        const all = await deps.supplierRepo.listByOrg(ctx.orgId);
        const existing = all.find((s) => s.supplierId === supplierId);
        if (!existing) throw new DomainError('NOT_FOUND', `供应商 ${supplierId} 不存在或不属于当前组织。`, { supplierId });
        before = existing;
        const next = parseSupplier(readBody(ctx), { orgId: ctx.orgId, supplierId, existing });
        assertUniqueCode('code', '供应商编码', existing.code !== next.code && all.some((s) => s.code === next.code));
        await deps.supplierRepo.upsert(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/master/partners/suppliers/{supplierId}', (ctx) => {
    const supplierId = ctx.params.supplierId!;
    let before: Supplier | null = null;
    return write(
      ctx,
      {
        objectType: 'supplier',
        objectId: supplierId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, status: 'suspended' }),
      },
      async () => {
        before = (await deps.supplierRepo.listByOrg(ctx.orgId)).find((s) => s.supplierId === supplierId) ?? null;
        // 落 `status = 'suspended'`（暂停合作）；**不是** `'blacklisted'`（拉黑属风控，另一条决策线）
        return assertVoided(supplierId, await deps.supplierRepo.disable(ctx.orgId, supplierId));
      },
    );
  });

  router.post('/api/v1/master/partners/customers', (ctx) =>
    write(
      ctx,
      { objectType: 'customer', objectId: (c: Customer) => c.customerId },
      async () => {
        const customer = parseCustomer(readBody(ctx), { orgId: ctx.orgId, customerId: deps.ids.next('CUS') });
        const all = await deps.customerRepo.listByOrg(ctx.orgId);
        assertUniqueCode('code', '客户编码', all.some((c) => c.code === customer.code));
        await deps.customerRepo.upsert(customer);
        return customer;
      },
    ),
  );

  router.put('/api/v1/master/partners/customers/{customerId}', (ctx) => {
    const customerId = ctx.params.customerId!;
    let before: Customer | null = null;
    return write(
      ctx,
      { objectType: 'customer', objectId: customerId, beforeValue: () => before },
      async () => {
        const all = await deps.customerRepo.listByOrg(ctx.orgId);
        const existing = all.find((c) => c.customerId === customerId);
        if (!existing) throw new DomainError('NOT_FOUND', `客户 ${customerId} 不存在或不属于当前组织。`, { customerId });
        before = existing;
        const next = parseCustomer(readBody(ctx), { orgId: ctx.orgId, customerId, existing });
        assertUniqueCode('code', '客户编码', existing.code !== next.code && all.some((c) => c.code === next.code));
        await deps.customerRepo.upsert(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/master/partners/customers/{customerId}', (ctx) => {
    const customerId = ctx.params.customerId!;
    let before: Customer | null = null;
    return write(
      ctx,
      {
        objectType: 'customer',
        objectId: customerId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true }),
      },
      async () => {
        before = (await deps.customerRepo.listByOrg(ctx.orgId)).find((c) => c.customerId === customerId) ?? null;
        return assertVoided(customerId, await deps.customerRepo.void(ctx.orgId, customerId));
      },
    );
  });

  /* ═════════ MRP-09 · 工作日历与例外（PRD 5.3.4 / 7.6「必须应用例外」） ═════════ */

  router.post('/api/v1/master/calendar', (ctx) =>
    write(
      ctx,
      { objectType: 'work-calendar', objectId: (cal: WorkCalendar) => cal.calendarId },
      async () => {
        const calendar = parseCalendar(readBody(ctx), { orgId: ctx.orgId, calendarId: deps.ids.next('CAL') });
        const all = await deps.calendarRepo.listCalendars(ctx.orgId);
        assertUniqueCode('code', '日历编码', all.some((c) => c.code === calendar.code));
        await deps.calendarRepo.upsertCalendar(calendar);
        return calendar;
      },
    ),
  );

  router.put('/api/v1/master/calendar/{calendarId}', (ctx) => {
    const calendarId = ctx.params.calendarId!;
    let before: WorkCalendar | null = null;
    return write(
      ctx,
      { objectType: 'work-calendar', objectId: calendarId, beforeValue: () => before },
      async () => {
        const all = await deps.calendarRepo.listCalendars(ctx.orgId);
        const existing = all.find((c) => c.calendarId === calendarId);
        if (!existing) throw new DomainError('NOT_FOUND', `工作日历 ${calendarId} 不存在或不属于当前组织。`, { calendarId });
        before = existing;
        const next = parseCalendar(readBody(ctx), { orgId: ctx.orgId, calendarId, existing });
        assertUniqueCode('code', '日历编码', existing.code !== next.code && all.some((c) => c.code === next.code));
        await deps.calendarRepo.upsertCalendar(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/master/calendar/{calendarId}', (ctx) => {
    const calendarId = ctx.params.calendarId!;
    let before: WorkCalendar | null = null;
    return write(
      ctx,
      {
        objectType: 'work-calendar',
        objectId: calendarId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true, cascadeExceptionsVoided: true }),
      },
      async () => {
        before = (await deps.calendarRepo.listCalendars(ctx.orgId)).find((c) => c.calendarId === calendarId) ?? null;
        // doc 46 · O6a：同 BOM 版本——示例日历底下的真实例外不被连带停用（纯示例日历照旧可停）
        if (before?.isSample === true) {
          const real = realChildrenOf(await deps.calendarRepo.listExceptions(calendarId));
          assertNoSampleConflict(
            real.length === 0
              ? []
              : [
                  {
                    childTable: 'calendar_exception',
                    parentTable: 'work_calendar',
                    parentId: calendarId,
                    realChildCount: real.length,
                  },
                ],
            CALENDAR_VOID_WORDING,
            { calendarId, realExceptionIds: real.map((item) => item.exceptionId) },
          );
        }
        // 数据层连带停用该日历下的例外日（倒排不会再拿到停用日历的例外，PRD 7.6）
        return assertVoided(calendarId, await deps.calendarRepo.voidCalendar(ctx.orgId, calendarId));
      },
    );
  });

  router.post('/api/v1/master/calendar/exceptions', (ctx) =>
    write(
      ctx,
      { objectType: 'calendar-exception', objectId: (ex: CalendarException) => ex.exceptionId },
      async () => {
        const exception = await parseCalendarException(deps, ctx, deps.ids.next('CALEX'), null);
        await deps.calendarRepo.upsertException(exception);
        return exception;
      },
    ),
  );

  router.put('/api/v1/master/calendar/exceptions/{exceptionId}', (ctx) => {
    const exceptionId = ctx.params.exceptionId!;
    let before: CalendarException | null = null;
    return write(
      ctx,
      { objectType: 'calendar-exception', objectId: exceptionId, beforeValue: () => before },
      async () => {
        // `calendar_exception` 没有 organization_id 列 → 逐个日历反查，确认归属后再改
        const owned = await findOwnedException(deps, ctx.orgId, exceptionId);
        if (!owned) throw new DomainError('NOT_FOUND', `日历例外 ${exceptionId} 不存在或不属于当前组织。`, { exceptionId });
        before = owned;
        const next = await parseCalendarException(deps, ctx, exceptionId, owned);
        await deps.calendarRepo.upsertException(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/master/calendar/exceptions/{exceptionId}', (ctx) => {
    const exceptionId = ctx.params.exceptionId!;
    let before: CalendarException | null = null;
    return write(
      ctx,
      {
        objectType: 'calendar-exception',
        objectId: exceptionId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true }),
      },
      async () => {
        const owned = await findOwnedException(deps, ctx.orgId, exceptionId);
        if (!owned) throw new DomainError('NOT_FOUND', `日历例外 ${exceptionId} 不存在或不属于当前组织。`, { exceptionId });
        before = owned;
        return assertVoided(exceptionId, await deps.calendarRepo.voidException(exceptionId));
      },
    );
  });

  /* ═════════ MRP-10 · 预测批次与行（PRD 8.4.5 / 8.4.6 / 5.3.3 冲销） ═════════ */

  router.post('/api/v1/demand/forecasts/batches', (ctx) =>
    write(
      ctx,
      { objectType: 'forecast-batch', objectId: (b: ForecastBatch) => b.batchId },
      async () => {
        const batch = parseForecastBatch(readBody(ctx), {
          orgId: ctx.orgId,
          batchId: deps.ids.next('FCB'),
          operator: ctx.operator,
          nowIso: deps.clock.now().toISOString(),
        });
        const all = await deps.demandRepo.listForecastBatches(ctx.orgId);
        assertUniqueCode('batchNo', '预测批次号', all.some((b) => b.batchNo === batch.batchNo));
        await deps.demandRepo.saveForecastBatch(batch);
        return batch;
      },
    ),
  );

  router.put('/api/v1/demand/forecasts/batches/{batchId}', (ctx) => {
    const batchId = ctx.params.batchId!;
    let before: ForecastBatch | null = null;
    return write(
      ctx,
      { objectType: 'forecast-batch', objectId: batchId, beforeValue: () => before },
      async () => {
        const existing = await deps.demandRepo.findForecastBatch(ctx.orgId, batchId);
        if (!existing) throw new DomainError('NOT_FOUND', `预测批次 ${batchId} 不存在或不属于当前组织。`, { batchId });
        before = existing;
        const all = await deps.demandRepo.listForecastBatches(ctx.orgId);
        const next = parseForecastBatch(readBody(ctx), {
          orgId: ctx.orgId,
          batchId,
          operator: ctx.operator,
          nowIso: deps.clock.now().toISOString(),
          existing,
        });
        assertUniqueCode('batchNo', '预测批次号', existing.batchNo !== next.batchNo && all.some((b) => b.batchNo === next.batchNo));
        await deps.demandRepo.saveForecastBatch(next);
        return next;
      },
    );
  });

  /**
   * item 6 · Q2（2026-12-16 覆盖 docs/92 旧「不连带停行」口径）：
   * 预测批次停用影响的**只读预查询**。只统计活动行（`voided = 0`）且限当前组织 / 该批次：
   *  - `willVoidCount`：`offset_qty = 0` 且无 `offset_detail` 记录，将随批次停用的行数；
   *  - `retainCount`：有冲销记录（`offset_qty > 0` 或存在 `offset_detail`），保留不动的行数。
   * 批次不存在 / 不属本组织 / 已停用 → 404 `NOT_FOUND`。GET 只读，不写审计；
   * 权限由 `roleGuard` 既有 `GET /api/v1/demand/* → read` 覆盖（`roleGuardCoverage` 有断言）。
   */
  router.get('/api/v1/demand/forecasts/batches/{batchId}/void-impact', async (ctx) => {
    const batchId = ctx.params.batchId!;
    const impact = await deps.demandRepo.forecastBatchVoidImpact(ctx.orgId, batchId);
    if (impact === null) {
      throw new DomainError('NOT_FOUND', `预测批次 ${batchId} 不存在、不属于当前组织，或已停用。`, { batchId });
    }
    return { batchId, willVoidCount: impact.willVoidCount, retainCount: impact.retainCount };
  });

  router.add('DELETE', '/api/v1/demand/forecasts/batches/{batchId}', (ctx) => {
    const batchId = ctx.params.batchId!;
    let before: ForecastBatch | null = null;
    let voidedLineCount = 0;
    let retainedLineCount = 0;
    return write(
      ctx,
      {
        objectType: 'forecast-batch',
        objectId: batchId,
        beforeValue: () => before,
        afterValue: (result) => ({
          ...result,
          voided: true,
          cascadeLinesVoided: true,
          voidedLineCount,
          retainedLineCount,
        }),
      },
      async () => {
        before = await deps.demandRepo.findForecastBatch(ctx.orgId, batchId);
        /*
          **item 6 · Q2（2026-12-16，覆盖 docs/92 旧「不连带停行」口径）**：
          同一停用动作内由服务端连带停用未冲销行（`offset_qty = 0` 且无 `offset_detail`）并置
          `voided = 1`；有冲销记录的行（含部分冲销 / `offset_qty = 0` 但有 `offset_detail`）保留不动。
          与审计同一事务（`writeAudited`）：任一步失败整体回滚。
          响应体保持既有形状 `{ voided: true, id: batchId }`；审计 afterValue 如实带
          `cascadeLinesVoided: true` + `voidedLineCount` / `retainedLineCount`。
          `GET /api/v1/demand/forecasts` 不再返回批次与被连带停用行；保留行仍按既有 `listByOrg`
          口径列出（即使所属批次已停用）—— 冲销明细按 `line_id` 回指不被打断。
        */
        const outcome = await deps.demandRepo.voidForecastBatch(ctx.orgId, batchId);
        voidedLineCount = outcome.willVoidCount;
        retainedLineCount = outcome.retainCount;
        return assertVoided(batchId, outcome.batchVoided);
      },
    );
  });

  router.post('/api/v1/demand/forecasts/lines', (ctx) =>
    write(
      ctx,
      { objectType: 'forecast-line', objectId: (line: ForecastLine) => line.lineId },
      async () => {
        const line = await parseForecastLine(deps, ctx, deps.ids.next('FCL'), null);
        await deps.demandRepo.saveForecastLine(line);
        return line;
      },
    ),
  );

  router.put('/api/v1/demand/forecasts/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: ForecastLine | null = null;
    return write(
      ctx,
      { objectType: 'forecast-line', objectId: lineId, beforeValue: () => before },
      async () => {
        const existing = await deps.demandRepo.findForecastLine(ctx.orgId, lineId);
        if (!existing) throw new DomainError('NOT_FOUND', `预测行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        before = existing;
        const next = await parseForecastLine(deps, ctx, lineId, existing);
        await deps.demandRepo.saveForecastLine(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/demand/forecasts/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: ForecastLine | null = null;
    return write(
      ctx,
      {
        objectType: 'forecast-line',
        objectId: lineId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true }),
      },
      async () => {
        before = await deps.demandRepo.findForecastLine(ctx.orgId, lineId);
        return assertVoided(lineId, await deps.demandRepo.voidForecastLine(ctx.orgId, lineId));
      },
    );
  });

  /* ═════════ MRP-11 · 销售订单行（PRD 8.4.7 / 5.3.3 冲销排序） ═════════ */

  /**
   * 批31 · P1-6：销售**单头一致性**校验（POST / PUT 写入点共用一份）：
   *  ① 组织内**同号异行可录**（多行同单号合法，行号区分）；
   *  ② 同号**不同客户拒绝**（单头客户是单据级属性，同号异客户=拆散一张订单）；
   *  ③ **完全重复行拒绝**（同组织 + 同单号 + 同行号，**含 voided 作废行**——占号保留，
   *     新单不复用作废号；勿照搬 0016 日历例外的「有效行唯一」策略，语义不同）。
   */
  async function assertOrderHeadConsistency(
    deps: BusinessWriteDeps,
    ctx: RequestContext,
    line: SalesOrderLine,
    editingLineId: string | null,
  ): Promise<void> {
    const duplicate = await deps.demandRepo.findByOrderAndLineNo(ctx.orgId, line.orderNo, line.lineNo);
    if (duplicate !== null && duplicate !== undefined && duplicate.lineId !== editingLineId) {
      const voidedMark = (duplicate as { voided?: boolean }).voided === true;
      throw new DomainError(
        'CONFLICT',
        `销售订单 ${line.orderNo} 行 ${String(line.lineNo)} 已存在${voidedMark ? '（原行已作废，单号保留不复用）' : ''}；同一单号同一行号不得重复录入。`,
        { field: 'lineNo', orderNo: line.orderNo, lineNo: line.lineNo },
      );
    }
    const sameOrder = (await deps.demandRepo.listOrders(ctx.orgId)).filter(
      (row) => row.orderNo === line.orderNo && row.lineId !== line.lineId,
    );
    const otherCustomer = sameOrder.find((row) => row.customerId !== line.customerId);
    if (otherCustomer !== undefined) {
      throw new DomainError(
        'CONFLICT',
        `销售订单 ${line.orderNo} 已存在归属客户 ${otherCustomer.customerId} 的行；同一单号下所有行必须同一客户（单头一致性）。`,
        { field: 'customerId', orderNo: line.orderNo, customerId: line.customerId },
      );
    }
  }

  router.post('/api/v1/demand/orders/lines', (ctx) =>
    write(
      ctx,
      { objectType: 'sales-order-line', objectId: (line: SalesOrderLine) => line.lineId },
      async () => {
        const body = readBody(ctx);
        // doc 88 · UX 快赢批：单据编号规则——创建不带订单号时自动生成 `XSDD+YYYYMMDD-NNNN`
        // （当日同前缀最大流水 +1；存量手工单号不含该前缀 ⇒ 不参与 max 推导，天然兼容）；
        // 用户仍可显式给号（给了就用，唯一性由生成器保证）。
        const hasNo = typeof body['orderNo'] === 'string' && (body['orderNo'] as string).trim() !== '';
        if (!hasNo) {
          const day = deps.clock.now().toISOString().slice(0, 10).replace(/-/g, '');
          const prefix = `XSDD${day}-`;
          const all = await deps.demandRepo.listOrders(ctx.orgId);
          let maxSeq = 0;
          for (const line of all) {
            if (!line.orderNo.startsWith(prefix)) continue;
            const tail = Number.parseInt(line.orderNo.slice(prefix.length), 10);
            if (Number.isInteger(tail) && tail > maxSeq) maxSeq = tail;
          }
          body['orderNo'] = `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
        }
        const line = await parseOrderLine(deps, ctx, deps.ids.next('SOL'), null);
        await assertOrderHeadConsistency(deps, ctx, line, null);
        await deps.demandRepo.saveOrderLine(line);
        return line;
      },
    ),
  );

  /**
   * 批30 · B-05：**单行读取契约**（交接单第 8 项）——录入页编辑模式的回填入口。
   * 按组织读（`findOrderLine` 自带组织过滤），行不存在 / 跨组织一律 404；
   * 只读不入写审计（`auditCoverage` 的清单类 GET 登记见对应机检）。
   */
  router.get('/api/v1/demand/orders/lines/{lineId}', async (ctx) => {
    const lineId = ctx.params.lineId!;
    const existing = await deps.demandRepo.findOrderLine(ctx.orgId, lineId);
    if (!existing) throw new DomainError('NOT_FOUND', `销售订单行 ${lineId} 不存在或不属于当前组织。`, { lineId });
    return existing;
  });

  router.put('/api/v1/demand/orders/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: SalesOrderLine | null = null;
    return write(
      ctx,
      { objectType: 'sales-order-line', objectId: lineId, beforeValue: () => before },
      async () => {
        const existing = await deps.demandRepo.findOrderLine(ctx.orgId, lineId);
        if (!existing) throw new DomainError('NOT_FOUND', `销售订单行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        before = existing;
        const next = await parseOrderLine(deps, ctx, lineId, existing);
        await assertOrderHeadConsistency(deps, ctx, next, lineId);
        await deps.demandRepo.saveOrderLine(next);
        return next;
      },
    );
  });

  /*
   * doc 77 · D-6 反审核支线（用户裁决：国内 ERP 通用习惯，零新状态）：
   * `approved → draft`（撤回参与运算）。需求池 / 冲销 / 运算输入只吃 `status === 'approved'`
   * 的行（`offset.ts:67` 过滤），因此反审核即「该行移出需求池与下一轮运算」，
   * 重新审核（PUT status=approved）即自动回归 —— 联动是状态过滤的机制级结果，无第二份实现。
   * 审计经 write() 帮手同事务落 `sales-order-line` before/after。
   */
  router.post('/api/v1/demand/orders/lines/{lineId}:unapprove', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: SalesOrderLine | null = null;
    return write(
      ctx,
      {
        objectType: 'sales-order-line',
        objectId: `${lineId}:unapprove`,
        beforeValue: () => before,
        afterValue: (result) => ({ lineId: result.lineId, status: result.status, revertedFrom: 'approved' }),
      },
      async () => {
        const existing = await deps.demandRepo.findOrderLine(ctx.orgId, lineId);
        if (!existing) throw new DomainError('NOT_FOUND', `销售订单行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        if (existing.status !== 'approved') {
          throw new DomainError('CONFLICT', `销售订单行 ${lineId} 不是已审核状态（当前 ${existing.status}），无需反审核。`, {
            lineId,
            status: existing.status,
          });
        }
        before = existing;
        const next: SalesOrderLine = { ...existing, status: 'draft' };
        await deps.demandRepo.saveOrderLine(next);
        return next;
      },
    );
  });

  /*
   * doc 76：PATCH 与 PUT 同 handler —— 校验助手对未提供的字段一律「回落既有值」
   * （parseOrderLine 的 `existing` 回落链），因此 PATCH 天然是「缺省回落原值」的部分更新。
   */
  /*
   * doc 88 · UX 快赢批：`:close` 关单专用动作（closed 是**唯一**从 approved 直接转出的状态边；
   * 仅 approved 可关；write() 同事务审计 before/after；非 approved 报 409 引导走反审核或保持）。
   */
  router.post('/api/v1/demand/orders/lines/{lineId}:close', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: SalesOrderLine | null = null;
    return write(
      ctx,
      {
        objectType: 'sales-order-line',
        objectId: `${lineId}:close`,
        beforeValue: () => before,
        afterValue: (result) => ({ lineId: result.lineId, status: result.status, closedFrom: 'approved' }),
      },
      async () => {
        const existing = await deps.demandRepo.findOrderLine(ctx.orgId, lineId);
        if (!existing) throw new DomainError('NOT_FOUND', `销售订单行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        if (existing.status !== 'approved') {
          throw new DomainError(
            'CONFLICT',
            `销售订单行 ${lineId} 当前状态 ${existing.status}：仅「已审核」可关闭（草稿请直接停用；已关闭行不可重复关闭）。`,
            { lineId, status: existing.status },
          );
        }
        before = existing;
        const next: SalesOrderLine = { ...existing, status: 'closed' };
        await deps.demandRepo.saveOrderLine(next);
        return next;
      },
    );
  });

  router.add('PATCH', '/api/v1/demand/orders/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: SalesOrderLine | null = null;
    return write(
      ctx,
      { objectType: 'sales-order-line', objectId: lineId, beforeValue: () => before },
      async () => {
        const existing = await deps.demandRepo.findOrderLine(ctx.orgId, lineId);
        if (!existing) throw new DomainError('NOT_FOUND', `销售订单行 ${lineId} 不存在或不属于当前组织。`, { lineId });
        before = existing;
        const next = await parseOrderLine(deps, ctx, lineId, existing);
        await deps.demandRepo.saveOrderLine(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/demand/orders/lines/{lineId}', (ctx) => {
    const lineId = ctx.params.lineId!;
    let before: SalesOrderLine | null = null;
    return write(
      ctx,
      {
        objectType: 'sales-order-line',
        objectId: lineId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true }),
      },
      async () => {
        before = await deps.demandRepo.findOrderLine(ctx.orgId, lineId);
        /*
          ⚠️ 停用落 `voided = 1`，**不落 `order_status = 'closed'`**：
          `draft` / `approved` / `closed` 是订单履行生命周期（PRD 8.4.7），由业务人员按订单事实维护；
          机器停用去改它，两种来源就混在同一个字段里、再也分不清是订单关闭还是记录停用。判据见迁移 0014 文件头。
        */
        return assertVoided(lineId, await deps.demandRepo.voidOrderLine(ctx.orgId, lineId));
      },
    );
  });

  /* ═════════ MRP-13 / MRP-14 · 供应批次（PRD 5.5.2 / 8.4.8 / 5.7.4 批次追溯） ═════════ */

  router.post('/api/v1/supply/batches', (ctx) =>
    write(
      ctx,
      { objectType: 'supply-batch', objectId: (record: SupplyBatchRecord) => record.batchId },
      async () => {
        const record = await parseSupplyBatch(deps, ctx, deps.ids.next('SB'), null);
        await deps.supplyRepo.saveSupplyBatch(record);
        return record;
      },
    ),
  );

  router.put('/api/v1/supply/batches/{batchId}', (ctx) => {
    const batchId = ctx.params.batchId!;
    let before: SupplyBatchRecord | null = null;
    return write(
      ctx,
      { objectType: 'supply-batch', objectId: batchId, beforeValue: () => before },
      async () => {
        const existing = await deps.supplyRepo.findSupplyBatch(ctx.orgId, batchId);
        if (!existing) throw new DomainError('NOT_FOUND', `供应批次 ${batchId} 不存在或不属于当前组织。`, { batchId });
        before = existing;
        const next = await parseSupplyBatch(deps, ctx, batchId, existing);
        await deps.supplyRepo.saveSupplyBatch(next);
        return next;
      },
    );
  });

  router.add('DELETE', '/api/v1/supply/batches/{batchId}', (ctx) => {
    const batchId = ctx.params.batchId!;
    let before: SupplyBatchRecord | null = null;
    return write(
      ctx,
      {
        objectType: 'supply-batch',
        objectId: batchId,
        beforeValue: () => before,
        afterValue: (result) => ({ ...result, voided: true }),
      },
      async () => {
        before = await deps.supplyRepo.findSupplyBatch(ctx.orgId, batchId);
        /*
          供应批次是**运算输入**（现存 / 在途 / 在制都会进净需求），停用它就改了运算口径 ——
          所以读通道（`listByOrg` / `listByMaterial` / `trace`）一律带 `voided = 0`，停用即「运算拿不到」。

          **原缺口已随停用化消解**（docs/92 · 第 4 项）：A-15 当时写的是
          「本轮不做『已被某次快照引用则禁删』的拦截……删除是诚实生效的，写进 docs/91 未尽项」。
          改成软删之后行不再消失，快照行与冲销回指都还指得到头，**不需要再建那道拦截**
          （要反查快照行与供应批次的关联本来属 A-7 导入 / 快照治理的范围，现在也不必做了）。
          批次追溯（PRD 5.7.4）与重放因此对得上 —— 这是本项收敛的主要收益。
        */
        return assertVoided(batchId, await deps.supplyRepo.voidSupplyBatch(ctx.orgId, batchId));
      },
    );
  });

  /* ═════════ MRP-13 · 库存快照录入（PRD 5.5.1 / 8.4.9；doc 54 · O8a） ═════════
   *
   * **只有一条创建口**：一份新快照 = 一条 `snapshot_header` + N 条 `inventory_snapshot_line`，
   * 同事务落库。往既有快照补行 / 改行 / 删行都没有端点
   * （`m2BusinessWrites.test.ts` 与 `m2BusinessWritesHttp.test.ts` 钉的那条
   * 「`POST /api/v1/supply/inventory-snapshot-lines` 不存在」探针继续有效 ——
   * 本批开的是「取数生成新快照」，不是「改历史快照」，PRD 5.5.1 与 09 的口径一条没松）。
   * 权限位复用 `/api/v1/supply/*` 的 `write-supply`（docs/91 同句的批次录入就是这一位），0 新增。
   */

  router.post('/api/v1/supply/inventory-snapshots', (ctx) =>
    write(
      ctx,
      {
        objectType: 'inventory-snapshot',
        objectId: (result: InventorySnapshotCaptureResult) => result.snapshotNo,
        // 审计的 before/after 只落「份数与合计」：逐行数值已经在那份快照里不可变，抄进审计只会漂
        afterValue: (result) =>
          `即时库存 ${result.totals.onHand}｜在途 ${result.totals.inTransit}｜已分配 ${result.totals.allocated}｜${String(result.lineCount)} 行`,
      },
      async () => {
        const body = readBody(ctx);
        const rows = body['rows'];
        if (!Array.isArray(rows)) {
          throw new DomainError(
            'VALIDATION_FAILED',
            '库存快照需要 rows 数组（每行：物料编码 / 即时库存 / 在途数量 / 已分配数量）。',
            { field: 'rows' },
          );
        }
        const rawSnapshotDate = body['snapshotDate'];
        if (rawSnapshotDate !== undefined && typeof rawSnapshotDate !== 'string') {
          throw new DomainError('VALIDATION_FAILED', '快照日期必须是文本（YYYY-MM-DD）。', { field: 'snapshotDate' });
        }
        // 组织只从会话来：请求体里的 orgId / organizationId 一律忽略（与全仓写侧同口径）
        return await captureInventorySnapshot(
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
            rows: rows as readonly InventorySnapshotInputRow[],
            snapshotDate:
              rawSnapshotDate ??
              todayInTimeZone(await resolveOrgTimeZoneFor(deps.orgTimeZone, ctx.orgId), deps.clock.now()),
            /**
             * 手工录入口的幂等键**可选**（doc 59 · 裁决②）：界面一次填写就是一次取数，
             * 不带键 = 再生成一份；Excel 导入那条路才是必带（重复上传同一文件属常态）。
             */
            idempotencyKey: normalizeIdempotencyKey(ctx.headers[IDEMPOTENCY_KEY_HEADER]),
          },
        );
      },
    ),
  );

  /** 快照行只读回显（不可编辑的证据面：只有 GET，没有任何 PUT / PATCH / DELETE） */
  router.get('/api/v1/supply/inventory-snapshots/{snapshotNo}/lines', async (ctx) => {
    const snapshotNo = ctx.params.snapshotNo!;
    const header = await deps.snapshotRepo.findByNo(snapshotNo);
    if (header === null || header.organizationId !== ctx.orgId) {
      throw new DomainError('NOT_FOUND', `快照 ${snapshotNo} 不存在或不属于当前组织。`, { snapshotNo });
    }
    const lines = await deps.snapshotRepo.listInventoryLines(ctx.orgId, snapshotNo);
    return {
      snapshotNo,
      snapshotDate: header.snapshotDate,
      inputHash: header.inputHash,
      lineCount: lines.length,
      lines,
      notes: INVENTORY_SNAPSHOT_NOTES,
    };
  });

  /**
   * 本组织「有库存行的快照」清单（运算取数与界面都要看得见选法结果）。
   *
   * doc 57 · O8b1：MRP-13 要把「哪一份会被下一轮选中」显示出来，光有号与日期不够——
   * 计划员判断的第一眼是「这份有多少行、合计量级对不对、是不是示例数据」。
   * 逐份回读行数与合计走的是**已有的端口读法**（`listInventoryLines`），不新增端口面；
   * 份数上界就是保留策略里的快照份数（不是行数），所以这里的 N 次读是有界的。
   */
  router.get('/api/v1/supply/inventory-snapshots', async (ctx) => {
    const sources = await deps.snapshotRepo.listInventorySnapshotSources(ctx.orgId);
    const headers = await deps.snapshotRepo.listByOrg(ctx.orgId);
    const byNo = new Map(headers.map((header) => [header.snapshotNo, header]));
    /**
     * 「下一轮会不会用上这一份」用**领域层同一个选择函数**算（不是「它排第一」的另一次实现）：
     * 录入口 / 导入口的回显与清单标记必须同一个判据，否则界面会出现两份「会不会生效」。
     */
    const nextSourceNo = selectInventorySourceSnapshot(sources)?.snapshotNo ?? null;
    const snapshots = [];
    for (const { snapshotNo, sampleOnly } of sources) {
      const lines = await deps.snapshotRepo.listInventoryLines(ctx.orgId, snapshotNo);
      const totals = lines.reduce(
        (acc, line) => ({
          onHand: acc.onHand + line.onHand,
          inTransit: acc.inTransit + line.inTransit,
          allocated: acc.allocated + line.allocated,
        }),
        { onHand: 0, inTransit: 0, allocated: 0 },
      );
      const sampleLines = lines.filter((line) => line.isSample).length;
      snapshots.push({
        snapshotNo,
        snapshotDate: byNo.get(snapshotNo)?.snapshotDate ?? null,
        lineCount: lines.length,
        totals,
        /** 示例数据标记按「这份快照的行」判：全示例 / 全人工 / 混合（混合只在历史数据里出现） */
        sourceKind: sampleLines === 0 ? 'manual' : sampleLines === lines.length ? 'sample' : 'mixed',
        /** 排序即结论：真实优先后的第一份才是下一轮的库存来源（doc 59 · 必须修 #2 修法 C） */
        willBeUsedByNextRun: snapshotNo === nextSourceNo,
        /** 整份都是示例行 ⇒ 即便被选中也是「吃示例库存」，界面必须与告警同色呈现 */
        sampleOnly,
      } as const);
    }
    return { snapshots, notes: INVENTORY_SNAPSHOT_NOTES };
  });
}

/* ───────────── 余下实体的入参校验（模块级，导出给单测） ───────────── */

const SUPPLIER_STATUS = ['active', 'suspended', 'blacklisted'] as const;
const ORDER_STATUS = ['draft', 'approved', 'closed'] as const;
const SUPPLY_TYPES = ['on-hand', 'purchase-in-transit', 'production-wip', 'internal-confirmed-plan'] as const;
const FORECAST_SOURCES = ['erp', 'excel'] as const;

export function parseSupplier(
  body: Body,
  options: { orgId: string; supplierId: string; existing?: Supplier | null },
): Supplier {
  return {
    supplierId: options.supplierId,
    orgId: options.orgId,
    code: readText(body, 'code', '供应商编码') as string,
    name: readText(body, 'name', '供应商名称') as string,
    // 主数据就绪校验要求「合作中」；黑名单 / 暂停是合法状态，但运算会因此缺供应商 → 风险码
    status: readEnum(body, 'status', '状态', SUPPLIER_STATUS, {
      fallback: options.existing?.status ?? 'active',
    }) as Supplier['status'],
    isSample: false,
  };
}

export function parseCustomer(
  body: Body,
  options: { orgId: string; customerId: string; existing?: Customer | null },
): Customer {
  return {
    customerId: options.customerId,
    orgId: options.orgId,
    code: readText(body, 'code', '客户编码') as string,
    name: readText(body, 'name', '客户名称') as string,
    // 冲销排序优先级：数值越小越优先（PRD 5.3.3）
    priority: readNumberOrDefault(body, 'priority', '冲销优先级', options.existing?.priority ?? 1, {
      min: 1,
      integer: true,
    }),
    isSample: false,
  };
}

/**
 * 组织级周工作模式入参（item 9 · docs/25 第 2 项）：`defaultWorkingDays` 必须是 7 个布尔
 * （下标 0=周一 … 6=周日）。未传时：编辑沿用既有值、新建用默认周一至周五（向后兼容）。
 * 违规统一 400 `VALIDATION_FAILED` + `details.field='defaultWorkingDays'`；长度 / 至少一天工作日
 * 的判定沿用领域 `validateWorkCalendar`（错误码 LENGTH / NO_WORKING_DAY 带在 details.code 与 issues）。
 */
function readDefaultWorkingDays(body: Body, fallback: readonly boolean[]): readonly boolean[] {
  if (!has(body, 'defaultWorkingDays')) return [...fallback];
  const raw = body['defaultWorkingDays'];
  if (!Array.isArray(raw)) {
    invalid('defaultWorkingDays', '默认工作日必须为长度为 7 的布尔数组（周一至周日逐日）。');
  }
  if (!raw.every((day) => typeof day === 'boolean')) {
    invalid('defaultWorkingDays', '默认工作日每一项必须是布尔值（工作日 true / 非工作日 false）。');
  }
  return [...(raw as readonly boolean[])];
}

export function parseCalendar(
  body: Body,
  options: { orgId: string; calendarId: string; existing?: WorkCalendar | null },
): WorkCalendar {
  const code = readText(body, 'code', '日历编码') as string;
  const name = readText(body, 'name', '日历名称') as string;
  const defaultWorkingDays = readDefaultWorkingDays(
    body,
    options.existing?.defaultWorkingDays ?? DEFAULT_WORKING_DAYS,
  );
  const calendar: WorkCalendar = {
    calendarId: options.calendarId,
    orgId: options.orgId,
    code,
    name,
    isSample: false,
    defaultWorkingDays,
  };
  // 领域校验唯一一份：长度 7 / 至少一天工作日（错误码 LENGTH / NO_WORKING_DAY）
  const issues = validateWorkCalendar({
    calendar,
    exceptions: [],
    defaultWorkingDays,
  }).filter((issue) => issue.field === 'defaultWorkingDays');
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new DomainError('VALIDATION_FAILED', first.message, {
      field: 'defaultWorkingDays',
      code: first.code,
      issues,
    });
  }
  return calendar;
}

/** 日历例外：`calendar_exception` 无组织列 → 归属按 `calendarId` 反查日历确认 */
export async function parseCalendarException(
  deps: BusinessWriteDeps,
  ctx: RequestContext,
  exceptionId: string,
  existing: CalendarException | null,
): Promise<CalendarException> {
  const body = readBody(ctx);
  const calendars = await deps.calendarRepo.listCalendars(ctx.orgId);
  const calendarId =
    readText(body, 'calendarId', '工作日历', existing === null) ?? existing?.calendarId ?? '';
  assertReference('calendarId', '工作日历', calendars.some((c) => c.calendarId === calendarId));
  const exception: CalendarException = {
    exceptionId,
    calendarId,
    date: readDate(body, 'date', '例外日期', existing === null) ?? existing?.date ?? '',
    // 法定节假日为假，调休上班为真（PRD 7.6）
    isWorkingDay:
      readBool(body, 'isWorkingDay', '是否工作日', existing === null) ?? existing?.isWorkingDay ?? false,
    name: readText(body, 'name', '例外名称', existing === null) ?? existing?.name ?? '',
    isSample: false,
  };
  /*
    item 6 · Q4：同一 `calendarId` + 同一 `date` 只允许一条**活动**例外（`voided = 0`）。
    - `listExceptions` 读通道只返回活动行 → 已停用例外不占位（停用后同日可重建）；
    - PUT 排除自身（同一例外同日可重复保存），改到别的日历 / 日期按目标 `(calendarId, date)` 查重；
    - 冲突 → 409 `CONFLICT`，`details.field = 'date'`（并带 `calendarId` / `date`）。
    `calendar_exception` 没有组织列，归属已由上面按 `calendarId` 反查本组织日历确认。
  */
  const siblings = await deps.calendarRepo.listExceptions(calendarId);
  if (siblings.some((e) => e.exceptionId !== exceptionId && e.date === exception.date)) {
    throw new DomainError(
      'CONFLICT',
      `工作日历 ${calendarId} 在 ${exception.date} 已存在活动例外日，不能重复录入；请先停用原例外日再重建。`,
      { field: 'date', calendarId, date: exception.date },
    );
  }
  return exception;
}

/** 在本组织的日历清单里反查某条例外（找不到 = 不属于本组织） */
export async function findOwnedException(
  deps: BusinessWriteDeps,
  orgId: string,
  exceptionId: string,
): Promise<CalendarException | null> {
  const calendars = await deps.calendarRepo.listCalendars(orgId);
  for (const cal of calendars) {
    const exceptions = await deps.calendarRepo.listExceptions(cal.calendarId);
    const found = exceptions.find((e) => e.exceptionId === exceptionId);
    if (found) return found;
  }
  return null;
}

export function parseForecastBatch(
  body: Body,
  options: {
    orgId: string;
    batchId: string;
    operator: string;
    nowIso: string;
    existing?: ForecastBatch | null;
  },
): ForecastBatch {
  return {
    batchId: options.batchId,
    orgId: options.orgId,
    batchNo: readText(body, 'batchNo', '预测批次号') as string,
    source: readEnum(body, 'source', '来源', FORECAST_SOURCES, {
      fallback: options.existing?.source ?? 'excel',
    }) as ForecastBatch['source'],
    // ERP 导入批次必须带源批次号（冲销排序要「ERP 先于 Excel」，源批次号是追溯依据）
    sourceBatch:
      readText(body, 'sourceBatch', '源批次号', false) ?? options.existing?.sourceBatch ?? null,
    // 导入时间由服务端打（不信前端传的时区与时间）；编辑时保留首次导入时间
    importedAt: options.existing?.importedAt ?? options.nowIso,
    operator: options.operator,
    isSample: false,
  };
}

/**
 * 预测行入参。
 * `offsetQty` / `remainingQty` **不由人工录入**：它们是冲销结果（`saveOffsetResult` 回写），
 * 人工写死会让「已冲销量」与冲销明细对不上 → 这里一律 `offsetQty = 0`、`remainingQty = qty`。
 * 编辑时若行已被冲销（`offsetQty > 0`），**禁止改量**（CONFLICT）：
 * 改了量就等于改了冲销基数，而冲销明细已按旧量固化在 `offset_detail` 里。
 */
export async function parseForecastLine(
  deps: BusinessWriteDeps,
  ctx: RequestContext,
  lineId: string,
  existing: ForecastLine | null,
): Promise<ForecastLine> {
  const body = readBody(ctx);
  const batches = await deps.demandRepo.listForecastBatches(ctx.orgId);
  const batchId = readText(body, 'batchId', '预测批次', existing === null) ?? existing?.batchId ?? '';
  assertReference('batchId', '预测批次', batches.some((b) => b.batchId === batchId));
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const materialId =
    readText(body, 'materialId', '物料', existing === null) ?? existing?.materialId ?? '';
  assertReference('materialId', '物料', materials.some((m) => m.materialId === materialId));
  const weekBucketStart =
    readDate(body, 'weekBucketStart', '周桶起始日（周一）', existing === null) ?? existing?.weekBucketStart ?? '';
  // item 6 · Q4：POST / PUT 一致校验（真实日历日期 + 周一；UTC 判断避免本地时区偏移）
  assertWeekBucketStart(weekBucketStart);
  const qty =
    readNumber(body, 'qty', '预测数量', existing === null ? { required: true, minExclusive: true } : { minExclusive: true }) ??
    existing?.qty ??
    0;
  if (existing !== null && existing.offsetQty > 0 && qty !== existing.qty) {
    throw new DomainError(
      'CONFLICT',
      `预测行 ${lineId} 已被冲销 ${existing.offsetQty}，不能改量；请作废后重新录入，或走冲销回写。`,
      { lineId, offsetQty: existing.offsetQty },
    );
  }
  return {
    lineId,
    batchId,
    orgId: ctx.orgId,
    materialId,
    weekBucketStart,
    qty,
    offsetQty: existing?.offsetQty ?? 0,
    remainingQty: qty - (existing?.offsetQty ?? 0),
    isSample: false,
  };
}

/** 销售订单行入参；`offsetQty` / `remainingQty` 同预测行口径（冲销结果，不由人工录入） */
export async function parseOrderLine(
  deps: BusinessWriteDeps,
  ctx: RequestContext,
  lineId: string,
  existing: SalesOrderLine | null,
): Promise<SalesOrderLine> {
  const body = readBody(ctx);
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const materialId =
    readText(body, 'materialId', '物料', existing === null) ?? existing?.materialId ?? '';
  assertReference('materialId', '物料', materials.some((m) => m.materialId === materialId));
  const customers = await deps.customerRepo.listByOrg(ctx.orgId);
  const customerId = readText(body, 'customerId', '客户', existing === null) ?? existing?.customerId ?? '';
  assertReference('customerId', '客户', customers.some((c) => c.customerId === customerId));
  const qty =
    readNumber(body, 'qty', '订单数量', existing === null ? { required: true, minExclusive: true } : { minExclusive: true }) ??
    existing?.qty ??
    0;
  if (existing !== null && existing.offsetQty > 0 && qty !== existing.qty) {
    throw new DomainError(
      'CONFLICT',
      `销售订单行 ${lineId} 已被冲销 ${existing.offsetQty}，不能改量；请作废后重新录入，或走冲销回写。`,
      { lineId, offsetQty: existing.offsetQty },
    );
  }
  /*
   * doc 76 · D-6 停报守卫：`qty` / `deliveryDate` / `material` 是参与运算的关键字段。
   * `approved` 行改这三个字段应走 PRD 6.1 变更支线（新版本行 + 旧行保留 + 审计），
   * 但销售订单行当前**没有版本机制**（`plan_order` 的 revision 机制不适用于本表），
   * 实现代价歧义已按任务书停报 ⇒ 本批先以 409 保守拦截（宁可拦住，不可静默改历史运算输入）；
   * 变更支线落地后由后续批替换本守卫。非关键字段（备注 / 收货 / 商务等）不受影响，可就地改。
   */
  if (existing !== null && existing.status === 'approved') {
    const changingKeys =
      (body.qty !== undefined && readNumber(body, 'qty', '订单数量') !== existing.qty) ||
      (body.deliveryDate !== undefined && readDate(body, 'deliveryDate', '交付日期') !== existing.deliveryDate) ||
      (body.materialId !== undefined && readText(body, 'materialId', '物料') !== existing.materialId);
    if (changingKeys) {
      throw new DomainError(
        'CONFLICT',
        `已批准的销售订单行 ${lineId} 改动关键字段（数量 / 交付日期 / 物料）前请先反审核（POST :unapprove → draft，改完重新审核）。`,
        { lineId, status: existing.status },
      );
    }
  }
  /*
   * 单位三件（doc 76 · D-7 档案带出）：销售单位 / 基本单位 / 换算率。
   * 缺省带出：base_unit 取物料档案基本单位、sales_unit 缺省同 base_unit、conversion_rate 缺省 1；
   * 允许覆盖换算率（必须 > 0）。数量按基本单位参与运算（PRD 5.3.1），录入量不做换算改写 ——
   * `qty` 语义仍是「客户要多少（销售单位口径）」，换算率只作记录与展示（本批不改变运算输入口径）。
   */
  const material = materials.find((m) => m.materialId === materialId);
  const materialBaseUnit = material?.baseUnit ?? null;
  // 带出优先、缺省次之：body 覆盖 → 既有值 → 物料档案基本单位（D-7 档案带出）。
  // 带不出再判必填（物料档案的基本单位本身是必填字段，正常不会走到这）。
  const salesUnit = readText(body, 'salesUnit', '销售单位', false) ?? existing?.salesUnit ?? materialBaseUnit;
  const baseUnit = readText(body, 'baseUnit', '基本单位', false) ?? existing?.baseUnit ?? materialBaseUnit;
  if (salesUnit === null || salesUnit === '') {
    throw new DomainError('VALIDATION_FAILED', '销售单位必填（物料档案也未配置基本单位）。', { field: 'salesUnit' });
  }
  if (baseUnit === null || baseUnit === '') {
    throw new DomainError('VALIDATION_FAILED', '基本单位必填（物料档案也未配置基本单位）。', { field: 'baseUnit' });
  }
  const conversionRateRaw =
    readNumber(body, 'conversionRate', '换算率', { minExclusive: true }) ?? existing?.conversionRate ?? 1;
  if (conversionRateRaw === null || conversionRateRaw <= 0) {
    throw new DomainError('VALIDATION_FAILED', '换算率必须大于 0。', { field: 'conversionRate', received: conversionRateRaw });
  }
  /* ── 迁移 0026 新增列（全部选填、只存录入值、不参与运算；PATCH/PUT 缺省回落原值——既有助手手法） ── */
  return {
    lineId,
    orgId: ctx.orgId,
    orderNo: readText(body, 'orderNo', '订单号', existing === null) ?? existing?.orderNo ?? '',
    lineNo:
      readNumber(body, 'lineNo', '行号', existing === null ? { required: true, min: 1, integer: true } : { min: 1, integer: true }) ??
      existing?.lineNo ??
      1,
    materialId,
    qty,
    deliveryDate:
      readDate(body, 'deliveryDate', '请求交付日期', existing === null) ?? existing?.deliveryDate ?? '',
    customerId,
    status: (() => {
      const next = readEnum(body, 'status', '订单状态', ORDER_STATUS, {
        fallback: existing?.status ?? 'draft',
      }) as SalesOrderLine['status'];
      // doc 88 · UX 快赢批：closed 是**专用动作**（POST :close，仅 approved 可关、写审计）——
      // PUT/PATCH 不再接受「改写为 closed」，返回引导；草稿/已审核互改不受影响。
      if (existing !== null && existing.status !== 'closed' && next === 'closed') {
        throw new DomainError(
          'VALIDATION_FAILED',
          '订单关闭请使用专用动作：POST /api/v1/demand/orders/lines/{lineId}:close（仅已审核行可关，写审计留痕）。',
          { field: 'status' },
        );
      }
      return next;
    })(),
    offsetQty: existing?.offsetQty ?? 0,
    remainingQty: qty - (existing?.offsetQty ?? 0),
    isSample: false,
    promisedDeliveryDate:
      readDate(body, 'promisedDeliveryDate', '承诺交付日期', false) ?? existing?.promisedDeliveryDate ?? null,
    orderDate: readDate(body, 'orderDate', '订单日期', existing === null) ?? existing?.orderDate ?? null,
    salesUnit,
    baseUnit,
    conversionRate: conversionRateRaw,
    customerPoNo: readText(body, 'customerPoNo', '客户 PO 号', false) ?? existing?.customerPoNo ?? null,
    amountExclTax: readNumber(body, 'amountExclTax', '无税金额', { min: 0 }) ?? existing?.amountExclTax ?? null,
    taxAmount: readNumber(body, 'taxAmount', '税额', { min: 0 }) ?? existing?.taxAmount ?? null,
    amountInclTax: readNumber(body, 'amountInclTax', '价税合计', { min: 0 }) ?? existing?.amountInclTax ?? null,
    receiver: readText(body, 'receiver', '收货方', false) ?? existing?.receiver ?? null,
    receiverAddress: readText(body, 'receiverAddress', '收货地址', false) ?? existing?.receiverAddress ?? null,
    receiverContact: readText(body, 'receiverContact', '联系人', false) ?? existing?.receiverContact ?? null,
    receiverPhone: readText(body, 'receiverPhone', '电话', false) ?? existing?.receiverPhone ?? null,
    sourceType: readText(body, 'sourceType', '源单类型', false) ?? existing?.sourceType ?? null,
    sourceNo: readText(body, 'sourceNo', '源单编号', false) ?? existing?.sourceNo ?? null,
    contractNo: readText(body, 'contractNo', '合同号', false) ?? existing?.contractNo ?? null,
    projectNo: readText(body, 'projectNo', '项目号', false) ?? existing?.projectNo ?? null,
    salesDept: readText(body, 'salesDept', '销售部门', false) ?? existing?.salesDept ?? null,
    salesperson: readText(body, 'salesperson', '销售员', false) ?? existing?.salesperson ?? null,
    priority: readText(body, 'priority', '优先级', false) ?? existing?.priority ?? null,
    closeReason: readText(body, 'closeReason', '关闭原因', false) ?? existing?.closeReason ?? null,
    note: readText(body, 'note', '备注', false) ?? existing?.note ?? null,
  };
}

/**
 * 供应批次入参（PRD 5.5.2 / 8.4.8）。
 * **在途与在制的 `expectedDate` / `sourceDocNo` 必填**（与 `@mrp/api-client` 的
 * `SupplyBatch` 契约注释「在途与在制必填」同口径）：现存批次没有这两个字段的意义。
 */
export async function parseSupplyBatch(
  deps: BusinessWriteDeps,
  ctx: RequestContext,
  batchId: string,
  existing: SupplyBatchRecord | null,
): Promise<SupplyBatchRecord> {
  const body = readBody(ctx);
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const materialId =
    readText(body, 'materialId', '物料', existing === null) ?? existing?.materialId ?? '';
  assertReference('materialId', '物料', materials.some((m) => m.materialId === materialId));
  const supplyType = readEnum(body, 'supplyType', '供应类型', SUPPLY_TYPES, {
    fallback: existing?.supplyType ?? 'on-hand',
  }) as SupplyBatchRecord['supplyType'];
  const needsSource = supplyType === 'purchase-in-transit' || supplyType === 'production-wip';
  const expectedDate =
    readDate(body, 'expectedDate', '预计到货 / 完工日期', needsSource && existing === null) ??
    existing?.expectedDate ??
    null;
  const sourceDocNo =
    readText(body, 'sourceDocNo', '源单据号', needsSource && existing === null) ?? existing?.sourceDocNo ?? null;
  if (needsSource && (expectedDate === null || sourceDocNo === null)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `供应类型为「${supplyType}」时，预计到货 / 完工日期与源单据号必填。`,
      { supplyType, field: expectedDate === null ? 'expectedDate' : 'sourceDocNo' },
    );
  }
  return {
    batchId,
    organizationId: ctx.orgId,
    materialId,
    batchNo: readText(body, 'batchNo', '批次号') as string,
    supplyType,
    qty:
      readNumber(body, 'qty', '数量', existing === null ? { required: true, minExclusive: true } : { minExclusive: true }) ??
      existing?.qty ??
      0,
    expectedDate,
    sourceDocNo,
    isSample: false,
  };
}

/**
 * BOM 行入参（新建 / 编辑共用）。
 * `bom_line` 表没有 `organization_id` 列，**归属只能按 `version_id` 反查版本**：
 * 版本不在本组织清单里 → 判红，不接受跨组织挂行。
 */
async function parseBomLine(
  deps: BusinessWriteDeps,
  ctx: RequestContext,
  lineId: string,
  existing: BomLine | null,
): Promise<BomLine> {
  const body = readBody(ctx);
  const versions = await deps.bomRepo.listVersions(ctx.orgId);
  const versionId =
    readText(body, 'versionId', 'BOM 版本', existing !== null ? false : true) ?? existing?.versionId ?? '';
  assertReference('versionId', 'BOM 版本', versions.some((v) => v.versionId === versionId));
  const materials = await deps.materialRepo.listByOrg(ctx.orgId);
  const childMaterialId =
    readText(body, 'childMaterialId', '子件物料', existing !== null ? false : true) ?? existing?.childMaterialId ?? '';
  assertReference('childMaterialId', '子件物料', materials.some((m) => m.materialId === childMaterialId));
  const substituteMaterialId =
    readText(body, 'substituteMaterialId', '替代料', false) ?? existing?.substituteMaterialId ?? null;
  if (substituteMaterialId !== null) {
    assertReference('substituteMaterialId', '替代料', materials.some((m) => m.materialId === substituteMaterialId));
  }
  return {
    lineId,
    versionId,
    childMaterialId,
    // 用量必须 > 0（PRD 8.4.4「大于 0，按基本单位」）
    usage:
      readNumber(body, 'usage', '用量', existing !== null ? { minExclusive: true } : { required: true, minExclusive: true }) ??
      existing?.usage ??
      0,
    scrapRate:
      readNumber(body, 'scrapRate', '损耗率', { min: 0 }) ?? existing?.scrapRate ?? 0,
    substituteMaterialId,
    substituteRatio:
      body.substituteRatio === undefined
        ? (existing?.substituteRatio ?? null)
        : (readNumber(body, 'substituteRatio', '替代料比例', { min: 0 }) ?? null),
    isSample: false,
    /**
     * 行级偏置期（天，可正可负，整数）。**不带该字段即沿用原值 / 默认 0**（PRD 5.3.2 · doc 33 A-1）；
     * ±3650 是配置错误护栏（与展望期上界同量级），不是业务限制。
     */
    offsetDays:
      body.offsetDays === undefined
        ? (existing?.offsetDays ?? 0)
        : (readNumber(body, 'offsetDays', '偏置期', { integer: true, min: -3650, max: 3650 }) ?? 0),
  };
}