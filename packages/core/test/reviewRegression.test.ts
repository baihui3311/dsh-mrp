import { expect, it } from 'vitest';
import { runMrp } from '../src/application/usecases/runMrp';
import { createFixture, ORG } from './helpers/runFixture';

const input = { orgId: ORG, operator: 'test' };

it('B-08 展望期以组织当天为起点，截止日不含，订单与预测一起裁剪', async () => {
  const fx = createFixture();
  fx.materials.get("SA-DRV")!.safetyStock = 0;
  const repo = fx.deps.paramsRepo;
  await repo.save({ ...await repo.get(ORG), horizonWeeks: 3 });
  await runMrp(fx.deps, input);
  expect(fx.planOrders.find(r => r.materialId === 'FG-LAMP')?.grossRequirement).toBe(100);
  expect(fx.planOrders.find(r => r.materialId === 'RM-IC')?.grossRequirement).toBe(105);
});

it('B-08 MPS 只生成独立需求成品计划', async () => {
  const fx = createFixture();
  fx.materials.get("SA-DRV")!.safetyStock = 0;
  const repo = fx.deps.paramsRepo;
  await repo.save({ ...await repo.get(ORG), planLevel: 'mps' });
  await runMrp(fx.deps, input);
  expect(fx.planOrders.map(r => r.materialId)).toEqual(['FG-LAMP']);
});

it.each([true,false])('B-08 主料缺口按比例替代，纯毛需求不替代 gross=%s', async gross => {
  const fx = createFixture();
  fx.materials.get("SA-DRV")!.safetyStock = 0;
  const repo = fx.deps.paramsRepo;
  await repo.save({ ...await repo.get(ORG), substituteStrategy: 'when-short' });
  fx.forecasts.clear();
  fx.orders.delete('SO-2');
  const lines = await fx.deps.bomRepo.listLines(ORG);
  const bomRepo = { ...fx.deps.bomRepo, listLines: async () => [
    { ...lines[0]!, substituteMaterialId: 'RM-IC', substituteRatio: 2 }, lines[1]!,
  ] };
  await runMrp({ ...fx.deps, bomRepo, grossRequirementsOnly: gross }, input);
  expect(fx.planOrders.find(r => r.materialId === 'RM-IC')?.grossRequirement).toBe(gross ? 210 : 100);
});

it.each(['cycle','missing','empty'])('B-01 %s 阻止落计划并记录失败阶段', async kind => {
  const fx = createFixture();
  const repo = fx.deps.bomRepo;
  const lines = await repo.listLines(ORG);
  const versions = await repo.listVersions(ORG);
  const bomRepo = {
    ...repo,
    listLines: async () => kind === 'empty' ? [] : kind === 'cycle'
      ? [lines[0]!, { ...lines[1]!, childMaterialId: 'FG-LAMP' }] : lines,
    listVersions: async () => kind === 'missing' ? [] : versions,
  };
  await expect(runMrp({ ...fx.deps, bomRepo }, input)).rejects.toThrow(/BOM/);
  expect([...fx.runs.values()][0]?.stage).toBe('failed');
  expect(fx.planOrders).toHaveLength(0);
  expect(fx.stageEvents.some(e => e.stage === 'explode' && e.result === 'failed')).toBe(true);
  if (kind === 'cycle') expect(fx.issues[0]?.message).toContain('FG-LAMP → SA-DRV → FG-LAMP');
});

import { ceilToMultiple } from '../src/shared/decimal';

it.each([[999.9999,1000,1000],[1000,1000,1000],[1000.0001,1000,2000],[0.3,0.1,0.3]])('A-02 %s 按 %s 向上取整', (qty, multiple, expected) => {
  expect(ceilToMultiple(qty, multiple)).toBe(expected);
});

import { replayRun } from '../src/application/usecases/replayRun';

it('A-05 跨日重放只读原始输入，不能继承事后锁定', async () => {
  const fx = createFixture();
  const first = await runMrp(fx.deps, input);
  const row = fx.planOrders.find(r => r.materialId === 'FG-LAMP')!;
  await fx.planRepo.setLock(row.planId, ORG, true);
  fx.orders.clear();
  const changed = {
    ...fx.deps,
    clock: { now: () => new Date('2027-05-20T00:00:00Z') },
    bomRepo: { ...fx.deps.bomRepo, listLines: async () => [] },
    calendarRepo: { ...fx.deps.calendarRepo, listExceptions: async () => { throw Error('读取了当前日历'); } },
  };
  const {run, comparison} = await replayRun(changed, {...input, originalRunId: first.runId});
  expect(run.snapshotDate).toBe(first.snapshotDate);
  expect(comparison.faithful).toBe(true);
  expect((await fx.planRepo.listOrders(run.runId)).some(r => r.locked)).toBe(false);
});
