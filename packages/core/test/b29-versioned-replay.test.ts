/**
 * 批29 · 版本化重放（供应时点语义按原轮版本选择）。
 *
 * 团长裁决（批28 遗留 1+2+3 联合解）：算法语义升级必须同时保住两件事——
 *  - **历史忠实**：旧版本原轮按旧语义重放（不读供应）⇒ RM-IC 584；
 *  - **新语义生效**：新版本原轮（2026.12.3+）按原轮冻结的供应批次归期冲抵 ⇒ RM-IC 84。
 * 同一原轮快照、两种版本标记，分别重放出两个值——版本化语义由此钉死。
 * 另钉：未知版本（语义不可考证）仍拒绝重放（`replay.test` 的 `2020.01.1` 用例同一条闸）。
 */
import { describe, expect, it } from 'vitest';
import { runMrp, ALGORITHM_VERSION } from '../src/application/usecases/runMrp';
import { replayRun } from '../src/application/usecases/replayRun';
import { ORG, FIRST_SNAPSHOT_NO, createFixture } from './helpers/runFixture';

describe('批29 · 版本化重放（供应时点语义按原轮版本选择）', () => {
  it('同快照：旧版本重放 = 584（旧语义不读供应），新版本重放 = 84（新语义按冻结批次冲抵）', async () => {
    const { deps, planRepo } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    expect(original.snapshotNo).toBe(FIRST_SNAPSHOT_NO);

    // 新语义原轮：夹具冻结的 RM-IC 在途批次 500 @ 2026-03-10 早于需求日 2026-04-06 → 冲抵 ⇒ 建议 84
    const originalRm = (await planRepo.listOrders(original.runId)).find((o) => o.materialId === 'RM-IC')!;
    expect(originalRm.suggestedQty).toBe(84);

    // ① 旧版本重放：原轮版本标记回 2026.12.2 → 旧语义（不读供应）⇒ RM-IC 584（历史忠实）
    await deps.runRepo.update({ ...original, algorithmVersion: '2026.12.2' });
    const legacy = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId });
    expect(legacy.run.algorithmVersion).toBe(ALGORITHM_VERSION);
    const legacyRm = (await planRepo.listOrders(legacy.run.runId)).find((o) => o.materialId === 'RM-IC')!;
    expect(legacyRm.suggestedQty).toBe(584);

    // ② 新版本重放：原轮版本 2026.12.3 → 新语义（按原轮冻结的供应批次归期）⇒ RM-IC 84（与原轮逐值一致）
    await deps.runRepo.update({ ...original, algorithmVersion: ALGORITHM_VERSION });
    const modern = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId });
    const modernRm = (await planRepo.listOrders(modern.run.runId)).find((o) => o.materialId === 'RM-IC')!;
    expect(modernRm.suggestedQty).toBe(84);
    expect(modern.comparison.identical).toBe(true);
    expect(modern.comparison.faithful).toBe(true);
  });

  it('未知版本仍拒绝重放（语义不可考证 ⇒ 必失真；已知语义版本按其语义重放）', async () => {
    const { deps } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    await deps.runRepo.update({ ...original, algorithmVersion: '2026.11.9' });
    await expect(
      replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
