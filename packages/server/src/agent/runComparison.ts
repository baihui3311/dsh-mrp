/**
 * 重新运算后的变化摘要 —— 对比当前已完成运算与上一版已完成运算的真实计划结果（不编造差异）。
 *
 * 口径：
 *  - 对比对象：两版运算的当前版计划行（排除 voided 与已被取代的旧版），按「物料 + 计划类型」配对；
 *  - 差异类型：新增（当前有、基线无）/ 消失（基线有、当前无）/ 变化（数量、日期、风险、状态等字段变化）/
 *    未变化；全部字段值逐项来自 `planRepo.listOrders`；
 *  - 无上一版（首次运算 / 没有可比的已完成运算）：`hasBaseline=false`，文本诚实说明「首次或暂无可比基线」，
 *    不编造增减；
 *  - 文本摘要供会话消息与审批结果展示，最多列前 20 条变化（其余计入数量并在文本中注明）。
 */
import { q4, type PlanOrderRecord, type PlanRepo, type RunTaskRecord } from '@mrp/core';

export interface RunComparisonFieldChange {
  readonly field: string;
  readonly label: string;
  readonly before: string | number | null;
  readonly after: string | number | null;
}

export interface RunComparisonChange {
  readonly key: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly changeType: 'added' | 'removed' | 'changed';
  readonly planIdBefore: string | null;
  readonly planIdAfter: string | null;
  readonly fields: readonly RunComparisonFieldChange[];
  readonly summary: string;
}

export interface RunComparisonSummary {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly baselinePlanCount: number;
  readonly currentPlanCount: number;
}

export interface RunComparisonResult {
  readonly hasBaseline: boolean;
  readonly baselineRunId: string | null;
  readonly baselineSnapshotDate: string | null;
  readonly currentRunId: string;
  readonly currentSnapshotDate: string;
  readonly summary: RunComparisonSummary;
  readonly changes: readonly RunComparisonChange[];
  readonly truncated: boolean;
  readonly text: string;
}

interface CompareField {
  readonly field: keyof PlanOrderRecord;
  readonly label: string;
  readonly numeric: boolean;
}

const COMPARE_FIELDS: readonly CompareField[] = [
  { field: 'suggestedQty', label: '建议量', numeric: true },
  { field: 'latestOrderDate', label: '建议下单日', numeric: false },
  { field: 'demandDate', label: '需求日', numeric: false },
  { field: 'grossRequirement', label: '毛需求', numeric: true },
  { field: 'netRequirement', label: '净需求', numeric: true },
  { field: 'onHand', label: '即时库存', numeric: true },
  { field: 'inTransit', label: '预计入库', numeric: true },
  { field: 'safetyStock', label: '安全库存', numeric: true },
  { field: 'riskCode', label: '风险标记', numeric: false },
  { field: 'status', label: '状态', numeric: false },
  { field: 'planType', label: '计划类型', numeric: false },
];

const MAX_REPORTED_CHANGES = 200;
const MAX_TEXT_LINES = 20;

function currentPlans(plans: readonly PlanOrderRecord[]): PlanOrderRecord[] {
  return plans.filter((plan) => plan.voided !== true && (plan.supersededBy === null || plan.supersededBy === undefined));
}

function keyOf(plan: PlanOrderRecord): string {
  return `${plan.materialId}::${plan.planType}`;
}

function displayValue(value: unknown, numeric: boolean): string | number | null {
  if (value === null || value === undefined) return null;
  if (numeric) return typeof value === 'number' ? q4(value) : Number(value);
  return String(value);
}

function sameValue(before: unknown, after: unknown, numeric: boolean): boolean {
  if (before === null || before === undefined || after === null || after === undefined) {
    return (before ?? null) === (after ?? null);
  }
  if (numeric) return q4(Number(before)) === q4(Number(after));
  return String(before) === String(after);
}

function fmt(value: string | number | null): string {
  return value === null ? '—' : String(value);
}

export async function compareCompletedRuns(input: {
  readonly planRepo: PlanRepo;
  readonly orgId: string;
  readonly currentRun: RunTaskRecord;
  readonly baselineRun: RunTaskRecord | null;
}): Promise<RunComparisonResult> {
  const { planRepo, orgId, currentRun, baselineRun } = input;
  if (baselineRun === null || baselineRun.orgId !== orgId || baselineRun.runId === currentRun.runId) {
    const plans = currentPlans(await planRepo.listOrders(currentRun.runId));
    const summary: RunComparisonSummary = {
      added: 0,
      removed: 0,
      changed: 0,
      unchanged: 0,
      baselinePlanCount: 0,
      currentPlanCount: plans.length,
    };
    return {
      hasBaseline: false,
      baselineRunId: null,
      baselineSnapshotDate: null,
      currentRunId: currentRun.runId,
      currentSnapshotDate: currentRun.snapshotDate,
      summary,
      changes: [],
      truncated: false,
      text: `本次为首次运算或不存在上一版已完成运算，暂无可比基线；本次共生成 ${String(plans.length)} 条计划行（快照日 ${currentRun.snapshotDate}）。`,
    };
  }

  const [currentRaw, baselineRaw] = await Promise.all([
    planRepo.listOrders(currentRun.runId),
    planRepo.listOrders(baselineRun.runId),
  ]);
  const current = currentPlans(currentRaw);
  const baseline = currentPlans(baselineRaw);
  const currentMap = new Map(current.map((plan) => [keyOf(plan), plan] as const));
  const baselineMap = new Map(baseline.map((plan) => [keyOf(plan), plan] as const));
  const keys = [...new Set([...baselineMap.keys(), ...currentMap.keys()])].sort();

  let added = 0;
  let removed = 0;
  let changed = 0;
  let unchanged = 0;
  const allChanges: RunComparisonChange[] = [];
  for (const key of keys) {
    const before = baselineMap.get(key) ?? null;
    const after = currentMap.get(key) ?? null;
    if (before === null && after !== null) {
      added += 1;
      allChanges.push({
        key,
        materialId: after.materialId,
        materialCode: after.materialCode,
        materialName: after.materialName,
        changeType: 'added',
        planIdBefore: null,
        planIdAfter: after.planId,
        fields: [],
        summary: `新增计划行 ${after.planId}（${after.materialCode} ${after.materialName}）：建议量 ${fmt(displayValue(after.suggestedQty, true))}，需求日 ${after.demandDate}，建议下单日 ${after.latestOrderDate}`,
      });
      continue;
    }
    if (before !== null && after === null) {
      removed += 1;
      allChanges.push({
        key,
        materialId: before.materialId,
        materialCode: before.materialCode,
        materialName: before.materialName,
        changeType: 'removed',
        planIdBefore: before.planId,
        planIdAfter: null,
        fields: [],
        summary: `计划行消失 ${before.planId}（${before.materialCode} ${before.materialName}）：原建议量 ${fmt(displayValue(before.suggestedQty, true))}，原需求日 ${before.demandDate}`,
      });
      continue;
    }
    if (before === null || after === null) continue;
    const fields: RunComparisonFieldChange[] = [];
    for (const spec of COMPARE_FIELDS) {
      const beforeValue = before[spec.field];
      const afterValue = after[spec.field];
      if (sameValue(beforeValue, afterValue, spec.numeric)) continue;
      fields.push({
        field: spec.field,
        label: spec.label,
        before: displayValue(beforeValue, spec.numeric),
        after: displayValue(afterValue, spec.numeric),
      });
    }
    if (fields.length === 0) {
      unchanged += 1;
      continue;
    }
    changed += 1;
    allChanges.push({
      key,
      materialId: after.materialId,
      materialCode: after.materialCode,
      materialName: after.materialName,
      changeType: 'changed',
      planIdBefore: before.planId,
      planIdAfter: after.planId,
      fields,
      summary: `${after.materialCode} ${after.materialName}：${fields
        .map((field) => `${field.label} ${fmt(field.before)} → ${fmt(field.after)}`)
        .join('；')}`,
    });
  }

  const truncated = allChanges.length > MAX_REPORTED_CHANGES;
  const changes = allChanges.slice(0, MAX_REPORTED_CHANGES);
  const summary: RunComparisonSummary = {
    added,
    removed,
    changed,
    unchanged,
    baselinePlanCount: baseline.length,
    currentPlanCount: current.length,
  };
  const lines: string[] = [
    `与上一版已完成运算（${baselineRun.runId}，快照日 ${baselineRun.snapshotDate}）相比：当前运算 ${currentRun.runId}（快照日 ${currentRun.snapshotDate}）新增 ${String(added)} 条计划行、消失 ${String(removed)} 条、发生变化 ${String(changed)} 条，未变化 ${String(unchanged)} 条。`,
  ];
  if (allChanges.length === 0) {
    lines.push('两版计划结果一致，未发现数量或日期变化。');
  } else {
    lines.push('主要变化：');
    for (const change of allChanges.slice(0, MAX_TEXT_LINES)) {
      lines.push(`- [${change.changeType === 'added' ? '新增' : change.changeType === 'removed' ? '消失' : '变化'}] ${change.summary}`);
    }
    if (allChanges.length > MAX_TEXT_LINES) {
      lines.push(`- 其余 ${String(allChanges.length - MAX_TEXT_LINES)} 条变化见审批结果 changes 明细。`);
    }
  }
  return {
    hasBaseline: true,
    baselineRunId: baselineRun.runId,
    baselineSnapshotDate: baselineRun.snapshotDate,
    currentRunId: currentRun.runId,
    currentSnapshotDate: currentRun.snapshotDate,
    summary,
    changes,
    truncated,
    text: lines.join('\n'),
  };
}
