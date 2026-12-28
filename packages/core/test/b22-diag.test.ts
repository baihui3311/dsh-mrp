import { describe, expect, it } from 'vitest';
import { runMrp } from '../src/application/usecases/runMrp';
import { replayRun } from '../src/application/usecases/replayRun';
import { ORG, createFixture } from './helpers/runFixture';

describe('diag 340', () => {
  it('锁定后需求变化的重放', async () => {
    const { deps, planRepo, materialRepo } = createFixture();
    const first = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const sa = (await planRepo.listOrders(first.runId)).find((o) => o.materialId === 'SA-DRV')!;
    expect(sa.suggestedQty).toBe(240);

    await planRepo.setLock(sa.planId, ORG, true);
    const saMaterial = (await materialRepo.findById(ORG, 'SA-DRV'))!;
    await materialRepo.upsert({ ...saMaterial, safetyStock: 150 });

    const rerun = await runMrp(deps, { orgId: ORG, operator: 'tester' });
    const rerunRow = (await planRepo.listOrders(rerun.runId)).find((o) => o.materialId === 'SA-DRV')!;
    console.log('rerun SA-DRV:', rerunRow.suggestedQty, '需求日', rerunRow.demandDate);

    const { run } = await replayRun(deps, { orgId: ORG, operator: 'tester', originalRunId: rerun.runId });
    const rows = await planRepo.listOrders(run.runId);
    const saRow = rows.find((o) => o.materialId === 'SA-DRV')!;
    console.log('replay SA-DRV:', saRow.suggestedQty);
    const issues = (await planRepo.listIssues(run.runId)).filter((i) => i.issueCode === '锁定建议与重算冲突');
    for (const i of issues) console.log('EX-09:', i.message.slice(0, 120));
    expect(true).toBe(true);
  });
});
