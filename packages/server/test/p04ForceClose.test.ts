/**
 * 强制关闭计划（PRD 6.1 已投放 → 已关闭）的 MRP 线接入层断言。
 *
 * 分两层，缺一不可：
 * 1. **守卫层**：`force-close-plan` 权限位归审批人，管理员/计划员/只读 403 ——
 *    这条是界面隐藏之外真正的安全边界（前端不做安全边界）；
 * 2. **处理层**：只认「已投放」进入边、原因必填、重复关闭 409、原因写进审计。
 *    （同滚动线的实测教训：`建议 → 已关闭` 在状态图上是合法边（作废支线），
 *     按图判定会让建议态也能强制关闭。）
 */
import { describe, expect, it } from 'vitest';
import { buildRouter, type ServerDeps } from '../src/routes/index';
import { createRoleGuard } from '../src/middleware/roleGuard';
import { DomainError, applyPlanStatusChangeAsync, type User } from '@mrp/core';

/** 与 `packages/api-client/src/mrp.ts` 的 `PlanOrder['status']` 同集合（PRD 5.7.1 五态） */
type PlanStatus = 'suggested' | 'pending-review' | 'confirmed' | 'released' | 'closed';
type PlanOrder = { planId: string; status: PlanStatus; version: number };
import type { RequestContext } from '../src/http/router';

function user(role: User['role'], granted: User['grantedPermissions'] = []): User {
  return {
    userId: 'U1',
    account: role,
    displayName: role,
    role,
    orgIds: [],
    grantedPermissions: granted,
    status: 'enabled',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

/* ───────────── 1 · 守卫层 ───────────── */

const guard = createRoleGuard({
  routes: [
    { path: '/api/v1/plans/*:confirm', method: 'POST', permission: 'confirm-plan' },
    { path: '/api/v1/plans/*:force-close', method: 'POST', permission: 'force-close-plan' },
  ],
});

describe('强制关闭 · roleGuard（服务端是最终防线）', () => {
  it('审批人放行', () => {
    expect(guard({ method: 'POST', path: '/api/v1/plans/PL-1:force-close', user: user('approver') })).toBeNull();
  });

  it('管理员/计划员/只读 403，且错误里点明权限位', () => {
    for (const role of ['admin', 'planner', 'readonly'] as const) {
      const d = guard({ method: 'POST', path: '/api/v1/plans/PL-1:force-close', user: user(role) });
      expect(d?.status, role).toBe(403);
      expect(d?.message, role).toContain('force-close-plan');
    }
  });

  it('计划员经单独授权可放行（grantedPermissions 生效）', () => {
    expect(
      guard({
        method: 'POST',
        path: '/api/v1/plans/PL-1:force-close',
        user: user('planner', ['force-close-plan']),
      }),
    ).toBeNull();
  });
});

/* ───────────── 2 · 处理层 ───────────── */

function harness(initialStatus: PlanOrder['status']) {
  let status: PlanOrder['status'] = initialStatus;
  let version = 3;
  const audits: { objectType: string; objectId: string; beforeValue: string | null; afterValue: string | null; operator: string }[] = [];
  const planRepo = {
    findOrder: async (planId: string) => ({ planId, status, version }) as unknown as PlanOrder,
    // 生产侧状态流转唯一 SQL 会 `version = version + 1`（plan.ts changeStatus）；假件同口径
    updateOrderStatus: async (_planId: string, next: PlanOrder['status']) => {
      status = next;
      version += 1;
    },
  };
  const auditRepo = {
    append: async (r: (typeof audits)[number]) => {
      audits.push(r);
    },
  };
  const deps = {
    planRepo,
    auditRepo,
    // docs/97 · M3（T-2）：`:force-close` 收进 executePlanAction 后有事务 + changePlanStatus；
    // 假件补上 unitOfWork（断言口径不变：状态/版本/审计/错误码一条未改）
    unitOfWork: {
      transaction: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
      changePlanStatus: async (input: Parameters<ServerDeps['unitOfWork']['changePlanStatus']>[0]) => {
        await applyPlanStatusChangeAsync(
          {
            find: (planId) => ({ planId, status, version }) as never,
            changeStatus: (_planId, next) => {
              status = next as PlanOrder['status'];
              version += 1;
            },
            appendAudit: async (record) => {
              await auditRepo.append(record as (typeof audits)[number]);
            },
          },
          input,
        );
      },
    },
    ids: { next: (prefix: string) => `${prefix}-${String(audits.length + 1)}` },
    clock: { now: () => new Date('2026-12-08T00:00:00.000Z') },
  } as unknown as ServerDeps;

  const router = buildRouter(deps);
  const matched = router.match('POST', '/api/v1/plans/PL-9:force-close');
  if (!matched) throw new Error('未注册 POST /api/v1/plans/{planId}:force-close');
  const handler = matched.handler;

  return {
    audits,
    statusOf: () => status,
    call: (body: unknown) =>
      handler({
        method: 'POST',
        path: '/api/v1/plans/PL-9:force-close',
        query: new URLSearchParams(),
        params: matched.params,
        headers: {},
        body,
        orgId: 'ORG-A',
        operator: 'approver',
        user: user('approver'),
        idempotencyKey: null,
      } as RequestContext),
  };
}

async function expectError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (e) {
    const err = e as DomainError;
    expect(err.code).toBe(code);
    return err;
  }
  throw new Error(`未按预期抛出 ${code}`);
}

describe('强制关闭 · 路由处理', () => {
  it('已投放 → 已关闭，版本自增，原因进审计', async () => {
    const h = harness('released');
    const out = (await h.call({ reason: '客户取消订单' })) as PlanOrder;
    expect(out.status).toBe('closed');
    expect(out.version).toBe(4);
    expect(h.statusOf()).toBe('closed');
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]!.objectType).toBe('plan-force-close');
    expect(h.audits[0]!.beforeValue).toContain('released');
    expect(h.audits[0]!.afterValue).toContain('客户取消订单');
    expect(h.audits[0]!.operator).toBe('approver');
  });

  it('原因为空 → VALIDATION_FAILED，且状态不变', async () => {
    const h = harness('released');
    const err = await expectError(h.call({ reason: '   ' }), 'VALIDATION_FAILED');
    expect(err.message).toContain('原因');
    expect(h.statusOf()).toBe('released');
  });

  it('建议态不能强制关闭（作废走另一条支线）→ VALIDATION_FAILED', async () => {
    const h = harness('suggested');
    const err = await expectError(h.call({ reason: '想跳过投放直接关' }), 'VALIDATION_FAILED');
    expect(err.message).toContain('只有已投放');
    expect(h.statusOf()).toBe('suggested');
  });

  it('已关闭重复强制 → CONFLICT（409 语义，不是 500）', async () => {
    const h = harness('closed');
    await expectError(h.call({ reason: '再关一次' }), 'CONFLICT');
    expect(h.audits).toHaveLength(0);
  });
});
