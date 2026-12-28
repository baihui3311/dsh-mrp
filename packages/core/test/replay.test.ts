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
    // 批29 · 供应时点（2026.12.3）：首轮冻结的 RM-IC 在途批次 500 @ 2026-03-10 早于需求日
    // 2026-04-06 → 按期冲抵 ⇒ 建议 84（旧语义/旧版本重放仍为 584，见 b29-versioned-replay）
    expect(byId.get('RM-IC')!.suggestedQty).toBe(84);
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

  it('改安全库存仍复现原轮', async () => {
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

    expect(comparison.inputHashDrifted).toBe(false);
    expect(comparison.faithful).toBe(true);
    expect(comparison.identical).toBe(true);
    expect(comparison.suggestedQtyDiffs).toEqual({});
  });

  it('改预测数量仍复现原轮', async () => {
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

    expect(comparison.inputHashDrifted).toBe(false);
    expect(comparison.faithful).toBe(true);
    expect(comparison.identical).toBe(true);
    expect(comparison.suggestedQtyDiffs).toEqual({});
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

  it('验收⑤ · 冻结输入缺失：拒绝重放、明确提示，原轮数据保留可查', async () => {
    const { deps, planRepo, snapshots } = createFixture();
    const original = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    // 模拟旧版本运算没有完整输入快照（升级前的历史数据）
    const header = snapshots.find((s) => s.snapshotNo === original.snapshotNo)!;
    (header as unknown as { frozenInput: unknown }).frozenInput = null;

    const err = await replayRun(deps, {
      orgId: ORG,
      operator: 'tester',
      originalRunId: original.runId,
    }).then(
      () => null,
      (e: DomainError) => e,
    );
    expect(err?.code).toBe('CONFLICT');
    expect(err?.message).toContain('缺少完整输入快照');

    // 拒绝不伤原轮：计划行与运算记录原样保留，计划员仍可查询；重算走新编号（R-14 主用例已证）
    expect((await planRepo.listOrders(original.runId)).length).toBe(3);
    expect((await deps.runRepo.findById(original.runId))?.stage).toBe('completed');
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


describe('A-5 · 建议锁定不被重算覆盖', () => {
  it('锁定后需求变化：锁定行保留量与日期、产 EX-09，子件随锁定量传导（不是两套数）', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(sa.suggestedQty).toBe(240);
    expect(sa.locked).toBeUndefined();

    await planRepo.setLock(sa.planId, ORG, true);
    // 需求侧变化：安全库存 100 → 150，本轮会算出 340（毛需求制：库存恒 0，安全库存 150 全额计入净需求）
    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });

    const rerun = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const { run, comparison } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: rerun.runId });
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
    expect(conflictIssue!.message).toContain('建议量 240 → 本轮算得 340');
    expect(conflictIssue!.path).toBe(sa.planId);
    expect(conflictIssue!.materialId).toBe('SA-DRV');
    expect(conflictIssue!.severity).toBe('medium');

    // ③ 毛需求制新语义（批26/27 · doc 118/119）：库存恒 0、安全库存全额计提——
    //    FG-LAMP = 独立需求（SO 100 + FC 50）+ 安全库存 0 = 150；
    //    SA-DRV = FG 传导 150 + 安全库存 100 = 240（锁定 carried）；RM-IC = 240×2×1.05 + RM 独立 80 = 584。
    //    实跑 dump（b26-dump）与推导逐格吻合 ✔（推导见 doc 119 §推导链）
    expect(byId.get('RM-IC')!.suggestedQty).toBe(584);
    expect(byId.get('FG-LAMP')!.suggestedQty).toBe(150);
    // ④ 依据留痕：凑整说明与提前期依据都写明值是从哪一行保留下来的
    expect(lockedRow.roundingBasis).toContain(`锁定保留（值来自 ${sa.planId}`);
    expect(lockedRow.schedulingBasis).toContain('锁定保留');
    // ⑤ 重放冻结新一轮当时的锁定输入
    expect(comparison.inputHashDrifted).toBe(false);
    expect(comparison.faithful).toBe(true);
  });

  it('反向探针：同样的输入变化但**不锁定**，行取本轮算得值且一条 EX-09 都不产', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    expect((await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!.suggestedQty).toBe(240);

    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });

    const run = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const byId = new Map((await planRepo.listOrders(run.runId)).map((o) => [o.materialId, o]));
    // 与上一条只差「有没有锁定」这一个变量
    expect(byId.get('SA-DRV')!.suggestedQty).toBe(340);
    expect(byId.get('SA-DRV')!.locked).toBeUndefined();
    // 毛需求制新语义（批26/27 · doc 118/119）：RM-IC = SA-DRV 340×2×1.05 + RM 独立 80 = 794
    expect(byId.get('RM-IC')!.suggestedQty).toBe(794);
    expect((await planRepo.listIssues(run.runId)).some((i) => i.issueCode === '锁定建议与重算冲突')).toBe(false);
  });

  it('一致则不产：锁定值恰好等于本轮结果 → 只继承标记，不给计划员添噪声', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!;
    await planRepo.setLock(sa.planId, ORG, true);

    // 首轮已按净额口径消耗夹具库存（FG 20 / SA 30）→ 二轮 SA 毛需求 190（doc 119 推导链）；
    // 把安全库存 100 → 50，使二轮算得 190 + 50 = 240，与锁定值恰好全等（实跑 b26-diag 证实）
    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 50 });

    const rerun = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const { run, comparison } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: rerun.runId });
    const replaySa = (await planRepo.listOrders(run.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(replaySa.suggestedQty).toBe(240);
    expect(replaySa.locked).toBe(true);
    expect(replaySa.roundingBasis).toContain('锁定保留');
    expect((await planRepo.listIssues(run.runId)).some((i) => i.issueCode === '锁定建议与重算冲突')).toBe(false);
    // 重放与原运算逐值一致（毛需求制批17 语义；一致场景 faithful 必为 true，doc 119 更正批27 误适配）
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

    const run = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const replaySa = (await planRepo.listOrders(run.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(replaySa.suggestedQty).toBe(340);
    expect(replaySa.locked).toBeUndefined();
  });
});
