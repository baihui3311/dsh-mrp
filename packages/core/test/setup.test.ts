/**
 * PRD 5.1 / R-08 引导状态机单测。
 *
 * 验收：定位规则 / 回退降级 / 阻断项拦截 / 版本升级重走。
 * RS-03：步骤定义支持「产品线」维度。
 */
import { describe, expect, it } from 'vitest';
import { SETUP_VERSION, downstreamOf, stepsFor } from '../src/domain/setup/steps';
import {
  completeStep,
  createProgress,
  locateStep,
  phaseOf,
  reopenScope,
  reopenStep,
  upgradeVersion,
} from '../src/domain/setup/progress';

const NOW = '2026-12-08T00:00:00.000Z';

describe('R-08 引导步骤定义（RS-03 产品线维度）', () => {
  it('阶段一 7 步两条线共用', () => {
    for (const line of ['mrp', 'rolling'] as const) {
      const phase1 = stepsFor(line).filter((s) => s.phase === 'phase-1');
      expect(phase1.length).toBe(7);
      expect(phase1.every((s) => s.productLine === 'both')).toBe(true);
    }
  });

  it('阶段二按产品线分叉：MRP 2 步 / 滚动 3 步', () => {
    expect(stepsFor('mrp').filter((s) => s.phase === 'phase-2').length).toBe(2);
    expect(stepsFor('rolling').filter((s) => s.phase === 'phase-2').length).toBe(3);
  });

  it('MRP 线共 9 步', () => {
    expect(stepsFor('mrp').length).toBe(9);
  });

  it('下游推导正确', () => {
    const down = downstreamOf('mrp', 'org-init');
    expect(down).toContain('masterdata-source');
    expect(down).toContain('phase1-review');
    expect(down).toContain('first-run');
    expect(down).toContain('result-tour');
    expect(down).not.toContain('setup-progress');
  });
});

describe('R-08 定位规则', () => {
  it('首次定位到第一步', () => {
    const progress = createProgress('ORG', 'mrp', NOW, 'admin');
    expect(progress.currentStep).toBe('setup-progress');
    expect(progress.phase).toBe('phase-1');
  });

  it('定位到「第一个未完成且前置已完成」的步骤，而不是记住上次停在哪一步', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    progress = completeStep(progress, 'mrp', 'setup-progress', 'ok', [], NOW, 'admin');
    expect(progress.currentStep).toBe('org-init');

    // 完成 org-init 后跳到 masterdata-source
    progress = completeStep(progress, 'mrp', 'org-init', 'ok', [], NOW, 'admin');
    expect(progress.currentStep).toBe('masterdata-source');

    // 回退 org-init：下游降为需复核，定位规则仍指向第一个未完成且前置已完成的步骤
    progress = reopenStep(progress, 'mrp', 'org-init', NOW, 'admin');
    expect(progress.currentStep).toBe('org-init');
    expect(progress.steps.get('masterdata-source')!.status).toBe('needs-review');
  });

  it('前置未完成时不会跳到后续步骤', () => {
    const progress = createProgress('ORG', 'mrp', NOW, 'admin');
    // 直接尝试完成 masterdata-source（前置 org-init 未完成）
    expect(() =>
      completeStep(progress, 'mrp', 'masterdata-source', 'ok', [], NOW, 'admin'),
    ).toThrow(/前置步骤尚未完成/);
  });

  it('全部完成后阶段为 completed', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    for (const step of stepsFor('mrp')) {
      progress = completeStep(progress, 'mrp', step.stepId, 'ok', [], NOW, 'admin');
    }
    expect(progress.phase).toBe('completed');
    expect(progress.completedAt).toBe(NOW);
  });

  it('阶段一完成后进入阶段二', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    for (const step of stepsFor('mrp').filter((s) => s.phase === 'phase-1')) {
      progress = completeStep(progress, 'mrp', step.stepId, 'ok', [], NOW, 'admin');
    }
    expect(phaseOf('mrp', progress.steps)).toBe('phase-2');
    expect(progress.currentStep).toBe('first-run');
  });
});

describe('R-08 阻断项拦截', () => {
  it('阻断项未清零不允许完成该步骤', () => {
    const progress = createProgress('ORG', 'mrp', NOW, 'admin');
    const done = completeStep(progress, 'mrp', 'setup-progress', 'ok', [], NOW, 'admin');
    expect(() =>
      completeStep(done, 'mrp', 'org-init', 'ok', ['组织编码唯一'], NOW, 'admin'),
    ).toThrow(/阻断项/);
  });

  it('阻断项清零后可以完成', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    progress = completeStep(progress, 'mrp', 'setup-progress', 'ok', [], NOW, 'admin');
    progress = completeStep(progress, 'mrp', 'org-init', 'ok', [], NOW, 'admin');
    expect(progress.steps.get('org-init')!.status).toBe('completed');
  });
});

describe('R-08 回退降级', () => {
  it('回退上游 → 下游降为「需复核」，且保留判据摘要（不删数据）', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    for (const step of stepsFor('mrp').filter((s) => s.phase === 'phase-1')) {
      progress = completeStep(progress, 'mrp', step.stepId, `${step.stepId}-判据`, [], NOW, 'admin');
    }
    progress = reopenStep(progress, 'mrp', 'masterdata-source', NOW, 'admin');

    expect(progress.steps.get('masterdata-source')!.status).toBe('in-progress');
    expect(progress.steps.get('sample-data-load')!.status).toBe('needs-review');
    expect(progress.steps.get('phase1-review')!.status).toBe('needs-review');
    // 上游不受影响
    expect(progress.steps.get('org-init')!.status).toBe('completed');
    // 判据摘要保留（数据不删）
    expect(progress.steps.get('sample-data-load')!.criteriaSummary).toBe('sample-data-load-判据');
    expect(progress.completedAt).toBeNull();
  });
});

describe('R-08 版本升级重走', () => {
  it('版本一致时不重走', () => {
    const progress = createProgress('ORG', 'mrp', NOW, 'admin');
    const result = upgradeVersion(progress, 'mrp', NOW, 'admin');
    expect(result.updated).toBe(false);
    expect(result.progress).toBe(progress);
  });

  it('版本不一致时按新定义重走未完成步，已完成的保留', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    progress = completeStep(progress, 'mrp', 'setup-progress', 'ok', [], NOW, 'admin');
    const stale = { ...progress, setupVersion: '2025.01.1' };

    const result = upgradeVersion(stale, 'mrp', NOW, 'admin');
    expect(result.updated).toBe(true);
    expect(result.progress.setupVersion).toBe(SETUP_VERSION);
    expect(result.progress.steps.get('setup-progress')!.status).toBe('completed');
    expect(result.progress.steps.get('org-init')!.status).toBe('not-started');
    expect(result.progress.currentStep).toBe('org-init');
  });
});

describe('R-08 重开（只重置状态，不删业务数据）', () => {
  it('重开阶段二', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    for (const step of stepsFor('mrp')) {
      progress = completeStep(progress, 'mrp', step.stepId, 'ok', [], NOW, 'admin');
    }
    const result = reopenScope(progress, 'mrp', 'phase-2', null, NOW, 'admin');
    expect(result.resetCount).toBe(2);
    expect(result.progress.steps.get('first-run')!.status).toBe('not-started');
    expect(result.progress.steps.get('phase1-review')!.status).toBe('completed');
    expect(result.progress.phase).toBe('phase-2');
  });

  it('全部重开', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    for (const step of stepsFor('mrp')) {
      progress = completeStep(progress, 'mrp', step.stepId, 'ok', [], NOW, 'admin');
    }
    const result = reopenScope(progress, 'mrp', 'all', null, NOW, 'admin');
    expect(result.resetCount).toBe(9);
    expect(result.progress.phase).toBe('phase-1');
    expect(result.progress.currentStep).toBe('setup-progress');
  });

  it('指定步骤重开连带下游', () => {
    let progress = createProgress('ORG', 'mrp', NOW, 'admin');
    for (const step of stepsFor('mrp')) {
      progress = completeStep(progress, 'mrp', step.stepId, 'ok', [], NOW, 'admin');
    }
    const result = reopenScope(progress, 'mrp', 'step', 'masterdata-source', NOW, 'admin');
    expect(result.progress.steps.get('masterdata-source')!.status).toBe('not-started');
    expect(result.progress.steps.get('result-tour')!.status).toBe('not-started');
    expect(result.progress.steps.get('org-init')!.status).toBe('completed');
  });

  it('指定步骤重开必须提供目标步骤', () => {
    const progress = createProgress('ORG', 'mrp', NOW, 'admin');
    expect(() => reopenScope(progress, 'mrp', 'step', null, NOW, 'admin')).toThrow(/目标步骤/);
  });
});

describe('R-08 定位规则纯函数', () => {
  it('无任何进度时定位到第一步', () => {
    expect(locateStep('mrp', new Map())).toBe('setup-progress');
  });
});
