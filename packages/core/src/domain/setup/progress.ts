/**
 * 引导进度状态机 —— PRD 5.1.1 / R-08。
 *
 * 定位规则：第一个未完成且其前置步骤均已完成的步骤（**不记住上次停在哪一步**）。
 * 回退上游 → 下游降为「需复核」且保留已录入数据。
 * 阻断项未清零不允许进入下一步。
 * 引导版本不一致时提示「引导已更新」并按新定义重走未完成步。
 * 重开只重置步骤状态，不删除任何业务数据。
 */
import { DomainError } from '../errors/codes';
import { SETUP_VERSION, downstreamOf, findStep, stepsFor, type SetupPhase, type StepStatus } from './steps';
import type { ProductLine } from '../licensing/ports';

export interface StepState {
  readonly status: StepStatus;
  /** 完成判据摘要；已完成时必填 */
  readonly criteriaSummary: string | null;
}

export interface SetupProgressState {
  readonly orgId: string;
  readonly setupVersion: string;
  readonly phase: SetupPhase;
  readonly currentStep: string;
  readonly steps: ReadonlyMap<string, StepState>;
  readonly sampleDataLoaded: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly operator: string;
}

/** 定位规则：第一个未完成且其前置步骤均已完成的步骤 */
export function locateStep(
  line: ProductLine,
  steps: ReadonlyMap<string, StepState>,
): string | null {
  for (const definition of stepsFor(line)) {
    const state = steps.get(definition.stepId);
    const status = state?.status ?? 'not-started';
    if (status === 'completed') continue;
    const prerequisitesMet = definition.prerequisites.every(
      (id) => steps.get(id)?.status === 'completed',
    );
    if (prerequisitesMet) return definition.stepId;
  }
  return null;
}

export function phaseOf(line: ProductLine, steps: ReadonlyMap<string, StepState>): SetupPhase {
  const phase1Done = stepsFor(line)
    .filter((s) => s.phase === 'phase-1')
    .every((s) => steps.get(s.stepId)?.status === 'completed');
  if (!phase1Done) return 'phase-1';
  const allDone = stepsFor(line).every((s) => steps.get(s.stepId)?.status === 'completed');
  return allDone ? 'completed' : 'phase-2';
}

export function createProgress(orgId: string, line: ProductLine, now: string, operator: string): SetupProgressState {
  const steps = new Map<string, StepState>();
  for (const definition of stepsFor(line)) {
    steps.set(definition.stepId, { status: 'not-started', criteriaSummary: null });
  }
  const currentStep = locateStep(line, steps) ?? stepsFor(line)[0]!.stepId;
  return {
    orgId,
    setupVersion: SETUP_VERSION,
    phase: 'phase-1',
    currentStep,
    steps,
    sampleDataLoaded: false,
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    operator,
  };
}

/** 完成一步：阻断项未清零时拒绝 */
export function completeStep(
  progress: SetupProgressState,
  line: ProductLine,
  stepId: string,
  criteriaSummary: string,
  unresolvedBlockingItems: readonly string[],
  now: string,
  operator: string,
): SetupProgressState {
  const definition = findStep(line, stepId);
  if (!definition) throw new DomainError('NOT_FOUND', `未知引导步骤：${stepId}`);

  // 阻断项未清零不允许进入下一步
  if (unresolvedBlockingItems.length > 0) {
    throw new DomainError(
      'SETUP_BLOCKED',
      `步骤「${definition.title}」存在未清零的阻断项：${unresolvedBlockingItems.join('、')}`,
      { stepId, blockingItems: unresolvedBlockingItems },
    );
  }

  const prerequisitesMet = definition.prerequisites.every(
    (id) => progress.steps.get(id)?.status === 'completed',
  );
  if (!prerequisitesMet) {
    throw new DomainError('SETUP_BLOCKED', `步骤「${definition.title}」的前置步骤尚未完成。`, { stepId });
  }

  const steps = new Map(progress.steps);
  steps.set(stepId, { status: 'completed', criteriaSummary });
  const currentStep = locateStep(line, steps) ?? stepId;
  const phase = phaseOf(line, steps);

  return {
    ...progress,
    steps,
    phase,
    currentStep,
    updatedAt: now,
    completedAt: phase === 'completed' ? now : null,
    operator,
  };
}

/** 回退到上游步骤：下游降为「需复核」，**保留已录入数据**（不删任何业务数据） */
export function reopenStep(
  progress: SetupProgressState,
  line: ProductLine,
  stepId: string,
  now: string,
  operator: string,
): SetupProgressState {
  const definition = findStep(line, stepId);
  if (!definition) throw new DomainError('NOT_FOUND', `未知引导步骤：${stepId}`);

  const steps = new Map(progress.steps);
  steps.set(stepId, { status: 'in-progress', criteriaSummary: null });
  for (const downstream of downstreamOf(line, stepId)) {
    const current = steps.get(downstream);
    // 只降级状态，不动任何业务数据
    steps.set(downstream, {
      status: 'needs-review',
      criteriaSummary: current?.criteriaSummary ?? null,
    });
  }

  return {
    ...progress,
    steps,
    phase: phaseOf(line, steps),
    currentStep: locateStep(line, steps) ?? stepId,
    updatedAt: now,
    completedAt: null,
    operator,
  };
}

/** 引导版本升级：按新定义重走未完成步 */
export function upgradeVersion(
  progress: SetupProgressState,
  line: ProductLine,
  now: string,
  operator: string,
): { progress: SetupProgressState; updated: boolean } {
  if (progress.setupVersion === SETUP_VERSION) {
    return { progress, updated: false };
  }
  const steps = new Map<string, StepState>();
  for (const definition of stepsFor(line)) {
    const existing = progress.steps.get(definition.stepId);
    // 新定义里不存在的步骤自然丢弃；已完成的保留，未完成的重走
    steps.set(definition.stepId, {
      status: existing?.status === 'completed' ? 'completed' : 'not-started',
      criteriaSummary: existing?.status === 'completed' ? existing.criteriaSummary : null,
    });
  }
  return {
    updated: true,
    progress: {
      ...progress,
      setupVersion: SETUP_VERSION,
      steps,
      phase: phaseOf(line, steps),
      currentStep: locateStep(line, steps) ?? stepsFor(line)[0]!.stepId,
      updatedAt: now,
      operator,
    },
  };
}

export type ReopenScope = 'phase-2' | 'step' | 'all';

/** 重开：只重置步骤状态，不删除任何业务数据 */
export function reopenScope(
  progress: SetupProgressState,
  line: ProductLine,
  scope: ReopenScope,
  targetStepId: string | null,
  now: string,
  operator: string,
): { progress: SetupProgressState; resetCount: number } {
  const steps = new Map(progress.steps);
  let resetCount = 0;

  const reset = (stepId: string) => {
    steps.set(stepId, { status: 'not-started', criteriaSummary: null });
    resetCount += 1;
  };

  if (scope === 'all') {
    for (const definition of stepsFor(line)) reset(definition.stepId);
  } else if (scope === 'phase-2') {
    for (const definition of stepsFor(line).filter((s) => s.phase === 'phase-2')) reset(definition.stepId);
  } else {
    if (!targetStepId) throw new DomainError('VALIDATION_FAILED', '指定步骤重开必须提供目标步骤。');
    reset(targetStepId);
    for (const downstream of downstreamOf(line, targetStepId)) reset(downstream);
  }

  return {
    resetCount,
    progress: {
      ...progress,
      steps,
      phase: phaseOf(line, steps),
      currentStep: locateStep(line, steps) ?? stepsFor(line)[0]!.stepId,
      updatedAt: now,
      completedAt: null,
      operator,
    },
  };
}
