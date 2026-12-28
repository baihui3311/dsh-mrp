/**
 * doc 41 · A-5 —— 建议锁定：判定纯函数、锁定用例编排、基准选法。
 *
 * 钉住六件事：
 *  1. **只有「当前版的活锁定行」算基准**：已作废 / 被新版取代的锁定行不再约束重算；
 *  2. `applyLock` 未锁定时逐值原样返回（默认路径等值前提），锁定量走 `q4` 比较；
 *  3. 冲突判定分三种（量差 / 需求日差 / 最晚下单日差），全等时不产冲突；
 *  4. `setPlanOrderLock` **不碰 status / version**、写 `plan-lock` / `plan-unlock` 审计、
 *     跨组织按不存在处理、审计失败整体回滚；
 *  5. 重复锁定不假装产生了变化（`warnings` 必须说得出）；
 *  6. `selectPriorRunFrom` 的基准选法：排除本次、只认 completed、时间相同也能拿到基准。
 *
 * doc 44 · O5 追加两组：
 *  7. **锁定会不会生效**（必须修 #2）——已作废 / 已被取代 / 不属于最近一轮已完成运算这三种，
 *     都要在 `warnings` 里点名；解锁不设门槛；未注入运算清单时也要说实话。
 *  8. **基准选取的确定性**（建议 #4）——`startedAt` 并列时按 `runId` 决胜，
 *     且打乱入参顺序结果不变（原实现依赖 `ORDER BY started_at DESC` 的单键顺序，同刻并列不保证）。
 */
import { describe, expect, it } from 'vitest';
import {
  applyLock,
  collectLockedLines,
  lockCarryNote,
  lockBaselineRejection,
  lockConflictBasis,
  selectLatestCompletedRunFrom,
  selectPriorRunFrom,
  setPlanOrderLock,
  type LockCandidateRow,
  type PlanLifecycleDeps,
  type PlanOrderRecord,
} from '../src/index';
import { DomainError } from '../src/domain/errors/codes';

const planRow = (over: Partial<PlanOrderRecord> & { planId: string }): PlanOrderRecord => ({
  runId: 'RUN-1',
  orgId: 'ORG-1',
  materialId: over.planId.replace('PL-', 'M-'),
  materialCode: over.planId,
  materialName: over.planId,
  planType: 'purchase',
  planLevel: 1,
  grossRequirement: 100,
  onHand: 0,
  inTransit: 0,
  allocated: 0,
  netRequirement: 100,
  safetyStock: 0,
  suggestedQty: 120,
  roundingBasis: '按需批量',
  demandDate: '2026-12-20',
  latestOrderDate: '2026-12-10',
  suggestedSupplierId: null,
  riskCode: null,
  status: 'suggested',
  version: 1,
  ...over,
});

const candidate = (over: Partial<LockCandidateRow> & { planId: string }): LockCandidateRow => ({
  materialId: over.planId.replace('PL-', 'M-'),
  suggestedQty: 120,
  demandDate: '2026-12-20',
  latestOrderDate: '2026-12-10',
  locked: true,
  ...over,
});

describe('A-5 · 锁定基准与冲突判定', () => {
  it('只有当前版的活锁定行算基准：作废 / 被取代 / 未锁定都不算', () => {
    const locks = collectLockedLines([
      candidate({ planId: 'PL-A' }),
      candidate({ planId: 'PL-B', voided: true }),
      candidate({ planId: 'PL-C', supersededBy: 'PL-C2' }),
      candidate({ planId: 'PL-D', locked: false }),
    ]);
    expect([...locks.keys()]).toEqual(['M-A']);
    expect(locks.get('M-A')!.planId).toBe('PL-A');
  });

  it('未锁定时逐值原样返回（默认路径等值前提）', () => {
    const computed = { suggestedQty: 130.00004, demandDate: '2026-12-20', latestOrderDate: '2026-12-10' };
    const result = applyLock('M-X', computed, new Map());
    expect(result).toEqual({ carried: false, ...computed, conflicts: false, computed });
  });

  it('三种差异都判冲突，全等不判；量按 4 位小数比较', () => {
    const locks = collectLockedLines([candidate({ planId: 'PL-A', suggestedQty: 120 })]);
    const base = { suggestedQty: 120, demandDate: '2026-12-20', latestOrderDate: '2026-12-10' };

    expect(applyLock('M-A', base, locks).conflicts).toBe(false);
    expect(applyLock('M-A', { ...base, suggestedQty: 120.00001 }, locks).conflicts).toBe(false);
    expect(applyLock('M-A', { ...base, suggestedQty: 120.001 }, locks).conflicts).toBe(true);
    expect(applyLock('M-A', { ...base, demandDate: '2026-12-21' }, locks).conflicts).toBe(true);
    expect(applyLock('M-A', { ...base, latestOrderDate: '2026-12-11' }, locks).conflicts).toBe(true);

    const carried = applyLock('M-A', { suggestedQty: 999, demandDate: '2027-01-01', latestOrderDate: '2027-01-02' }, locks);
    expect(carried.suggestedQty).toBe(120);
    expect(carried.demandDate).toBe('2026-12-20');
    expect(carried.latestOrderDate).toBe('2026-12-10');
    // 本轮算得的值必须留得下来（EX-09 的依据要用）
    expect(carried.computed).toEqual({ suggestedQty: 999, demandDate: '2027-01-01', latestOrderDate: '2027-01-02' });
  });

  it('依据串只列真正变化的那几项', () => {
    const locked = collectLockedLines([candidate({ planId: 'PL-A' })]).get('M-A')!;
    expect(lockConflictBasis(locked, { suggestedQty: 150, demandDate: '2026-12-20', latestOrderDate: '2026-12-10' })).toBe(
      '建议量 120 → 本轮算得 150',
    );
    const both = lockConflictBasis(locked, { suggestedQty: 120, demandDate: '2026-12-20', latestOrderDate: '2026-11-28' });
    expect(both).toContain('最晚下单日 2026-12-10 → 本轮算得 2026-11-28');
    expect(both).not.toContain('建议量');
    expect(lockCarryNote(locked)).toBe('；锁定保留（值来自 PL-A，本轮重算不覆盖）');
  });

  it('基准选法：排除本次、只认已完成、时间相同也拿得到（固定时钟下不会误判成「没有上一轮」）', () => {
    const runs = [
      { runId: 'RUN-1', stage: 'completed', startedAt: '2026-12-01T00:00:00.000Z', snapshotDate: '2026-12-01' },
      { runId: 'RUN-2', stage: 'failed', startedAt: '2026-12-02T00:00:00.000Z', snapshotDate: '2026-12-02' },
      { runId: 'RUN-3', stage: 'completed', startedAt: '2026-12-03T00:00:00.000Z', snapshotDate: '2026-12-03' },
    ];
    /**
     * doc 44 · 建议 #4 改了这条的预期：本函数**不再依赖入参顺序**，
     * 而是自己按 (`startedAt` 倒序, `runId` 倒序) 排序后取第一条 → 答案是最近的一轮 RUN-3。
     * 原断言写的 RUN-1 恰好是「按数组顺序 `find`」的产物，正是这次要消掉的不确定性。
     */
    expect(selectPriorRunFrom(runs, { runId: 'RUN-9', startedAt: '2026-12-04T00:00:00.000Z' })?.runId).toBe('RUN-3');
    // 本次自身被排除（RUN-3 是本次 → 退到次新的 RUN-1；RUN-2 是 failed 不算基准）
    expect(selectPriorRunFrom(runs, { runId: 'RUN-3', startedAt: '2026-12-03T00:00:00.000Z' })?.runId).toBe('RUN-1');
    // 晚于本次的运算不能当基准（查看历史运算时不能拿未来做对比）
    expect(selectPriorRunFrom(runs, { runId: 'RUN-0', startedAt: '2026-11-30T00:00:00.000Z' })).toBeUndefined();
    // 同一时刻：`<=` 让固定时钟下的测试与补跑仍能拿到基准（用 `<` 会让锁定悄悄失效）
    const tied = runs.map((item) => ({ ...item, startedAt: '2026-12-03T00:00:00.000Z' }));
    /**
     * 两条同刻 `completed` 候选（RUN-1 / RUN-3）时选哪条，**必须由规则决定而不是由库里返回顺序决定**：
     * 按 `runId` 倒序决胜 → 恒为 RUN-3。打乱入参顺序后结果仍相同（这才叫确定）。
     */
    expect(selectPriorRunFrom(tied, { runId: 'RUN-9', startedAt: '2026-12-03T00:00:00.000Z' })?.runId).toBe('RUN-3');
    const shuffled = [tied[2]!, tied[0]!, tied[1]!];
    expect(selectPriorRunFrom(shuffled, { runId: 'RUN-9', startedAt: '2026-12-03T00:00:00.000Z' })?.runId).toBe('RUN-3');
    // 「更晚的一轮」不参与同刻决胜（时间优先于 runId）
    const withLater = [...shuffled, { runId: 'RUN-0', stage: 'completed', startedAt: '2026-12-03T00:00:00.000Z', snapshotDate: '2026-12-03' }];
    expect(selectPriorRunFrom(withLater, { runId: 'RUN-9', startedAt: '2026-12-04T00:00:00.000Z' })?.runId).toBe('RUN-3');
  });

  it('最近一轮已完成运算：跳过 failed / 进行中，并按同一确定性规则取（供锁定生效范围核对）', () => {
    const runs = [
      { runId: 'RUN-1', stage: 'completed', startedAt: '2026-12-01T00:00:00.000Z', snapshotDate: '2026-12-01' },
      { runId: 'RUN-2', stage: 'running', startedAt: '2026-12-05T00:00:00.000Z', snapshotDate: '2026-12-05' },
      { runId: 'RUN-3', stage: 'completed', startedAt: '2026-12-03T00:00:00.000Z', snapshotDate: '2026-12-03' },
    ];
    expect(selectLatestCompletedRunFrom(runs)?.runId).toBe('RUN-3');
    expect(selectLatestCompletedRunFrom([...runs].reverse())?.runId).toBe('RUN-3');
    expect(selectLatestCompletedRunFrom([{ runId: 'R', stage: 'failed', startedAt: '2026-12-03T00:00:00.000Z', snapshotDate: '2026-12-03' }])).toBeUndefined();
  });

  it('拒绝原因与读取侧过滤同源：作废 / 被取代给出可核对的话，活行给 null', () => {
    expect(lockBaselineRejection(candidate({ planId: 'PL-A' }))).toBeNull();
    expect(lockBaselineRejection(candidate({ planId: 'PL-B', voided: true }))).toContain('已作废');
    const superseded = lockBaselineRejection(candidate({ planId: 'PL-C', supersededBy: 'PL-C2' }));
    expect(superseded).toContain('PL-C2');
    // 同一条判定既让 collectLockedLines 跳过、也让写入侧告警 → 两侧不可能各说一套
    expect(collectLockedLines([candidate({ planId: 'PL-C', supersededBy: 'PL-C2' })]).size).toBe(0);
  });
});

/* ───────────── 锁定用例编排（最小假件，与 planLifecycle.test 同一事务语义） ───────────── */

interface FakeStore {
  planOrders: PlanOrderRecord[];
  audits: { objectType: string; objectId: string; beforeValue: string; afterValue: string; operator: string }[];
  failAudit: boolean;
  /** doc 44 · 必须修 #2：锁定生效范围要核对「本组织最近一轮已完成运算」 */
  runs: { runId: string; stage: string; startedAt: string; snapshotDate: string }[];
}

interface HarnessOptions {
  /** 传 `false` 造「装配没给 runRepo」的形态（个人版装配两条入口都传，见 routes/index.ts） */
  readonly withRunRepo?: boolean;
}

/** 默认清单里 RUN-1 就是最近一轮已完成运算 —— 种子行的 `runId` 正是 RUN-1，故合法锁定不该有告警 */
const DEFAULT_RUNS = [{ runId: 'RUN-1', stage: 'completed', startedAt: '2026-12-04T00:00:00.000Z', snapshotDate: '2026-12-04' }];

function createHarness(seed: readonly PlanOrderRecord[], options: HarnessOptions = {}): { deps: PlanLifecycleDeps; store: FakeStore } {
  const store: FakeStore = { planOrders: seed.map((row) => ({ ...row })), audits: [], failAudit: false, runs: [...DEFAULT_RUNS] };
  const snapshot = (): string => JSON.stringify({ planOrders: store.planOrders, audits: store.audits });

  const deps = {
    planRepo: {
      /** 批30 · A-03：确认数量持久化——本文件用例不经 approve，落 no-op */
      saveConfirmedQty: async () => {},
      async findOrder(planId: string) {
        const found = store.planOrders.find((o) => o.planId === planId);
        return found ? { ...found } : null;
      },
      async setLock(planId: string, orgId: string, locked: boolean) {
        const index = store.planOrders.findIndex((o) => o.planId === planId && o.orgId === orgId);
        if (index < 0) return 0;
        store.planOrders[index] = { ...store.planOrders[index]!, locked };
        return 1;
      },
      async appendOrders(rows: readonly PlanOrderRecord[]) {
        for (const row of rows) store.planOrders.push({ ...row });
      },
      async voidOrder() {},
      async markSuperseded() {},
      async listRevisions() {
        return [];
      },
      async appendSources() {},
      async appendPaths() {},
      async appendKitting() {},
      async appendIssues() {},
      async listSources() {
        return [];
      },
      async listPaths() {
        return [];
      },
      async listKitting() {
        return [];
      },
      async listIssues() {
        return [];
      },
      async listOrders(runId: string) {
        return store.planOrders.filter((o) => o.runId === runId).map((o) => ({ ...o }));
      },
    },
    auditRepo: {
      async append(record: { objectType: string; objectId: string; beforeValue: string; afterValue: string; operator: string }) {
        if (store.failAudit) throw new DomainError('INTERNAL', '审计写入失败（假件注入）。');
        store.audits.push({ ...record });
      },
    },
    unitOfWork: {
      async transaction<T>(fn: () => Promise<T>): Promise<T> {
        const saved = snapshot();
        try {
          return await fn();
        } catch (error) {
          const parsed = JSON.parse(saved) as Pick<FakeStore, 'planOrders' | 'audits'>;
          store.planOrders = parsed.planOrders;
          store.audits = parsed.audits;
          throw error;
        }
      },
      async changePlanStatus() {},
    },
    ids: { next: (prefix = 'ID') => `${prefix}-FAKE` },
    clock: { now: () => new Date('2026-12-05T00:00:00.000Z') },
    ...(options.withRunRepo === false
      ? {}
      : {
          runRepo: {
            async listByOrg() {
              return store.runs.map((row) => ({ ...row }));
            },
          },
        }),
  } as unknown as PlanLifecycleDeps;

  return { deps, store };
}

describe('A-5 · 锁定 / 解锁用例', () => {
  it('锁定只改布尔并写一条 plan-lock 审计，状态与版本不动', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-1' })]);
    const result = await setPlanOrderLock(deps, {
      orgId: 'ORG-1',
      planId: 'PL-1',
      locked: true,
      operator: 'planner-1',
      reason: '本周手工调过，别被重算冲掉',
    });
    expect(result.locked).toBe(true);
    expect(result.order.status).toBe('suggested');
    expect(result.order.version).toBe(1);
    expect(result.warnings).toEqual([]);

    expect(store.audits).toHaveLength(1);
    expect(store.audits[0]!.objectType).toBe('plan-lock');
    expect(JSON.parse(store.audits[0]!.beforeValue)).toEqual({ locked: false, status: 'suggested', version: 1 });
    expect(JSON.parse(store.audits[0]!.afterValue)).toEqual({
      locked: true,
      status: 'suggested',
      version: 1,
      reason: '本周手工调过，别被重算冲掉',
    });
  });

  it('解锁写 plan-unlock；不传原因时审计里不塞空 reason 字段', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-2', locked: true })]);
    const result = await setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-2', locked: false, operator: 'planner-1' });
    expect(result.locked).toBe(false);
    expect(store.audits[0]!.objectType).toBe('plan-unlock');
    expect(JSON.parse(store.audits[0]!.afterValue)).not.toHaveProperty('reason');
  });

  it('重复锁定不假装产生了变化：warnings 说得出原因，留痕仍写（谁在何时点过可追）', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-3', locked: true })]);
    const result = await setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-3', locked: true, operator: 'planner-1' });
    expect(result.warnings.join()).toContain('原本就已锁定');
    expect(store.audits).toHaveLength(1);
  });

  it('跨组织按不存在处理（不泄露存在性也不改别人的行）', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-4' })]);
    await expect(
      setPlanOrderLock(deps, { orgId: 'ORG-OTHER', planId: 'PL-4', locked: true, operator: 'x' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(store.planOrders[0]!.locked).toBeUndefined();
    expect(store.audits).toEqual([]);
  });

  /* ───────────── doc 44 · O5 必须修 #2：锁定不生效必须说得出 ───────────── */

  it('锁一条已作废的行：照旧 200 落库留痕，但 warnings 点名「不会约束下一轮运算」', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-V', voided: true, voidReason: '重复下单' })]);
    const result = await setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-V', locked: true, operator: 'planner-1' });
    expect(result.locked).toBe(true);
    expect(store.planOrders[0]!.locked).toBe(true);
    expect(store.audits).toHaveLength(1);
    expect(result.warnings.join('')).toContain('已作废');
    expect(result.warnings.join('')).toContain('不会约束下一轮运算');
    // 话要说得能被核对：点名依据，而不是只给一句「可能不生效」
    expect(result.warnings.join('')).toContain('6.4');
  });

  it('锁一条已被新版取代的行：warnings 点名取代者编号（与读取侧跳过同一条判定）', async () => {
    const { deps } = createHarness([planRow({ planId: 'PL-S', supersededBy: 'PL-S2' })]);
    const result = await setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-S', locked: true, operator: 'planner-1' });
    expect(result.warnings.join('')).toContain('PL-S2');
    expect(result.warnings.join('')).toContain('不会约束下一轮运算');
  });

  it('锁一条不属于最近一轮已完成运算的行：warnings 把两轮编号都写出来', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-OLD', runId: 'RUN-OLD' })]);
    store.runs = [
      { runId: 'RUN-OLD', stage: 'completed', startedAt: '2026-12-01T00:00:00.000Z', snapshotDate: '2026-12-01' },
      { runId: 'RUN-NEW', stage: 'completed', startedAt: '2026-12-04T00:00:00.000Z', snapshotDate: '2026-12-04' },
    ];
    const result = await setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-OLD', locked: true, operator: 'planner-1' });
    expect(result.warnings.join('')).toContain('RUN-NEW');
    expect(result.warnings.join('')).toContain('RUN-OLD');
    // 本轮进行中 / 失败的运算不算基准
    store.runs = [
      { runId: 'RUN-OLD', stage: 'completed', startedAt: '2026-12-01T00:00:00.000Z', snapshotDate: '2026-12-01' },
      { runId: 'RUN-RUNNING', stage: 'running', startedAt: '2026-12-05T00:00:00.000Z', snapshotDate: '2026-12-05' },
    ];
    const quiet = await setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-OLD', locked: false, operator: 'planner-1' });
    expect(quiet.warnings).toEqual([]);
  });

  it('解锁不设生效范围门槛（终态行也要能清掉标记），且缺 runRepo 时如实说自己没核对', async () => {
    const noRepo = createHarness([planRow({ planId: 'PL-N', locked: true, voided: true })], { withRunRepo: false });
    const unlocked = await setPlanOrderLock(noRepo.deps, { orgId: 'ORG-1', planId: 'PL-N', locked: false, operator: 'x' });
    expect(unlocked.warnings).toEqual([]);
    const relock = await setPlanOrderLock(noRepo.deps, { orgId: 'ORG-1', planId: 'PL-N', locked: true, operator: 'x' });
    expect(relock.warnings.join('')).toContain('已作废');

    const alive = createHarness([planRow({ planId: 'PL-Q' })], { withRunRepo: false });
    const quiet = await setPlanOrderLock(alive.deps, { orgId: 'ORG-1', planId: 'PL-Q', locked: true, operator: 'x' });
    expect(quiet.warnings.join('')).toContain('未注入运算清单');
    expect(quiet.warnings.join('')).toContain('没有核对');
  });

  it('审计写失败则锁定整体回滚（PRD 09：不留「锁上了但没人知道是谁锁的」的半截状态）', async () => {
    const { deps, store } = createHarness([planRow({ planId: 'PL-5' })]);
    store.failAudit = true;
    await expect(
      setPlanOrderLock(deps, { orgId: 'ORG-1', planId: 'PL-5', locked: true, operator: 'x' }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(store.planOrders[0]!.locked).toBeUndefined();
  });
});
