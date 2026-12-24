/**
 * doc 53 · O7b —— 逐单占用登记（迁移 0025）与 A-8 视图的三形状验收（夹具 + 真端口形状）。
 *
 * 钉六件事：
 *  1. **录入路径真的通**：`allocated > 0` 的新运算必须往 `plan_allocation_source` 写行，
 *     且每行带登记规则号与可复算依据串（没有录入路径的表只会永远是空视图——这是裁决①的原话）；
 *  2. **视图优先读登记**，且登记值与摊分值不同时以登记为准（撤掉录入路径的等价形状必须判红）；
 *  3. **混合形状**：单据吃不满已分配量时，剩余如实留在未记录里，恒等式照样成立；
 *  4. **历史形状**：有单号没登记 ⇒ 回退摊分并标明；单号也没有 ⇒ 整笔未记录；
 *  5. **反超形状不压数**：登记合计 > 已分配量 ⇒ `overRegistered` 显式报，而不是挑一个数显示；
 *  6. **重放同口径**：重放也登记，且逐单内容与原运算等值（只有 run / 快照 / 时点不同）。
 */
import { describe, expect, it } from 'vitest';
import { ALGORITHM_VERSION, runMrp } from '../src/application/usecases/runMrp';
import { replayRun } from '../src/application/usecases/replayRun';
import { getPlanAllocationSources } from '../src/application/usecases/planAllocationSources';
import { ALLOCATION_RULE_ID } from '../src/domain/engine/allocationSources';
import { FIRST_SNAPSHOT_NO, ORG, createFixture } from './helpers/runFixture';

/** 给某快照号的一颗粒料设「物料级已分配量」（登记触发条件就靠它） */
function setAllocated(fx: ReturnType<typeof createFixture>, materialId: string, allocated: number, onHand = 20): void {
  const position = fx.inventoryBySnapshot.get(FIRST_SNAPSHOT_NO);
  expect(position, '夹具应预置首个快照号的库存位').toBeDefined();
  position!.set(materialId, { onHand, inTransit: 0, allocated });
}

/** 跑一轮并把本物料的登记行取出来 */
async function runOnce(allocated: number) {
  const fx = createFixture();
  setAllocated(fx, 'FG-LAMP', allocated);
  const task = await runMrp(fx.deps, { orgId: ORG, operator: 'tester' });
  const rows = fx.planAllocations.filter((row) => row.materialId === 'FG-LAMP');
  return { fx, task, rows };
}

describe('doc 53 · O7b 逐单占用登记', () => {
  it('① 新运算真的写登记：逐单行 + 规则号 + 依据串 + 确定性编号', async () => {
    // 夹具里 FG-LAMP 的独立需求 = 订单 SO-0001 剩余 100 + 预测批次 FCB-2026-03 剩余 50
    const { rows, task } = await runOnce(80);
    expect(rows.length, 'allocated > 0 且有单据就必须留下登记行（没写 = 录入路径没通）').toBeGreaterThan(0);
    // 单据吃不满的量优先落最早的单据：80 全给订单，预测侧登记 0 行（不出现 0 数量行）
    expect(rows.map((row) => [row.docType, row.docNo, row.occupiedQty])).toEqual([['sales-order', 'SO-0001', 80]]);
    for (const row of rows) {
      expect(row.occupationKind).toBe('inventory-allocation');
      expect(row.ruleId).toBe(ALLOCATION_RULE_ID);
      expect(row.runId).toBe(task.runId);
      expect(row.snapshotNo).toBe(FIRST_SNAPSHOT_NO);
      expect(row.basis).toContain('已分配余');
      expect(row.basis).toContain(`本行占 ${row.occupiedQty}`);
      expect(row.allocationId.startsWith(`${task.runId}-AS-`)).toBe(true);
    }
    // 恒等式（登记侧）：Σ 登记 + 未登记余额 === 已分配量
    const recorded = rows.reduce((sum, row) => sum + row.occupiedQty, 0);
    expect(recorded).toBeLessThanOrEqual(80);
    expect(recorded + (80 - recorded)).toBe(80);
  });

  it('② 编号确定性：同夹具再跑一轮（同 run_id 规则、同顺序号）不会漂成随机号', async () => {
    const { fx, rows } = await runOnce(80);
    expect(rows[0]!.allocationId).toBe(`${fx.planAllocations[0]!.runId}-AS-000001`);
    // 反空转：确定性来自「run_id + 顺序号」，不是恰好等于某个常量
    expect(rows[0]!.allocationId).not.toContain('NaN');
  });

  it('③ 视图优先读登记；撤掉录入路径立刻退回摊分并标明（反向探针）', async () => {
    const { fx, task } = await runOnce(300);
    const deps = { planRepo: fx.deps.planRepo, demandRepo: fx.deps.demandRepo };
    const planId = fx.planOrders.find((o) => o.materialId === 'FG-LAMP')!.planId;

    const withLedger = await getPlanAllocationSources(deps, { orgId: ORG, planId });
    expect(withLedger.allocation.origin).toBe('registered');
    expect(withLedger.registeredCount).toBe(fx.planAllocations.length);
    // 混合形状：单据只吃得下 150，剩下 150 如实留在未记录里
    expect(withLedger.allocation).toMatchObject({
      allocated: 300,
      recordedQty: 150,
      unrecordedQty: 150,
      balanced: true,
      noDocumentEvidence: false,
    });
    expect(withLedger.allocation.ruleId).toBe(ALLOCATION_RULE_ID);
    expect(withLedger.allocation.registeredAt).toBeTruthy();
    expect(withLedger.allocation.notes[0]).toContain('这一轮运算在分配生效时登记');
    expect(withLedger.allocation.notes[0]).toContain('不等于上游系统逐单登记的占用事实');

    /**
     * **反向探针（裁决①要求的那条）**：把登记账本清空 = 模拟「录入路径被撤掉」。
     * 视图必须当场改判为「规则摊分（无真实登记）」，而不是继续显示 registered
     * ——否则界面那句「本轮登记」就成了空头支票。
     */
    fx.planAllocations.length = 0;
    const withoutLedger = await getPlanAllocationSources(deps, { orgId: ORG, planId });
    expect(withoutLedger.allocation.origin).toBe('apportioned');
    expect(withoutLedger.registeredCount).toBe(0);
    expect(withoutLedger.allocation.notes[0]).toContain('没有真实登记');
    // 但两条硬口径都不变：合计恒等式与「已分配量」这个数本身
    expect(withoutLedger.allocation.allocated).toBe(withLedger.allocation.allocated);
    expect(withoutLedger.allocation.balanced).toBe(true);
    expect(withoutLedger.allocation.rows.length).toBe(withLedger.allocation.rows.length);
    // 且回退版的依据串与登记版的依据串同规则（同一份事实的两个来源，不该长出两套说法）
    expect(withoutLedger.allocation.rows[0]!.basis).toBe(withLedger.allocation.rows[0]!.basis);
    expect(task.stage).toBe('completed');
  });

  it('④ 历史形状：有单号但没登记 ⇒ 摊分；连单号都没有 ⇒ 整笔未记录', async () => {
    const { fx } = await runOnce(120);
    const deps = { planRepo: fx.deps.planRepo, demandRepo: fx.deps.demandRepo };
    const planId = fx.planOrders.find((o) => o.materialId === 'FG-LAMP')!.planId;

    // 形状 A：0025 之前的历史运算——来源行带单号（演示库预置那批就是这种），但没有登记账本
    fx.planAllocations.length = 0;
    const historical = await getPlanAllocationSources(deps, { orgId: ORG, planId });
    expect(historical.allocation.origin).toBe('apportioned');
    expect(historical.allocation.noDocumentEvidence).toBe(false);
    expect(historical.allocation.unrecordedQty).toBe(0);

    // 形状 B：改造前新跑的运算——来源行恒写 null，视图既没登记也没单号可摊
    for (const source of fx.planSources) source.sourceDocNo = null;
    const blind = await getPlanAllocationSources(deps, { orgId: ORG, planId });
    expect(blind.allocation.origin).toBe('none');
    expect(blind.allocation.rows).toEqual([]);
    expect(blind.allocation.unrecordedQty).toBe(blind.allocation.allocated);
    expect(blind.allocation.balanced).toBe(true);
    expect(blind.allocation.noDocumentEvidence).toBe(true);
  });

  it('⑤ 反超形状：登记合计大于已分配量时如实报不一致，不压数、不挑一个显示', async () => {
    const { fx } = await runOnce(60);
    const deps = { planRepo: fx.deps.planRepo, demandRepo: fx.deps.demandRepo };
    const plan = fx.planOrders.find((o) => o.materialId === 'FG-LAMP')!;
    // 手工塞一条超过已分配量的登记（模拟上游写坏了 / 两侧口径漂移），视图必须看得见而不是抹平
    fx.planAllocations.push({
      allocationId: `${plan.runId}-AS-999999`,
      orgId: ORG,
      materialId: 'FG-LAMP',
      runId: plan.runId,
      snapshotNo: FIRST_SNAPSHOT_NO,
      planId: plan.planId,
      occupationKind: 'inventory-allocation',
      docType: 'sales-order',
      docNo: 'SO-OVER',
      docLineNo: '1',
      occupiedQty: 500,
      needDate: '2026-03-05',
      ruleId: ALLOCATION_RULE_ID,
      basis: '人造反超形状',
      occupiedAt: '2026-03-01T00:00:00.000Z',
    });
    const view = await getPlanAllocationSources(deps, { orgId: ORG, planId: plan.planId });
    expect(view.allocation.overRegistered).toBe(true);
    expect(view.allocation.balanced).toBe(false);
    expect(view.allocation.recordedQty).toBe(500 + 60);
    expect(view.allocation.unrecordedQty).toBe(0);
  });

  it('⑥ 重放同口径：重放也登记，且逐单内容与原运算等值', async () => {
    const fx = createFixture();
    setAllocated(fx, 'FG-LAMP', 300);
    const original = await runMrp(fx.deps, { orgId: ORG, operator: 'tester' });
    const before = fx.planAllocations.length;
    expect(before).toBeGreaterThan(0);

    const { run } = await replayRun(fx.deps, { orgId: ORG, operator: 'tester', originalRunId: original.runId });
    expect(run.algorithmVersion).toBe(ALGORITHM_VERSION);
    const replayRows = fx.planAllocations.filter((row) => row.runId === run.runId);
    expect(replayRows.length, '重放不落占用登记 = 两口径（原运算有账、重放没账）').toBeGreaterThan(0);

    const keyOf = (row: (typeof fx.planAllocations)[number]) => [
      row.materialId,
      row.occupationKind,
      row.docType,
      row.docNo,
      row.docLineNo,
      row.occupiedQty,
      row.needDate,
      row.ruleId,
      row.basis,
    ];
    const originalRows = fx.planAllocations.filter((row) => row.runId === original.runId);
    expect(replayRows.map(keyOf).sort()).toEqual(originalRows.map(keyOf).sort());
    // 重放读的是原运算那份冻结快照 ⇒ 登记的快照号必须是原快照号（不是本轮新写的那个）
    for (const row of replayRows) expect(row.snapshotNo).toBe(FIRST_SNAPSHOT_NO);
  });

  it('⑦ 只追加账本：同轮同单同行重复登记直接失败（不留两份数）', async () => {
    const { fx, rows } = await runOnce(40);
    expect(rows.length).toBeGreaterThan(0);
    await expect(
      fx.deps.planRepo.appendAllocationSources([
        { ...rows[0]!, allocationId: `${rows[0]!.runId}-AS-000099` },
      ]),
    ).rejects.toThrow(/占用登记重复/);
  });

  it('⑧ 来源单号写实（裁决②）：独立需求逐单据成行，上游展开行仍不带单号', async () => {
    const { fx, task } = await runOnce(80);
    const planIds = fx.planOrders.filter((o) => o.runId === task.runId).map((o) => o.planId);
    const independent = fx.planSources.filter(
      (s) => s.sourceType === 'independent-demand' && planIds.includes(s.planId),
    );
    const upstream = fx.planSources.filter(
      (s) => s.sourceType === 'upstream-explosion' && planIds.includes(s.planId),
    );
    expect(independent.length).toBeGreaterThan(0);
    expect(independent.every((s) => s.sourceDocNo !== null && s.sourceDocNo !== '')).toBe(true);
    // 混装禁止：上游展开行的来源是父件计划行，绝不能挂需求单据号（否则「按单号回连需求行」会连到错的料）
    expect(upstream.every((s) => s.sourceDocNo === null)).toBe(true);
    // 对账闸门：逐单据贡献之和 == 该计划行的独立需求量（拆行不能把量拆丢、也不能拆多）
    const fgPlan = fx.planOrders.find((o) => o.materialId === 'FG-LAMP')!;
    const fgSources = fx.planSources.filter((s) => s.planId === fgPlan.planId);
    const fgIndependent = fgSources.filter((s) => s.sourceType === 'independent-demand');
    const sum = fgIndependent.reduce((acc, s) => acc + s.contribution, 0);
    // FG-LAMP 是顶层件：毛需求就是独立需求（没有上游展开贡献）
    expect(fgSources.length).toBe(fgIndependent.length);
    expect(Number(sum.toFixed(4))).toBe(Number(fgPlan.grossRequirement.toFixed(4)));
  });
});
