/**
 * 多路径合并的拆回 —— PRD 5.6.3 / 7.2（多路径合并算例）/ 10.2「展开可追溯」。
 *
 * **B-8 缺口**：`plan_source` 与 `explosion_path` 两张表都在，运算时把同一物料
 * 在多条路径下的贡献量**合并成一行**（7.2「同一物料在多条路径出现时按物料合并」），
 * 但合并之后**拆不回去**：界面上只能看到「毛需求 388,400」，
 * 看不到它由「大灯驱动板 252,000 + 尾灯控制板 136,400」两条路径组成，
 * 于是 10.2 的验收口径「抽查任一子件计划行 → 能查到父件计划、用量与贡献量，
 * **多路径合并可拆**」无法达成。
 *
 * 本模块把「拆回」做成纯函数：给定一条计划行 + 它的来源行 + 本运算的展开路径，
 * 还原出**逐路径的贡献清单**，并核对「各路径贡献量之和 == 合并后毛需求」
 * （7.2 算例二：252,000 + 136,400 = 388,400）。
 *
 * 口径说明（写死在代码里，避免误读）：
 *  - 来源行分两类（10.3 已登记的缺陷口径）：`independent-demand`（独立需求单据）
 *    与 `upstream-explosion`（上游展开单据），**两类不得混装**，故拆回结果按类型分列；
 *  - `plan_source` 与 `explosion_path` 之间**没有外键**（表结构如此，本轮不加列），
 *    故按「父计划行 + 用量 + 贡献量」做**多重集匹配**：同一组合出现多次时按出现顺序
 *    一一对应，配不上的展开路径进 `unmatchedPaths` 显式报出，不静默丢弃；
 *  - 上游展开行的数量沿用父件口径，可能大于本层数量（10.3 已登记），
 *    故 `contribution` 一律按**展开路径上的贡献量**给出，不用计划行的建议量反推。
 */
import { q4 } from '../../shared/decimal';

/** 拆回后的一条来源贡献 */
export interface ContributionSource {
  readonly sourceId: string;
  readonly sourceType: 'independent-demand' | 'upstream-explosion';
  readonly sourceDocNo: string | null;
  readonly parentPlanId: string | null;
  /** 父件物料标识（由父计划行推出；父计划行不在本次运算结果里时为 `null`） */
  readonly parentMaterialId: string | null;
  readonly parentMaterialCode: string | null;
  /** BOM 用量；独立需求行为 `null` */
  readonly usage: number | null;
  readonly scrapRate: number | null;
  readonly contribution: number;
  readonly bomVersionNo: string | null;
  readonly level: number | null;
  /** 对应的展开路径标识；独立需求行为 `null` */
  readonly pathId: string | null;
}

/** 一条计划行的拆回结果 */
export interface MergedContributionSplit {
  readonly planId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  /** 合并后毛需求（计划行上的值，PRD 5.6.3 表） */
  readonly mergedGrossRequirement: number;
  /** 独立需求合计（`independent-demand` 来源行） */
  readonly independentDemand: number;
  /** 上游展开贡献量合计（`upstream-explosion` 来源行） */
  readonly upstreamContribution: number;
  /** 两类来源合计 */
  readonly total: number;
  /** 逐路径贡献清单（独立需求行在前，上游展开行按层级与父件排序） */
  readonly sources: readonly ContributionSource[];
  /** 合计与合并后毛需求一致（容差 1e-6，与 5.7.4 的批次核对同口径） */
  readonly balanced: boolean;
  /** 差额 = 合并后毛需求 − 合计；`balanced` 为真时为 0 */
  readonly residual: number;
  /** 配不到来源行的展开路径（显式报出，不静默丢弃） */
  readonly unmatchedPaths: readonly UnmatchedPath[];
}

export interface UnmatchedPath {
  readonly pathId: string;
  readonly parentPlanId: string;
  readonly usage: number;
  readonly contribution: number;
}

/** 拆回所需的最小数据结构（与端口记录同形；领域层不反向依赖应用层端口） */
export interface SplitSourceRow {
  readonly sourceId: string;
  readonly planId: string;
  readonly sourceType: 'independent-demand' | 'upstream-explosion';
  readonly sourceDocNo: string | null;
  readonly parentPlanId: string | null;
  readonly usage: number | null;
  readonly contribution: number;
}

export interface SplitPathRow {
  readonly pathId: string;
  readonly runId: string;
  readonly parentPlanId: string;
  readonly childPlanId: string;
  readonly level: number;
  readonly usage: number;
  readonly scrapRate: number;
  readonly contribution: number;
  readonly bomVersionNo: string;
}

export interface SplitPlanRow {
  readonly planId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly grossRequirement: number;
}

export interface SplitInput {
  readonly plan: SplitPlanRow;
  readonly sources: readonly SplitSourceRow[];
  /** 本运算的**全部**展开路径（内部按 `childPlanId` 过滤） */
  readonly paths: readonly SplitPathRow[];
  /** 计划行 → 物料，用于把父计划行翻成父件物料（可只给本次运算涉及的行） */
  readonly planByPlanId?: ReadonlyMap<string, SplitPlanRow>;
}

const EPSILON = 1e-6;

/** 匹配键：父计划行 + 用量 + 贡献量（三者相同视为同一条贡献，按出现顺序一一对应） */
function matchKey(parentPlanId: string, usage: number, contribution: number): string {
  return `${parentPlanId}|${usage}|${contribution}`;
}

/**
 * 把一条计划行的合并毛需求拆回逐路径贡献（B-8 的核心能力）。
 *
 * 步骤：
 *  ① 取本计划行的来源行，独立需求行直接成条（无父件、无用量、无路径）；
 *  ② 上游展开行按「父计划行 + 用量 + 贡献量」去展开路径里配对，
 *     配上则带上 `bomVersionNo` / `scrapRate` / `level` / `pathId` 与父件物料；
 *  ③ 配不上的展开路径进 `unmatchedPaths`（数据不完整时**显式报出**）；
 *  ④ 核对合计与合并后毛需求，给出 `balanced` 与 `residual`。
 */
export function splitMergedContributions(input: SplitInput): MergedContributionSplit {
  const planSources = input.sources.filter((s) => s.planId === input.plan.planId);
  const childPaths = input.paths.filter((p) => p.childPlanId === input.plan.planId);

  /** 按匹配键分桶的待配路径队列（桶内按出现顺序消费，保证多重集一一对应） */
  const buckets = new Map<string, SplitPathRow[]>();
  for (const path of childPaths) {
    const key = matchKey(path.parentPlanId, path.usage, path.contribution);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(path);
    else buckets.set(key, [path]);
  }

  const sources: ContributionSource[] = [];
  const matchedPathIds = new Set<string>();

  for (const source of planSources) {
    if (source.sourceType === 'independent-demand') {
      sources.push({
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        sourceDocNo: source.sourceDocNo,
        parentPlanId: null,
        parentMaterialId: null,
        parentMaterialCode: null,
        usage: null,
        scrapRate: null,
        contribution: q4(source.contribution),
        bomVersionNo: null,
        level: null,
        pathId: null,
      });
      continue;
    }

    const parentPlanId = source.parentPlanId ?? '';
    const key = matchKey(parentPlanId, source.usage ?? 0, source.contribution);
    const bucket = buckets.get(key);
    const path = bucket?.shift();
    if (path !== undefined) matchedPathIds.add(path.pathId);

    const parentPlan = parentPlanId === '' ? undefined : input.planByPlanId?.get(parentPlanId);
    sources.push({
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceDocNo: source.sourceDocNo,
      parentPlanId: parentPlanId === '' ? null : parentPlanId,
      parentMaterialId: parentPlan?.materialId ?? null,
      parentMaterialCode: parentPlan?.materialCode ?? null,
      usage: source.usage === null ? null : q4(source.usage),
      scrapRate: path?.scrapRate ?? null,
      contribution: q4(source.contribution),
      bomVersionNo: path?.bomVersionNo ?? null,
      level: path?.level ?? null,
      pathId: path?.pathId ?? null,
    });
  }

  const unmatchedPaths: UnmatchedPath[] = childPaths
    .filter((path) => !matchedPathIds.has(path.pathId))
    .map((path) => ({
      pathId: path.pathId,
      parentPlanId: path.parentPlanId,
      usage: q4(path.usage),
      contribution: q4(path.contribution),
    }));

  // 排序：独立需求行在前，上游展开行按层级 → 父件 → 贡献量降序（稳定、可读）
  sources.sort((a, b) => {
    if (a.sourceType !== b.sourceType) return a.sourceType === 'independent-demand' ? -1 : 1;
    const byLevel = (a.level ?? 0) - (b.level ?? 0);
    if (byLevel !== 0) return byLevel;
    const byParent = (a.parentMaterialId ?? '').localeCompare(b.parentMaterialId ?? '');
    if (byParent !== 0) return byParent;
    return b.contribution - a.contribution;
  });

  const independentDemand = q4(
    sources.filter((s) => s.sourceType === 'independent-demand').reduce((sum, s) => sum + s.contribution, 0),
  );
  const upstreamContribution = q4(
    sources.filter((s) => s.sourceType === 'upstream-explosion').reduce((sum, s) => sum + s.contribution, 0),
  );
  const total = q4(independentDemand + upstreamContribution);
  const merged = q4(input.plan.grossRequirement);
  const residual = q4(merged - total);

  return {
    planId: input.plan.planId,
    runId: input.plan.runId,
    materialId: input.plan.materialId,
    materialCode: input.plan.materialCode,
    mergedGrossRequirement: merged,
    independentDemand,
    upstreamContribution,
    total,
    sources,
    balanced: Math.abs(residual) < EPSILON,
    residual,
    unmatchedPaths,
  };
}

/**
 * 整次运算的拆回结果（按物料标识排序，便于界面与导出稳定呈现）。
 * `unbalanced` 与 `withUnmatchedPaths` 单独列出，供接入层显式告警
 * （5.7.4 的口径：不得静默返回矛盾数据）。
 */
export function splitAllMergedContributions(input: {
  readonly plans: readonly SplitPlanRow[];
  readonly sources: readonly SplitSourceRow[];
  readonly paths: readonly SplitPathRow[];
}): {
  readonly splits: readonly MergedContributionSplit[];
  readonly unbalanced: readonly string[];
  readonly withUnmatchedPaths: readonly string[];
} {
  const planByPlanId = new Map(input.plans.map((plan) => [plan.planId, plan]));
  const splits = input.plans
    .map((plan) => splitMergedContributions({ plan, sources: input.sources, paths: input.paths, planByPlanId }))
    .sort((a, b) => a.materialId.localeCompare(b.materialId));

  return {
    splits,
    unbalanced: splits.filter((s) => !s.balanced).map((s) => s.materialId),
    withUnmatchedPaths: splits.filter((s) => s.unmatchedPaths.length > 0).map((s) => s.materialId),
  };
}