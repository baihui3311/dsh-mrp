/**
 * 计划订单生命周期 · 接入层断言 —— docs/91 · M2（A-4 / A-5 / A-6）。
 *
 * 与 `packages/core/test/planLifecycle.test.ts` 分工：
 *  - 那边断**应用层**（进入边、事务回滚、数量控制、下推与出向）；
 *  - 这边断**接入层**：路由可达、请求体口径、权限位登记、错误码到 HTTP 语义的映射，
 *    以及两条「改造前会错、改造后必须对」的回归探针：
 *    ① 建议态直接 `:confirm` 必须被拒（改造前是裸 `updateOrderStatus(id,'confirmed')`，会一步跳到已确认）；
 *    ② 投放后出向队列里**不得出现采购订单**（PRD 3.6 出向两行 + 验收③硬口径）。
 *
 * 假件只给接入层要用的形状；业务规则不在这里重复断言（重复一份就会漂移）。
 */
import { describe, expect, it } from 'vitest';
import { buildRouter, type ServerDeps } from '../src/routes/index';
import { createRoleGuard } from '../src/middleware/roleGuard';
import { MRP_ROLE_RULES } from '../../../apps/personal/server/guardRules';
import { DomainError, applyPlanStatusChangeAsync, type User } from '@mrp/core';
import type { PlanOrderRecord } from '@mrp/core';
import type { RequestContext } from '../src/http/router';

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
    onHand: 0,
    inTransit: 0,
    allocated: 0,
    netRequirement: 100,
    safetyStock: 0,
    suggestedQty: 100,
    roundingBasis: '批量规则',
    demandDate: '2026-12-20',
    latestOrderDate: '2026-12-16',
    suggestedSupplierId: null,
    riskCode: null,
    status: 'suggested',
    version: 1,
    ...overrides,
  };
}

interface Harness {
  /** 暴露路由表：可达性断言用（未注册的路径 `match` 回 null） */
  router: ReturnType<typeof buildRouter>;
  call: (method: string, path: string, body?: unknown) => Promise<unknown>;
  store: {
    orders: PlanOrderRecord[];
    audits: { objectType: string; objectId: string; beforeValue: string | null; afterValue: string | null }[];
    discharges: { dischargeType: string; sourcePlanId: string; qty: number; splitNo: number }[];
    outbound: { sourceType: string; sourceId: string; qty: number; erpObject: string; status: string }[];
  };
  failAudit: () => void;
}

function createHarness(seed: readonly PlanOrderRecord[] = [planRow()]): Harness {
  const store: Harness['store'] = {
    orders: seed.map((o) => ({ ...o })),
    audits: [],
    discharges: [],
    outbound: [],
  };
  let failAudit = false;
  let seq = 0;

  const deps = {
    planRepo: {
      findOrder: async (planId: string) => store.orders.find((o) => o.planId === planId) ?? null,
      voidOrder: async (planId: string, patch: { reason: string; operator: string; at: string }) => {
        const index = store.orders.findIndex((o) => o.planId === planId);
        if (index >= 0)
          store.orders[index] = {
            ...store.orders[index]!,
            voided: true,
            voidReason: patch.reason,
            voidedBy: patch.operator,
            voidedAt: patch.at,
          };
      },
      markSuperseded: async (planId: string, newPlanId: string) => {
        const index = store.orders.findIndex((o) => o.planId === planId);
        if (index >= 0) store.orders[index] = { ...store.orders[index]!, supersededBy: newPlanId };
      },
      appendOrders: async (rows: readonly PlanOrderRecord[]) => {
        for (const row of rows) store.orders.push({ ...row });
      },
      /** 批30 · A-03：审批确认数量持久化（随计划版本） */
      saveConfirmedQty: async (planId: string, confirmedQty: number | null) => {
        const index = store.orders.findIndex((o) => o.planId === planId);
        if (index >= 0) store.orders[index] = { ...store.orders[index]!, confirmedQty };
      },
      listRevisions: async (runId: string, materialId: string) =>
        store.orders.filter((o) => o.runId === runId && o.materialId === materialId).map((o) => ({ ...o })),
      listOrders: async () => store.orders.map((o) => ({ ...o })),
      listSources: async () => [],
      listPaths: async () => [],
      listKitting: async () => [],
      listIssues: async () => [],
      appendSources: async () => {},
      appendPaths: async () => {},
      appendKitting: async () => {},
      appendIssues: async () => {},
    },
    auditRepo: {
      append: async (record: (typeof store.audits)[number]) => {
        if (failAudit) throw new DomainError('INTERNAL', '审计写入失败（假件注入）。');
        store.audits.push({ ...record });
      },
    },
    dischargeRepo: {
      append: async (rows: readonly { dischargeType: string; sourcePlanId: string; qty: number; splitNo: number }[]) => {
        for (const row of rows) store.discharges.push({ ...row });
      },
      listByPlan: async (planId: string) => store.discharges.filter((d) => d.sourcePlanId === planId),
      listByRun: async () => store.discharges,
      sumByPlanType: async () => 0,
    },
    erpOutboundRepo: {
      enqueue: async (row: (typeof store.outbound)[number]) => {
        if (store.outbound.some((o) => o.sourceType === row.sourceType && o.sourceId === row.sourceId)) return;
        store.outbound.push({ ...row });
      },
      listPending: async () => store.outbound,
      listByRun: async () => store.outbound,
      findBySource: async () => null,
    },
    unitOfWork: {
      transaction: async <T>(fn: () => Promise<T>): Promise<T> => {
        const saved = JSON.stringify(store);
        try {
          return await fn();
        } catch (error) {
          Object.assign(store, JSON.parse(saved));
          throw error;
        }
      },
      changePlanStatus: async (input: Parameters<ServerDeps['unitOfWork']['changePlanStatus']>[0]) => {
        await applyPlanStatusChangeAsync(
          {
            find: (planId: string) => store.orders.find((o) => o.planId === planId),
            changeStatus: (planId: string, status: PlanOrderRecord['status']) => {
              const index = store.orders.findIndex((o) => o.planId === planId);
              if (index >= 0)
                store.orders[index] = { ...store.orders[index]!, status, version: store.orders[index]!.version + 1 };
            },
            appendAudit: async (record) => {
              if (failAudit) throw new DomainError('INTERNAL', '审计写入失败（假件注入）。');
              store.audits.push({ ...record });
            },
          },
          input,
        );
      },
    },
    ids: { next: (prefix = 'ID') => `${prefix}-${String(++seq).padStart(3, '0')}` },
    clock: { now: () => new Date('2026-12-15T00:00:00.000Z') },
  } as unknown as ServerDeps;

  const router = buildRouter(deps);

  return {
    router,
    store,
    failAudit: () => {
      failAudit = true;
    },
    call: async (method, path, body) => {
      const matched = router.match(method, path);
      if (!matched) throw new Error(`未注册 ${method} ${path}`);
      return matched.handler({
        method,
        path,
        query: new URLSearchParams(),
        params: matched.params,
        headers: {},
        body: body ?? null,
        orgId: 'ORG-A',
        operator: 'approver-1',
        user: { role: 'approver' } as User,
        idempotencyKey: null,
      } as unknown as RequestContext);
    },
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

/* ───────────── 1 · 路由可达性 ───────────── */

describe('生命周期路由 · 全部可达（PRD 6.1 七条动作 + 只读口）', () => {
  const routes: [string, string][] = [
    ['POST', '/api/v1/plans/PLN-1:submit'],
    ['POST', '/api/v1/plans/PLN-1:confirm'],
    ['POST', '/api/v1/plans/PLN-1:reject'],
    ['POST', '/api/v1/plans/PLN-1:void'],
    ['POST', '/api/v1/plans/PLN-1:release'],
    ['POST', '/api/v1/plans/PLN-1:change'],
    ['GET', '/api/v1/plans/PLN-1/revisions'],
    ['GET', '/api/v1/plans/PLN-1/discharges'],
    ['GET', '/api/v1/runs/RUN-1/erp-outbound'],
    ['GET', '/api/v1/erp-outbound/pending'],
  ];

  it.each(routes)('%s %s 已注册', (method, path) => {
    const h = createHarness();
    expect(h.router.match(method, path), `${method} ${path} 未注册`).toBeTruthy();
  });

  it('反向探针：未定义的动作后缀不匹配任何路由（不会被兜底放行）', () => {
    const h = createHarness();
    expect(h.router.match('POST', '/api/v1/plans/PLN-1:approve-directly')).toBeFalsy();
    expect(h.router.match('POST', '/api/v1/plans/PLN-1:skip-to-confirmed')).toBeFalsy();
  });
});

/* ───────────── 2 · A-4 回归探针：`:confirm` 不再是裸写 ───────────── */

describe('A-4 回归探针 · 建议态不能直接审批通过', () => {
  it('建议态 :confirm → VALIDATION_FAILED，状态仍为建议', async () => {
    const h = createHarness([planRow({ status: 'suggested' })]);
    const err = await expectError(h.call('POST', '/api/v1/plans/PLN-1:confirm'), 'VALIDATION_FAILED');
    expect(err.message).toContain('只有待审核');
    expect(h.store.orders[0]!.status).toBe('suggested');
    expect(h.store.audits).toHaveLength(0);
  });

  it('两段式：:submit 后 :confirm 才到已确认，且各留一条审计', async () => {
    const h = createHarness([planRow({ status: 'suggested' })]);
    const submitted = (await h.call('POST', '/api/v1/plans/PLN-1:submit')) as { to: string; lifecycle: string };
    expect(submitted.to).toBe('pending-review');
    expect(h.store.orders[0]!.status).toBe('pending-review');

    const confirmed = (await h.call('POST', '/api/v1/plans/PLN-1:confirm')) as { to: string; lifecycle: string };
    expect(confirmed.to).toBe('confirmed');
    expect(confirmed.lifecycle).toBe('confirmed');
    expect(h.store.orders[0]!.status).toBe('confirmed');
    expect(h.store.audits.map((a) => a.objectType)).toEqual(['plan-submit', 'plan-approve']);
  });

  it('响应带换算后的生命周期态：作废行是 voided（不在五值枚举里）', async () => {
    const h = createHarness([planRow({ status: 'pending-review' })]);
    const out = (await h.call('POST', '/api/v1/plans/PLN-1:void', { reason: '物料停用' })) as {
      to: string;
      lifecycle: string;
      order: PlanOrderRecord;
    };
    expect(out.to).toBe('voided');
    expect(out.lifecycle).toBe('voided');
    expect(out.order.voided).toBe(true);
    expect(h.store.audits[0]!.objectType).toBe('plan-void');
    expect(JSON.parse(h.store.audits[0]!.afterValue!).reason).toBe('物料停用');
  });

  it('作废缺原因 → VALIDATION_FAILED（field=reason），状态不变', async () => {
    const h = createHarness([planRow({ status: 'suggested' })]);
    const err = await expectError(h.call('POST', '/api/v1/plans/PLN-1:void', { reason: '  ' }), 'VALIDATION_FAILED');
    expect((err.details as { field?: string }).field).toBe('reason');
    expect(h.store.orders[0]!.voided).toBeUndefined();
  });
});

/* ───────────── 3 · A-5 事务边界：失败时状态不得落库 ───────────── */

describe('A-5 · 状态流转与留痕同事务（接入层视角）', () => {
  it('审计写失败 → 状态回滚，下推与出向也不留痕', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase' })]);
    h.failAudit();
    await expectError(h.call('POST', '/api/v1/plans/PLN-1:release'), 'INTERNAL');
    expect(h.store.orders[0]!.status).toBe('confirmed');
    expect(h.store.discharges).toHaveLength(0);
    expect(h.store.outbound).toHaveLength(0);
    expect(h.store.audits).toHaveLength(0);
  });
});

/* ───────────── 4 · A-6 下推与出向（验收③） ───────────── */

describe('A-6 · 投放生成下游单据与 ERP 待回写记录', () => {
  it('采购投放 → 请购建议 + ERP 计划订单出向；**没有采购订单**', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase', suggestedQty: 100 })]);
    const out = (await h.call('POST', '/api/v1/plans/PLN-1:release')) as {
      discharges: { dischargeType: string; qty: number }[];
      erpOutbound: { sourceType: string; qty: number; status: string }[];
    };
    expect(out.discharges.map((d) => d.dischargeType)).toEqual(['purchase-requisition']);
    expect(out.erpOutbound.map((o) => o.sourceType).sort()).toEqual(['plan-order', 'purchase-requisition']);
    // 本轮只产生 pending：真实外呼属 M4，不得假装已回写
    for (const row of out.erpOutbound) expect(row.status).toBe('pending');
    // 验收③硬口径反向探针
    expect(h.store.outbound.some((o) => (o.sourceType as string) === 'purchase-order')).toBe(false);
    for (const row of h.store.outbound) expect(row.erpObject).not.toContain('采购订单');
  });

  it('投放接受一对多拆分；合计超建议量 → CONFLICT（doc 91-① 数量冲突统一 409），一条都不落', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'purchase', suggestedQty: 100 })]);
    const err = await expectError(
      h.call('POST', '/api/v1/plans/PLN-1:release', {
        splits: [
          { qty: 80, basis: '超拆' },
          { qty: 80, basis: '超拆' },
        ],
      }),
      'CONFLICT',
    );
    expect(err.message).toContain('超过建议量');
    expect(h.store.discharges).toHaveLength(0);
    expect(h.store.orders[0]!.status).toBe('confirmed');
  });

  it('主生产计划投放 → 不下推，但仍有计划订单出向 + 显式告警', async () => {
    const h = createHarness([planRow({ status: 'confirmed', planType: 'mps', suggestedQty: 200 })]);
    const out = (await h.call('POST', '/api/v1/plans/PLN-1:release')) as {
      discharges?: unknown[];
      warnings: string[];
    };
    expect(out.discharges).toBeUndefined();
    expect(out.warnings.join(' ')).toContain('没有下推关系');
    expect(h.store.outbound.map((o) => o.sourceType)).toEqual(['plan-order']);
  });
});

/* ───────────── 5 · 只读口 ───────────── */

describe('只读口 · 版本链与下推清单', () => {
  it('GET /plans/{id}/revisions 回版本链', async () => {
    const h = createHarness([
      planRow({ planId: 'PLN-1', version: 1 }),
      planRow({ planId: 'PLN-2', version: 2, supersededBy: 'PLN-1' }),
    ]);
    const rows = (await h.call('GET', '/api/v1/plans/PLN-1/revisions')) as PlanOrderRecord[];
    expect(rows).toHaveLength(2);
  });

  it('GET /plans/{id}/revisions 行不存在 → NOT_FOUND', async () => {
    const h = createHarness([]);
    await expectError(h.call('GET', '/api/v1/plans/PLN-404/revisions'), 'NOT_FOUND');
  });
});

/* ───────────── 6 · 权限位登记（fail-closed 守卫的输入） ───────────── */

describe('权限位 · 七条动作全部登记且归属正确', () => {
  const expected: [string, string][] = [
    ['/api/v1/plans/*:submit', 'trigger-run'],
    ['/api/v1/plans/*:confirm', 'confirm-plan'],
    // doc 45 · O4c（案 A）：处置两条的主位换成计划员持有的运算链路位
    ['/api/v1/plans/*:reject', 'trigger-run'],
    ['/api/v1/plans/*:void', 'trigger-run'],
    ['/api/v1/plans/*:release', 'confirm-plan'],
    ['/api/v1/plans/*:change', 'confirm-plan'],
    ['/api/v1/plans/*:force-close', 'force-close-plan'],
  ];

  it.each(expected)('%s → %s', (path, permission) => {
    const rule = MRP_ROLE_RULES.find((r) => typeof r !== 'string' && r.path === path && r.method === 'POST');
    expect(rule, `${path} 必须显式登记 POST 规则（fail-closed 守卫否则 403）`).toBeTruthy();
    expect((rule as { permission: string }).permission).toBe(permission);
  });

  /**
   * doc 45 · O4c 的两条专用断言（**任一即可**是被显式登记的，不是守卫默认放宽）：
   *  - 只有处置两条带 `alsoAccepted`，且内容恰为审批人的确认计划位（保住 PRD 6.3 原文能力）；
   *  - 其余任何条目都不许带该字段（否则就等于开了一条「写路由放宽」的通用通道）。
   */
  it('alsoAccepted 只用于处置两条，且替代位必须是 confirm-plan', () => {
    const withAlso = MRP_ROLE_RULES.filter(
      (r) => typeof r !== 'string' && ((r as { alsoAccepted?: string[] }).alsoAccepted ?? []).length > 0,
    ).map((r) => (r as { path: string }).path);
    expect(withAlso.sort()).toEqual(['/api/v1/plans/*:reject', '/api/v1/plans/*:void']);
    for (const path of withAlso) {
      const rule = MRP_ROLE_RULES.find(
        (r) => typeof r !== 'string' && (r as { path: string }).path === path,
      ) as { alsoAccepted?: string[] };
      expect(rule.alsoAccepted, path).toEqual(['confirm-plan']);
    }
  });

  it('角色守卫：提交与处置归计划员（审批人仍可处置），管理员不得代替审批人确认', () => {
    const guard = createRoleGuard({ routes: [...MRP_ROLE_RULES] });
    const mk = (role: User['role']): User => ({
      userId: 'U1',
      account: role,
      displayName: role,
      role,
      orgIds: [],
      grantedPermissions: [],
      status: 'enabled',
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    });
    /*
     * PRD 6.3 的反向约束原文只禁「管理员不能代替审批人**确认**」：
     *  - `:confirm` / `:release` / `:change` / `:force-close` 仍需要管理员没有的位 ⇒ 一律 403 ✓
     *  - 处置两条（`:reject` / `:void`）自 doc 45 起主位是 `trigger-run`，而 `roles.ts` 里
     *    **planner 的位集是 admin 位集的真子集** ⇒ 「计划员可」与「管理员不可」在不新增位的前提下
     *    数学上不可同时成立，管理员随之获得处置权（已登记，见 doc 45 §1）。
     *    这不破坏职责分离：管理员能**撤回**建议，但仍然**放行不了**任何建议（上面四条全 403）。
     */
    expect(guard({ method: 'POST', path: '/api/v1/plans/PL-1:confirm', user: mk('admin') })?.status).toBe(403);
    for (const path of ['/api/v1/plans/PL-1:reject', '/api/v1/plans/PL-1:void']) {
      expect(guard({ method: 'POST', path, user: mk('approver') }), `${path} 审批人（替代位）`).toBeNull();
      expect(guard({ method: 'POST', path, user: mk('planner') }), `${path} 计划员（主位）`).toBeNull();
      expect(guard({ method: 'POST', path, user: mk('readonly') })?.status, `${path} 只读`).toBe(403);
      expect(guard({ method: 'POST', path, user: mk('api-caller') })?.status, `${path} 接口调用方`).toBe(403);
    }
    // 提交确认归计划员（trigger-run）
    expect(guard({ method: 'POST', path: '/api/v1/plans/PL-1:submit', user: mk('planner') })).toBeNull();
    expect(guard({ method: 'POST', path: '/api/v1/plans/PL-1:submit', user: mk('readonly') })?.status).toBe(403);
    // 确认 / 投放 / 变更 仍不放行给计划员（处置 ≠ 审批，案 A 没有把审批位交给计划员）
    for (const path of ['/api/v1/plans/PL-1:confirm', '/api/v1/plans/PL-1:release', '/api/v1/plans/PL-1:change']) {
      expect(guard({ method: 'POST', path, user: mk('planner') })?.status, path).toBe(403);
    }
    /**
     * 反向探针①：摘掉 `alsoAccepted` ⇒ 审批人立刻 403（证明替代位确实在生效，
     * 而不是「审批人反正别的位也能凑」）。
     */
    const stripped = MRP_ROLE_RULES.map((r) =>
      typeof r === 'string' ? r : { path: r.path, ...(r.method ? { method: r.method } : {}), permission: r.permission },
    );
    expect(guard({ method: 'POST', path: '/api/v1/plans/PL-1:void', user: mk('approver') })).toBeNull();
    const strictGuard = createRoleGuard({ routes: stripped });
    expect(strictGuard({ method: 'POST', path: '/api/v1/plans/PL-1:void', user: mk('approver') })?.status).toBe(403);
    expect(strictGuard({ method: 'POST', path: '/api/v1/plans/PL-1:void', user: mk('planner') })).toBeNull();
    /**
     * 反向探针②：把替代位放宽成读位（`read`）——机检口径必须拒绝这种写法，
     * 否则等于「写路由只需登录」。这里验证放宽在守卫层真的会被抓到（读位谁都持有）。
     */
    const widened = MRP_ROLE_RULES.map((r) =>
      typeof r !== 'string' && r.path === '/api/v1/plans/*:void'
        ? { ...r, permission: 'read' as never }
        : r,
    );
    const looseGuard = createRoleGuard({ routes: widened });
    expect(looseGuard({ method: 'POST', path: '/api/v1/plans/PL-1:void', user: mk('readonly') })).toBeNull();
    /**
     * 写路由不得把**读位**当门槛（`read` / `export` 谁都持有，等于「写只需登录」）。
     * 唯一例外是**已显式登记的双层门**：外层只挡登录态、handler 内再按类型细判写权限位
     * （`guardRules.ts` 的 docs/96 段逐字写明：浅采纳要求 `write-demand`、
     * 参数调整类采纳要求 `save-parameters`、进入确认还要求功能位）。
     * 例外按路径穷举 —— 新增一条 read 门槛的写路由必须先进这张表，否则判红。
     */
    const TWO_LAYER_GATE_WRITE_ROUTES: Readonly<Record<string, string>> = {
      // guardRules.ts 的 docs/96 段：外层只挡登录态，handler 内按建议类型再要 write-demand / save-parameters
      '/api/v1/ai/suggestions/{id}:adopt': 'docs/96 双层门',
      '/api/v1/ai/suggestions/{id}:enter-confirm': 'docs/96 双层门 + 功能位',
      '/api/v1/mcp/tools/{toolName}:invoke': 'docs/96 双层门（工具位在 handler 判并留日志）',
      // item 46：会话 / 消息 / 审批外层只挡登录态，工具执行位在 handler 与审批执行器内二次判定
      '/api/v1/agent/sessions': 'item 46 双层门',
      '/api/v1/agent/sessions/{id}/messages': 'item 46 双层门',
      '/api/v1/agent/sessions/{sessionId}/approvals/{approvalId}': 'item 46 双层门',
      // D-AUTH-01「数据可查看、可导出、可备份」：备份产物挂 export 是**该能力本身的位**，不是占位
      '/api/v1/backup': 'D-AUTH-01 可携出能力',
      // 切组织只改会话上下文，真正的边界是 assertOrgAccess（目标组织必须在可见范围内），故外层挂 read
      '/api/v1/session/org': '会话上下文切换，边界在组织可见性断言',
    };
    const readGatedWrites: string[] = [];
    for (const r of MRP_ROLE_RULES) {
      if (typeof r === 'string' || r.method === undefined || r.method === 'GET') continue;
      const bits = [r.permission, ...((r as { alsoAccepted?: string[] }).alsoAccepted ?? [])];
      if (!bits.includes('read') && !bits.includes('export')) continue;
      if (!Object.hasOwn(TWO_LAYER_GATE_WRITE_ROUTES, r.path)) readGatedWrites.push(`${r.method} ${r.path}`);
    }
    expect(readGatedWrites, '以下写路由用读位当门槛且未登记为双层门').toEqual([]);
  });
});