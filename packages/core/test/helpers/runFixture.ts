/**
 * `runMrp` / `replayRun` / `runWhatIf` 共用的**内存假仓储夹具**（从 `replay.test.ts` 抽出，内容一字未改）。
 *
 * 为什么要抽出来：doc 48 的试算用例要的是**同一份输入与同一批端口形状**——
 * 复制一份就会分叉（改一处忘另一处，两个用例同时对「内核行为」给出矛盾的结论）。
 * 注意 vitest 只匹配 `.test.ts`，因此本文件只作为夹具被 import，不会自己成为一个测试文件。
 */
import { createHash } from 'node:crypto';
import { applyPlanStatusChangeAsync } from '../../src/application/usecases/planStatusChange';
import { type Hasher, type RunMrpDeps } from '../../src/application/usecases/runMrp';
import type {
  AuditRecord,
  AuditRepo,
  BomRepo,
  CalendarRepo,
  CustomerRepo,
  DemandRepo,
  ExplosionPathRecord,
  IdGenerator,
  IssueRecord,
  KittingResultRecord,
  MaterialRepo,
  PlanOrderRecord,
  PlanRepo,
  PlanAllocationSourceRecord,
  PlanSourceRecord,
  RunParametersRecord,
  RunParametersRepo,
  RunRepo,
  RunTaskRecord,
  InventorySnapshotLine,
  SnapshotHeader,
  SnapshotRepo,
  StageEventRecord,
  SupplyBatchRecord,
  SupplyRepo,
  UnitOfWork,
} from '../../src/application/ports/repositories';
import type {
  BomLine,
  BomVersion,
  CalendarException,
  Customer,
  Material,
  WorkCalendar,
} from '../../src/domain/masterdata/types';
import type { ForecastBatch, ForecastLine, OffsetDetail, SalesOrderLine } from '../../src/domain/demand/types';
import type { InventoryPosition } from '../../src/domain/engine/explode';

export const ORG = 'ORG-1';
export const FIXED_NOW = '2026-03-02T00:00:00.000Z';
export const TZ = 'Asia/Shanghai';
/** 首个运算生成的快照号（假 IdGenerator 按前缀各自计数） */
export const FIRST_SNAPSHOT_NO = 'SNAP-1';

/* ───────────── 内存假仓储 ───────────── */

export function createIds(): IdGenerator {
  const counters = new Map<string, number>();
  return {
    next(prefix = 'ID') {
      const n = (counters.get(prefix) ?? 0) + 1;
      counters.set(prefix, n);
      return `${prefix}-${n}`;
    },
  };
}

export const hasher: Hasher = {
  sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex'),
};

export function createFixture() {
  const materials = new Map<string, Material>([
    [
      'FG-LAMP',
      {
        materialId: 'FG-LAMP',
        orgId: ORG,
        code: 'FG-LAMP',
        name: '车灯总成',
        materialType: 'finished',
        acquisition: 'self-made',
        baseUnit: 'PCS',
        purchaseLeadTimeDays: null,
        manufacturingLeadTimeDays: 10,
        safetyStock: 0,
        minOrderQty: 0,
        packMultiple: 0,
        fixedLot: 0,
        defaultSupplierId: null,
        isSample: false,
        status: 'enabled',
      },
    ],
    [
      'SA-DRV',
      {
        materialId: 'SA-DRV',
        orgId: ORG,
        code: 'SA-DRV',
        name: '驱动板',
        materialType: 'semi-finished',
        acquisition: 'self-made',
        baseUnit: 'PCS',
        purchaseLeadTimeDays: null,
        manufacturingLeadTimeDays: 5,
        safetyStock: 100,
        minOrderQty: 0,
        packMultiple: 0,
        fixedLot: 0,
        defaultSupplierId: null,
        isSample: false,
        status: 'enabled',
      },
    ],
    [
      'RM-IC',
      {
        materialId: 'RM-IC',
        orgId: ORG,
        code: 'RM-IC',
        name: '驱动芯片',
        materialType: 'purchased',
        acquisition: 'purchase',
        baseUnit: 'PCS',
        purchaseLeadTimeDays: 45,
        manufacturingLeadTimeDays: null,
        safetyStock: 0,
        minOrderQty: 0,
        packMultiple: 0,
        fixedLot: 0,
        defaultSupplierId: 'SUP-1',
        isSample: false,
        status: 'enabled',
      },
    ],
  ]);

  const versions: BomVersion[] = [
    {
      versionId: 'V-FG',
      orgId: ORG,
      parentMaterialId: 'FG-LAMP',
      versionNo: 'A',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      isSample: false,
    },
    {
      versionId: 'V-SA',
      orgId: ORG,
      parentMaterialId: 'SA-DRV',
      versionNo: 'A',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      isSample: false,
    },
  ];

  const bomLines: BomLine[] = [
    {
      lineId: 'BL-1',
      versionId: 'V-FG',
      childMaterialId: 'SA-DRV',
      usage: 1,
      scrapRate: 0,
      substituteMaterialId: null,
      substituteRatio: null,
      isSample: false,
      offsetDays: 0,
    },
    {
      lineId: 'BL-2',
      versionId: 'V-SA',
      childMaterialId: 'RM-IC',
      usage: 2,
      scrapRate: 0.05,
      substituteMaterialId: null,
      substituteRatio: null,
      isSample: false,
      offsetDays: 0,
    },
  ];

  const orders = new Map<string, SalesOrderLine>([
    [
      'SO-1',
      {
        lineId: 'SO-1',
        orgId: ORG,
        orderNo: 'SO-0001',
        lineNo: 1,
        materialId: 'FG-LAMP',
        qty: 100,
        deliveryDate: '2026-03-16',
        customerId: 'CUS-1',
        status: 'approved',
        offsetQty: 0,
        remainingQty: 100,
        isSample: false,
      },
    ],
    [
      'SO-2',
      {
        lineId: 'SO-2',
        orgId: ORG,
        orderNo: 'SO-0002',
        lineNo: 1,
        materialId: 'RM-IC',
        qty: 80,
        deliveryDate: '2026-04-06',
        customerId: 'CUS-1',
        status: 'approved',
        offsetQty: 0,
        remainingQty: 80,
        isSample: false,
      },
    ],
  ]);

  const forecasts = new Map<string, ForecastLine>([
    [
      'FC-1',
      {
        lineId: 'FC-1',
        batchId: 'FB-1',
        orgId: ORG,
        materialId: 'FG-LAMP',
        weekBucketStart: '2026-03-23',
        qty: 50,
        offsetQty: 0,
        remainingQty: 50,
        isSample: false,
      },
    ],
    [
      'FC-2',
      {
        lineId: 'FC-2',
        batchId: 'FB-1',
        orgId: ORG,
        materialId: 'SA-DRV',
        weekBucketStart: '2026-03-30',
        qty: 40,
        offsetQty: 0,
        remainingQty: 40,
        isSample: false,
      },
    ],
  ]);

  const forecastBatches: ForecastBatch[] = [
    {
      batchId: 'FB-1',
      orgId: ORG,
      batchNo: 'FCB-2026-03',
      source: 'erp',
      sourceBatch: null,
      importedAt: '2026-03-01T00:00:00.000Z',
      operator: 'tester',
      isSample: false,
    },
  ];

  // 库存与供应批次按快照号固化（快照表只允许追加）
  const inventoryBySnapshot = new Map<string, Map<string, InventoryPosition>>([
    [
      FIRST_SNAPSHOT_NO,
      new Map<string, InventoryPosition>([
        ['FG-LAMP', { onHand: 20, inTransit: 0, allocated: 0 }],
        ['SA-DRV', { onHand: 30, inTransit: 0, allocated: 0 }],
      ]),
    ],
  ]);

  const supplyBatchesBySnapshot = new Map<string, SupplyBatchRecord[]>([
    [
      FIRST_SNAPSHOT_NO,
      [
        {
          batchId: 'SB-1',
          organizationId: ORG,
          materialId: 'RM-IC',
          batchNo: 'PO-0001',
          supplyType: 'purchase-in-transit',
          qty: 500,
          expectedDate: '2026-03-10',
          sourceDocNo: 'PO-0001',
          isSample: false,
        },
      ],
    ],
  ]);

  const calendars: WorkCalendar[] = [
    { calendarId: 'CAL-STD', orgId: ORG, code: 'STD', name: '标准日历', isSample: false },
  ];
  const exceptions: CalendarException[] = [
    {
      exceptionId: 'CE-1',
      calendarId: 'CAL-STD',
      date: '2026-04-06',
      isWorkingDay: true,
      name: '调休上班',
      isSample: false,
    },
  ];

  let params: RunParametersRecord = {
    orgId: ORG,
    horizonWeeks: 8,
    planLevel: 'mrp',
    lotSizingRule: 'lot-for-lot',
    substituteStrategy: 'none',
    includeScrap: true,
    calendarId: 'CAL-STD',
    parameterVersion: 'PV-1',
  };

  const runs = new Map<string, RunTaskRecord>();
  const stageEvents: StageEventRecord[] = [];
  const snapshots: SnapshotHeader[] = [];
  /** doc 81 · O9 必须修 #4：归档文件内存账本（defer 模式的 writeArchiveFile 落盘处，替代真 FS） */
  const archiveFiles = new Map<string, string>();
  /** 写盘失败注入（剩余失败次数：>0 时 writeArchiveFile 抛错并递减 ⇒ 0 后放行） */
  let archiveWriteFailuresLeft = 0;
  /** doc 54 · O8a：库存快照行账本（录入往返与端到端取数都断言这里） */
  const inventoryLines: InventorySnapshotLine[] = [];
  const planOrders: PlanOrderRecord[] = [];
  const planSources: PlanSourceRecord[] = [];
  /** doc 53 · O7b（迁移 0025）：逐单占用登记的假件账本（断言「试算不登记」与「重放同登记」都读这里） */
  const planAllocations: PlanAllocationSourceRecord[] = [];
  const planPaths: ExplosionPathRecord[] = [];
  const kitting: KittingResultRecord[] = [];
  const issues: IssueRecord[] = [];
  const offsetDetails: OffsetDetail[] = [];
  const audits: AuditRecord[] = [];

  const materialRepo: MaterialRepo = {
    async listByOrg(orgId) {
      return [...materials.values()].filter((m) => m.orgId === orgId).map((m) => ({ ...m }));
    },
    async findById(orgId, materialId) {
      const found = materials.get(materialId);
      return found && found.orgId === orgId ? { ...found } : null;
    },
    async findByCode(orgId, code) {
      const found = [...materials.values()].find((m) => m.orgId === orgId && m.code === code);
      return found ? { ...found } : null;
    },
    async upsert(material) {
      materials.set(material.materialId, { ...material });
    },
    /*
      A-15（docs/91 · M2）假件**补齐端口形状**；docs/92 · 第 4 项把端口从 `remove` 改名为 `disable`
      （DELETE → 停用 / 软删收敛）。**本用例不走停用通道**（重放只读快照与计划），
      所以这里恒返回 0，不再假装能删 / 能停 —— 行为断言全在 `businessWrites` 侧。
      留一个「看着像能用」的假实现比留一个诚实的 0 更危险：下一个人会以为重放测试覆盖了停用。
    */
    async disable() {
      return 0;
    },
  };

  const bomRepo: BomRepo = {
    async listVersions(orgId) {
      return versions.filter((v) => v.orgId === orgId).map((v) => ({ ...v }));
    },
    async listLines() {
      return bomLines.map((l) => ({ ...l }));
    },
    async upsertVersion(version) {
      versions.push({ ...version });
    },
    async upsertLine(line) {
      bomLines.push({ ...line });
    },
    /*
      A-15 假件补齐端口形状；docs/92 · 第 4 项改名 `voidVersion` / `voidLine`（停用 / 软删）。
      **本用例不走停用通道** → 恒返回 0，不再 splice 行（理由同 `materialRepo.disable`）。
    */
    async voidVersion() {
      return 0;
    },
    async voidLine() {
      return 0;
    },
  };

  const customerRepo: CustomerRepo = {
    async listByOrg() {
      return [
        { customerId: 'CUS-1', orgId: ORG, code: 'C1', name: '客户一', priority: 1, isSample: false },
      ] satisfies Customer[];
    },
    async upsert() {
      /* 本用例不写客户 */
    },
    /* A-15：本用例没有客户集合，停用恒为 0 行（假件补齐端口形状，不伪造停用语义；docs/92 · 第 4 项改名） */
    async void() {
      return 0;
    },
  };

  const calendarRepo: CalendarRepo = {
    async listCalendars(orgId) {
      return calendars.filter((c) => c.orgId === orgId).map((c) => ({ ...c }));
    },
    async listExceptions(calendarId) {
      return exceptions.filter((e) => e.calendarId === calendarId).map((e) => ({ ...e }));
    },
    async upsertCalendar(calendar) {
      calendars.push({ ...calendar });
    },
    async upsertException(exception) {
      exceptions.push({ ...exception });
    },
    /* A-15 假件补齐端口形状；docs/92 · 第 4 项改名 `voidCalendar` / `voidException`（停用 / 软删）。
       **本用例不走停用通道** → 恒返回 0（理由同 `materialRepo.disable`） */
    async voidCalendar() {
      return 0;
    },
    async voidException() {
      return 0;
    },
  };

  const demandRepo: DemandRepo = {
    async listOrders(orgId) {
      return [...orders.values()].filter((o) => o.orgId === orgId).map((o) => ({ ...o }));
    },
    async listForecasts(orgId) {
      return [...forecasts.values()].filter((f) => f.orgId === orgId).map((f) => ({ ...f }));
    },
    async listForecastBatches(orgId) {
      return forecastBatches.filter((b) => b.orgId === orgId).map((b) => ({ ...b }));
    },
    async listOffsetDetails() {
      return [];
    },
    async appendOffsetDetails(details) {
      for (const detail of details) offsetDetails.push({ ...detail });
    },
    // 与真实数据层一致：冲销结果回写到需求行（upsert，不删不覆盖其它行）
    async saveOffsetResult(nextOrders, nextForecasts) {
      for (const order of nextOrders) orders.set(order.lineId, { ...order });
      for (const forecast of nextForecasts) forecasts.set(forecast.lineId, { ...forecast });
    },
    /* A-15（docs/91 · M2）：假件补齐端口形状（录入 / 编辑 / 删除），行为断言在 businessWrites 侧。
       单条读取一律按 orgId 过滤 —— 与真实适配器同口径，不过滤就能读到别组织的行。 */
    async findForecastBatch(orgId, batchId) {
      const found = forecastBatches.find((b) => b.batchId === batchId && b.orgId === orgId);
      return found ? { ...found } : null;
    },
    async findForecastLine(orgId, lineId) {
      const found = forecasts.get(lineId);
      return found && found.orgId === orgId ? { ...found } : null;
    },
    async findOrderLine(orgId, lineId) {
      const found = orders.get(lineId);
      return found && found.orgId === orgId ? { ...found } : null;
    },
    async saveForecastBatch(batch) {
      const at = forecastBatches.findIndex((b) => b.batchId === batch.batchId);
      if (at >= 0) forecastBatches[at] = { ...batch };
      else forecastBatches.push({ ...batch });
    },
    async saveForecastLine(line) {
      forecasts.set(line.lineId, { ...line });
    },
    async saveOrderLine(line) {
      orders.set(line.lineId, { ...line });
    },
    /** 批31 · P1-6：按「组织 + 单号 + 行号」查行（含 voided 占号行） */
    async findByOrderAndLineNo(orgId, orderNo, lineNo) {
      const found = [...orders.values()].find(
        (o) => o.orgId === orgId && o.orderNo === orderNo && o.lineNo === lineNo,
      );
      return found ?? null;
    },
    /* A-15 假件补齐端口形状；docs/92 · 第 4 项改名 `void*`（停用 / 软删）。**本用例不走停用通道** →
       0 行 / 0 计数（item 6 · Q2：`voidForecastBatch` 返回批次停用行数 + 连带 / 保留计数） */
    async forecastBatchVoidImpact() {
      return null;
    },
    async voidForecastBatch() {
      return { batchVoided: 0, willVoidCount: 0, retainCount: 0 };
    },
    async voidForecastLine() {
      return 0;
    },
    async voidOrderLine() {
      return 0;
    },
  };

  const supplyRepo: SupplyRepo = {
    async listInventory(_orgId, snapshotNo) {
      /**
       * doc 54 · O8a：库存位有两个来源，必须合成一份读数（否则「录入了新快照」在夹具里永远读不到）：
       *  ① 预置的 `inventoryBySnapshot`（改造前就有的第一批 SNAP-1 数据，历史断言靠它）；
       *  ② 通过新写端口落库的 `inventoryLines`（录入 / 冻结产生的行）。
       * 同一个快照号只允许有一批行：两边都有且数值不同时抛错——「两处各一套数」正是本批要防的形状。
       */
      const seeded = inventoryBySnapshot.get(snapshotNo);
      const captured = inventoryLines.filter((line) => line.snapshotNo === snapshotNo);
      if (captured.length === 0) return new Map(seeded ?? []);
      const merged = new Map<string, InventoryPosition>(
        captured.map((line) => [
          line.materialId,
          { onHand: line.onHand, inTransit: line.inTransit, allocated: line.allocated },
        ]),
      );
      if (seeded) {
        for (const [materialId, position] of seeded) {
          const other = merged.get(materialId);
          if (other !== undefined && JSON.stringify(other) !== JSON.stringify(position)) {
            throw new Error(`快照 ${snapshotNo} 的 ${materialId} 有两套库存数值（预置与录入冲突）`);
          }
          if (other === undefined) merged.set(materialId, position);
        }
      }
      return merged;
    },
    async listSupplyBatches(_orgId, snapshotNo) {
      return (supplyBatchesBySnapshot.get(snapshotNo) ?? []).map((b) => ({ ...b }));
    },
    async listInTransit() {
      return [];
    },
    async listWip() {
      return [];
    },
    /* A-15：假件补齐端口形状。本假件的供应批次按快照号存放，没有「按批次号取单条」的集合，
       因此三个写方法都如实返回「找不到 / 未落库」，**不伪造**删除或保存语义。 */
    async findSupplyBatch() {
      return null;
    },
    async saveSupplyBatch() {
      /* 本用例不写供应批次 */
    },
    async voidSupplyBatch() {
      return 0;
    },
  };

  const snapshotRepo: SnapshotRepo = {
    async append(header) {
      if (snapshots.some((s) => s.snapshotNo === header.snapshotNo)) {
        throw new Error(`快照 ${header.snapshotNo} 已存在：快照表只允许追加。`);
      }
      snapshots.push({ ...header });
    },
    async findByNo(snapshotNo) {
      return snapshots.find((s) => s.snapshotNo === snapshotNo) ?? null;
    },
    async listByOrg(orgId) {
      return snapshots.filter((s) => s.organizationId === orgId);
    },
    /**
     * doc 54 · O8a：只追加口。假件复刻的是真库的**两条**硬约束：
     *  ① 行必须有头（`snapshot_header` 先落，同一事务）；
     *  ② `line_id` 唯一（主键）。
     * 「不可编辑」在真库里由 appendOnly 触发器挡 UPDATE / DELETE（实测见
     * `apps/personal/test/inventorySnapshotHttp.test.ts` ⑤），假件不去模拟触发器，
     * 但也不放行 UPDATE / DELETE —— 端口本来就没有那两个方法（0 新增改 / 删端点由路由探针钉住）。
     */
    async appendInventoryLines(lines) {
      for (const line of lines) {
        const head = snapshots.find((s) => s.snapshotNo === line.snapshotNo);
        if (head === undefined) throw new Error(`快照 ${line.snapshotNo} 没有头：行必须随头一起落`);
        if (inventoryLines.some((l) => l.lineId === line.lineId)) throw new Error(`行标识重复：${line.lineId}`);
        inventoryLines.push({ ...line });
      }
    },
    async listInventoryLines(orgId, snapshotNo) {
      return inventoryLines.filter((l) => l.orgId === orgId && l.snapshotNo === snapshotNo).map((l) => ({ ...l }));
    },
    /**
     * doc 59 · 必须修 #2：与数据层 `snapshotSourcesWithLines` **同一条排序规则**的内存镜像
     * （真实优先 → 快照日倒序 → 同日按号倒序）。
     * 这里镜像的是"规则形状"，SQL 本身有没有真的排对由两处钉：
     * `inventorySnapshot.test.ts` 的源码机检（读 `supply.ts` 的 ORDER BY）
     * + `inventorySnapshotHttp.test.ts` 的真库两形状用例（示例更新 vs 真实较旧）。
     */
    /** doc 60 · 裁决③：留存候选（与数据层同口径：按快照日倒序，数引用与行数） */
    async listSnapshotsForRetention(orgId) {
      return snapshots
        .filter((s) => s.organizationId === orgId)
        .sort((x, y) => y.snapshotDate.localeCompare(x.snapshotDate) || y.snapshotNo.localeCompare(x.snapshotNo))
        .map((s) => ({
          snapshotNo: s.snapshotNo,
          snapshotDate: s.snapshotDate,
          referencedByRuns: [...runs.values()].filter((r) => r.snapshotNo === s.snapshotNo).length,
          inventoryLines: inventoryLines.filter((l) => l.snapshotNo === s.snapshotNo).length,
        }));
    },
    async archiveSnapshot({ orgId, snapshotNo, archiveFile, deferFileWrite }) {
      const head = snapshots.find((s) => s.snapshotNo === snapshotNo && s.organizationId === orgId);
      if (head === undefined) {
        return { archivedHeader: 0, archivedLines: 0, deletedHeader: 0, deletedLines: 0, archiveFile };
      }
      const doomed = inventoryLines.filter((l) => l.snapshotNo === snapshotNo);
      const lineCount = doomed.length;
      // doc 81 · O9 必须修 #4：defer 模式 = 数据内存留存（NDJSON 段随返回值交回），删除照旧；
      // 调用方在事务提交后经 writeArchiveFile 落盘（假件落进 archiveFiles 内存账本，不碰真 FS）。
      const content =
        deferFileWrite === true
          ? [
              ...doomed.map((l) => JSON.stringify({ table: 'inventory_snapshot_line', row: l })),
              JSON.stringify({ table: 'snapshot_header', row: head }),
            ].join('\n') + '\n'
          : undefined;
      for (let i = inventoryLines.length - 1; i >= 0; i -= 1) {
        if (inventoryLines[i]!.snapshotNo === snapshotNo) inventoryLines.splice(i, 1);
      }
      snapshots.splice(snapshots.indexOf(head), 1);
      return {
        archivedHeader: 1,
        archivedLines: lineCount,
        deletedHeader: 1,
        deletedLines: lineCount,
        archiveFile,
        content,
      };
    },
    async writeArchiveFile(input) {
      if (archiveWriteFailuresLeft > 0) {
        archiveWriteFailuresLeft -= 1;
        throw new Error('simulated archive write failure');
      }
      archiveFiles.set(input.archiveFile, (archiveFiles.get(input.archiveFile) ?? '') + input.content);
    },
    async listInventorySnapshotSources(orgId) {
      return snapshots
        .filter((s) => s.organizationId === orgId && inventoryLines.some((l) => l.snapshotNo === s.snapshotNo))
        .map((s) => {
          const lines = inventoryLines.filter((l) => l.snapshotNo === s.snapshotNo);
          return {
            snapshotNo: s.snapshotNo,
            snapshotDate: s.snapshotDate,
            sampleOnly: !lines.some((l) => !l.isSample),
          };
        })
        .sort((x, y) => {
          const realRank = (source: { sampleOnly: boolean }): number => (source.sampleOnly ? 1 : 0);
          return (
            realRank(x) - realRank(y) ||
            y.snapshotDate.localeCompare(x.snapshotDate) ||
            y.snapshotNo.localeCompare(x.snapshotNo)
          );
        })
        .map(({ snapshotNo, sampleOnly }) => ({ snapshotNo, sampleOnly }));
    },
  };

  const paramsRepo: RunParametersRepo = {
    async get() {
      return { ...params };
    },
    async save(next) {
      params = { ...next };
    },
  };

  const runRepo: RunRepo = {
    async create(task) {
      runs.set(task.runId, { ...task });
    },
    async update(task) {
      runs.set(task.runId, { ...task });
    },
    async findById(runId) {
      const found = runs.get(runId);
      return found ? { ...found } : null;
    },
    async listByOrg(orgId) {
      return [...runs.values()].filter((r) => r.orgId === orgId).map((r) => ({ ...r }));
    },
    async findRunning(orgId) {
      const found = [...runs.values()].find(
        (r) => r.orgId === orgId && r.stage !== 'completed' && r.stage !== 'failed',
      );
      return found ? { ...found } : null;
    },
    async appendStageEvent(event) {
      stageEvents.push({ ...event });
    },
    async listStageEvents(runId) {
      return stageEvents.filter((e) => e.runId === runId).map((e) => ({ ...e }));
    },
  };

  const planRepo: PlanRepo = {
    async appendOrders(rows) {
      for (const row of rows) planOrders.push({ ...row });
    },
    async appendSources(rows) {
      for (const row of rows) planSources.push({ ...row });
    },
    async appendAllocationSources(rows) {
      // 真库有唯一索引（同轮同单同行只允许一条）；假件同样拒绝重复，防「测试里能重复、真库报错」
      for (const row of rows) {
        const key = `${row.runId}|${row.materialId}|${row.occupationKind}|${row.docType}|${row.docNo}|${row.docLineNo}`;
        if (planAllocations.some((r) => `${r.runId}|${r.materialId}|${r.occupationKind}|${r.docType}|${r.docNo}|${r.docLineNo}` === key)) {
          throw new Error(`占用登记重复：${key}`);
        }
        planAllocations.push({ ...row });
      }
    },
    async listAllocationSources(planId) {
      return planAllocations.filter((r) => r.planId === planId).map((r) => ({ ...r }));
    },
    async appendPaths(rows) {
      for (const row of rows) planPaths.push({ ...row });
    },
    async appendKitting(rows) {
      for (const row of rows) kitting.push({ ...row });
    },
    async appendIssues(rows) {
      for (const row of rows) issues.push({ ...row });
    },
    async listOrders(runId, planType) {
      return planOrders
        .filter((o) => o.runId === runId && (planType ? o.planType === planType : true))
        .map((o) => ({ ...o }));
    },
    async findOrder(planId) {
      const found = planOrders.find((o) => o.planId === planId);
      return found ? { ...found } : null;
    },
    async listSources(planId) {
      return planSources.filter((s) => s.planId === planId).map((s) => ({ ...s }));
    },
    async listPaths(runId) {
      return planPaths.filter((p) => p.runId === runId).map((p) => ({ ...p }));
    },
    async listKitting(runId) {
      return kitting.filter((k) => k.runId === runId).map((k) => ({ ...k }));
    },
    async listIssues(runId) {
      return issues.filter((i) => i.runId === runId).map((i) => ({ ...i }));
    },
    /* ── docs/91 · M2 · A-4：作废与变更的落库口。
       假件**补齐端口形状**（端口在 M2 声明了这三个方法），本文件的重放断言不涉及它们；
       行为断言在 `planLifecycle.test.ts`。 ── */
    async voidOrder(planId, patch) {
      const index = planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0)
        planOrders[index] = {
          ...planOrders[index]!,
          voided: true,
          voidReason: patch.reason,
          voidedBy: patch.operator,
          voidedAt: patch.at,
        };
    },
    async markSuperseded(planId, newPlanId) {
      const index = planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0) planOrders[index] = { ...planOrders[index]!, supersededBy: newPlanId };
    },
    /** doc 41 · A-5：锁定落库口——只改 `locked` 布尔，不碰 `status` / `version`（锁定不是状态迁移） */
    async setLock(planId, orgId, locked) {
      const index = planOrders.findIndex((o) => o.planId === planId && o.orgId === orgId);
      if (index < 0) return 0;
      planOrders[index] = { ...planOrders[index]!, locked };
      return 1;
    },
    /** 批30 · A-03：审批确认数量持久化（随计划版本） */
    async saveConfirmedQty(planId, confirmedQty) {
      const index = planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0) planOrders[index] = { ...planOrders[index]!, confirmedQty };
    },
    async listRevisions(runId, materialId) {
      return planOrders
        .filter((o) => o.runId === runId && o.materialId === materialId)
        .sort((a, b) => a.version - b.version)
        .map((o) => ({ ...o }));
    },
  };

  const auditRepo: AuditRepo = {
    async append(record) {
      audits.push({ ...record });
    },
  };

  const unitOfWork: UnitOfWork = {
    async transaction(fn) {
      return fn();
    },
    async changePlanStatus(input) {
      await applyPlanStatusChangeAsync(
        {
          find: (planId) => planOrders.find((o) => o.planId === planId),
          changeStatus: (planId, status) => {
            const index = planOrders.findIndex((o) => o.planId === planId);
            if (index >= 0)
              planOrders[index] = { ...planOrders[index]!, status, version: planOrders[index]!.version + 1 };
          },
          appendAudit: (record) => auditRepo.append(record),
        },
        input,
      );
    },
  };

  const deps: RunMrpDeps = {
    materialRepo,
    bomRepo,
    calendarRepo,
    customerRepo,
    demandRepo,
    supplyRepo,
    snapshotRepo,
    runRepo,
    planRepo,
    paramsRepo,
    auditRepo,
    unitOfWork,
    clock: { now: () => new Date(FIXED_NOW) },
    ids: createIds(),
    hasher,
    orgTimeZone: TZ,
  };

  /**
   * doc 48 · P1-1：把内部集合一并交出来，试算用例才能断「零落库」——
   * 只看返回值的话，「什么都没写」与「写进了我看不见的地方」长得一模一样。
   * `orders` / `forecasts` 是业务行本体（`saveOffsetResult` 会回写它们的冲销量），必须可查。
   */
  return {
    deps,
    materialRepo,
    planRepo,
    runRepo,
    snapshots,
    inventoryLines,
    archiveFiles,
    injectArchiveWriteFailures: (times: number) => {
      archiveWriteFailuresLeft = times;
    },
    audits,
    materials,
    runs,
    stageEvents,
    planOrders,
    planSources,
    planAllocations,
    /**
     * doc 53 · O7b：把「按快照号固化的库存位」也交出来——占用登记的触发条件是
     * 计划行 `allocated > 0`，而夹具默认那份全是 0。用例要造「有已分配量」的形状
     * 就得能改这一份，否则整条录入路径在单元层根本跑不到（假绿灯）。
     */
    inventoryBySnapshot,
    planPaths,
    kitting,
    issues,
    offsetDetails,
    orders,
    forecasts,
  };
}
