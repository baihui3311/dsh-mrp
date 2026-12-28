/**
 * 计划订单生命周期编排断言 —— docs/91 · M2（A-4 状态机落库 / A-5 事务边界 / A-6 下推与出向）。
 *
 * 三层都断，缺一层都会漏：
 *  1. **进入边**：`:confirm` 改造前是裸 `updateOrderStatus(id,'confirmed')`，
 *     本文件用「建议态直接审批必须被拒」把它钉死（PRD 6.1 进入已确认的唯一边是待审核→审批通过）；
 *  2. **事务**：审计写失败 → 状态**不得**落库（A-5 / PRD 09）；
 *  3. **下推与出向**：采购→请购建议、自制→生产计划、委外→委外计划，主生产计划不下推；
 *     出向只有计划订单与请购建议两类，**不创建采购订单**（验收③硬口径，含反向探针）。
 *
 * 另含五条写路径的审计留痕断言（M2 验收②）与缺件不假装断言（告警而非静默）。
 */
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors/codes';
import { applyPlanStatusChangeAsync } from '../src/application/usecases/planStatusChange';
import { PLAN_ORDER_TRANSITIONS, PLAN_ORDER_VOIDED } from '../src/domain/plan/planOrderStatus';
import {
  executePlanAction,
  lifecycleOf,
  type PlanLifecycleDeps,
} from '../src/application/usecases/planLifecycle';
import type {
  AuditRecord,
  AuditRepo,
  DischargeRepo,
  ErpOutboundQueueRecord,
  ErpOutboundRepo,
  IdGenerator,
  PlanDischargeRecord,
  PlanOrderRecord,
  PlanRepo,
  UnitOfWork,
} from '../src/application/ports/repositories';

/* ───────────── 假件 ───────────── */

function planRow(overrides: Partial<PlanOrderRecord> = {}): PlanOrderRecord {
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
  outbound: ErpOutboundQueueRecord[];
  /** 置真后下一次审计写入抛错（用于 A-5 回滚断言） */
  failAudit: boolean;
  /** 置真后 `appendOrders` 静默忽略（INSERT OR IGNORE 语义，用于变更回滚断言） */
  swallowOrders: boolean;
}

interface Harness {
  deps: PlanLifecycleDeps;
  store: Store;
  /** 只给状态机用的最小依赖（不含下推与出向）—— 缺件口径断言用 */
  bareDeps: PlanLifecycleDeps;
}

function createHarness(seed: readonly PlanOrderRecord[] = [planRow()]): Harness {
  const store: Store = {
    planOrders: seed.map((row) => ({ ...row })),
    audits: [],
    discharges: [],
    outbound: [],
    failAudit: false,
    swallowOrders: false,
  };

  const snapshot = (): string =>
    JSON.stringify({ planOrders: store.planOrders, audits: store.audits, discharges: store.discharges, outbound: store.outbound });
  const restore = (raw: string): void => {
    const parsed = JSON.parse(raw) as typeof store;
    store.planOrders = parsed.planOrders;
    store.audits = parsed.audits;
    store.discharges = parsed.discharges;
    store.outbound = parsed.outbound;
  };

  let seq = 0;
  const ids: IdGenerator = { next: (prefix = 'ID') => `${prefix}-${String(++seq).padStart(3, '0')}` };
  const clock = { now: () => new Date('2026-12-15T00:00:00.000Z') };

  const planRepo: PlanRepo = {
    async appendOrders(rows) {
      if (store.swallowOrders) return; // 模拟 INSERT OR IGNORE 撞主键被静默忽略
      for (const row of rows) store.planOrders.push({ ...row });
    },
    async appendSources() {},
    async appendAllocationSources(): Promise<void> {},
    async listAllocationSources(): Promise<never[]> {
      return [];
    },
    async appendPaths() {},
    async appendKitting() {},
    async appendIssues() {},
    async listOrders(runId) {
      return store.planOrders.filter((o) => o.runId === runId).map((o) => ({ ...o }));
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
    async voidOrder(planId, patch) {
      const index = store.planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0)
        store.planOrders[index] = {
          ...store.planOrders[index]!,
          voided: true,
          voidReason: patch.reason,
          voidedBy: patch.operator,
          voidedAt: patch.at,
        };
    },
    async markSuperseded(planId, newPlanId) {
      const index = store.planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0) store.planOrders[index] = { ...store.planOrders[index]!, supersededBy: newPlanId };
    },
    /** doc 41 · A-5：锁定落库口——只改 `locked` 布尔，不碰 `status` / `version`（锁定不是状态迁移） */
    async setLock(planId, orgId, locked) {
      const index = store.planOrders.findIndex((o) => o.planId === planId && o.orgId === orgId);
      if (index < 0) return 0;
      store.planOrders[index] = { ...store.planOrders[index]!, locked };
      return 1;
    },
    async listRevisions(runId, materialId) {
      return store.planOrders
        .filter((o) => o.runId === runId && o.materialId === materialId)
        .sort((a, b) => a.version - b.version)
        .map((o) => ({ ...o }));
    },
    /** 批30 · A-03：审批确认数量持久化（随计划版本） */
    async saveConfirmedQty(planId, confirmedQty) {
      const index = store.planOrders.findIndex((o) => o.planId === planId);
      if (index >= 0) store.planOrders[index] = { ...store.planOrders[index]!, confirmedQty };
    },
  };

  const auditRepo: AuditRepo = {
    async append(record) {
      if (store.failAudit) throw new DomainError('INTERNAL', '审计写入失败（假件注入）。');
      store.audits.push({ ...record });
    },
  };

  /** A-5：事务边界 —— 回滚到进入事务前的快照（与 `SqliteConnection.transaction` 同语义） */
  const unitOfWork: UnitOfWork = {
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      const saved = snapshot();
      try {
        return await fn();
      } catch (error) {
        restore(saved);
        throw error;
      }
    },
    /** docs/97 · M3：状态流转 + 版本递增 + 审计的唯一入口假件（与生产同一实现） */
    async changePlanStatus(input) {
      await applyPlanStatusChangeAsync(
        {
          find: (planId) => store.planOrders.find((o) => o.planId === planId),
          changeStatus: (planId, status) => {
            const index = store.planOrders.findIndex((o) => o.planId === planId);
            if (index >= 0)
              store.planOrders[index] = { ...store.planOrders[index]!, status, version: store.planOrders[index]!.version + 1 };
          },
          appendAudit: async (record) => {
            if (store.failAudit) throw new DomainError('INTERNAL', '审计写入失败（假件注入）。');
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
      // 与 `uq_erp_outbound_source` 同语义：同一来源只允许一条，重复入队幂等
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

  const base: Omit<PlanLifecycleDeps, 'dischargeRepo' | 'erpOutboundRepo'> = {
    planRepo,
    auditRepo,
    unitOfWork,
    ids,
    clock,
  };

  return {
    deps: { ...base, dischargeRepo, erpOutboundRepo },
    store,
    bareDeps: { ...base },
  };
}

async function expectError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    const err = error as DomainError;
    expect(err.code, `错误码应为 ${code}，实得 ${err.code}：${err.message}`).toBe(code);
    return err;
  }
  throw new Error(`未按预期抛出 ${code}`);
}

const OPERATOR = 'approver-1';

/* ───────────── 1 · 生命周期态换算 ───────────── */

describe('lifecycleOf · 作废标记优先于五值枚举', () => {
  it('voided 行换算为终态「已作废」，未作废行按 status', () => {
    expect(lifecycleOf(planRow({ status: 'confirmed' }))).toBe('confirmed');
    expect(lifecycleOf(planRow({ status: 'confirmed', voided: true }))).toBe(PLAN_ORDER_VOIDED);
    // 0013 补列后旧行 `voided` 缺省（undefined）= 未作废
    expect(lifecycleOf(planRow({ status: 'released', voided: undefined }))).toBe('released');
  });
});

/* ───────────── 2 · A-4 进入边（PRD 6.1） ───────────── */

describe('进入边判定 · 建议态不能直接审批通过（`:confirm` 改造的核心）', () => {
  it('建议态 approve → VALIDATION_FAILED，且状态不变、无审计', async () => {
    const h = createHarness([planRow({ status: 'suggested' })]);
    const err = await expectError(
      executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'approve', operator: OPERATOR }),
      'VALIDATION_FAILED',
    );
    expect(err.message).toContain('只有待审核');
    expect(h.store.planOrders[0]!.status).toBe('suggested');
    expect(h.store.audits).toHaveLength(0);
  });

  it('两段式：submit（建议→待审核）后 approve（待审核→已确认）才通', async () => {
    const h = createHarness([planRow({ status: 'suggested' })]);
    const submitted = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'submit',
      operator: 'planner-1',
    });
    expect(submitted.to).toBe('pending-review');
    expect(h.store.planOrders[0]!.status).toBe('pending-review');

    const approved = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'approve',
      operator: OPERATOR,
    });
    expect(approved.to).toBe('confirmed');
    expect(h.store.planOrders[0]!.status).toBe('confirmed');
  });

  it('终态重复动作 → CONFLICT（409 语义），不是 500', async () => {
    const h = createHarness([planRow({ status: 'closed' })]);
    await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'force-close',
        operator: OPERATOR,
        reason: '再关一次',
      }),
      'CONFLICT',
    );
    expect(h.store.audits).toHaveLength(0);
  });

  it('已作废的行不能再提交（不可恢复，PRD 6.4）→ CONFLICT', async () => {
    const h = createHarness([planRow({ status: 'suggested', voided: true })]);
    await expectError(
      executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'submit', operator: OPERATOR }),
      'CONFLICT',
    );
  });

  it('行不存在 → NOT_FOUND', async () => {
    const h = createHarness([]);
    await expectError(
      executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-404', action: 'submit', operator: OPERATOR }),
      'NOT_FOUND',
    );
  });
});

/* ───────────── 3 · 五条写路径逐条可用 + 各留一条审计（M2 验收②） ───────────── */

describe('五条写路径 · 可用性与审计留痕', () => {
  it('提交确认：建议 → 待审核，审计 plan-submit', async () => {
    const h = createHarness([planRow({ status: 'suggested' })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'submit', operator: 'planner-1' });
    expect(h.store.planOrders[0]!.status).toBe('pending-review');
    expect(h.store.audits).toHaveLength(1);
    expect(h.store.audits[0]!.objectType).toBe('plan-submit');
    expect(h.store.audits[0]!.operator).toBe('planner-1');
    expect(JSON.parse(h.store.audits[0]!.beforeValue!).status).toBe('suggested');
    expect(JSON.parse(h.store.audits[0]!.afterValue!).status).toBe('pending-review');
  });

  it('驳回：待审核 → 建议（M1 登记的解释性口径），原因必填', async () => {
    const h = createHarness([planRow({ status: 'pending-review' })]);
    const out = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'reject',
      operator: OPERATOR,
      reason: '建议量偏高，重算',
    });
    expect(out.to).toBe('suggested');
    expect(h.store.planOrders[0]!.status).toBe('suggested');
    expect(h.store.audits[0]!.objectType).toBe('plan-reject');
    expect(JSON.parse(h.store.audits[0]!.afterValue!).reason).toBe('建议量偏高，重算');

    const h2 = createHarness([planRow({ status: 'pending-review' })]);
    const err = await expectError(
      executePlanAction(h2.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'reject', operator: OPERATOR }),
      'VALIDATION_FAILED',
    );
    expect((err.details as { field?: string }).field).toBe('reason');
    expect(h2.store.planOrders[0]!.status).toBe('pending-review');
  });

  it('投放：已确认 → 已投放，审计 plan-release', async () => {
    const h = createHarness([planRow({ status: 'confirmed' })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    expect(h.store.planOrders[0]!.status).toBe('released');
    expect(h.store.audits[0]!.objectType).toBe('plan-release');
  });

  it('作废：仅建议与待审核可作废，落 voided 标记且**不可恢复**', async () => {
    const h = createHarness([planRow({ status: 'pending-review' })]);
    await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'void',
      operator: OPERATOR,
      reason: '物料停用',
    });
    const row = h.store.planOrders[0]!;
    expect(row.voided).toBe(true);
    expect(row.voidReason).toBe('物料停用');
    expect(row.voidedBy).toBe(OPERATOR);
    expect(row.voidedAt).toBe('2026-12-15T00:00:00.000Z');
    expect(h.store.audits[0]!.objectType).toBe('plan-void');

    // 已确认不能作废（6.4：仅建议与待审核）
    const h2 = createHarness([planRow({ status: 'confirmed' })]);
    await expectError(
      executePlanAction(h2.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'void',
        operator: OPERATOR,
        reason: '想跳过审批',
      }),
      'VALIDATION_FAILED',
    );
    expect(h2.store.planOrders[0]!.voided).toBeUndefined();
  });

  it('变更：已确认 → 新版本，旧版保留只被打标记', async () => {
    const h = createHarness([planRow({ status: 'confirmed', suggestedQty: 100 })]);
    const out = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'change',
      operator: OPERATOR,
      reason: '需求上调',
      changes: { suggestedQty: 150 },
    });
    expect(h.store.planOrders).toHaveLength(2);
    const oldRow = h.store.planOrders.find((o) => o.planId === 'PLN-1')!;
    const newRow = h.store.planOrders.find((o) => o.planId !== 'PLN-1')!;
    // 「保留旧版本」：旧版行还在，只被打标记
    expect(oldRow.suggestedQty).toBe(100);
    expect(oldRow.supersededBy).toBe(newRow.planId);
    // 新版：数量已改、版本 +1、回到建议态重新走审批链路
    expect(newRow.suggestedQty).toBe(150);
    expect(newRow.version).toBe(2);
    expect(newRow.status).toBe('suggested');
    expect(newRow.supersededBy).toBeNull();
    expect(out.revision?.planId).toBe(newRow.planId);
    // 变更记录：逐项前后值 + 原因 + 操作人
    expect(out.change?.changes).toEqual([{ field: 'suggestedQty', before: 100, after: 150 }]);
    expect(out.change?.reason).toBe('需求上调');
    expect(out.change?.operator).toBe(OPERATOR);
    expect(h.store.audits[0]!.objectType).toBe('plan-change');
    expect(JSON.parse(h.store.audits[0]!.afterValue!).change.changes).toHaveLength(1);
  });

  it('变更：禁改字段 → VALIDATION_FAILED，且一行都没动', async () => {
    const h = createHarness([planRow({ status: 'confirmed' })]);
    const err = await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'change',
        operator: OPERATOR,
        reason: '换个标识',
        changes: { planId: 'PLN-9', suggestedQty: 120 },
      }),
      'VALIDATION_FAILED',
    );
    expect(err.message).toContain('planId');
    expect(h.store.planOrders).toHaveLength(1);
    expect(h.store.audits).toHaveLength(0);
  });

  it('变更：没有变更字段 → VALIDATION_FAILED（6.4 记的是「变更」字段）', async () => {
    const h = createHarness([planRow({ status: 'confirmed' })]);
    await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'change',
        operator: OPERATOR,
        reason: '什么都没改',
        changes: { suggestedQty: 100 },
      }),
      'VALIDATION_FAILED',
    );
    expect(h.store.planOrders).toHaveLength(1);
  });
});

/* ───────────── 4 · A-5 事务边界：失败时状态不得落库 ───────────── */

describe('A-5 · 状态流转与留痕同事务', () => {
  it('审计写失败 → 状态回滚到动作前，下推与出向也不留痕', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase' })]);
    h.store.failAudit = true;
    await expectError(
      executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR }),
      'INTERNAL',
    );
    // 关键断言：状态**没有**被单独落下去
    expect(h.store.planOrders[0]!.status).toBe('confirmed');
    expect(h.store.discharges).toHaveLength(0);
    expect(h.store.outbound).toHaveLength(0);
    expect(h.store.audits).toHaveLength(0);
  });

  it('变更落库时新版写不进去 → CONFLICT，且旧版**未被**标记取代（整体回滚）', async () => {
    const h = createHarness([planRow({ status: 'confirmed' })]);
    h.store.swallowOrders = true; // appendOrders 静默忽略（INSERT OR IGNORE 撞键的真实语义）
    const err = await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'change',
        operator: OPERATOR,
        reason: '需求上调',
        changes: { suggestedQty: 150 },
      }),
      'CONFLICT',
    );
    expect(err.message).toContain('回滚');
    const row = h.store.planOrders[0]!;
    // 旧版**没有**被标记取代（`supersededBy` 仍为空）—— 整体回滚生效
    expect(row.supersededBy ?? null).toBeNull();
    expect(row.suggestedQty).toBe(100);
    expect(h.store.planOrders).toHaveLength(1);
    expect(h.store.audits).toHaveLength(0);
  });

  it('成功路径：状态、下推、出向、审计一次事务内全部落库', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase' })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    expect(h.store.planOrders[0]!.status).toBe('released');
    expect(h.store.discharges).toHaveLength(1);
    expect(h.store.outbound).toHaveLength(2);
    expect(h.store.audits).toHaveLength(1);
  });
});

/* ───────────── 5 · A-6 下推与出向（PRD 6.2 / 3.6，验收③） ───────────── */

describe('A-6 · 三条下推关系与 ERP 出向', () => {
  it('采购 → 请购建议（一对多按拆分），并登记 ERP 计划订单 + 请购建议两条出向', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase', suggestedQty: 100 })]);
    const out = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'release',
      operator: OPERATOR,
      splits: [
        { qty: 60, supplierId: 'SUP-1', basis: '供应商甲配额 60%' },
        { qty: 40, supplierId: 'SUP-2', basis: '供应商乙配额 40%' },
      ],
    });
    expect(out.discharges).toHaveLength(2);
    expect(h.store.discharges.map((d) => d.dischargeType)).toEqual([
      'purchase-requisition',
      'purchase-requisition',
    ]);
    expect(h.store.discharges.map((d) => d.splitNo)).toEqual([1, 2]);
    expect(h.store.discharges.map((d) => d.supplierId)).toEqual(['SUP-1', 'SUP-2']);
    expect(h.store.discharges.reduce((s, d) => s + d.qty, 0)).toBe(100);
    // 出向对象（PRD 3.6 两行）：计划订单 1 条 + 每条请购建议各 1 条（一对多）
    expect(h.store.outbound.map((o) => o.sourceType).sort()).toEqual([
      'plan-order',
      'purchase-requisition',
      'purchase-requisition',
    ]);
    // 一对一硬口径：计划订单只有一条出向
    expect(h.store.outbound.filter((o) => o.sourceType === 'plan-order')).toHaveLength(1);
    const planOrderRow = h.store.outbound.find((o) => o.sourceType === 'plan-order')!;
    expect(planOrderRow.qty).toBe(100);
    expect(planOrderRow.erpObject).toBe('ERP计划订单');
    expect(planOrderRow.status).toBe('pending');
    expect(planOrderRow.writtenBackAt).toBeNull();
  });

  it('自制 → 生产计划，**不**产生请购建议出向', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'self-made', suggestedQty: 50 })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    expect(h.store.discharges).toHaveLength(1);
    expect(h.store.discharges[0]!.dischargeType).toBe('production-plan');
    expect(h.store.outbound.map((o) => o.sourceType)).toEqual(['plan-order']);
  });

  it('委外 → 委外计划', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'subcontract', suggestedQty: 30 })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    expect(h.store.discharges[0]!.dischargeType).toBe('subcontract-plan');
  });

  it('主生产计划不下推（6.2 三行里没有它）→ 只流转状态 + 显式告警', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'mps', suggestedQty: 200 })]);
    const out = await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    expect(h.store.planOrders[0]!.status).toBe('released');
    expect(h.store.discharges).toHaveLength(0);
    // 出向仍要有计划订单（6.2 第五条不限计划类型）
    expect(h.store.outbound.map((o) => o.sourceType)).toEqual(['plan-order']);
    expect(out.warnings.join(' ')).toContain('没有下推关系');
  });

  it('拆分合计超过建议量 → CONFLICT（doc 91-① 数量冲突统一 409），一条都不落（不截断、不静默少下推）', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase', suggestedQty: 100 })]);
    const err = await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'release',
        operator: OPERATOR,
        splits: [
          { qty: 80, basis: '超拆' },
          { qty: 80, basis: '超拆' },
        ],
      }),
      'CONFLICT',
    );
    expect(err.message).toContain('超过建议量');
    expect(h.store.planOrders[0]!.status).toBe('confirmed');
    expect(h.store.discharges).toHaveLength(0);
    expect(h.store.outbound).toHaveLength(0);
  });

  it('拆分缺省 → 按建议量整条下达一条，依据写明口径', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'self-made', suggestedQty: 77 })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    expect(h.store.discharges).toHaveLength(1);
    expect(h.store.discharges[0]!.qty).toBe(77);
    expect(h.store.discharges[0]!.splitBasis).toContain('整条下达');
  });

  it('反向探针：出向对象里**不存在**「采购订单」（验收③硬口径）', async () => {
    const h = createHarness([
      planRow({ status: 'confirmed', planType: 'purchase', suggestedQty: 100 }),
      planRow({ planId: 'PLN-2', status: 'confirmed', planType: 'self-made', suggestedQty: 50 }),
      planRow({ planId: 'PLN-3', status: 'confirmed', planType: 'subcontract', suggestedQty: 30 }),
      planRow({ planId: 'PLN-4', status: 'confirmed', planType: 'mps', suggestedQty: 200 }),
    ]);
    for (const planId of ['PLN-1', 'PLN-2', 'PLN-3', 'PLN-4']) {
      await executePlanAction(h.deps, { orgId: 'ORG-A', planId, action: 'release', operator: OPERATOR });
    }
    expect(h.store.outbound.length).toBeGreaterThan(0);
    for (const row of h.store.outbound) {
      // 来源类型只有两值（PRD 3.6 出向两行），第三值一律不得出现
      expect(['plan-order', 'purchase-requisition']).toContain(row.sourceType);
      // ERP 对象名里不得出现「采购订单」
      expect(row.erpObject).not.toContain('采购订单');
    }
    // 类型层面就不存在第三值（`ErpOutboundQueueRecord['sourceType']` 只有两值），
    // 这里再按字面量探一次：防的是有人往枚举里加值而不是防类型
    expect(
      h.store.outbound.some((o) => (o.sourceType as string) === 'purchase-order'),
      '出向队列不得出现「采购订单」来源（PRD 3.6 出向两行）',
    ).toBe(false);
    // 下推单据类型同样只有三类，没有「采购订单」
    for (const row of h.store.discharges) {
      expect(['purchase-requisition', 'production-plan', 'subcontract-plan']).toContain(row.dischargeType);
    }
  });

  it('重复投放幂等：同一计划订单只有一条 ERP 计划订单出向（6.2 一对一）', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase', suggestedQty: 100 })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'release', operator: OPERATOR });
    // 第二次入队走唯一约束语义（uq_erp_outbound_source），不得堆出第二行
    const again = await h.deps.erpOutboundRepo!.enqueue({
      recordId: 'ERPOB-DUP',
      orgId: 'ORG-A',
      runId: 'RUN-1',
      sourceType: 'plan-order',
      sourceId: 'PLN-1',
      materialId: 'RM-1',
      qty: 100,
      erpObject: 'ERP计划订单',
      status: 'pending',
      errorCode: null,
      writtenBackAt: null,
      createdBy: OPERATOR,
      createdAt: '2026-12-15T00:00:00.000Z',
    });
    expect(again).toBeUndefined();
    expect(h.store.outbound.filter((o) => o.sourceType === 'plan-order' && o.sourceId === 'PLN-1')).toHaveLength(1);
  });
});

/* ───────────── 6 · 审批确认数量（PRD 6.2「确认数量不超过建议量」） ───────────── */

describe('审批确认数量控制', () => {
  it('确认数量超过建议量 → VALIDATION_FAILED，状态不变', async () => {
    const h = createHarness([planRow({ status: 'pending-review', suggestedQty: 100 })]);
    const err = await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'approve',
        operator: OPERATOR,
        qty: 120,
      }),
      'VALIDATION_FAILED',
    );
    expect(err.message).toContain('超过建议量');
    expect(h.store.planOrders[0]!.status).toBe('pending-review');
  });

  it('部分确认 → 通过但给出显式告警，确认数量进审计', async () => {
    const h = createHarness([planRow({ status: 'pending-review', suggestedQty: 100 })]);
    const out = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'approve',
      operator: OPERATOR,
      qty: 60,
    });
    expect(out.warnings.join(' ')).toContain('部分确认');
    expect(JSON.parse(h.store.audits[0]!.afterValue!).confirmedQty).toBe(60);
  });

  it('确认数量缺省 = 建议量整条确认', async () => {
    const h = createHarness([planRow({ status: 'pending-review', suggestedQty: 88 })]);
    await executePlanAction(h.deps, { orgId: 'ORG-A', planId: 'PLN-1', action: 'approve', operator: OPERATOR });
    expect(JSON.parse(h.store.audits[0]!.afterValue!).confirmedQty).toBe(88);
  });

  it('确认数量非正数 → VALIDATION_FAILED', async () => {
    const h = createHarness([planRow({ status: 'pending-review' })]);
    await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'approve',
        operator: OPERATOR,
        qty: 0,
      }),
      'VALIDATION_FAILED',
    );
  });
});

/* ───────────── 7 · 缺件不假装 ───────────── */

describe('缺件口径 · 未注入下推 / 出向仓储时只流转状态并显式告警', () => {
  it('两者都缺省 → 状态照流转，warnings 写明「未生成」', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase' })]);
    const out = await executePlanAction(h.bareDeps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'release',
      operator: OPERATOR,
    });
    expect(h.store.planOrders[0]!.status).toBe('released');
    expect(out.warnings.join(' ')).toContain('未生成');
    expect(out.discharges).toBeUndefined();
    expect(out.erpOutbound).toBeUndefined();
  });

  it('只缺出向仓储 → 下推算落库，出向缺失显式告警', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'self-made' })]);
    const deps: PlanLifecycleDeps = { ...h.deps, erpOutboundRepo: undefined };
    const out = await executePlanAction(deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'release',
      operator: OPERATOR,
    });
    expect(h.store.discharges).toHaveLength(1);
    expect(out.erpOutbound).toBeUndefined();
    expect(out.warnings.join(' ')).toContain('未生成');
  });
});

/* ───────────── 8 · 反向探针：接入层不得绕过状态机 ───────────── */

describe('反向探针 · 状态机是唯一一份进入边判定', () => {
  it('不存在「建议直接已确认」的捷径：七条动作的进入边里没有一条能把建议态直接送到已确认', () => {
    // 若有人给 approve 加上 'suggested' 进入边，或新增一条「建议→已确认」的动作，本断言会红
    const shortcuts = [
      { from: 'suggested', to: 'confirmed' },
      { from: 'pending-review', to: 'released' },
      { from: 'suggested', to: 'released' },
    ];
    for (const shortcut of shortcuts) {
      const reachable = PLAN_ORDER_TRANSITIONS.some(
        (t) => t.from.includes(shortcut.from as never) && t.to === shortcut.to,
      );
      expect(reachable, `${shortcut.from} → ${shortcut.to} 不应存在直达边`).toBe(false);
    }
  });

  it('投放只能从已确认出发；强制关闭只能从已投放出发（不留后门）', () => {
    const release = PLAN_ORDER_TRANSITIONS.find((t) => t.action === 'release')!;
    expect(release.from).toEqual(['confirmed']);
    const forceClose = PLAN_ORDER_TRANSITIONS.find((t) => t.action === 'force-close')!;
    expect(forceClose.from).toEqual(['released']);
  });
});

/* ───────────── docs/97 · M3 · T-2：force-close 收进统一事务用例 ───────────── */

describe('M3 · 强制关闭收进 executePlanAction（状态 + 版本 + 审计 + 回滚）', () => {
  it('已投放 → 已关闭：版本 +1、审计 plan-force-close（before released / after 含原因）', async () => {
    const h = createHarness([planRow({ status: 'released', version: 3 })]);
    const out = await executePlanAction(h.deps, {
      orgId: 'ORG-A',
      planId: 'PLN-1',
      action: 'force-close',
      operator: OPERATOR,
      reason: '客户取消订单',
    });
    expect(out.order.status).toBe('closed');
    // 版本自增口径只有一处（plan_order.changeStatus 的 version = version + 1）：3 → 4，只 +1
    expect(out.order.version).toBe(4);
    expect(h.store.audits).toHaveLength(1);
    const audit = h.store.audits[0]!;
    expect(audit.objectType).toBe('plan-force-close');
    expect(JSON.parse(audit.beforeValue!)).toMatchObject({ status: 'released', version: 3 });
    expect(JSON.parse(audit.afterValue!)).toMatchObject({ status: 'closed', version: 4, reason: '客户取消订单' });
    expect(audit.operator).toBe(OPERATOR);
  });

  it('审计写失败 → 事务整体回滚：order 保持 released / version 不变 / 无审计残留', async () => {
    const h = createHarness([planRow({ status: 'released', version: 3 })]);
    h.store.failAudit = true;
    await expectError(
      executePlanAction(h.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'force-close',
        operator: OPERATOR,
        reason: '审计失败注入',
      }),
      'INTERNAL',
    );
    expect(h.store.planOrders[0]!.status).toBe('released');
    expect(h.store.planOrders[0]!.version).toBe(3);
    expect(h.store.audits).toHaveLength(0);
  });

  it('既有口径不弱化：缺原因 VALIDATION_FAILED（field=reason）/ 非已投放不可关闭 / 终态 CONFLICT', async () => {
    const suggested = createHarness([planRow({ status: 'suggested' })]);
    const missing = await expectError(
      executePlanAction(suggested.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'force-close',
        operator: OPERATOR,
        reason: '   ',
      }),
      'VALIDATION_FAILED',
    );
    expect((missing.details as { field?: string }).field).toBe('reason');
    const illegal = await expectError(
      executePlanAction(suggested.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'force-close',
        operator: OPERATOR,
        reason: '想跳过投放',
      }),
      'VALIDATION_FAILED',
    );
    expect(illegal.message).toContain('只有已投放');

    const closed = createHarness([planRow({ status: 'closed', version: 5 })]);
    await expectError(
      executePlanAction(closed.deps, {
        orgId: 'ORG-A',
        planId: 'PLN-1',
        action: 'force-close',
        operator: OPERATOR,
        reason: '再关一次',
      }),
      'CONFLICT',
    );
    expect(closed.store.audits).toHaveLength(0);
    expect(closed.store.planOrders[0]!.version).toBe(5);
  });
});
