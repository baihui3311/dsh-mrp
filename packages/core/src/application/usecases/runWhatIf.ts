/**
 * what-if 试算 —— 报告 33 §3 A-6 / §5 C-3（用户裁决 **试算不落快照**）· 批次记录 doc 48。
 *
 * ## 它解决什么
 *
 * 计划员想知道「把批量规则从『起订量』改成『按包装倍数』，本周的缺口会变多少」，
 * 但现行链路只有两条路，两条都不能用：
 *  - 真的改参数再跑一次运算 → 计划态被覆盖、快照多占一份留存、还要靠 `:replay-diff` 事后比对；
 *  - 不敢改 → 参数只能凭感觉调，调坏了才发现（Oracle 的 Simulation Set、U9 的多版本模拟都在填这个洞）。
 * 本用例给第三条：**同一份输入 + 临时参数覆盖 → 只读跑一遍内核**，结果只在内存里，
 * 与基线运算并排比出差异，库里一个字都不写。
 *
 * ## 三条硬口径（都是裁决来的，不是实现方便）
 *
 *  1. **零落库**：不写 `run_task` / `snapshot_header` / `offset_detail` /
 *     `forecast_line`·`sales_order_line` 的冲销回写 / `plan_order`·`plan_source`·`explosion_path`·
 *     `issue`·`kitting_result` / `audit_log`。拦截清单见 `WHAT_IF_BLOCKED_WRITES`，
 *     并由 `runWhatIf.test.ts` 机检「`runMrp` 里每一个写方法名都必须在清单里」——
 *     今后内核新增写点而清单没跟上，试算就会偷偷落库，那条机检是唯一的拦网。
 *     ⇒ 因此**试算不占快照留存限额**（C-3 选②），也不产生任何服务端痕迹；
 *     代价如实写进 PRD：试算结果刷新即失，要固化就得真跑一次运算。
 *  2. **复用同一条计算路径**：不改一份「试算专用算法」，而是把 `runMrp` 原样跑一遍、
 *     只把写操作换成收集器。理由很直白：**算法分叉的试算结论是有害的**——
 *     用户按试算结果决定要不要改参数，而试算用的是另一套数就等于误导。
 *     重放（`replayRun`）已确立「输入冻结」的做法，这里同样按**基线运算的快照号**读库存与供应批次，
 *     差异只能来自参数覆盖，不会混进「这两天新到的库存」。
 *  3. **试算标记是运算属性、不是计划状态**：试算不产生 `plan_order` 行，
 *     自然谈不上状态机；编号用 `WI-` 前缀（区别于 `RUN-`）且**只在响应里存在**，
 *     0 新增单据状态、0 新增权限位（走 `trigger-run`）、0 新增功能位（不进许可功能位表 ⇒ 标准版可试算）。
 *     「不可下推」不是靠判版本挡住的：试算压根没有可提交/确认的计划行，
 *     `plan-execution` 那五个动作的路由入参是落库的 `planId`，指不到试算结果上。
 *
 * 与 `:replay` 的区别（PRD 5.6.2 要写清）：**重放 = 同参数复现，试算 = 改参数推演**。
 */
import { DomainError } from '../../domain/errors/codes';
import {
  RUN_PARAMETER_FIELDS,
  RUN_PARAMETER_LABELS,
  changedRunParameterFields,
  parseRunParameters,
  type RawRunParameters,
  type RunParameterChange,
  type RunParameters,
} from '../../domain/plan/runParameters';
import { selectLatestCompletedRunFrom } from '../../domain/plan/priorRun';
import { comparePlanOrders, type MaterialValueDiff, type PlanComparison } from './replayRun';
import { ALGORITHM_VERSION, runMrp, type RunMrpDeps } from './runMrp';
import type {
  IssueRecord,
  KittingResultRecord,
  PlanOrderRecord,
  PlanSourceRecord,
  RunTaskRecord,
} from '../ports/repositories';

/** 试算可覆盖的参数（就是 5.6.1 那九项；`orgId` / `parameterVersion` 是系统字段，不接受覆盖） */
export type WhatIfParameterOverrides = Partial<
  Pick<
    RunParameters,
    (typeof RUN_PARAMETER_FIELDS)[number]
  >
>;

/**
 * 试算必须拦下的写方法（`仓储.方法` 形态）。
 * **这份清单是「零落库」的全部依据**，与 `runMrp` 的写点由机检逐条对账（doc 48 §4）。
 */
export const WHAT_IF_BLOCKED_WRITES = [
  'RunRepo.create',
  'RunRepo.update',
  'RunRepo.appendStageEvent',
  'SnapshotRepo.append',
  // doc 54 · O8a：运算会把取到的库存位冻结成本轮快照行，试算同样必须拦住
  'SnapshotRepo.appendInventoryLines',
  /**
   * doc 60 · 裁决③：运算收尾会做快照留存裁剪（归档 + 删除）。
   * 试算若放过这一条，「改个参数试一下」就会**真的删掉历史快照**——
   * 那是把「零落库」承诺反过来变成「零落库但删了库」，比落库更坏。
   */
  'SnapshotRepo.archiveSnapshot',
  'DemandRepo.appendOffsetDetails',
  'DemandRepo.saveOffsetResult',
  'PlanRepo.appendOrders',
  'PlanRepo.appendSources',
  // doc 53 · O7b（迁移 0025）：运算会把逐单占用登记落 ledger，试算同样必须被拦住
  'PlanRepo.appendAllocationSources',
  'PlanRepo.appendPaths',
  'PlanRepo.appendIssues',
  'PlanRepo.appendKitting',
  'AuditRepo.append',
] as const;

/**
 * 计划侧写点 → 内存收集桶（doc 52 · 建议 #6：让「清单」与「收集器」只剩一个结合点）。
 * `runWhatIf.test.ts` 机检 `PlanRepo.*` 清单 **==** 本表键 ∪ `PLAN_WRITE_UNCOLLECTED`，
 * 新增一个 `appendXxx` 只进拦截清单却不进这里 ⇒ 判红 ——
 * 否则它会退化成「被拦下但不收集」：试算不落库（安全承诺还在），
 * 但差异表静默少一类数据（结果不可信却不报），这是最难被发现的那种错。
 */
export const PLAN_WRITE_BUCKETS: Readonly<Record<string, 'planOrders' | 'sources' | 'issues' | 'kitting'>> = {
  appendOrders: 'planOrders',
  appendSources: 'sources',
  appendIssues: 'issues',
  appendKitting: 'kitting',
};

/**
 * 拦下但**不**收集的计划侧写点，逐条给理由（不是漏登记）。
 *  - `appendPaths`：追溯路径只服务 `:replay` 的逐层归因，试算对比表按物料行比（PRD 5.6.6），
 *    收集它不会进任何输出字段。
 *  - `appendAllocationSources`（doc 53 · O7b / 迁移 0025 的占用登记）：试算的零落库承诺正是要
 *    **证明它没落到这张表上**；把被拦下的登记再收集进内存反而会造出「试算也有占用台账」的错觉。
 */
export const PLAN_WRITE_UNCOLLECTED: readonly string[] = ['appendPaths', 'appendAllocationSources'];

export interface WhatIfInput {
  readonly orgId: string;
  readonly operator: string;
  /** 基线运算编号；缺省取本组织最近一轮**已完成**运算（与锁定基准同一份选取规则） */
  readonly baseRunId?: string;
  readonly parameterOverrides: WhatIfParameterOverrides;
}

/** 并排比的一行：两侧原值都给（缺侧为 `null`，不拿 0 冒充「没有」） */
export interface WhatIfDiffRow {
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  /** `both` = 两侧都有行；`base-only` = 试算后该行不再产生；`whatif-only` = 试算新增行 */
  readonly presence: 'both' | 'base-only' | 'whatif-only';
  /**
   * `null` 有两种语义，靠 `presence` 区分（doc 52 · 建议 #3，屏侧计数已按此写）：
   *  - `presence = 'both'` 时 `null` = **该判据没变**（`:349-354` 只在两侧值不等时填）；
   *  - `presence ≠ 'both'` 时 `null` = **这一侧没有行**，不是「没变」。
   * 第三种 `null` 在**对象内部**（`{ original: null, replay: 123 }`）= 那一侧的值为空，
   * 界面显示「无此行」而不是 0。完整三义说明见 `packages/api-client/src/mrp.ts` 的同名镜像。
   */
  readonly suggestedQty: MaterialValueDiff<number> | null;
  readonly demandDate: MaterialValueDiff<string> | null;
  readonly latestOrderDate: MaterialValueDiff<string> | null;
  readonly netRequirement: { readonly base: number | null; readonly whatIf: number | null };
  readonly planType: { readonly base: string | null; readonly whatIf: string | null };
  /** 凑整 / 提前期依据（两侧原样，用户判断「为什么变」要看这两串） */
  readonly roundingBasis: { readonly base: string | null; readonly whatIf: string | null };
  readonly schedulingBasis: { readonly base: string | null; readonly whatIf: string | null };
}

export interface WhatIfComparison extends PlanComparison {
  readonly baseRunId: string;
  readonly baseParameterVersion: string;
  readonly whatIfParameterVersion: string;
  readonly rows: readonly WhatIfDiffRow[];
  /** 至少有一项（量 / 需求日 / 最晚下单日 / 行存在性）不同 */
  readonly differs: boolean;
  readonly notes: readonly string[];
}

export interface WhatIfResult {
  /** 试算编号（`WI-` 前缀，**不入库**，仅供界面标注与截图引用） */
  readonly whatIfId: string;
  readonly baseRun: {
    readonly runId: string;
    readonly snapshotNo: string;
    readonly snapshotDate: string;
    readonly parameterVersion: string;
    readonly inputHash: string;
    readonly planRowCount: number;
  };
  readonly overriddenParameters: readonly RunParameterChange[];
  /** 试算用的完整参数（= 当前参数 + 覆盖），界面据此显示「这次是按什么算的」 */
  readonly effectiveParameters: readonly { readonly field: string; readonly value: unknown }[];
  /** 试算产出的计划行（内存对象，`status` 恒为 `suggested` 且**没有可操作的 planId**） */
  readonly planOrders: readonly PlanOrderRecord[];
  readonly sources: readonly PlanSourceRecord[];
  readonly issues: readonly IssueRecord[];
  readonly kitting: readonly KittingResultRecord[];
  /** 试算这轮的输入哈希（与基线必然不同：参数进了哈希） */
  readonly inputHash: string;
  /** 本次实际拦下的写操作（去重后的 `仓储.方法`）——「零落库」的正面证据，不是自我声明 */
  readonly blockedWrites: readonly string[];
  readonly comparison: WhatIfComparison;
}

/** 写闸门：拦下的写操作记进 `sink`，读操作原样转发 */
function gateWrites<T extends object>(
  repo: T,
  label: string,
  methodNames: readonly string[],
  sink: Set<string>,
  /**
   * 可选收集器（doc 52 · 建议 #6）：被拦下的写**在同一个结合点**里既登记又收集，
   * 不再由调用方「先展开 Proxy 再手工覆盖方法」——那种写法把清单与实现拆成两处维护，
   * 且展开 Proxy 只拷自有可枚举属性，读方法能否转发取决于仓储的实现形态。
   */
  collect?: (method: string, args: readonly unknown[]) => void,
): T {
  const blocked = new Set(methodNames);
  // 名单里的方法在仓储上不存在 = 清单写错或被摘掉，必须当场炸，不能静默放行
  for (const name of blocked) {
    if (typeof (repo as Record<string, unknown>)[name] !== 'function') {
      throw new DomainError(
        'CONFLICT',
        `试算写闸门登记的写方法 ${label}.${name} 在仓储上不存在——清单已与端口漂移，拒绝执行试算（宁可不算，也不算成落库）。`,
        { repo: label, method: name },
      );
    }
  }
  return new Proxy(repo, {
    get(target, property, receiver) {
      if (typeof property === 'string' && blocked.has(property)) {
        return async (...args: unknown[]): Promise<void> => {
          sink.add(`${label}.${property}`);
          collect?.(property, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/** 从 `仓储.方法` 清单里挑出属于某个仓储的方法名 */
function methodsOf(label: string): string[] {
  return WHAT_IF_BLOCKED_WRITES.filter((item) => item.startsWith(`${label}.`)).map((item) => item.slice(label.length + 1));
}

function assertOverridesOnlyKnownFields(overrides: Record<string, unknown>): void {
  const allowed = new Set<string>(RUN_PARAMETER_FIELDS);
  const unknown = Object.keys(overrides).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `试算覆盖参数含未定义字段：${unknown.join('、')}。可覆盖的只有 5.6.1 那 ${String(RUN_PARAMETER_FIELDS.length)} 项（` +
        `${RUN_PARAMETER_FIELDS.join(' / ')}）；` +
        '拼错字段名不报错就会被当成「改了这个参数也没影响」，属误导，一律拒绝。',
      { fields: unknown, allowed: [...allowed] },
    );
  }
}

/** 试算固定说明（PRD 5.6.2 的口径，界面直接念，避免屏侧再写一份） */
const WHAT_IF_NOTES: readonly string[] = [
  '试算结果不入库：不产生运算任务、快照、计划行与审计，刷新即失，也不占快照留存额度。',
  '试算不可下推：没有可提交 / 确认 / 投放的计划行；要落地这套结论须按试算参数真的跑一次运算。',
  '输入按基线运算的快照号冻结（库存与供应批次同重放口径），因此差异只来自参数覆盖。',
];

export async function runWhatIf(deps: RunMrpDeps, input: WhatIfInput): Promise<WhatIfResult> {
  /* ── 参数覆盖：走同一份校验器，不新写一套「试算参数校验」 ── */
  const overrides = (input.parameterOverrides ?? {}) as Record<string, unknown>;
  assertOverridesOnlyKnownFields(overrides);
  const current = await deps.paramsRepo.get(input.orgId);
  const calendarIds = (await deps.calendarRepo.listCalendars(input.orgId)).map((c) => c.calendarId);
  const parsed = parseRunParameters(
    { ...(current as RawRunParameters), ...overrides, orgId: input.orgId, parameterVersion: current.parameterVersion },
    { calendarIds },
  );
  if (parsed.value === null) {
    throw new DomainError('VALIDATION_FAILED', parsed.violations[0]!.message, { issues: parsed.violations });
  }
  const effective = parsed.value;
  /* ── 基线运算：显式编号优先，否则取最近一轮已完成运算 ── */
  const runs = await deps.runRepo.listByOrg(input.orgId);
  const base = input.baseRunId
    ? runs.find((item) => item.runId === input.baseRunId)
    : selectLatestCompletedRunFrom(runs);
  if (!base) {
    throw new DomainError(
      'NOT_FOUND',
      input.baseRunId
        ? `基线运算 ${input.baseRunId} 不存在或不属于当前组织。`
        : '本组织还没有已完成的运算，试算需要一个基线运算做对比（先跑一次真实运算）。',
      { baseRunId: input.baseRunId ?? null },
    );
  }
  if (base.stage !== 'completed') {
    throw new DomainError(
      'CONFLICT',
      `基线运算 ${base.runId} 当前阶段是 ${base.stage}，未完成的结果不能当试算基线。`,
      { runId: base.runId, stage: base.stage },
    );
  }
  /**
   * 算法版本闸门（与重放同一条规则、同样的理由）：
   * 内核变了以后差异里混着「算法改过」，用户会把它读成「参数改的」——那是最坏的一种误导。
   */
  if (base.algorithmVersion !== ALGORITHM_VERSION) {
    throw new DomainError(
      'CONFLICT',
      `基线运算 ${base.runId} 的算法版本是 ${base.algorithmVersion}，当前内核为 ${ALGORITHM_VERSION}；` +
        '算法已变更，试算差异会混入算法改动而不是参数改动，本次对比不成立。',
      { runId: base.runId, baseAlgorithmVersion: base.algorithmVersion, currentAlgorithmVersion: ALGORITHM_VERSION },
    );
  }

  /**
   * 基线参数同样过一遍**那份唯一的校验器**：端口记录的 `periodLotBasis` 是宽松 `string`
   * （历史库存过展示串），不归一就没法逐项比「用户改了什么」。
   * 当前值本身不合规时**不猜基线**，按 `PUT /runs/parameters` 同口径视为全部变更
   * ——否则「库里是脏数据」会被报成「用户把这些参数改了」。
   */
  const baselineParsed = parseRunParameters(current as RawRunParameters, { calendarIds });
  const changes: readonly RunParameterChange[] = baselineParsed.value
    ? changedRunParameterFields(baselineParsed.value, effective)
    : RUN_PARAMETER_FIELDS.map((field) => ({
        field,
        label: RUN_PARAMETER_LABELS[field] ?? field,
        before: null,
        after: effective[field],
      }));

  /* ── 写闸门 + 输入冻结 ── */
  const blockedWrites = new Set<string>();
  const collected: {
    planOrders: PlanOrderRecord[];
    sources: PlanSourceRecord[];
    issues: IssueRecord[];
    kitting: KittingResultRecord[];
  } = { planOrders: [], sources: [], issues: [], kitting: [] };

  /**
   * `unitOfWork` **不在闸门清单里，且本批有意不 gate**（doc 52 · 建议 #5，只登记不改行为）：
   * 试算期间内核仍会经它开短事务段（本仓实现是 `BEGIN IMMEDIATE` 形态，与 purge 路径同款），
   * 因此**「零落库」不等于「不占写锁」**——与真运算或其它写路径并发时表现为锁等待。
   * 不改的理由：被 gate 的写方法都已成 no-op，事务里没有东西可提交；而给 `transaction(fn)`
   * 套「直接 `fn()`」的空事务代理会改变阶段提交的原子性语义，须先实测锁等待再动（登记在 doc 52 §5）。
   * 同组织并行已由 `findRunning` 挡住，跨组织/其它写路径才是这条锁的暴露面。
   */
  const whatIfDeps: RunMrpDeps = {
    ...deps,
    // 试算不自动生成 AI 建议（那是写 `ai_suggestion`，且建议挂在落库的 runId 上）
    aiSuggestionRepo: undefined,
    paramsRepo: {
      ...deps.paramsRepo,
      // 内核取参时拿到的是「当前参数 + 覆盖」，且**不落 run_parameter**
      get: async () => effective,
    },
    supplyRepo: {
      ...deps.supplyRepo,
      // 库存与供应批次按**基线快照号**读（`runMrp` 传进来的是本轮新生成的快照号，那个号码库里没有）
      listInventory: (orgId, _snapshotNo) => deps.supplyRepo.listInventory(orgId, base.snapshotNo),
      listSupplyBatches: (orgId, _snapshotNo) => deps.supplyRepo.listSupplyBatches(orgId, base.snapshotNo),
    },
    runRepo: gateWrites(deps.runRepo, 'RunRepo', methodsOf('RunRepo'), blockedWrites),
    snapshotRepo: gateWrites(deps.snapshotRepo, 'SnapshotRepo', methodsOf('SnapshotRepo'), blockedWrites),
    demandRepo: gateWrites(deps.demandRepo, 'DemandRepo', methodsOf('DemandRepo'), blockedWrites),
    auditRepo: gateWrites(deps.auditRepo, 'AuditRepo', methodsOf('AuditRepo'), blockedWrites),
    planRepo: gateWrites(deps.planRepo, 'PlanRepo', methodsOf('PlanRepo'), blockedWrites, (method, args) => {
      // 计划行 / 来源 / 问题 / 齐套：写改为「收进内存」（读由 Proxy 原样转发，不再展开 Proxy）
      const bucket = PLAN_WRITE_BUCKETS[method];
      if (bucket === undefined) return; // PLAN_WRITE_UNCOLLECTED：拦下即止
      const target: unknown[] = collected[bucket];
      target.push(...((args[0] ?? []) as readonly unknown[]));
    }),
  };

  /* ── 跑同一条内核路径（写点全被闸门接住） ── */
  const task: RunTaskRecord = await runMrp(whatIfDeps, { orgId: input.orgId, operator: input.operator });

  const baseOrders = await deps.planRepo.listOrders(base.runId);
  const whatIfOrders = collected.planOrders;
  const materialMeta = new Map(
    [...baseOrders, ...whatIfOrders].map((row) => [row.materialId, { code: row.materialCode, name: row.materialName }]),
  );
  const baseByMaterial = new Map(baseOrders.map((row) => [row.materialId, row]));
  const whatIfByMaterial = new Map(whatIfOrders.map((row) => [row.materialId, row]));

  /**
   * 重放 diff 的那份「什么算差异」（建议量 / 需求日 / 行数）原样复用，
   * 再补一条试算特有的判据：**最晚下单日**。
   * 理由：改日历、改提前期相关参数时，需求日与建议量可能都不动，只有下单日变了——
   * 而下单窗口正是计划员看的东西，漏判会让他把「有影响的参数」读成「没影响的参数」。
   */
  const planComparison = comparePlanOrders(baseOrders, whatIfOrders);
  const diffKeys = new Set<string>([
    ...Object.keys(planComparison.suggestedQtyDiffs),
    ...Object.keys(planComparison.demandDateDiffs),
  ]);
  const order = [...new Set([...baseByMaterial.keys(), ...whatIfByMaterial.keys()])].sort();
  const rows: WhatIfDiffRow[] = [];
  for (const materialId of order) {
    const before = baseByMaterial.get(materialId) ?? null;
    const after = whatIfByMaterial.get(materialId) ?? null;
    const dateDiff = before && after ? before.latestOrderDate !== after.latestOrderDate : Boolean(before) !== Boolean(after);
    if (!diffKeys.has(materialId) && !dateDiff) continue;
    const meta = materialMeta.get(materialId) ?? { code: materialId, name: materialId };
    rows.push({
      materialId,
      materialCode: meta.code,
      materialName: meta.name,
      presence: before && after ? 'both' : before ? 'base-only' : 'whatif-only',
      suggestedQty: planComparison.suggestedQtyDiffs[materialId] ?? null,
      demandDate: planComparison.demandDateDiffs[materialId] ?? null,
      latestOrderDate:
        before && after && before.latestOrderDate !== after.latestOrderDate
          ? { original: before.latestOrderDate, replay: after.latestOrderDate }
          : null,
      netRequirement: { base: before?.netRequirement ?? null, whatIf: after?.netRequirement ?? null },
      planType: { base: before?.planType ?? null, whatIf: after?.planType ?? null },
      roundingBasis: { base: before?.roundingBasis ?? null, whatIf: after?.roundingBasis ?? null },
      schedulingBasis: { base: before?.schedulingBasis ?? null, whatIf: after?.schedulingBasis ?? null },
    });
  }

  return {
    whatIfId: deps.ids.next('WI'),
    baseRun: {
      runId: base.runId,
      snapshotNo: base.snapshotNo,
      snapshotDate: base.snapshotDate,
      parameterVersion: base.parameterVersion,
      inputHash: base.inputHash,
      planRowCount: baseOrders.length,
    },
    overriddenParameters: changes,
    effectiveParameters: RUN_PARAMETER_FIELDS.map((field) => ({ field, value: effective[field] })),
    planOrders: whatIfOrders,
    sources: collected.sources,
    issues: collected.issues,
    kitting: collected.kitting,
    inputHash: task.inputHash,
    blockedWrites: [...blockedWrites].sort(),
    comparison: {
      ...planComparison,
      baseRunId: base.runId,
      baseParameterVersion: current.parameterVersion,
      whatIfParameterVersion: effective.parameterVersion,
      rows,
      differs: rows.length > 0,
      notes: WHAT_IF_NOTES,
    },
  };
}
