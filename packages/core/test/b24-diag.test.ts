import { describe, expect, it } from 'vitest';
import { runMrp } from '../src/application/usecases/runMrp';
import { replayRun } from '../src/application/usecases/replayRun';
import { ORG, createFixture } from './helpers/runFixture';

describe('diag 340（批24）', () => {
  it('dump 重放净需求阶段 SA-DRV 的 gross/net', async () => {
    const { deps, planRepo, materialRepo, runRepo } = createFixture() as any;
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o: any) => o.materialId === 'SA-DRV')!;
    await (planRepo as any).setLock(sa.planId, ORG, true);
    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });
    const rerun = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const rerunRow = (await planRepo.listOrders(rerun.runId)).find((o: any) => o.materialId === 'SA-DRV')!;
    console.log('rerun SA-DRV:', rerunRow.suggestedQty);
    const { run } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: rerun.runId });
    const rows = await planRepo.listOrders(run.runId);
    const saRow = rows.find((o: any) => o.materialId === 'SA-DRV')!;
    console.log('replay SA-DRV:', saRow.suggestedQty);
    for (const e of await runRepo.listStageEvents(run.runId)) {
      console.log('stage:', e.stage, '| detail:', (e.detail ?? '').slice(0, 300));
    }
    // dump 三轮快照库存行数（first/rerun/replay）
    for (const no of ['SNAP-1', 'SNAP-2', 'SNAP-3', (await (runRepo as any).findById(run.runId)).snapshotNo]) {
      try {
        const rows = await (deps as any).snapshotRepo.listInventoryLines(no);
        console.log('库存行', no, ':', rows.length);
      } catch { /* 无此表口 */ }
    }
    const snaps = await (deps as any).snapshotRepo.listHeaders?.() ?? [];
    for (const s of snaps) console.log('快照头:', s.snapshotNo, '| org:', s.organizationId);
    const issues = (await planRepo.listIssues(run.runId)).filter((i: any) => i.issueCode === '锁定建议与重算冲突');
    for (const i of issues) console.log('EX-09:', i.message.slice(0, 140));
    console.log('EX-09 count:', issues.length);
    // dump rerun 与 replay 全行建议量对照（定位毛需求传导差 50 的注入层级）
    const rerunRows = await planRepo.listOrders(rerun.runId);
    const replayRows = rows;
    const fmt = (rs: any[]) => JSON.stringify(rs.map((o: any) => [o.materialId, o.suggestedQty]));
    console.log('全行一致:', fmt(replayRows) === fmt(rerunRows));
    for (const o of replayRows) {
      const r = rerunRows.find((x: any) => x.materialId === o.materialId);
      console.log('对照', o.materialId, '| rerun:', r?.suggestedQty, '| replay:', o.suggestedQty, '| lock:', o.locked);
    }
    expect(true).toBe(true);
  });
});
