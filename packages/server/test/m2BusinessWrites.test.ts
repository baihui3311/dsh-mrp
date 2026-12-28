/**
 * docs/91 · M2 · A-15 —— 主数据 / 需求 / 供应**写端点**的接入层单测。
 *
 * 要证明的事（14 号清单 A-15「不能录入 / 编辑 / 删除」的补齐口径）：
 *
 * 1. **入参校验**在接入层生效：必填 / 类型 / 取值域 / 引用存在 / 编码唯一，
 *    不过一律 `VALIDATION_FAILED`（400）或 `CONFLICT`（409），并在 `details.field` 指名字段；
 * 2. **组织标识只从会话来**：请求体里塞 `orgId` / `organizationId` 一律被忽略；
 * 3. **只读态双保险**：`requireWritable` 先停，落库通道一次都不被调用；
 * 4. **停用不谎报**：停别人组织的行 → 0 行 → 404 `NOT_FOUND`；
 *    ⚠️ **docs/92 · 第 4 项（用户裁决，`18` 号 §6④）：本文件原第 4 条是「删除不谎报」，
 *    11 条 DELETE 端点已收敛为停用 / 软删** —— 方法与路径不变，落库改成 `UPDATE`，
 *    行留在库里、读通道不再返回它。相关 **5 条断言**已改写 + **1 条假件结构改造**，
 *    逐条登记在 docs/92 §4.4（改前断言 → 改后断言 → 理由）；
 *    假件也跟着改成「标记 + 读通道过滤」，不再 `splice` 掉行（否则测不出「行还在」这件事）。
 * 5. **冲销结果字段不由人工写**：`offsetQty` 强制 0、`remainingQty` = `qty`，
 *    已冲销的行改量 → 409（冲销明细已固化，改量等于改冲销基数）；
 * 6. **`isSample` 恒 `false`**：人工录入不是示例数据（示例标记是运算可信度告警的依据）；
 * 7. **不创建采购订单**：供应类型词表里没有 `purchase-order` 这种自创值（PRD 3.6 / 6.2）。
 *
 * 反向探针（第 D 组）专门盯**机检本身会不会空转**：
 * 守卫覆盖机检是纯正则扫源码文本，本文件用同一组正则回扫本仓的路由源文件，
 * 断言「扫到的路径都是真路径」「注册条数与扫到条数一致」——
 * 变量路径或注释里的假路由都会在这里红（2026-12-15 真被注释咬过一次，见
 * `businessWrites.ts` 头注的警示）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DomainError, hasPermission, permissionsOf } from '@mrp/core';
import type {
  BomLine,
  InventorySnapshotLine,
  SnapshotHeader,
  SnapshotRepo,
  BomVersion,
  CalendarException,
  Customer,
  ForecastBatch,
  ForecastLine,
  Material,
  SalesOrderLine,
  Supplier,
  SupplyBatchRecord,
  WorkCalendar,
} from '@mrp/core';
import type { RequestContext } from '../src/http/router';
import { Router } from '../src/http/router';
import {
  assertReference,
  assertUniqueCode,
  assertVoided,
  parseCalendar,
  parseCustomer,
  parseForecastBatch,
  parseForecastLine,
  parseMaterial,
  parseOrderLine,
  parseSupplier,
  parseSupplyBatch,
  readBody,
  readBool,
  readDate,
  readEnum,
  readNumber,
  readText,
  registerBusinessWrites,
  type BusinessWriteDeps,
} from '../src/routes/businessWrites';

const ORG = 'ORG-A';
const OTHER_ORG = 'ORG-B';
const NOW_ISO = '2026-12-15T02:00:00.000Z';

/** 断言抛出的是带指定 code 的 `DomainError`，并返回它（便于继续断言 `details.field`） */
async function expectDomain(fn: () => unknown | Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const err = error as DomainError;
    expect(err.code).toBe(code);
    return err;
  }
  throw new Error(`期望抛出 ${code}，但函数正常返回了`);
}

/* ───────────── 内存假件（按组织范围读写，行为贴近数据层） ───────────── */

interface Store {
  readonly materials: Material[];
  readonly bomVersions: BomVersion[];
  readonly bomLines: BomLine[];
  readonly suppliers: Supplier[];
  readonly customers: Customer[];
  readonly calendars: WorkCalendar[];
  readonly exceptions: CalendarException[];
  readonly forecastBatches: ForecastBatch[];
  readonly forecastLines: ForecastLine[];
  /** 假件里的 `offset_detail` 存在性（item 6 · Q2：有冲销明细的行保留；真实库查 `offset_detail` 表） */
  readonly offsetDetailLineIds: Set<string>;
  readonly orderLines: SalesOrderLine[];
  readonly supplyBatches: SupplyBatchRecord[];
  /*
    **停用标记**（docs/92 · 第 4 项：DELETE → 停用 / 软删收敛，用户裁决见 `18` 号 §6④）。

    为什么假件要单独记一份标记集，而不是像旧假件那样 `splice` 掉行：
    数据层现在的落法是 `UPDATE … SET voided = 1`，**行留在库里**，读通道靠 `AND voided = 0` 过滤。
    假件若继续删行，就测不出「行还在、只是读不到」这件事 —— 而这正是本项收敛的全部意义
    （快照引用、批次追溯、冲销回指都不被抹掉）。标记集与数据层的 `voided` 列一一对应。

    ⚠️ `material` / `supplier` **不在这里**：这两张表落的是既有状态位
    （`status → 'disabled'` / `'suspended'`），直接改行上的 `status` 字段，与数据层同形。
  */
  readonly voided: {
    bomVersions: Set<string>;
    bomLines: Set<string>;
    customers: Set<string>;
    calendars: Set<string>;
    exceptions: Set<string>;
    forecastBatches: Set<string>;
    forecastLines: Set<string>;
    orderLines: Set<string>;
    supplyBatches: Set<string>;
  };
  /** 许可只读态：`requireWritable` 据此抛 `LICENSE_READ_ONLY` */
  writable: boolean;
}

function makeStore(): Store {
  return {
    materials: [],
    bomVersions: [],
    bomLines: [],
    suppliers: [],
    customers: [],
    calendars: [],
    exceptions: [],
    forecastBatches: [],
    forecastLines: [],
    offsetDetailLineIds: new Set(),
    orderLines: [],
    supplyBatches: [],
    voided: {
      bomVersions: new Set(),
      bomLines: new Set(),
      customers: new Set(),
      calendars: new Set(),
      exceptions: new Set(),
      forecastBatches: new Set(),
      forecastLines: new Set(),
      orderLines: new Set(),
      supplyBatches: new Set(),
    },
    writable: true,
  };
}

/**
 * 按 id 就地替换或追加（`upsert` 口径）。
 * 主键用**字符串键取值**而不是泛型索引约束：领域类型都是 interface，
 * 没有隐式索引签名，`T extends Record<string, unknown>` 会把它们全判红。
 */
function upsertInto<T>(rows: T[], row: T, idKey: string): void {
  const idOf = (r: T): unknown => (r as Record<string, unknown>)[idKey];
  const target = idOf(row);
  const index = rows.findIndex((r) => idOf(r) === target);
  if (index >= 0) rows[index] = row;
  else rows.push(row);
}

/**
 * 组织内**停用**（软删，docs/92 · 第 4 项）：行**留在数组里**，只把 id 记进 `marked`。
 *
 * 与数据层 `UPDATE … SET voided = 1 WHERE <主键> AND <组织> AND voided = 0` 同口径：
 * 已在标记集里的行**不再计数** → 重复停用返回 0 → 接入层判 404（不谎报停用成功）。
 */
function voidWhere<T>(
  rows: readonly T[],
  idKey: string,
  marked: Set<string>,
  predicate: (row: T) => boolean,
): number {
  let affected = 0;
  for (const row of rows) {
    if (!predicate(row)) continue;
    const id = String((row as Record<string, unknown>)[idKey]);
    if (marked.has(id)) continue;
    marked.add(id);
    affected += 1;
  }
  return affected;
}

/** 读通道口径：已停用的行一律不返回（与数据层 `AND voided = 0` 同形） */
function visible<T>(rows: readonly T[], idKey: string, marked: ReadonlySet<string>): T[] {
  return rows.filter((row) => !marked.has(String((row as Record<string, unknown>)[idKey])));
}

/** item 6 · Q2：活动预测行里「将随批次停用 / 保留」的计数（与数据层同口径） */
function forecastBatchImpact(
  store: Store,
  orgId: string,
  batchId: string,
): { willVoidCount: number; retainCount: number } {
  const active = store.forecastLines.filter(
    (l) =>
      l.orgId === orgId &&
      l.batchId === batchId &&
      !store.voided.forecastLines.has(l.lineId),
  );
  let willVoidCount = 0;
  let retainCount = 0;
  for (const line of active) {
    if (line.offsetQty === 0 && !store.offsetDetailLineIds.has(line.lineId)) willVoidCount += 1;
    else retainCount += 1;
  }
  return { willVoidCount, retainCount };
}

/**
 * doc 54 · O8a：库存快照端口的内存假件（只追加语义与真库触发器同形状）。
 * 真库侧的 UPDATE / DELETE 被拒与端点不存在那两条探针在
 * `apps/personal/test/inventorySnapshotHttp.test.ts`（本文件只覆盖接入层校验与权限）。
 */
interface SnapshotFake {
  headers: SnapshotHeader[];
  lines: InventorySnapshotLine[];
  repo: SnapshotRepo;
}

function createSnapshotFake(): SnapshotFake {
  const headers: SnapshotHeader[] = [];
  const lines: InventorySnapshotLine[] = [];
  const repo: SnapshotRepo = {
      async append(header) {
        if (headers.some((h) => h.snapshotNo === header.snapshotNo)) throw new Error(`快照头重复：${header.snapshotNo}`);
        headers.push({ ...header });
      },
      async findByNo(snapshotNo) {
        return headers.find((h) => h.snapshotNo === snapshotNo) ?? null;
      },
      async listByOrg(orgId) {
        return headers.filter((h) => h.organizationId === orgId).map((h) => ({ ...h }));
      },
      async appendInventoryLines(incoming) {
        for (const line of incoming) {
          if (!headers.some((h) => h.snapshotNo === line.snapshotNo)) throw new Error('行必须随头一起落');
          if (lines.some((l) => l.snapshotNo === line.snapshotNo)) {
            throw new Error(`快照 ${line.snapshotNo} 已有库存行：快照落库后不可修改（PRD 5.5.1）`);
          }
          lines.push({ ...line });
        }
      },
      async listInventoryLines(orgId, snapshotNo) {
        return lines.filter((l) => l.orgId === orgId && l.snapshotNo === snapshotNo).map((l) => ({ ...l }));
      },
      async listSnapshotsForRetention(orgId) {
        return headers
          .filter((h) => h.organizationId === orgId)
          .map((h) => ({
            snapshotNo: h.snapshotNo,
            snapshotDate: h.snapshotDate,
            referencedByRuns: 0,
            inventoryLines: lines.filter((l) => l.snapshotNo === h.snapshotNo).length,
          }));
      },
      async archiveSnapshot({ orgId, snapshotNo, archiveFile }) {
        const index = headers.findIndex((h) => h.snapshotNo === snapshotNo && h.organizationId === orgId);
        if (index < 0) return { archivedHeader: 0, archivedLines: 0, deletedHeader: 0, deletedLines: 0, archiveFile };
        const removedLines = lines.filter((l) => l.snapshotNo === snapshotNo).length;
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          if (lines[i]!.snapshotNo === snapshotNo) lines.splice(i, 1);
        }
        headers.splice(index, 1);
        return { archivedHeader: 1, archivedLines: removedLines, deletedHeader: 1, deletedLines: removedLines, archiveFile };
      },
      async listInventorySnapshotSources(orgId) {
        const seen: { snapshotNo: string; sampleOnly: boolean }[] = [];
        for (const line of [...lines].reverse()) {
          if (line.orgId !== orgId || seen.some((s) => s.snapshotNo === line.snapshotNo)) continue;
          const own = lines.filter((l) => l.snapshotNo === line.snapshotNo);
          seen.push({ snapshotNo: line.snapshotNo, sampleOnly: !own.some((l) => !l.isSample) });
        }
        return seen;
      },
  };
  return { headers, lines, repo };
}

function makeDeps(store: Store): BusinessWriteDeps {
  let seq = 0;
  const snapshotFake = createSnapshotFake();
  return {
    materialRepo: {
      /*
        ⚠️ 与数据层同口径：**物料读通道不过滤停用**（docs/92 · 第 4 项）。
        PRD 4.1「停用物料不参与运算」的落法是运算侧用 `isPlannable()` 筛，档案列表照旧可见（带状态）。
        这里跟着删的话，测的就是「停用即消失」，与实盘不符。
      */
      async listByOrg(orgId) {
        return store.materials.filter((m) => m.orgId === orgId);
      },
      async findById(orgId, materialId) {
        return store.materials.find((m) => m.orgId === orgId && m.materialId === materialId) ?? null;
      },
      async findByCode(orgId, code) {
        return store.materials.find((m) => m.orgId === orgId && m.code === code) ?? null;
      },
      async upsert(material) {
        upsertInto(store.materials, material, 'materialId');
      },
      /** 停用：落 `status = 'disabled'`，**行留在数组里**；已是停用态 → 0 行（接入层判 404） */
      async disable(orgId, materialId) {
        const hit = store.materials.find((m) => m.orgId === orgId && m.materialId === materialId);
        if (!hit || hit.status === 'disabled') return 0;
        hit.status = 'disabled';
        return 1;
      },
    },
    bomRepo: {
      async listVersions(orgId) {
        return visible(
          store.bomVersions.filter((v) => v.orgId === orgId),
          'versionId',
          store.voided.bomVersions,
        );
      },
      /** 只回本组织版本下的行：跨组织的行在这里就查不到（与「组织范围写进 WHERE」同口径） */
      async listLines(orgId) {
        const owned = new Set(store.bomVersions.filter((v) => v.orgId === orgId).map((v) => v.versionId));
        return visible(
          store.bomLines.filter((l) => owned.has(l.versionId)),
          'lineId',
          store.voided.bomLines,
        );
      },
      async upsertVersion(version) {
        upsertInto(store.bomVersions, version, 'versionId');
      },
      async upsertLine(line) {
        upsertInto(store.bomLines, line, 'lineId');
      },
      /**
       * 停用版本：**连带停用该版本下的行**（docs/92 · 第 4 项保留旧口径的连带形状）。
       * 版本没停成（0 行）就不动它的行 —— 与数据层同口径，避免越权写别组织的版本。
       */
      async voidVersion(orgId, versionId) {
        const changed = voidWhere(
          store.bomVersions,
          'versionId',
          store.voided.bomVersions,
          (v) => v.orgId === orgId && v.versionId === versionId,
        );
        if (changed === 0) return 0;
        voidWhere(store.bomLines, 'lineId', store.voided.bomLines, (l) => l.versionId === versionId);
        return changed;
      },
      async voidLine(lineId) {
        return voidWhere(store.bomLines, 'lineId', store.voided.bomLines, (l) => l.lineId === lineId);
      },
    },
    supplierRepo: {
      /* 与数据层同口径：供应商读通道不过滤（`suspended` 仍是可见档案） */
      async listByOrg(orgId) {
        return store.suppliers.filter((s) => s.orgId === orgId);
      },
      async upsert(supplier) {
        upsertInto(store.suppliers, supplier, 'supplierId');
      },
      /** 停用：落 `status = 'suspended'`（**不是** `'blacklisted'`）；已是暂停态 → 0 行 */
      async disable(orgId, supplierId) {
        const hit = store.suppliers.find((s) => s.orgId === orgId && s.supplierId === supplierId);
        if (!hit || hit.status === 'suspended') return 0;
        hit.status = 'suspended';
        return 1;
      },
    },
    customerRepo: {
      async listByOrg(orgId) {
        return visible(
          store.customers.filter((c) => c.orgId === orgId),
          'customerId',
          store.voided.customers,
        );
      },
      async upsert(customer) {
        upsertInto(store.customers, customer, 'customerId');
      },
      async void(orgId, customerId) {
        return voidWhere(
          store.customers,
          'customerId',
          store.voided.customers,
          (c) => c.orgId === orgId && c.customerId === customerId,
        );
      },
    },
    calendarRepo: {
      async listCalendars(orgId) {
        return visible(
          store.calendars.filter((c) => c.orgId === orgId),
          'calendarId',
          store.voided.calendars,
        );
      },
      async listExceptions(calendarId) {
        return visible(
          store.exceptions.filter((e) => e.calendarId === calendarId),
          'exceptionId',
          store.voided.exceptions,
        );
      },
      async upsertCalendar(calendar) {
        upsertInto(store.calendars, calendar, 'calendarId');
      },
      async upsertException(exception) {
        upsertInto(store.exceptions, exception, 'exceptionId');
      },
      /** 停用日历：**连带停用该日历下的例外日**；日历没停成就不动它的例外日 */
      async voidCalendar(orgId, calendarId) {
        const changed = voidWhere(
          store.calendars,
          'calendarId',
          store.voided.calendars,
          (c) => c.orgId === orgId && c.calendarId === calendarId,
        );
        if (changed === 0) return 0;
        voidWhere(store.exceptions, 'exceptionId', store.voided.exceptions, (e) => e.calendarId === calendarId);
        return changed;
      },
      async voidException(exceptionId) {
        return voidWhere(store.exceptions, 'exceptionId', store.voided.exceptions, (e) => e.exceptionId === exceptionId);
      },
    },
    demandRepo: {
      /** 批31 · P1-6：本文件用例不走单头一致性，落 no-op */
      findByOrderAndLineNo: async () => null,
      async listOrders() {
        return visible(store.orderLines, 'lineId', store.voided.orderLines);
      },
      async listForecasts() {
        return visible(store.forecastLines, 'lineId', store.voided.forecastLines);
      },
      async listForecastBatches(orgId) {
        return visible(
          store.forecastBatches.filter((b) => b.orgId === orgId),
          'batchId',
          store.voided.forecastBatches,
        );
      },
      async appendOffsetDetails() {
        /* 本轮写端点不碰冲销明细（只追加） */
      },
      async listOffsetDetails() {
        return [];
      },
      async saveOffsetResult() {
        /* 冲销回写属运算，不在 A-15 写通道内 */
      },
      /* 单条读取：已停用 = 读不到（与数据层 `AND voided = 0` 同口径 → 接入层判 404 / 400） */
      async findForecastBatch(orgId, batchId) {
        if (store.voided.forecastBatches.has(batchId)) return null;
        return store.forecastBatches.find((b) => b.orgId === orgId && b.batchId === batchId) ?? null;
      },
      async findForecastLine(orgId, lineId) {
        if (store.voided.forecastLines.has(lineId)) return null;
        return store.forecastLines.find((l) => l.orgId === orgId && l.lineId === lineId) ?? null;
      },
      async findOrderLine(orgId, lineId) {
        if (store.voided.orderLines.has(lineId)) return null;
        return store.orderLines.find((l) => l.orgId === orgId && l.lineId === lineId) ?? null;
      },
      async saveForecastBatch(batch) {
        upsertInto(store.forecastBatches, batch, 'batchId');
      },
      async saveForecastLine(line) {
        upsertInto(store.forecastLines, line, 'lineId');
      },
      async saveOrderLine(line) {
        upsertInto(store.orderLines, line, 'lineId');
      },
      /*
        item 6 · Q2（2026-12-16 覆盖 docs/92 旧「不连带停行」口径）：
        停用批次时连带停用批次下**无冲销记录的活动行**（`offsetQty = 0` 且无 `offset_detail`）；
        有冲销记录的行（`offsetQty > 0` 或 `offsetDetailLineIds` 命中）保留不动。
      */
      async forecastBatchVoidImpact(orgId, batchId) {
        const batch = store.forecastBatches.find((b) => b.orgId === orgId && b.batchId === batchId);
        if (!batch || store.voided.forecastBatches.has(batchId)) return null;
        return forecastBatchImpact(store, orgId, batchId);
      },
      async voidForecastBatch(orgId, batchId) {
        const changed = voidWhere(
          store.forecastBatches,
          'batchId',
          store.voided.forecastBatches,
          (b) => b.orgId === orgId && b.batchId === batchId,
        );
        if (changed === 0) return { batchVoided: 0, willVoidCount: 0, retainCount: 0 };
        const impact = forecastBatchImpact(store, orgId, batchId);
        voidWhere(
          store.forecastLines,
          'lineId',
          store.voided.forecastLines,
          (l) =>
            l.orgId === orgId &&
            l.batchId === batchId &&
            l.offsetQty === 0 &&
            !store.offsetDetailLineIds.has(l.lineId),
        );
        return {
          batchVoided: changed,
          willVoidCount: impact.willVoidCount,
          retainCount: impact.retainCount,
        };
      },
      async voidForecastLine(orgId, lineId) {
        return voidWhere(
          store.forecastLines,
          'lineId',
          store.voided.forecastLines,
          (l) => l.orgId === orgId && l.lineId === lineId,
        );
      },
      async voidOrderLine(orgId, lineId) {
        return voidWhere(store.orderLines, 'lineId', store.voided.orderLines, (l) => l.orgId === orgId && l.lineId === lineId);
      },
    },
    supplyRepo: {
      async listInventory() {
        return new Map();
      },
      async listSupplyBatches() {
        return visible(store.supplyBatches, 'batchId', store.voided.supplyBatches);
      },
      async listInTransit() {
        return [];
      },
      async listWip() {
        return [];
      },
      async findSupplyBatch(orgId, batchId) {
        if (store.voided.supplyBatches.has(batchId)) return null;
        return store.supplyBatches.find((b) => b.organizationId === orgId && b.batchId === batchId) ?? null;
      },
      async saveSupplyBatch(record) {
        upsertInto(store.supplyBatches, record, 'batchId');
      },
      async voidSupplyBatch(orgId, batchId) {
        return voidWhere(
          store.supplyBatches,
          'batchId',
          store.voided.supplyBatches,
          (b) => b.organizationId === orgId && b.batchId === batchId,
        );
      },
    },
    snapshotRepo: snapshotFake.repo,
    unitOfWork: {
      transaction: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
      changePlanStatus: async () => undefined,
    } as never,
    hasher: { sha256Hex: (value) => value.slice(0, 16) },
    orgTimeZone: 'UTC',
    ids: {
      next(prefix = 'ID') {
        seq += 1;
        return `${prefix}-T${String(seq).padStart(3, '0')}`;
      },
    },
    clock: { now: () => new Date(NOW_ISO) },
    async requireWritable() {
      if (!store.writable) {
        throw new DomainError('LICENSE_READ_ONLY', '当前许可为只读态，不能写入业务数据。');
      }
    },
  };
}

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    method: 'POST',
    path: '/api/v1/master/materials',
    query: new URLSearchParams(),
    params: {},
    headers: {},
    body: {},
    orgId: ORG,
    operator: 'tester',
    idempotencyKey: null,
    ...overrides,
  };
}

/** 一条最小可落的物料（采购件，不触发提前期必填分叉） */
function materialBody(code = 'MAT-1'): Record<string, unknown> {
  return { code, name: `物料${code}`, materialType: 'purchased', acquisition: 'purchase', purchaseLeadTimeDays: 5 };
}

/* ───────────── A · 入参校验纯函数 ───────────── */

describe('A-15 · 接入层入参校验（PRD 2.6：接入层只做参数校验）', () => {
  it('请求体不是对象一律判红（数组 / 字符串 / null 不静默当成空对象）', async () => {
    await expectDomain(() => readBody(makeCtx({ body: ['a'] })), 'VALIDATION_FAILED');
    await expectDomain(() => readBody(makeCtx({ body: 'text' })), 'VALIDATION_FAILED');
    expect(readBody(makeCtx({ body: null }))).toEqual({});
    expect(readBody(makeCtx({ body: undefined }))).toEqual({});
  });

  it('必填文本缺失 / 空串 / 纯空白 → 400 且 details.field 指名字段', async () => {
    const missing = await expectDomain(() => readText({}, 'code', '物料编码'), 'VALIDATION_FAILED');
    expect(missing.details).toMatchObject({ field: 'code' });
    await expectDomain(() => readText({ code: '' }, 'code', '物料编码'), 'VALIDATION_FAILED');
    await expectDomain(() => readText({ code: '   ' }, 'code', '物料编码'), 'VALIDATION_FAILED');
    await expectDomain(() => readText({ code: 42 }, 'code', '物料编码'), 'VALIDATION_FAILED');
  });

  it('可选文本缺失给 null；必填文本去首尾空白（不原样落库）', () => {
    expect(readText({}, 'sourceBatch', '源批次号', false)).toBeNull();
    expect(readText({ sourceBatch: '  ERP-77  ' }, 'sourceBatch', '源批次号', false)).toBe('ERP-77');
  });

  it('数值：非数字判红；`min` 含下界；`minExclusive` 严格大于 0（0 不合法）', async () => {
    expect(readNumber({ qty: 10 }, 'qty', '数量')).toBe(10);
    // 可选数值缺失给 null；必填缺失判红
    expect(readNumber({}, 'qty', '数量')).toBeNull();
    await expectDomain(() => readNumber({}, 'qty', '数量', { required: true }), 'VALIDATION_FAILED');
    await expectDomain(() => readNumber({ qty: 'ten' }, 'qty', '数量'), 'VALIDATION_FAILED');
    await expectDomain(() => readNumber({ qty: Number.NaN }, 'qty', '数量'), 'VALIDATION_FAILED');
    await expectDomain(() => readNumber({ qty: -1 }, 'qty', '数量', { min: 0 }), 'VALIDATION_FAILED');
    expect(readNumber({ qty: 0 }, 'qty', '数量', { min: 0 })).toBe(0);
    // 开区间：0 与 0.5 之间，0 必须红（「数量必须为正」不是「非负」）
    await expectDomain(() => readNumber({ qty: 0 }, 'qty', '数量', { minExclusive: true }), 'VALIDATION_FAILED');
    expect(readNumber({ qty: 0.5 }, 'qty', '数量', { minExclusive: true })).toBe(0.5);
    await expectDomain(() => readNumber({ lineNo: 1.5 }, 'lineNo', '行号', { integer: true }), 'VALIDATION_FAILED');
    expect(readNumber({ lineNo: 2 }, 'lineNo', '行号', { integer: true })).toBe(2);
  });

  it('布尔：非布尔判红；必填缺失判红', async () => {
    expect(readBool({ isWorkingDay: false }, 'isWorkingDay', '是否工作日')).toBe(false);
    await expectDomain(() => readBool({ isWorkingDay: 'yes' }, 'isWorkingDay', '是否工作日'), 'VALIDATION_FAILED');
    await expectDomain(() => readBool({}, 'isWorkingDay', '是否工作日'), 'VALIDATION_FAILED');
  });

  it('取值域：越界值判红且消息列出全部合法值（不自创枚举）', async () => {
    const err = await expectDomain(
      () => readEnum({ supplyType: 'purchase-order' }, 'supplyType', '供应类型', ['on-hand', 'purchase-in-transit']),
      'VALIDATION_FAILED',
    );
    expect(err.message).toContain('on-hand');
    expect(err.message).toContain('purchase-in-transit');
    expect(readEnum({}, 'supplyType', '供应类型', ['on-hand'], { fallback: 'on-hand' })).toBe('on-hand');
  });

  it('日期：只认 `YYYY-MM-DD`（`2026/01/05`、`2026-1-5` 都判红）', async () => {
    expect(readDate({ date: '2026-12-15' }, 'date', '日期')).toBe('2026-12-15');
    await expectDomain(() => readDate({ date: '2026/12/15' }, 'date', '日期'), 'VALIDATION_FAILED');
    await expectDomain(() => readDate({ date: '2026-1-5' }, 'date', '日期'), 'VALIDATION_FAILED');
    await expectDomain(() => readDate({ date: '2026-12-15T00:00:00Z' }, 'date', '日期'), 'VALIDATION_FAILED');
  });

  it('引用不存在 → 400（不是 404：请求体本身不合法）；编码重复 → 409', async () => {
    const ref = await expectDomain(() => assertReference('materialId', '物料', false), 'VALIDATION_FAILED');
    expect(ref.details).toMatchObject({ field: 'materialId' });
    assertReference('materialId', '物料', true);
    const dup = await expectDomain(() => assertUniqueCode('code', '物料编码', true), 'CONFLICT');
    expect(dup.details).toMatchObject({ field: 'code' });
    assertUniqueCode('code', '物料编码', false);
  });

  it('停用 0 行 → 404 NOT_FOUND（不谎报停用成功）', async () => {
    const err = await expectDomain(() => assertVoided('MAT-X', 0), 'NOT_FOUND');
    expect(err.details).toMatchObject({ id: 'MAT-X' });
    expect(assertVoided('MAT-X', 1)).toEqual({ voided: true, id: 'MAT-X' });
  });
});

/* ───────────── B · 实体解析口径 ───────────── */

describe('A-15 · 实体入参解析（新建与编辑共用一份）', () => {
  it('物料：标识与示例标记不由请求体决定（body 塞 materialId / orgId / isSample 被忽略）', () => {
    const parsed = parseMaterial(
      { ...materialBody(), materialId: 'HACK', orgId: OTHER_ORG, isSample: true },
      { orgId: ORG, materialId: 'MAT-NEW' },
    );
    expect(parsed.materialId).toBe('MAT-NEW');
    expect(parsed.orgId).toBe(ORG);
    expect(parsed.isSample).toBe(false);
    expect(parsed.code).toBe('MAT-1');
  });

  it('物料：编码 / 名称必填；提前期按取得方式分叉（自制必填制造提前期）', async () => {
    await expectDomain(() => parseMaterial({ name: 'x' }, { orgId: ORG, materialId: 'M' }), 'VALIDATION_FAILED');
    await expectDomain(
      () => parseMaterial({ code: 'M', name: 'x', acquisition: 'self-made' }, { orgId: ORG, materialId: 'M' }),
      'VALIDATION_FAILED',
    );
    const selfMade = parseMaterial(
      { code: 'M', name: 'x', acquisition: 'self-made', manufacturingLeadTimeDays: 3 },
      { orgId: ORG, materialId: 'M' },
    );
    expect(selfMade.manufacturingLeadTimeDays).toBe(3);
    expect(selfMade.purchaseLeadTimeDays).toBeNull();
  });

  it('物料：编辑时未传的提前期沿用旧值，**不静默清零**', () => {
    const existing: Material = {
      ...parseMaterial(materialBody('MAT-1'), { orgId: ORG, materialId: 'MAT-1' }),
      purchaseLeadTimeDays: 12,
    };
    const next = parseMaterial({ code: 'MAT-1', name: '改名' }, { orgId: ORG, materialId: 'MAT-1', existing });
    expect(next.purchaseLeadTimeDays).toBe(12);
    expect(next.name).toBe('改名');
  });

  it('供应商：状态只认 active / suspended / blacklisted，缺省 active', async () => {
    const ok = parseSupplier({ code: 'S1', name: '甲', status: 'blacklisted' }, { orgId: ORG, supplierId: 'S-1' });
    expect(ok.status).toBe('blacklisted');
    expect(ok.isSample).toBe(false);
    expect(parseSupplier({ code: 'S1', name: '甲' }, { orgId: ORG, supplierId: 'S-1' }).status).toBe('active');
    await expectDomain(
      () => parseSupplier({ code: 'S1', name: '甲', status: 'active ' }, { orgId: ORG, supplierId: 'S-1' }),
      'VALIDATION_FAILED',
    );
  });

  it('客户：冲销优先级缺省 1，且必须是 ≥1 的整数', async () => {
    expect(parseCustomer({ code: 'C1', name: '乙' }, { orgId: ORG, customerId: 'C-1' }).priority).toBe(1);
    await expectDomain(() => parseCustomer({ code: 'C1', name: '乙', priority: 0 }, { orgId: ORG, customerId: 'C-1' }), 'VALIDATION_FAILED');
    await expectDomain(
      () => parseCustomer({ code: 'C1', name: '乙', priority: 1.5 }, { orgId: ORG, customerId: 'C-1' }),
      'VALIDATION_FAILED',
    );
  });

  it('工作日历：编码与名称必填；示例标记恒 false', async () => {
    const cal = parseCalendar({ code: 'CAL-1', name: '标准日历' }, { orgId: ORG, calendarId: 'CAL-NEW' });
    expect(cal).toMatchObject({ calendarId: 'CAL-NEW', orgId: ORG, code: 'CAL-1', isSample: false });
    await expectDomain(() => parseCalendar({ name: 'x' }, { orgId: ORG, calendarId: 'CAL-NEW' }), 'VALIDATION_FAILED');
  });

  it('预测批次：导入时间由服务端打；编辑时保留首次导入时间', () => {
    const created = parseForecastBatch({ batchNo: 'FB-1', source: 'erp', sourceBatch: 'ERP-9' }, {
      orgId: ORG,
      batchId: 'FB-NEW',
      operator: 'tester',
      nowIso: NOW_ISO,
    });
    expect(created.importedAt).toBe(NOW_ISO);
    expect(created.operator).toBe('tester');
    expect(created.sourceBatch).toBe('ERP-9');
    const edited = parseForecastBatch({ batchNo: 'FB-1' }, {
      orgId: ORG,
      batchId: 'FB-NEW',
      operator: 'tester',
      nowIso: '2027-01-01T00:00:00.000Z',
      existing: created,
    });
    expect(edited.importedAt).toBe(NOW_ISO);
    expect(edited.sourceBatch).toBe('ERP-9');
  });

  it('预测行：批次 / 物料引用必须存在；数量必须为正；冲销结果字段不由人工写', async () => {
    const seeded = makeStore();
    seeded.forecastBatches.push(fakeBatch());
    seeded.materials.push(fakeMaterial());
    const deps = makeDeps(seeded);
    const body = { batchId: 'FB-1', materialId: 'MAT-1', weekBucketStart: '2026-12-14', qty: 100 };
    // 引用不存在 → 400（批次 / 物料各一条）
    await expectDomain(
      () => parseForecastLine(deps, makeCtx({ body: { ...body, batchId: 'FB-X' } }), 'FL-1', null),
      'VALIDATION_FAILED',
    );
    await expectDomain(
      () => parseForecastLine(deps, makeCtx({ body: { ...body, materialId: 'MAT-X' } }), 'FL-1', null),
      'VALIDATION_FAILED',
    );
    // 塞 offsetQty / remainingQty 也不能改写冲销结果
    const line = await parseForecastLine(
      deps,
      makeCtx({ body: { ...body, offsetQty: 99, remainingQty: 1 } }),
      'FL-1',
      null,
    );
    expect(line).toMatchObject({ lineId: 'FL-1', orgId: ORG, offsetQty: 0, remainingQty: 100, isSample: false });
    await expectDomain(
      () => parseForecastLine(deps, makeCtx({ body: { ...body, qty: 0 } }), 'FL-1', null),
      'VALIDATION_FAILED',
    );
  });

  it('预测行：weekBucketStart 必须是真实日期且为周一（POST / PUT 一致；周日 / 周二 / 假日期都判红）', async () => {
    const seeded = makeStore();
    seeded.forecastBatches.push(fakeBatch());
    seeded.materials.push(fakeMaterial());
    const deps = makeDeps(seeded);
    const base = { batchId: 'FB-1', materialId: 'MAT-1', qty: 100 };
    // 周日 2026-12-20、周二 2026-12-15 → 400 field=weekBucketStart
    for (const badDate of ['2026-12-20', '2026-12-15', '2026-02-30']) {
      const err = await expectDomain(
        () => parseForecastLine(deps, makeCtx({ body: { ...base, weekBucketStart: badDate } }), 'FL-1', null),
        'VALIDATION_FAILED',
      );
      expect(err.details).toMatchObject({ field: 'weekBucketStart' });
    }
    // 周一 2026-12-14 通过
    const ok = await parseForecastLine(
      deps,
      makeCtx({ body: { ...base, weekBucketStart: '2026-12-14' } }),
      'FL-1',
      null,
    );
    expect(ok.weekBucketStart).toBe('2026-12-14');
    // 编辑既有行改成非周一 → 同样拒绝
    const existing: ForecastLine = { ...fakeLine(), weekBucketStart: '2026-12-14' };
    const putErr = await expectDomain(
      () =>
        parseForecastLine(
          deps,
          makeCtx({ body: { weekBucketStart: '2026-12-15' } }),
          'FL-1',
          existing,
        ),
      'VALIDATION_FAILED',
    );
    expect(putErr.details).toMatchObject({ field: 'weekBucketStart' });
  });

  it('预测行：已被冲销的行不得改量（409，冲销明细已固化）', async () => {
    const seeded = makeStore();
    seeded.forecastBatches.push(fakeBatch());
    seeded.materials.push(fakeMaterial());
    const deps = makeDeps(seeded);
    const existing: ForecastLine = {
      ...fakeLine(),
      qty: 100,
      offsetQty: 40,
      remainingQty: 60,
    };
    const err = await expectDomain(
      () =>
        parseForecastLine(
          deps,
          makeCtx({ body: { batchId: 'FB-1', materialId: 'MAT-1', weekBucketStart: '2026-12-14', qty: 50 } }),
          'FL-1',
          existing,
        ),
      'CONFLICT',
    );
    expect(err.details).toMatchObject({ offsetQty: 40 });
    // 不改量则允许（例如只改周桶起始日）
    const ok = await parseForecastLine(
      deps,
      makeCtx({ body: { weekBucketStart: '2026-12-21' } }),
      'FL-1',
      existing,
    );
    expect(ok.remainingQty).toBe(60);
  });

  it('销售订单行：状态缺省 draft，行号为 ≥1 整数，冲销结果字段同预测行口径', async () => {
    const seeded = makeStore();
    seeded.materials.push(fakeMaterial());
    seeded.customers.push(fakeCustomer());
    const deps = makeDeps(seeded);
    const line = await parseOrderLine(
      deps,
      makeCtx({
        body: { orderNo: 'SO-1', lineNo: 1, materialId: 'MAT-1', qty: 10, deliveryDate: '2026-12-20', customerId: 'CUS-1', orderDate: '2026-12-01', offsetQty: 5 },
      }),
      'SOL-1',
      null,
    );
    expect(line).toMatchObject({
      status: 'draft',
      lineNo: 1,
      offsetQty: 0,
      remainingQty: 10,
      orgId: ORG,
      isSample: false,
    });
    await expectDomain(
      () => parseOrderLine(deps, makeCtx({ body: { orderNo: 'SO-1', lineNo: 0, materialId: 'MAT-1', qty: 10, deliveryDate: '2026-12-20', customerId: 'CUS-1' } }), 'SOL-1', null),
      'VALIDATION_FAILED',
    );
    await expectDomain(
      () => parseOrderLine(deps, makeCtx({ body: { orderNo: 'SO-1', lineNo: 1, materialId: 'MAT-1', qty: 10, deliveryDate: '2026-12-20', customerId: 'CUS-X' } }), 'SOL-1', null),
      'VALIDATION_FAILED',
    );
  });

  it('供应批次：在途 / 在制必填预计日期与源单据号，现存批次不要求', async () => {
    const seeded = makeStore();
    seeded.materials.push(fakeMaterial());
    const deps = makeDeps(seeded);
    const onHand = await parseSupplyBatch(
      deps,
      makeCtx({ body: { materialId: 'MAT-1', batchNo: 'B1', supplyType: 'on-hand', qty: 5 } }),
      'SB-1',
      null,
    );
    expect(onHand).toMatchObject({ supplyType: 'on-hand', expectedDate: null, sourceDocNo: null, isSample: false });

    const missingDate = await expectDomain(
      () =>
        parseSupplyBatch(
          deps,
          makeCtx({ body: { materialId: 'MAT-1', batchNo: 'B2', supplyType: 'purchase-in-transit', qty: 5, sourceDocNo: 'PO-1' } }),
          'SB-2',
          null,
        ),
      'VALIDATION_FAILED',
    );
    expect(missingDate.details).toMatchObject({ field: 'expectedDate' });

    const missingDoc = await expectDomain(
      () =>
        parseSupplyBatch(
          deps,
          makeCtx({ body: { materialId: 'MAT-1', batchNo: 'B3', supplyType: 'production-wip', qty: 5, expectedDate: '2026-12-18' } }),
          'SB-3',
          null,
        ),
      'VALIDATION_FAILED',
    );
    expect(missingDoc.details).toMatchObject({ field: 'sourceDocNo' });

    await expectDomain(
      () => parseSupplyBatch(deps, makeCtx({ body: { materialId: 'MAT-1', batchNo: 'B4', supplyType: 'purchase-order', qty: 5 } }), 'SB-4', null),
      'VALIDATION_FAILED',
    );
  });
});

/* 假件用的最小实体（只填本轮用到的字段，其余给诚实缺省） */
function fakeMaterial(): Material {
  return {
    materialId: 'MAT-1',
    orgId: ORG,
    code: 'MAT-1',
    name: '物料1',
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
    isSample: false,
    status: 'enabled',
  };
}
function fakeBatch(): ForecastBatch {
  return { batchId: 'FB-1', orgId: ORG, batchNo: 'FB-1', source: 'excel', sourceBatch: null, importedAt: NOW_ISO, operator: 'tester', isSample: false };
}
function fakeLine(): ForecastLine {
  return { lineId: 'FL-1', batchId: 'FB-1', orgId: ORG, materialId: 'MAT-1', weekBucketStart: '2026-12-14', qty: 100, offsetQty: 0, remainingQty: 100, isSample: false };
}
function fakeCustomer(): Customer {
  return { customerId: 'CUS-1', orgId: ORG, code: 'CUS-1', name: '客户1', priority: 1, isSample: false };
}

/* ───────────── C · 路由可达性、只读闸、组织范围 ───────────── */

/** 33 条写路由的完整清单（与 `businessWrites.ts` 一一对应；少一条就在这里红） */
const WRITE_ROUTES: readonly { method: string; path: string }[] = [
  { method: 'POST', path: '/api/v1/master/materials' },
  { method: 'PUT', path: '/api/v1/master/materials/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/materials/ZZ1' },
  { method: 'POST', path: '/api/v1/master/bom/versions' },
  { method: 'PUT', path: '/api/v1/master/bom/versions/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/bom/versions/ZZ1' },
  { method: 'POST', path: '/api/v1/master/bom/lines' },
  { method: 'PUT', path: '/api/v1/master/bom/lines/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/bom/lines/ZZ1' },
  { method: 'POST', path: '/api/v1/master/partners/suppliers' },
  { method: 'PUT', path: '/api/v1/master/partners/suppliers/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/partners/suppliers/ZZ1' },
  { method: 'POST', path: '/api/v1/master/partners/customers' },
  { method: 'PUT', path: '/api/v1/master/partners/customers/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/partners/customers/ZZ1' },
  { method: 'POST', path: '/api/v1/master/calendar' },
  { method: 'PUT', path: '/api/v1/master/calendar/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/calendar/ZZ1' },
  { method: 'POST', path: '/api/v1/master/calendar/exceptions' },
  { method: 'PUT', path: '/api/v1/master/calendar/exceptions/ZZ1' },
  { method: 'DELETE', path: '/api/v1/master/calendar/exceptions/ZZ1' },
  { method: 'POST', path: '/api/v1/demand/forecasts/batches' },
  { method: 'PUT', path: '/api/v1/demand/forecasts/batches/ZZ1' },
  { method: 'DELETE', path: '/api/v1/demand/forecasts/batches/ZZ1' },
  { method: 'POST', path: '/api/v1/demand/forecasts/lines' },
  { method: 'PUT', path: '/api/v1/demand/forecasts/lines/ZZ1' },
  { method: 'DELETE', path: '/api/v1/demand/forecasts/lines/ZZ1' },
  { method: 'POST', path: '/api/v1/demand/orders/lines' },
  { method: 'PUT', path: '/api/v1/demand/orders/lines/ZZ1' },
  { method: 'PATCH', path: '/api/v1/demand/orders/lines/ZZ1' },
  { method: 'POST', path: '/api/v1/demand/orders/lines/ZZ1:unapprove' },
  { method: 'POST', path: '/api/v1/demand/orders/lines/ZZ1:close' },
  { method: 'DELETE', path: '/api/v1/demand/orders/lines/ZZ1' },
  { method: 'POST', path: '/api/v1/supply/inventory-snapshots' }, // doc 54 · O8a：库存快照创建口（无改 / 删口）
  { method: 'POST', path: '/api/v1/supply/batches' },
  { method: 'PUT', path: '/api/v1/supply/batches/ZZ1' },
  { method: 'DELETE', path: '/api/v1/supply/batches/ZZ1' },
];

describe('A-15 · 路由装配（可达性 + 只读闸 + 组织范围）', () => {
  const store = makeStore();
  const router = new Router();
  registerBusinessWrites(router, makeDeps(store));

  it('34 条写路由全部可达，且带参路由的参数段能解出来', () => {
    expect(WRITE_ROUTES).toHaveLength(37); // doc 76：+PATCH；doc 77：+:unapprove；doc 88：+:close 关单专用（同 write() 同审计）
    for (const route of WRITE_ROUTES) {
      expect(router.match(route.method, route.path), `${route.method} ${route.path} 未注册`).not.toBeNull();
    }
    const matched = router.match('PUT', '/api/v1/master/materials/MAT-9');
    expect(matched?.params).toEqual({ materialId: 'MAT-9' });
  });

  it('未注册的路径不落任何 handler（探针：不存在的写入口）', () => {
    expect(router.match('POST', '/api/v1/master/__probe')).toBeNull();
    expect(router.match('GET', '/api/v1/master/materials')).toBeNull();
    // docs/91 未尽项 3 那条老探针：往**既有快照**补行的口从来不存在，doc 54 · O8a 也没开
    expect(router.match('POST', '/api/v1/supply/inventory-snapshot-lines')).toBeNull();
    /**
     * 快照「生成后不可编辑」（PRD 5.5.1 / 09）在路由面的等价形状：
     * 只有创建口 POST 与两条只读 GET，任何改 / 删 / 补行的方法都扫不到 handler。
     */
    expect(router.match('PUT', '/api/v1/supply/inventory-snapshots/ZZ1')).toBeNull();
    expect(router.match('PATCH', '/api/v1/supply/inventory-snapshots/ZZ1')).toBeNull();
    expect(router.match('DELETE', '/api/v1/supply/inventory-snapshots/ZZ1')).toBeNull();
    expect(router.match('POST', '/api/v1/supply/inventory-snapshots/ZZ1/lines')).toBeNull();
    expect(router.match('PUT', '/api/v1/supply/inventory-snapshots/ZZ1/lines')).toBeNull();
    expect(router.match('DELETE', '/api/v1/supply/inventory-snapshots/ZZ1/lines')).toBeNull();
    // 只读回显口在（且只有 GET）
    expect(router.match('GET', '/api/v1/supply/inventory-snapshots/ZZ1/lines')).not.toBeNull();
  });

  it('只读态：requireWritable 先停，落库通道一次都不被调用（403 LICENSE_READ_ONLY）', async () => {
    store.writable = false;
    const route = router.match('POST', '/api/v1/master/materials')!;
    const err = await expectDomain(
      () => route.handler(makeCtx({ body: materialBody('MAT-RO') })),
      'LICENSE_READ_ONLY',
    );
    expect(err).toBeInstanceOf(DomainError);
    expect(store.materials).toHaveLength(0);
    store.writable = true;
  });

  it('组织标识只从会话来：请求体塞 orgId / organizationId 一律被忽略', async () => {
    const create = router.match('POST', '/api/v1/master/materials')!;
    const created = (await create.handler(
      makeCtx({ body: { ...materialBody('MAT-ORG'), orgId: OTHER_ORG } }),
    )) as Material;
    expect(created.orgId).toBe(ORG);
    expect(store.materials.every((m) => m.orgId === ORG)).toBe(true);

    const supply = router.match('POST', '/api/v1/supply/batches')!;
    store.materials.push(fakeMaterial());
    const batch = (await supply.handler(
      makeCtx({
        path: '/api/v1/supply/batches',
        body: { materialId: 'MAT-1', batchNo: 'B-ORG', supplyType: 'on-hand', qty: 3, organizationId: OTHER_ORG },
      }),
    )) as SupplyBatchRecord;
    expect(batch.organizationId).toBe(ORG);
  });

  it('编码重复 → 409 CONFLICT（同组织内不得重复录入）', async () => {
    const create = router.match('POST', '/api/v1/master/materials')!;
    await create.handler(makeCtx({ body: materialBody('MAT-DUP') }));
    await expectDomain(
      () => create.handler(makeCtx({ body: materialBody('MAT-DUP') })),
      'CONFLICT',
    );
    expect(store.materials.filter((m) => m.code === 'MAT-DUP')).toHaveLength(1);
  });

  it('引用不存在 → 400：BOM 行不得指向别组织的版本（bom_line 没有组织列，归属按父件反查）', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    store2.bomVersions.push({ versionId: 'BV-FOREIGN', orgId: OTHER_ORG, parentMaterialId: 'MAT-1', versionNo: 'V1', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: false });
    store2.materials.push(fakeMaterial());
    const create = router2.match('POST', '/api/v1/master/bom/lines')!;
    await expectDomain(
      () => create.handler(makeCtx({ body: { versionId: 'BV-FOREIGN', childMaterialId: 'MAT-1', usage: 1 } })),
      'VALIDATION_FAILED',
    );
    expect(store2.bomLines).toHaveLength(0);
  });

  /*
    ────────── docs/92 · 第 4 项：以下 4 条断言按「停用 / 软删」改写（逐条登记在 docs/92 §4.4） ──────────
    改的是**行为本身**（用户裁决：DELETE → 停用 / 软删），不是放宽断言：
    旧断言写的是「行没了」，新断言写的是「行还在、状态落对、读通道拿不到」——
    后者比前者**更严**（多钉住了「行必须还在」这件事，那正是本项收敛的目的）。
  */

  it('停用别人的行 → 404 NOT_FOUND（不谎报成功，也不静默当成功；行原样不动）', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    store2.materials.push({ ...fakeMaterial(), materialId: 'MAT-FOREIGN', orgId: OTHER_ORG });
    const remove = router2.match('DELETE', '/api/v1/master/materials/ZZ1')!;
    const err = await expectDomain(
      () => remove.handler(makeCtx({ method: 'DELETE', params: { materialId: 'MAT-FOREIGN' } })),
      'NOT_FOUND',
    );
    expect(err.details).toMatchObject({ id: 'MAT-FOREIGN' });
    expect(store2.materials).toHaveLength(1);
    // 越权停用**没有动到别组织的行**：状态原样
    expect(store2.materials[0]!.status).toBe('enabled');
  });

  it('停用本组织的行 → 回读停用标识，行**留在库里**，状态落 `disabled`', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    store2.materials.push(fakeMaterial());
    const remove = router2.match('DELETE', '/api/v1/master/materials/ZZ1')!;
    const result = (await remove.handler(makeCtx({ method: 'DELETE', params: { materialId: 'MAT-1' } }))) as {
      voided: boolean;
      id: string;
    };
    expect(result).toEqual({ voided: true, id: 'MAT-1' });
    /*
      ⚠️ 旧断言是 `expect(store2.materials).toHaveLength(0)`（物理删除）。
      新断言反过来钉「行必须还在」+ 状态落对：PRD 4.1 是「停用物料**不参与运算**」，
      不是「从档案里消失」—— 运算侧靠 `isPlannable()` 筛，档案列表照旧可见。
    */
    expect(store2.materials).toHaveLength(1);
    expect(store2.materials[0]!.status).toBe('disabled');
    // 重复停用 → 404（不谎报成功；与旧「重复删除 404」同口径）
    await expectDomain(
      () => remove.handler(makeCtx({ method: 'DELETE', params: { materialId: 'MAT-1' } })),
      'NOT_FOUND',
    );
  });

  it('日历例外：归属按父日历反查，停别组织的例外 → 404；停本组织的例外 → 行还在但读不到', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    store2.calendars.push({ calendarId: 'CAL-FOREIGN', orgId: OTHER_ORG, code: 'CALF', name: '别组织日历', isSample: false });
    store2.exceptions.push({ exceptionId: 'CE-FOREIGN', calendarId: 'CAL-FOREIGN', date: '2026-12-25', isWorkingDay: false, name: '圣诞节', isSample: false });
    const remove = router2.match('DELETE', '/api/v1/master/calendar/exceptions/ZZ1')!;
    await expectDomain(
      () => remove.handler(makeCtx({ method: 'DELETE', params: { exceptionId: 'CE-FOREIGN' } })),
      'NOT_FOUND',
    );
    expect(store2.exceptions).toHaveLength(1);
    expect(store2.voided.exceptions.has('CE-FOREIGN')).toBe(false);

    // 本组织的日历例外：先建日历再建例外，停得掉
    store2.calendars.push({ calendarId: 'CAL-1', orgId: ORG, code: 'CAL1', name: '标准', isSample: false });
    const createException = router2.match('POST', '/api/v1/master/calendar/exceptions')!;
    const created = (await createException.handler(
      makeCtx({ path: '/api/v1/master/calendar/exceptions', body: { calendarId: 'CAL-1', date: '2026-12-25', isWorkingDay: false, name: '圣诞节' } }),
    )) as CalendarException;
    expect(created).toMatchObject({ calendarId: 'CAL-1', date: '2026-12-25', isWorkingDay: false, isSample: false });
    expect(created.exceptionId).toMatch(/^CALEX-/);
    const removed = (await remove.handler(makeCtx({ method: 'DELETE', params: { exceptionId: created.exceptionId } }))) as {
      voided: boolean;
    };
    expect(removed.voided).toBe(true);
    /*
      ⚠️ 旧断言是 `expect(store2.exceptions).toHaveLength(1)`（建的那条被物理删掉，只剩别组织那条）。
      新断言：两条都还在（软删不删行），但**读通道拿不到停用的那条** ——
      倒排（PRD 7.6「必须应用例外」）因此不会应用它，与物理删除对运算的效果一致。
    */
    expect(store2.exceptions).toHaveLength(2);
    const deps = makeDeps(store2);
    expect(await deps.calendarRepo.listExceptions('CAL-1')).toEqual([]);
  });

  it('日历例外：同一 calendarId+date 只允许一条活动例外；PUT 排除自身；停用后同日可重建', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    store2.calendars.push(
      { calendarId: 'CAL-1', orgId: ORG, code: 'CAL1', name: '标准', isSample: false },
      { calendarId: 'CAL-2', orgId: ORG, code: 'CAL2', name: '二号', isSample: false },
    );
    const create = router2.match('POST', '/api/v1/master/calendar/exceptions')!;
    const update = router2.match('PUT', '/api/v1/master/calendar/exceptions/ZZ1')!;
    const remove = router2.match('DELETE', '/api/v1/master/calendar/exceptions/ZZ1')!;
    const body = { calendarId: 'CAL-1', date: '2026-12-25', isWorkingDay: false, name: '圣诞节' };
    const first = (await create.handler(makeCtx({ path: '/api/v1/master/calendar/exceptions', body }))) as CalendarException;
    // 同日历同日期重复 → 409 field=date（details 带 calendarId/date）
    const dup = await expectDomain(
      () => create.handler(makeCtx({ path: '/api/v1/master/calendar/exceptions', body })),
      'CONFLICT',
    );
    expect(dup.details).toMatchObject({ field: 'date', calendarId: 'CAL-1', date: '2026-12-25' });
    // 不同日历同日期允许
    const otherCal = (await create.handler(
      makeCtx({ path: '/api/v1/master/calendar/exceptions', body: { ...body, calendarId: 'CAL-2' } }),
    )) as CalendarException;
    expect(otherCal.calendarId).toBe('CAL-2');
    // PUT 自身同日通过（排除自身）
    const self = (await update.handler(
      makeCtx({ method: 'PUT', params: { exceptionId: first.exceptionId }, body: { calendarId: 'CAL-1', date: '2026-12-25', name: '改名' } }),
    )) as CalendarException;
    expect(self.name).toBe('改名');
    // PUT 撞别条 → 409（CAL-2 同日已有 otherCal，把 first 改到 CAL-2 同日）
    const collide = await expectDomain(
      () =>
        update.handler(
          makeCtx({ method: 'PUT', params: { exceptionId: first.exceptionId }, body: { calendarId: 'CAL-2', date: '2026-12-25' } }),
        ),
      'CONFLICT',
    );
    expect(collide.details).toMatchObject({ field: 'date', calendarId: 'CAL-2', date: '2026-12-25' });
    // 停用后同日可重建（已停用例外不占位）
    await remove.handler(makeCtx({ method: 'DELETE', params: { exceptionId: first.exceptionId } }));
    const recreated = (await create.handler(
      makeCtx({ path: '/api/v1/master/calendar/exceptions', body }),
    )) as CalendarException;
    expect(recreated.exceptionId).not.toBe(first.exceptionId);
    expect(recreated.calendarId).toBe('CAL-1');
    expect(recreated.date).toBe('2026-12-25');
  });

  /*
    item 6 · Q2（2026-12-16 覆盖 docs/92 旧「不连带停行」口径）——旧用例
    「停用预测批次**不连带停行**」合法迁移为以下两条：
    ① 无冲销行随批次停用、有冲销记录的行保留；② 只读预查询计数与停用结果一致 + 404 口径。
    旧断言 `voided.forecastLines.size === 0` 与新口径相反，但未删除覆盖：
    「批次停了、行必须在库」这件事由保留行 / 原行仍留在数组里继续钉住。
  */
  it('停用预测批次：无冲销行随批次停用，有冲销记录的行保留（含部分冲销 / 0 冲量但有明细）', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    const deps = makeDeps(store2);
    registerBusinessWrites(router2, deps);
    store2.forecastBatches.push(fakeBatch());
    store2.forecastLines.push(
      { ...fakeLine(), lineId: 'FL-NO-OFFSET' },
      { ...fakeLine(), lineId: 'FL-PARTIAL', offsetQty: 40, remainingQty: 60 },
      { ...fakeLine(), lineId: 'FL-DETAIL-ZERO' },
      { ...fakeLine(), lineId: 'FL-OTHER-BATCH', batchId: 'FB-2' },
    );
    // 冲销明细存在性（真实库查 `offset_detail.forecast_line_id`）：0 冲量但有明细也保留
    store2.offsetDetailLineIds.add('FL-DETAIL-ZERO');
    store2.offsetDetailLineIds.add('FL-PARTIAL');
    store2.forecastBatches.push({ ...fakeBatch(), batchId: 'FB-2', batchNo: 'FB-2' });

    const impact = (await router2
      .match('GET', '/api/v1/demand/forecasts/batches/FB-1/void-impact')!
      .handler(makeCtx({ method: 'GET', params: { batchId: 'FB-1' } }))) as {
      batchId: string;
      willVoidCount: number;
      retainCount: number;
    };
    expect(impact).toEqual({ batchId: 'FB-1', willVoidCount: 1, retainCount: 2 });

    const remove = router2.match('DELETE', '/api/v1/demand/forecasts/batches/ZZ1')!;
    const result = (await remove.handler(makeCtx({ method: 'DELETE', params: { batchId: 'FB-1' } }))) as {
      voided: boolean;
      id: string;
    };
    // 响应体保持既有形状（不破坏既有契约）
    expect(result).toEqual({ voided: true, id: 'FB-1' });
    expect(store2.voided.forecastBatches.has('FB-1')).toBe(true);
    expect(store2.voided.forecastLines.has('FL-NO-OFFSET')).toBe(true);
    expect(store2.voided.forecastLines.has('FL-PARTIAL')).toBe(false);
    expect(store2.voided.forecastLines.has('FL-DETAIL-ZERO')).toBe(false);
    expect(store2.voided.forecastLines.has('FL-OTHER-BATCH')).toBe(false);
    // 行都在库里（软删不删行）；读通道不再返回批次与被连带停用行，保留行仍在
    expect(store2.forecastLines).toHaveLength(4);
    expect(await deps.demandRepo.listForecastBatches(ORG)).toEqual([
      expect.objectContaining({ batchId: 'FB-2' }),
    ]);
    expect((await deps.demandRepo.listForecasts(ORG)).map((l) => l.lineId).sort()).toEqual([
      'FL-DETAIL-ZERO',
      'FL-OTHER-BATCH',
      'FL-PARTIAL',
    ]);
    // 停用后预查询 / 重复停用 → 404（不谎报成功）
    await expectDomain(
      () =>
        router2
          .match('GET', '/api/v1/demand/forecasts/batches/FB-1/void-impact')!
          .handler(makeCtx({ method: 'GET', params: { batchId: 'FB-1' } })),
      'NOT_FOUND',
    );
    await expectDomain(
      () => remove.handler(makeCtx({ method: 'DELETE', params: { batchId: 'FB-1' } })),
      'NOT_FOUND',
    );
  });

  it('预测批次停用影响预查询：批次不存在 / 别组织 / 已停用 → 404 NOT_FOUND', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    store2.forecastBatches.push(fakeBatch());
    store2.forecastLines.push(fakeLine());
    const route = router2.match('GET', '/api/v1/demand/forecasts/batches/ZZ1/void-impact')!;
    await expectDomain(
      () => route.handler(makeCtx({ method: 'GET', params: { batchId: 'FB-NOT-EXIST' } })),
      'NOT_FOUND',
    );
    // 别组织的批次：即使 id 存在也不可见
    store2.forecastBatches.push({ ...fakeBatch(), batchId: 'FB-FOREIGN', orgId: OTHER_ORG });
    await expectDomain(
      () => route.handler(makeCtx({ method: 'GET', params: { batchId: 'FB-FOREIGN' } })),
      'NOT_FOUND',
    );
    // 未停用时 200
    const ok = await route.handler(makeCtx({ method: 'GET', params: { batchId: 'FB-1' } }));
    expect(ok).toEqual({ batchId: 'FB-1', willVoidCount: 1, retainCount: 0 });
  });

  it('录入端到端：物料 → BOM 版本 → BOM 行 → 供应批次 一条链落得下去', async () => {
    const store2 = makeStore();
    const router2 = new Router();
    registerBusinessWrites(router2, makeDeps(store2));
    const post = (path: string) => router2.match('POST', path)!.handler;
    const material = (await post('/api/v1/master/materials')(
      makeCtx({ body: materialBody('MAT-E2E') }),
    )) as Material;
    const version = (await post('/api/v1/master/bom/versions')(
      makeCtx({ path: '/api/v1/master/bom/versions', body: { parentMaterialId: material.materialId, versionNo: 'V1', effectiveFrom: '2026-01-01' } }),
    )) as BomVersion;
    const line = (await post('/api/v1/master/bom/lines')(
      makeCtx({ path: '/api/v1/master/bom/lines', body: { versionId: version.versionId, childMaterialId: material.materialId, usage: 2 } }),
    )) as BomLine;
    store2.materials.push({ ...fakeMaterial(), materialId: 'MAT-CHILD', code: 'MAT-CHILD' });
    const batch = (await post('/api/v1/supply/batches')(
      makeCtx({ path: '/api/v1/supply/batches', body: { materialId: 'MAT-CHILD', batchNo: 'B-E2E', supplyType: 'on-hand', qty: 8 } }),
    )) as SupplyBatchRecord;
    expect(material.isSample).toBe(false);
    expect(version.isSample).toBe(false);
    expect(line.isSample).toBe(false);
    expect(batch.qty).toBe(8);
    expect(store2.bomLines).toHaveLength(1);
  });
});

/* ───────────── D · 反向探针（防机检空转 / 防口径回潮） ───────────── */

const BUSINESS_WRITES_SOURCE = readFileSync(
  resolve(import.meta.dirname, '../src/routes/businessWrites.ts'),
  'utf8',
);

describe('A-15 · 反向探针', () => {
  it('`isSample: true` 在写通道源码里出现 0 次（人工录入不是示例数据）', () => {
    expect(BUSINESS_WRITES_SOURCE.match(/isSample:\s*true/g)).toBeNull();
    // 正面计数：每个 parse* 都显式写了 `isSample: false`
    expect(BUSINESS_WRITES_SOURCE.match(/isSample:\s*false/g)!.length).toBeGreaterThanOrEqual(9);
  });

  it('不得出现「采购订单」这类自创对象（PRD 3.6 出向只有计划订单与请购建议）', () => {
    expect(BUSINESS_WRITES_SOURCE).not.toContain('purchase-order');
    expect(BUSINESS_WRITES_SOURCE).not.toContain('purchaseOrder');
    expect(BUSINESS_WRITES_SOURCE).not.toContain('采购订单');
  });

  it('组织标识不从请求体 / 查询参数读（只信 `ctx.orgId`）', () => {
    expect(BUSINESS_WRITES_SOURCE).not.toMatch(/body\[['"](orgId|organizationId)['"]\]/);
    expect(BUSINESS_WRITES_SOURCE).not.toContain("query.get('orgId')");
    expect(BUSINESS_WRITES_SOURCE).toContain('ctx.orgId');
  });

  it('用守卫覆盖机检的同一组正则回扫本文件：扫到的都是真路径，且条数与注册数一致', () => {
    // 与 `packages/server/test/roleGuardCoverage.test.ts` 逐字同口径（不另写一份匹配语义）
    const shortcut = /\brouter\.(post|put|patch|delete)\(\s*'([^']+)'/g;
    const explicit = /\brouter\.add\(\s*'(POST|PUT|PATCH|DELETE)'\s*,\s*'([^']+)'/g;
    const scanned: { method: string; path: string }[] = [];
    for (const m of BUSINESS_WRITES_SOURCE.matchAll(shortcut)) {
      scanned.push({ method: m[1]!.toUpperCase(), path: m[2]! });
    }
    for (const m of BUSINESS_WRITES_SOURCE.matchAll(explicit)) {
      scanned.push({ method: m[1]!, path: m[2]! });
    }
    // 注释里若混进「注册方法 + 引号字面量」的形状，这里会扫出非 /api/v1/ 开头的假路径
    expect(scanned.every((r) => r.path.startsWith('/api/v1/')), `扫到假路由：${JSON.stringify(scanned.filter((r) => !r.path.startsWith('/api/v1/')))}`).toBe(true);
    expect(scanned).toHaveLength(WRITE_ROUTES.length);
    // 逐条对得上（方法 + 占位段替换后）
    const concrete = (p: string) => p.replace(/\{[^}]+\}/g, 'ZZ1');
    expect(scanned.map((r) => `${r.method} ${concrete(r.path)}`).sort()).toEqual(
      WRITE_ROUTES.map((r) => `${r.method} ${r.path}`).sort(),
    );
  });

  it('路由路径全是字面量（变量路径会让守卫覆盖机检扫不到）', () => {
    expect(BUSINESS_WRITES_SOURCE).not.toMatch(/router\.(post|put|add)\(\s*[a-zA-Z_$]/);
  });
});

/* ───────────── E · 权限位归属（PRD 6.3；不新造权限位） ───────────── */

describe('A-15 · 权限位归属（写端点挂在既有三位写权限上）', () => {
  it('管理员：三位写权限齐全', () => {
    for (const permission of ['write-masterdata', 'write-demand', 'write-supply'] as const) {
      expect(hasPermission('admin', permission), permission).toBe(true);
    }
  });

  it('计划员：能改需求与供应，**不能改主数据**（档案面归管理员）', () => {
    expect(hasPermission('planner', 'write-demand')).toBe(true);
    expect(hasPermission('planner', 'write-supply')).toBe(true);
    expect(hasPermission('planner', 'write-masterdata')).toBe(false);
  });

  it('审批人 / 只读 / 接口调用方：三位写权限都没有（写端点对它们一律 403）', () => {
    for (const role of ['approver', 'readonly', 'api-caller'] as const) {
      for (const permission of ['write-masterdata', 'write-demand', 'write-supply'] as const) {
        expect(hasPermission(role, permission), `${role} 不该有 ${permission}`).toBe(false);
      }
    }
  });

  it('词表未膨胀：权限位仍是 roles.ts 的那一份（A-15 没有新造位）', () => {
    const vocabulary = new Set<string>(permissionsOf('admin'));
    for (const role of ['approver', 'planner', 'readonly', 'api-caller'] as const) {
      for (const permission of permissionsOf(role)) vocabulary.add(permission);
    }
    expect(vocabulary.size).toBe(13);
    expect([...vocabulary].sort()).toEqual(
      [
        'read',
        'export',
        'write-masterdata',
        'write-demand',
        'write-supply',
        'trigger-run',
        'confirm-plan',
        'force-close-plan',
        'save-parameters',
        'manage-users',
        'manage-orgs',
        'manage-license',
        'manage-integration',
      ].sort(),
    );
  });
});