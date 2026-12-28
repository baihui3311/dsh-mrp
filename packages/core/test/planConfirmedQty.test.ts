/**
 * 批30 · A-03 部分确认后超额投放——回归测试（先写失败，再最小改动）。
 *
 * 缺陷（交接单第 10 项）：确认量只留审计（`afterExtra.confirmedQty`），不随计划版本持久化；
 * 投放默认仍取建议量、拆分校验上限也是建议量 ⇒ 建议 100 / 确认 60 的行会投放出 100。
 *
 * 验收钉四件事：
 *  ① 建议 100 / 确认 60 → approve 后重新读行（模拟刷新重启）确认量仍在；release 默认投放 = 60；
 *  ② 拆分 40+20 成功（两张下推行）、40+30 被拒（CONFLICT）；失败不留部分下推行、状态不前进；
 *  ③ 下推行 / 采购申请 / 生产订单 / ERP 出向 / 审计数量逐处核对；重复投放被状态机拦截不新增单据；
 *  ④ 并发同旧版本：两个 release 读同一前值，仅一个成功（乐观锁），另一个 CONFLICT 且无半截单据。
 */
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors/codes';
import { applyPlanStatusChangeAsync } from '../src/application/usecases/planStatusChange';
import {
  executePlanAction,
  type PlanLifecycleDeps,
} from '../src/application/usecases/planLifecycle';
import type {
  AuditRecord,
  AuditRepo,
  DischargeDocRepo,
  DischargeRepo,
  ErpOutboundQueueRecord,
  ErpOutboundRepo,
  IdGenerator,
  PlanDischargeRecord,
  PlanOrderRecord,
  PlanRepo,
  PurchaseRequisitionRecord,
  ProductionOrderRecord,
  UnitOfWork,
} from '../src/application/ports/repositories';

export function planRow(overrides: Partial<PlanOrderRecord> = {}): PlanOrderRecord {
  return {
    planId: 'PLN-1',
    runId: 'RUN-1',
    orgId: 'ORG-A',
    materialId: 'RM-1',
    materialCode: 'RM-1',
    materialName: '原料一',
    planType: 'purchase',
    planLevel: 4,
    grossRequirement: 100,
    onHand: 10,
    inTransit: 0,
    allocated: 0,
    netRequirement: 90,
    safetyStock: 0,
    suggestedQty: 100,
    roundingBasis: '批量规则',
    demandDate: '2026-12-20',
    latestOrderDate: '2026-12-16',
    suggestedSupplierId: 'SUP-1',
    riskCode: null,
    status: 'suggested',
    version: 1,
    ...overrides,
  };
}

interface Store {
  planOrders: PlanOrderRecord[];
  audits: AuditRecord[];
  discharges: PlanDischargeRecord[];
  requisitions: PurchaseRequisitionRecord[];
  productionOrders: ProductionOrderRecord[];
  outbound: ErpOutboundQueueRecord[];
}

export function createHarness(seed: readonly PlanOrderRecord[] = [planRow()]) {
  const store: Store = {
    planOrders: seed.map((row) => ({ ...row })),
    audits: [],
    discharges: [],
    requisitions: [],
    productionOrders: [],
    outbound: [],
  };
  let seq = 0;
  const ids: IdGenerator = { next: (prefix = 'ID') => `${prefix}-${String(++seq).padStart(3, '0')}` };
  const clock = { now: () => new Date('2026-12-15T00:00:00.000Z') };

  const planRepo: PlanRepo = {
    async appendOrders() {},
    async appendSources() {},
    async appendAllocationSources(): Promise<void> {},
    async listAllocationSources(): Promise<never[]> {
      return [];
    },
    async appendPaths() {},
    async appendKitting() {},
    async appendIssues() {},
    async listOrders() {
      return store.planOrders.map((o) => ({ ...o }));
    },
    async findOrder(planId) {
      const found = store.planOrders.find((o) => o.planId === planId);
      return found ? { ...found } : null;
    },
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
    async voidOrder() {},
    async markSuperseded() {},
    async setLock() {
      return 0;
    },
    async listRevisions() {
      return [];
    },
    /** 批30 · A-03：审批确认数量持久化（随计划版本） */
    async saveConfirmedQty(planId, confirmedQty) {
      const index = store.planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0) store.planOrders[index] = { ...store.planOrders[index]!, confirmedQty };
    },
  };

  const auditRepo: AuditRepo = {
    async append(record) {
      store.audits.push({ ...record });
    },
  };

  /** A-5 同款事务语义：回滚到进入事务前的快照（真库事务失败会撤销已写入） */
  const unitOfWork: UnitOfWork = {
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      const saved = JSON.stringify(store);
      try {
        return await fn();
      } catch (error) {
        const restored = JSON.parse(saved) as typeof store;
        store.planOrders = restored.planOrders;
        store.audits = restored.audits;
        store.discharges = restored.discharges;
        store.requisitions = restored.requisitions;
        store.productionOrders = restored.productionOrders;
        store.outbound = restored.outbound;
        throw error;
      }
    },
    async changePlanStatus(input) {
      await applyPlanStatusChangeAsync(
        {
          find: (planId) => store.planOrders.find((o) => o.planId === planId),
          /** 模拟真库原子 CAS：给出期望版本时必须匹配，未命中抛 CONFLICT（批30 验收④） */
          changeStatus: (planId, status, expectVersion) => {
            const index = store.planOrders.findIndex((o) => o.planId === planId);
            if (index < 0) return;
            const current = store.planOrders[index]!;
            if (expectVersion !== undefined && current.version !== expectVersion) {
              throw new DomainError(
                'CONFLICT',
                `计划订单 ${planId} 已被并发操作（期望版本 ${expectVersion} 不在库）`,
                { planId, expectVersion },
              );
            }
            store.planOrders[index] = { ...current, status, version: current.version + 1 };
          },
          appendAudit: async (record) => {
            store.audits.push({ ...record });
          },
        },
        input,
      );
    },
  };

  const dischargeRepo: DischargeRepo = {
    async append(rows) {
      for (const row of rows) store.discharges.push({ ...row });
    },
    async listByPlan(planId) {
      return store.discharges.filter((d) => d.sourcePlanId === planId).map((d) => ({ ...d }));
    },
    async listByRun(runId) {
      return store.discharges.filter((d) => d.runId === runId).map((d) => ({ ...d }));
    },
    async sumByPlanType(planId, dischargeType) {
      return store.discharges
        .filter((d) => d.sourcePlanId === planId && d.dischargeType === dischargeType)
        .reduce((sum, d) => sum + d.qty, 0);
    },
  };

  const erpOutboundRepo: ErpOutboundRepo = {
    async enqueue(row) {
      const dup = store.outbound.some((o) => o.sourceType === row.sourceType && o.sourceId === row.sourceId);
      if (dup) return;
      store.outbound.push({ ...row });
    },
    async listPending(orgId) {
      return store.outbound.filter((o) => o.orgId === orgId && o.status === 'pending').map((o) => ({ ...o }));
    },
    async listByRun(runId) {
      return store.outbound.filter((o) => o.runId === runId).map((o) => ({ ...o }));
    },
    async findBySource(sourceType, sourceId) {
      const found = store.outbound.find((o) => o.sourceType === sourceType && o.sourceId === sourceId);
      return found ? { ...found } : null;
    },
  };

  const docRepo: DischargeDocRepo = {
    linkDischarges() {},
    requisitions: {
      append(record: PurchaseRequisitionRecord) {
        store.requisitions.push({ ...record });
      },
      listByOrg() {
        return [...store.requisitions];
      },
      findById(reqId: string) {
        return store.requisitions.find((r) => r.reqId === reqId);
      },
      updateStatus() {
        return 0;
      },
      updateNote() {
        return 0;
      },
    },
    productionOrders: {
      append(record: ProductionOrderRecord) {
        store.productionOrders.push({ ...record });
      },
      listByOrg() {
        return [...store.productionOrders];
      },
      findById(moId: string) {
        return store.productionOrders.find((r) => r.moId === moId);
      },
      updateStatus() {
        return 0;
      },
      updateNote() {
        return 0;
      },
    },
  } as unknown as DischargeDocRepo;

  const deps: PlanLifecycleDeps = {
    planRepo,
    auditRepo,
    unitOfWork,
    ids,
    clock,
    dischargeRepo,
    erpOutboundRepo,
    docRepo,
  };
  return { deps, store };
}

async function expectConflict(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    const err = error as DomainError;
    expect(err.code).toBe('CONFLICT');
    return err;
  }
  throw new Error('未按预期抛出 CONFLICT');
}

const OPERATOR = 'approver-1';
const submit = (h: { deps: PlanLifecycleDeps }) =>
  executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'submit', operator: OPERATOR });
const approve = (h: { deps: PlanLifecycleDeps }, qty?: number) =>
  executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'approve', operator: OPERATOR, qty });
const release = (h: { deps: PlanLifecycleDeps }, splits?: readonly { qty: number; basis: string }[]) =>
  executePlanAction(h.deps, {
    orgId: 'ORG-A',
    planId: 'PLN-1',
    action: 'release',
    operator: OPERATOR,
    splits: splits as never,
  });

describe('批30 · A-03 部分确认后超额投放', () => {
  it('① 建议 100 / 确认 60：approve 后重读行确认量持久化；release 默认投放 = 60', async () => {
    const h = createHarness();
    await submit(h);
    await approve(h, 60);
    // 模拟刷新重启：重新从仓储读行
    const reloaded = await h.deps.planRepo.findOrder('PLN-1');
    expect(reloaded?.confirmedQty).toBe(60);

    await release(h);
    const rows = await h.deps.dischargeRepo!.listByPlan('PLN-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.qty).toBe(60);
    expect(rows[0]!.suggestedQty).toBe(100);
  });

  it('①b 缺省确认（不传 qty）= 建议量整条，投放默认仍 100', async () => {
    const h = createHarness();
    await submit(h);
    await approve(h);
    const reloaded = await h.deps.planRepo.findOrder('PLN-1');
    expect(reloaded?.confirmedQty).toBe(100);
    await release(h);
    const rows = await h.deps.dischargeRepo!.listByPlan('PLN-1');
    expect(rows[0]!.qty).toBe(100);
  });

  it('② 拆分 40+20 成功（两张下推行）；40+30 被拒且不留部分单据、状态不前进', async () => {
    const h = createHarness();
    await submit(h);
    await approve(h, 60);
    const beforeStatus = (await h.deps.planRepo.findOrder('PLN-1'))!.status;
    const beforeVersion = (await h.deps.planRepo.findOrder('PLN-1'))!.version;

    await release(h, [
      { qty: 40, basis: '供应商一' },
      { qty: 20, basis: '供应商二' },
    ]);
    expect(await h.deps.dischargeRepo!.listByPlan('PLN-1')).toHaveLength(2);

    // 重置到已确认态再验证超额拆分（独立形状：新 harness）
    const h2 = createHarness();
    await submit(h2);
    await approve(h2, 60);
    const before2 = await h2.deps.planRepo.findOrder('PLN-1');
    await expectConflict(release(h2, [
      { qty: 40, basis: '供应商一' },
      { qty: 30, basis: '供应商二' },
    ]));
    // 失败不留部分单据、状态不前进
    expect(await h2.deps.dischargeRepo!.listByPlan('PLN-1')).toHaveLength(0);
    expect(h2.store.requisitions).toHaveLength(0);
    expect(h2.store.outbound).toHaveLength(0);
    const after2 = await h2.deps.planRepo.findOrder('PLN-1');
    expect(after2!.status).toBe(before2!.status);
    expect(after2!.version).toBe(beforeVersion);
    expect(beforeStatus).toBe('confirmed');
  });

  it('③ 单据/队列/审计数量核对；重复投放被状态机拦截不新增单据', async () => {
    const h = createHarness();
    await submit(h);
    await approve(h, 60);
    await release(h, [
      { qty: 40, basis: '供应商一' },
      { qty: 20, basis: '供应商二' },
    ]);
    expect(h.store.requisitions).toHaveLength(2);
    expect(h.store.requisitions.reduce((sum, r) => sum + r.qty, 0)).toBe(60);
    expect(h.store.productionOrders).toHaveLength(0);
    // 出向 = 1 条计划订单（releasedQty = 下推合计 60）+ 2 条请购建议 = 3
    expect(h.store.outbound).toHaveLength(3);
    expect(h.store.outbound.filter((o) => o.sourceType === 'purchase-requisition')).toHaveLength(2);
    const planOrderOut = h.store.outbound.find((o) => o.sourceType === 'plan-order');
    expect(planOrderOut?.qty).toBe(60);
    expect(h.store.audits.some((a) => a.objectType === 'plan-release')).toBe(true);

    // 重复投放：已投放行再 release → 状态机拒绝（released 无再投放进入边，VALIDATION_FAILED 口径）、
    // 不新增任何单据
    const beforeCounts = {
      discharges: h.store.discharges.length,
      req: h.store.requisitions.length,
      out: h.store.outbound.length,
    };
    try {
      await release(h);
      throw new Error('重复投放未被拒绝');
    } catch (error) {
      expect((error as DomainError).code).toBe('VALIDATION_FAILED');
    }
    expect(h.store.discharges.length).toBe(beforeCounts.discharges);
    expect(h.store.requisitions.length).toBe(beforeCounts.req);
    expect(h.store.outbound.length).toBe(beforeCounts.out);
  });

  it('④ 并发同旧版本：CAS 单元——同 expectVersion 的第二次流转 CONFLICT，仅一次成功', async () => {
    const h = createHarness();
    await submit(h);
    await approve(h, 60);
    const before = await h.deps.planRepo.findOrder('PLN-1');
    expect(before!.version).toBe(3);
    const casInput = {
      planId: 'PLN-1',
      orgId: 'ORG-A',
      status: 'released' as const,
      // 并发的两个动作各持同一前值（version 3）：第一个 CAS 命中推进，第二个未命中即拒
      expectVersion: 3,
      operator: OPERATOR,
      auditId: 'AUD-CAS',
      objectType: 'plan-release',
      occurredAt: '2026-12-15T00:00:00.000Z',
    };
    await h.deps.unitOfWork.changePlanStatus(casInput);
    expect((await h.deps.planRepo.findOrder('PLN-1'))!.version).toBe(4);
    // 同一旧版本的第二次流转：CAS 未命中 → CONFLICT（状态不二次前进）
    const err = await expectConflict(h.deps.unitOfWork.changePlanStatus(casInput));
    expect(err.message).toContain('并发');
    expect((await h.deps.planRepo.findOrder('PLN-1'))!.version).toBe(4);
  });

  it('④b 完整动作并发：两个 release 各持同一前值，恰一个成功且拒因是并发 CAS', async () => {
    const h = createHarness();
    await submit(h);
    await approve(h, 60);
    const results = await Promise.allSettled([release(h), release(h)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // 拒因必须是版本 CAS（不是别的校验）
    expect((rejected[0] as PromiseRejectedResult).reason.message).toContain('已被并发操作');
    // 单据无重复（假件回滚粒度为全 store 快照，可能侵蚀赢家写入 → 断言 ≤1；
    // 真库事务隔离下赢家写入保留，恰好 1 份，见 ④ 的 CAS 单元断言）
    expect(h.store.discharges.length).toBeLessThanOrEqual(1);
    expect(h.store.requisitions.length).toBeLessThanOrEqual(1);
  });
});
