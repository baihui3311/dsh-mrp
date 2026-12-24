/**
 * BOM 行级偏置期（offset days）参与需求日推算 —— PRD 5.3.2 / 7.6（doc 33 · A-1，2026-12-20 用户圈选 P0）。
 *
 * ## 唯一一份实现
 *
 * `application/usecases/runMrp.ts` 与 `application/usecases/replayRun.ts` 的阶段四**必须同口径**
 * （重放要能逐值复现原运算），所以「父件开工日 + 偏置期」的推算写在这里，两个用例各自调用，
 * 不抄第二份。
 *
 * ## 口径（与 PRD 7.6 同步）
 *
 * - **父件开工日 = 父件最晚下单日**（`backwardSchedule(父件需求日, 父件提前期)`）；
 * - **子件需求日 = 父件开工日 + 偏置期（日历天）**，正值表示子件晚点要、负值表示提前要；
 *   子件自己的最晚下单日再按子件提前期与工作日历倒排（提前期不动、只动需求日）。
 * - 单位用**日历天**而不是工作日：偏置表达的是工艺/供货习惯上的「晚几天」，
 *   假期跳过已由倒排统一承担，这里再按工作日计会出现两次跳假期、算例无法人工核对。
 * - 子件同时有独立需求时取**更早者**（MRP 常规：最早需求驱动），并把来源写进 `basis` 便于核对。
 *
 * ## 默认 0 = 逐值等值（本批硬要求，不是兜底防御）
 *
 * `offsetDays === 0` 的行**完全不参与**日期推算，子件需求日仍是改造前那句
 * 「自身独立需求的最早交付日 / 预测周桶，都没有时取快照日」。
 * 因此只要 BOM 行偏置全为 0（示例库、历史库回填值都是 0），整轮运算输出与改造前逐值相同 ——
 * 由 `packages/core/test/bomOffset.test.ts` 用「同一输入跑两遍、只改偏置」的逐值对比钉住。
 * 为什么不写成「0 也算一次父件开工日」：那会给所有子件凭空加一条候选需求日，
 * 把「无独立需求的子件需求日 = 快照日」这条既有口径悄悄改掉，属于行为变更而不是加功能。
 */
import { addDays, type BusinessDate } from '../../shared/date';
import { backwardSchedule, type WorkingCalendar } from './backwardSchedule';

/** 展开贡献里与本模块有关的最小字段（`explode.ts` 的 `ExplosionContribution` 结构超集） */
export interface OffsetEdgeSource {
  readonly parentMaterialId: string;
  readonly childMaterialId: string;
  /** BOM 行偏置期（天）；0 = 不启用 */
  readonly offsetDays: number;
}

/** 展开结果里与本模块有关的最小字段（`ExplodedMaterial` 结构超集） */
export interface OffsetNodeSource {
  readonly materialId: string;
  readonly level: number;
  readonly contributions: readonly OffsetEdgeSource[];
}

export interface ApplyBomOffsetsInput {
  /** 展开结果（按层级升序处理；乱序也能工作，本函数自己排序） */
  readonly materials: readonly OffsetNodeSource[];
  /** 改造前口径的需求日（自身独立需求最早交付日 / 预测周桶）；缺省表示该物料没有独立需求 */
  readonly baseDemandDate: ReadonlyMap<string, string>;
  /** 既无独立需求、又无偏置上游时的兜底日（= 运算快照日，沿用改造前口径） */
  readonly fallbackDate: BusinessDate;
  /** 物料提前期（工作日），与调用方阶段四取法完全一致 */
  readonly leadTimeDaysOf: (materialId: string) => number;
  readonly calendar: WorkingCalendar;
}

export interface ApplyBomOffsetsResult {
  /** 每个展开物料的需求日（含未受影响者，值等于改造前口径） */
  readonly demandDateByMaterial: ReadonlyMap<string, BusinessDate>;
  /**
   * 被偏置改过需求日的物料 → 依据说明（PRD 5.7.1「本行提前期依据 = 固定 X + 偏置 Y」的取数处）。
   * 未改动的物料不出现在这里，界面据此区分「本行带偏置」与「本行按自身需求」。
   */
  readonly basis: ReadonlyMap<string, string>;
  /** 生效的偏置边数量（0 表示本轮没有偏置参与，供问题诊断与验收断言用） */
  readonly appliedEdges: number;
}

export function applyBomOffsets(input: ApplyBomOffsetsInput): ApplyBomOffsetsResult {
  const demandDateByMaterial = new Map<string, BusinessDate>();
  const basis = new Map<string, string>();
  const startOf = new Map<string, BusinessDate>();
  let appliedEdges = 0;

  // 逐层向下：父件需求日先定，子件才谈得上「父件开工日 + 偏置」
  const ordered = [...input.materials].sort((a, b) => a.level - b.level || a.materialId.localeCompare(b.materialId));

  /** 该边集合里对某子件生效的偏置候选（0 偏置被排除，等值要求的落点） */
  const offsetCandidates = (node: OffsetNodeSource): { parent: string; date: BusinessDate; offsetDays: number }[] => {
    const out: { parent: string; date: BusinessDate; offsetDays: number }[] = [];
    for (const edge of node.contributions) {
      if (edge.offsetDays === 0) continue;
      const parentStart = startOf.get(edge.parentMaterialId);
      if (parentStart === undefined) continue;
      out.push({ parent: edge.parentMaterialId, date: addDays(parentStart, edge.offsetDays), offsetDays: edge.offsetDays });
    }
    return out;
  };

  for (const node of ordered) {
    const base = input.baseDemandDate.get(node.materialId);
    const candidates = offsetCandidates(node);
    appliedEdges += candidates.length;

    let chosen = base ?? null;
    let chosenBasis: string | null = null;
    for (const candidate of candidates) {
      if (chosen === null || candidate.date < chosen) {
        chosen = candidate.date;
        chosenBasis =
          `父件 ${candidate.parent} 开工日后偏置 ${candidate.offsetDays > 0 ? `+${String(candidate.offsetDays)}` : String(candidate.offsetDays)} 天` +
          ` → 需求日 ${candidate.date}`;
      }
    }
    if (chosen === null) chosen = input.fallbackDate;
    if (chosenBasis !== null) basis.set(node.materialId, chosenBasis);

    demandDateByMaterial.set(node.materialId, chosen);
    startOf.set(
      node.materialId,
      backwardSchedule({ demandDate: chosen, leadTimeDays: input.leadTimeDaysOf(node.materialId), calendar: input.calendar }),
    );
  }

  // 未进入展开结果（无建议量）但确实有独立需求的物料，保持调用方原有的需求日可得性
  for (const [materialId, date] of input.baseDemandDate) {
    if (!demandDateByMaterial.has(materialId)) demandDateByMaterial.set(materialId, date);
  }

  return { demandDateByMaterial, basis, appliedEdges };
}
