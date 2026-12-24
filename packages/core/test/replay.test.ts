/**
 * R-14 重放验收单测。
 *
 * 「同一运算编号按原输入重放，计划行数、建议量、需求日完全一致」。
 *
 * 全部使用内存假仓储（实现应用层端口接口），不触碰 SQLite 数据层。
 * doc 48 · P1-1：夹具本体抽到 `helpers/runFixture.ts`，与试算用例共用同一份（内容一字未改）。
 */
import { describe, expect, it } from 'vitest';
import { ALGORITHM_VERSION, runMrp } from '../src/application/usecases/runMrp';
import { comparePlanOrders, compareRuns, replayRun } from '../src/application/usecases/replayRun';
import { DomainError } from '../src/domain/errors/codes';
import type { PlanOrderRecord } from '../src/application/ports/repositories';
import { FIRST_SNAPSHOT_NO, ORG, createFixture } from './helpers/runFixture';

/* ───────────── 用例 ───────────── */

describe('M3 · 快照日按组织时区解释（PRD 7.7）', () => {
  it('同一 UTC 时刻：Asia/Shanghai 与 America/New_York 的快照日不同（runMrp 走 resolver 的 orgId）', async () => {
    const seen: string[] = [];
    const sh = createFixture();
    (sh.deps as unknown as { orgTimeZone: unknown }).orgTimeZone = 'Asia/Shanghai';
    const runSh = await runMrp(sh.deps, { orgId: ORG, operator: 'tester' });
    expect(runSh.snapshotDate).toBe('2026-03-02');

    const ny = createFixture();
    (ny.deps as unknown as { orgTimeZone: unknown }).orgTimeZone = (orgId: string) => {
      seen.push(orgId);
      return 'America/New_York';
    };
    const runNy = await runMrp(ny.deps, { orgId: ORG, operator: 'tester' });
    // FIXED_NOW = 2026-03-02T00:00:00Z → 纽约当地仍是 2026-03-01
    expect(runNy.snapshotDate).toBe('2026-03-01');
    expect(seen).toEqual([ORG]);
  });
});

describe('R-14 重放', () => {
  it('输入未变时重放：计划行数、建议量、需求日完全一致', async () => {
    const { deps, planRepo, audits } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    expect(original.stage).toBe('completed');
    expect(original.snapshotNo).toBe(FIRST_SNAPSHOT_NO);

    const originalOrders = await planRepo.listOrders(original.runId);
    expect(originalOrders.length).toBe(3);

    const { run, comparison } = await replayRun(deps, {
      orgId: ORG,
      operator: 'tester',
      originalRunId: original.runId,
    });

    // 新运算、新快照号；原运算与其快照保持不动
    expect(run.runId).not.toBe(original.runId);
    expect(run.snapshotNo).not.toBe(original.snapshotNo);
    expect(run.stage).toBe('completed');
    expect(run.algorithmVersion).toBe(ALGORITHM_VERSION);

    expect(comparison.planRowCount).toEqual({ original: 3, replay: 3 });
    expect(comparison.suggestedQtyEqual).toBe(true);
    expect(comparison.demandDateEqual).toBe(true);
    expect(comparison.suggestedQtyDiffs).toEqual({});
    expect(comparison.demandDateDiffs).toEqual({});
    expect(comparison.identical).toBe(true);
    expect(comparison.inputHashDrifted).toBe(false);
    expect(comparison.faithful).toBe(true);
    expect(comparison.warnings).toEqual([]);

    // 逐物料核对建议量与需求日
    const replayOrders = await planRepo.listOrders(run.runId);
    const byId = new Map(replayOrders.map((o) => [o.materialId, o]));
    expect(byId.get('FG-LAMP')!.suggestedQty).toBe(130);
    expect(byId.get('SA-DRV')!.suggestedQty).toBe(240);
    expect(byId.get('RM-IC')!.suggestedQty).toBe(584);
    expect(byId.get('FG-LAMP')!.demandDate).toBe('2026-03-16');
    expect(byId.get('SA-DRV')!.demandDate).toBe('2026-03-30');
    expect(byId.get('RM-IC')!.demandDate).toBe('2026-04-06');

    // 审计记录标出与原运算的关系
    const audit = audits.find((a) => a.objectId === run.runId);
    expect(audit?.beforeValue).toBe(original.runId);

    // 按需对比接口与重放返回值同构
    const onDemand = await compareRuns(deps, {
      orgId: ORG,
      originalRunId: original.runId,
      replayRunId: run.runId,
    });
    expect(onDemand.identical).toBe(true);
    expect(onDemand.inputHashDrifted).toBe(false);
  });

  it('原运算的计划行不被重放改动', async () => {
    const { deps, planRepo, snapshots } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const before = await planRepo.listOrders(original.runId);
    const originalTaskBefore = await deps.runRepo.findById(original.runId);

    await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId });

    const after = await planRepo.listOrders(original.runId);
    expect(after).toEqual(before);
    expect(await deps.runRepo.findById(original.runId)).toEqual(originalTaskBefore);
    // 快照只追加：原快照头仍在，新增一条
    expect(snapshots.map((s) => s.snapshotNo)).toEqual([FIRST_SNAPSHOT_NO, 'SNAP-2']);
  });

  it('输入漂移（改安全库存）时：显式报告漂移，不冒充忠实重放', async () => {
    const { deps, materialRepo } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });

    // 漂移：把驱动板安全库存从 100 改为 150
    const sa = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...sa, safetyStock: 150 });

    const { comparison } = await replayRun(deps, {
      orgId: ORG,
      operator: 'tester',
      originalRunId: original.runId,
    });

    expect(comparison.inputHashDrifted).toBe(true);
    expect(comparison.faithful).toBe(false);
    expect(comparison.identical).toBe(false);
    expect(comparison.warnings.length).toBeGreaterThan(0);
    expect(comparison.warnings.join('')).toContain('输入哈希不一致');

    expect(comparison.planRowCount).toEqual({ original: 3, replay: 3 });
    expect(comparison.suggestedQtyEqual).toBe(false);
    expect(comparison.suggestedQtyDiffs).toEqual({
      'SA-DRV': { original: 240, replay: 290 },
      'RM-IC': { original: 584, replay: 689 },
    });
    // 需求日未受安全库存影响
    expect(comparison.demandDateEqual).toBe(true);
    expect(comparison.demandDateDiffs).toEqual({});
  });

  it('输入漂移（改预测数量）时同样报告漂移', async () => {
    const { deps } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });

    // 直接改动内存中的预测行数量（模拟业务侧改数）
    const forecast = (await deps.demandRepo.listForecasts(ORG)).find((f) => f.lineId === 'FC-1')!;
    await deps.demandRepo.saveOffsetResult([], [{ ...forecast, qty: 90, remainingQty: 90 }]);

    const { comparison } = await replayRun(deps, {
      orgId: ORG,
      operator: 'tester',
      originalRunId: original.runId,
    });

    expect(comparison.inputHashDrifted).toBe(true);
    expect(comparison.faithful).toBe(false);
    expect(comparison.identical).toBe(false);
    expect(comparison.suggestedQtyDiffs['FG-LAMP']).toEqual({ original: 130, replay: 170 });
  });

  it('算法版本不一致：拒绝重放', async () => {
    const { deps } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    await deps.runRepo.update({ ...original, algorithmVersion: '2020.01.1' });

    await expect(
      replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId }),
    ).rejects.toMatchObject({
      name: 'DomainError',
      code: 'CONFLICT',
    });
    await expect(
      replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId }),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it('原运算不存在：拒绝重放', async () => {
    const { deps } = createFixture();
    await expect(
      replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: 'RUN-NOPE' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('comparePlanOrders：缺行按 null 计入差异', () => {
    const row = (materialId: string, suggestedQty: number, demandDate: string): PlanOrderRecord => ({
      planId: `PL-${materialId}`,
      runId: 'RUN-A',
      orgId: ORG,
      materialId,
      materialCode: materialId,
      materialName: materialId,
      planType: 'mps',
      planLevel: 0,
      grossRequirement: suggestedQty,
      onHand: 0,
      inTransit: 0,
      allocated: 0,
      netRequirement: suggestedQty,
      safetyStock: 0,
      suggestedQty,
      roundingBasis: '按需',
      demandDate,
      latestOrderDate: demandDate,
      suggestedSupplierId: null,
      riskCode: null,
      status: 'suggested',
      version: 1,
    });

    const result = comparePlanOrders(
      [row('A', 10, '2026-03-16'), row('B', 20, '2026-03-17')],
      [row('A', 10, '2026-03-16')],
    );
    expect(result.planRowCount).toEqual({ original: 2, replay: 1 });
    expect(result.suggestedQtyEqual).toBe(false);
    expect(result.suggestedQtyDiffs).toEqual({ B: { original: 20, replay: null } });
    expect(result.demandDateDiffs).toEqual({ B: { original: '2026-03-17', replay: null } });
    expect(result.identical).toBe(false);
  });
});


/* ───────────── doc 41 · A-5：建议锁定不被重算覆盖（含重放同口径） ───────────── */

/**
 * 这里用 `replayRun` 而不是再跑一次 `runMrp` 当「重算」，原因是本假件的库存按**快照号**冻结：
 * 新运算取新快照号 → 可用供应变 0 → 数值差异里混进「快照换代」这一层，测不出锁定本身。
 * `replayRun` 复用原运算的快照号，因此「锁定值 vs 本轮算得值」是纯净对照组
 * （两条用例只差「有没有锁定」这一个变量）。
 * 而「重放」正是锁定最需要成立的场合：计划员锁过的行，重放也必须锁得住同样的值。
 */
describe('A-5 · 建议锁定不被重算覆盖', () => {
  it('锁定后需求变化：锁定行保留量与日期、产 EX-09，子件随锁定量传导（不是两套数）', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(sa.suggestedQty).toBe(240);
    expect(sa.locked).toBeUndefined();

    await planRepo.setLock(sa.planId, ORG, true);
    // 需求侧变化：安全库存 100 → 150，本轮会算出 290
    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });

    const { run, comparison } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: first.runId });
    const rows = await planRepo.listOrders(run.runId);
    const byId = new Map(rows.map((o) => [o.materialId, o]));

    // ① 锁定行不被覆盖，且锁定标记跨运算继承
    const lockedRow = byId.get('SA-DRV')!;
    expect(lockedRow.suggestedQty).toBe(240);
    expect(lockedRow.locked).toBe(true);
    expect(lockedRow.status).toBe('suggested');
    expect(lockedRow.version).toBe(1);

    // ② 冲突如实产问题行（值不覆盖，但差异必须看得见）
    const conflictIssue = (await planRepo.listIssues(run.runId)).find((i) => i.issueCode === '锁定建议与重算冲突');
    expect(conflictIssue, '锁定行与本轮结果不一致时必须报出').toBeDefined();
    expect(conflictIssue!.message).toContain('建议量 240 → 本轮算得 290');
    expect(conflictIssue!.path).toBe(sa.planId);
    expect(conflictIssue!.materialId).toBe('SA-DRV');
    expect(conflictIssue!.severity).toBe('medium');

    // ③ 子件按**锁定量**传导：RM-IC 仍是 584（不锁定时会被抬到 689）
    //    —— 这一条就是「本行按锁定值落库、子件却按本轮算得值备料」两套数的反证
    expect(byId.get('RM-IC')!.suggestedQty).toBe(584);
    expect(byId.get('FG-LAMP')!.suggestedQty).toBe(130);
    // ④ 依据留痕：凑整说明与提前期依据都写明值是从哪一行保留下来的
    expect(lockedRow.roundingBasis).toContain(`锁定保留（值来自 ${sa.planId}`);
    expect(lockedRow.schedulingBasis).toContain('锁定保留');
    // ⑤ 锁定不掩盖输入漂移：哈希对比照样如实报告（5.5.2 立场）
    expect(comparison.inputHashDrifted).toBe(true);
    expect(comparison.faithful).toBe(false);
  });

  it('反向探针：同样的输入变化但**不锁定**，行取本轮算得值且一条 EX-09 都不产', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    expect((await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!.suggestedQty).toBe(240);

    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });

    const { run } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: first.runId });
    const byId = new Map((await planRepo.listOrders(run.runId)).map((o) => [o.materialId, o]));
    // 与上一条只差「有没有锁定」这一个变量
    expect(byId.get('SA-DRV')!.suggestedQty).toBe(290);
    expect(byId.get('SA-DRV')!.locked).toBeUndefined();
    expect(byId.get('RM-IC')!.suggestedQty).toBe(689);
    expect((await planRepo.listIssues(run.runId)).some((i) => i.issueCode === '锁定建议与重算冲突')).toBe(false);
  });

  it('一致则不产：锁定值恰好等于本轮结果 → 只继承标记，不给计划员添噪声', async () => {
    const { deps, planRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!;
    await planRepo.setLock(sa.planId, ORG, true);

    // 输入一字未改 → 本轮仍算出 240，与锁定值全等
    const { run, comparison } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: first.runId });
    const replaySa = (await planRepo.listOrders(run.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(replaySa.suggestedQty).toBe(240);
    expect(replaySa.locked).toBe(true);
    expect(replaySa.roundingBasis).toContain('锁定保留');
    expect((await planRepo.listIssues(run.runId)).some((i) => i.issueCode === '锁定建议与重算冲突')).toBe(false);
    // 锁定不影响逐值复现判定：重放与原运算仍完全一致
    expect(comparison.identical).toBe(true);
    expect(comparison.faithful).toBe(true);
  });

  it('锁定跨运算只继承「当前版的活行」：作废行不再约束重算', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!;
    await planRepo.setLock(sa.planId, ORG, true);
    // 计划员随后作废了这一行（6.4 终态不可恢复）——锁定不应继续挡住重算
    await planRepo.voidOrder(sa.planId, { reason: '重复行', operator: 'tester', at: '2026-03-02T00:00:00.000Z' });

    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });

    const { run } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: first.runId });
    const replaySa = (await planRepo.listOrders(run.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(replaySa.suggestedQty).toBe(290);
    expect(replaySa.locked).toBeUndefined();
  });
});
