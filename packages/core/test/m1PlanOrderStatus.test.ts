/**
 * M1 · A-1 —— 计划订单状态机单测（PRD 6.1 五态 / 6.3 权限 / 6.4 四条支线）。
 *
 * 验收口径①：「计划订单状态机（五态 + 四支线）有领域实现与单测」。
 * 覆盖：
 *  1. 五态与中文标签（PRD 原词，不改字）；
 *  2. 四条支线（驳回 / 作废 / 变更 / 强制关闭）的进入边与原因必填；
 *  3. 作废**仅**建议与待审核可作废，且**不可恢复**（终态）；
 *  4. 变更生成新版本并保留旧版本，记录变更字段 / 原因 / 操作人；
 *  5. 接入层唯一的校验入口 `assertPlanOrderTransition` 的错误码口径
 *     （终态 CONFLICT、非法进入边 VALIDATION_FAILED、缺原因 VALIDATION_FAILED）——
 *     与 `packages/server/test/p04ForceClose.test.ts` 钉住的路由行为一致；
 *  6. 权限位：M1 时只有「审批通过」与「强制关闭」两条接入 `guardRules`，其余五条为 `null`；
 *     **docs/91 · M2 · A-4 起七条动作全部带权限位**（`null` 这一档已不存在），
 *     且每一位都在 `domain/platform/roles.ts` 的词表内（不自创权限位）。
 *     ⚠️ **docs/92 · 决策 20（O-5）订正**：本头注原逐字保留 M1 口径「其余为 `null`」，
 *     与同文件下方「**七条动作全部带权限位，且每一位都在角色矩阵词表内**」用例的断言
 *     **自相矛盾** —— 读头注的人会以为还有五条动作没有权限位，从而怀疑 fail-closed 守卫有漏网之鱼。
 *     头注随既成事实订正；那条用例的断言**一字未动**（它自己已写明这是 M2 的断言迁移）。
 *     （刻意不写行号：行号会漂，用例名不会。）
 */
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors/codes';
import {
  PLAN_ORDER_ACTIONS,
  PLAN_ORDER_ACTION_LABELS,
  PLAN_ORDER_STATES,
  PLAN_ORDER_STATE_LABELS,
  PLAN_ORDER_TRANSITIONS,
  PLAN_ORDER_VOIDED,
  PLAN_ORDER_VOIDED_LABEL,
  TERMINAL_STATES,
  allowedActionLabels,
  allowedActions,
  allowedPermissions,
  assertPlanOrderTransition,
  canVoid,
  createPlanOrderRevision,
  findTransition,
  isPlanOrderState,
  isTerminalState,
  stateLabel,
  voidRecord,
  // doc 42 · O4b：动作「属不属于执行闭环」的**唯一声明处**就是状态机表的 executionGated
  PLAN_DISPOSITION_ONLY_ACTIONS,
  PLAN_EXECUTION_GATED_ACTIONS,
  isPlanExecutionGated,
  type PlanOrderAction,
} from '../src/domain/plan/planOrderStatus';
/* docs/91 · M2：权限位词表的唯一一份在角色矩阵，断言「不自创权限位」要拿它做全集 */
import { ROLES, hasPermission, permissionsOf, type Permission } from '../src/domain/platform/roles';

/** 走通状态机并返回目标态；非法进入边会抛错，由调用方断言 */
function walk(from: string, action: string, reason?: string): string {
  const t = assertPlanOrderTransition({ planId: 'PL-1', from, action: action as never, reason });
  return t.to;
}

/** `DomainError.details` 是 `unknown`，断言时先收窄成记录 */
function detailsOf(err: DomainError): Record<string, unknown> {
  return (err.details ?? {}) as Record<string, unknown>;
}

function expectError(fn: () => unknown, code: string): DomainError {
  try {
    fn();
  } catch (e) {
    const err = e as DomainError;
    expect(err.code, `错误码应为 ${code}，实际 ${err.code}（消息：${err.message}）`).toBe(code);
    return err;
  }
  throw new Error(`未按预期抛出 ${code}`);
}

/* ───────────── 1 · 五态与标签 ───────────── */

describe('状态机 · 五态（PRD 6.1）', () => {
  it('恰好五态，且与落库枚举同集合', () => {
    expect([...PLAN_ORDER_STATES]).toEqual(['suggested', 'pending-review', 'confirmed', 'released', 'closed']);
    // 与 `packages/data` 的 `plan_order.status` 枚举、`packages/api-client` 的 `PlanOrder['status']` 同集合
    expect(PLAN_ORDER_STATES).toHaveLength(5);
  });

  it('中文标签用 PRD 原词', () => {
    expect(PLAN_ORDER_STATE_LABELS).toEqual({
      suggested: '建议',
      'pending-review': '待审核',
      confirmed: '已确认',
      released: '已投放',
      closed: '已关闭',
    });
    expect(stateLabel('suggested')).toBe('建议');
    expect(stateLabel(PLAN_ORDER_VOIDED)).toBe(PLAN_ORDER_VOIDED_LABEL);
    // 非法状态原样返回，消息里要能看出是什么值
    expect(stateLabel('weird')).toBe('weird');
  });

  it('作废是**生命周期态**，不是落库枚举值（落库映射留 M2）', () => {
    expect(isPlanOrderState(PLAN_ORDER_VOIDED)).toBe(true);
    expect((PLAN_ORDER_STATES as readonly string[]).includes(PLAN_ORDER_VOIDED)).toBe(false);
    expect(isPlanOrderState('nonsense')).toBe(false);
  });

  it('每态的允许动作与 6.1 状态表逐行对应', () => {
    expect([...allowedActions('suggested')]).toEqual(['submit', 'void']);
    expect([...allowedActions('pending-review')]).toEqual(['approve', 'reject', 'void']);
    expect([...allowedActions('confirmed')]).toEqual(['release', 'change']);
    expect([...allowedActions('released')]).toEqual(['force-close']);
    expect([...allowedActions('closed')]).toEqual([]);
    expect([...allowedActions(PLAN_ORDER_VOIDED)]).toEqual([]);
  });

  it('已关闭与已作废是终态（无允许动作 / 不可恢复）', () => {
    expect([...TERMINAL_STATES]).toEqual(['closed', PLAN_ORDER_VOIDED]);
    expect(isTerminalState('closed')).toBe(true);
    expect(isTerminalState(PLAN_ORDER_VOIDED)).toBe(true);
    expect(isTerminalState('released')).toBe(false);
  });

  it('界面可直接渲染动作标签（中文原词）', () => {
    expect(allowedActionLabels('pending-review')).toEqual(['审批通过', '驳回', '作废']);
    expect(PLAN_ORDER_ACTION_LABELS).toEqual({
      submit: '提交确认',
      approve: '审批通过',
      reject: '驳回',
      void: '作废',
      release: '投放',
      change: '变更',
      'force-close': '强制关闭',
    });
    expect(PLAN_ORDER_ACTIONS).toHaveLength(7);
  });
});

/* ───────────── 2 · 主干链路 ───────────── */

describe('状态机 · 主干链路（建议 → 待审核 → 已确认 → 已投放 → 已关闭）', () => {
  it('逐步走通，且中间态不可跳级', () => {
    expect(walk('suggested', 'submit')).toBe('pending-review');
    expect(walk('pending-review', 'approve')).toBe('confirmed');
    expect(walk('confirmed', 'release')).toBe('released');
    expect(walk('released', 'force-close', '客户取消订单')).toBe('closed');

    // 跳级：建议不能直接审批通过 / 投放 / 强制关闭
    expect(() => walk('suggested', 'approve')).toThrow(DomainError);
    expect(() => walk('suggested', 'release')).toThrow(DomainError);
    expect(() => walk('suggested', 'force-close', '想跳过投放')).toThrow(DomainError);
    // 待审核不能直接投放
    expect(() => walk('pending-review', 'release')).toThrow(DomainError);
    // 已确认不能直接强制关闭（只有已投放）
    expect(() => walk('confirmed', 'force-close', '直接关')).toThrow(DomainError);
  });

  it('主干动作不需要原因（6.1 未要求）', () => {
    expect(walk('suggested', 'submit')).toBe('pending-review');
    expect(walk('pending-review', 'approve')).toBe('confirmed');
    expect(walk('confirmed', 'release')).toBe('released');
  });
});

/* ───────────── 3 · 四条支线（6.4） ───────────── */

describe('状态机 · 支线① 驳回（待审核 → 建议）', () => {
  it('退回建议态，原因必填', () => {
    expect(walk('pending-review', 'reject', '用量填错')).toBe('suggested');
    const err = expectErr('reject', 'pending-review');
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toContain('原因');
    expect(detailsOf(err).field).toBe('reason');
  });

  it('驳回**不**落到已关闭（6.1 已关闭进入条件只有「执行完毕或强制关闭」）', () => {
    expect(findTransition('reject')!.to).toBe('suggested');
    expect(findTransition('reject')!.to).not.toBe('closed');
  });
});

describe('状态机 · 支线② 作废（仅建议与待审核，不可恢复）', () => {
  it('建议与待审核可作废', () => {
    expect(canVoid('suggested')).toBe(true);
    expect(canVoid('pending-review')).toBe(true);
    expect(walk('suggested', 'void', '重复下单')).toBe(PLAN_ORDER_VOIDED);
    expect(walk('pending-review', 'void', '算错了')).toBe(PLAN_ORDER_VOIDED);
  });

  it('已确认 / 已投放**不可**作废（已关闭见下条终态断言）', () => {
    expect(canVoid('confirmed')).toBe(false);
    expect(canVoid('released')).toBe(false);
    expect(canVoid('closed')).toBe(false);
    expectErr('void', 'confirmed');
    expectErr('void', 'released');
  });

  it('作废后是终态，任何动作都 409（不可恢复）', () => {
    for (const action of PLAN_ORDER_ACTIONS) {
      const err = expectError(() => walk(PLAN_ORDER_VOIDED, action, '想恢复'), 'CONFLICT');
      expect(err.message, action).toContain('终态');
    }
  });

  it('作废原因必填，留痕载荷带原因与操作人', () => {
    const err = expectErrVoidWithoutReason();
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toContain('原因');

    const record = voidRecord({
      planId: 'PL-1',
      state: 'suggested',
      reason: '  重复下单  ',
      operator: 'planner',
      occurredAt: '2026-12-14T00:00:00.000Z',
    });
    expect(record.objectType).toBe('plan-void');
    expect(record.objectId).toBe('PL-1');
    expect(record.beforeValue).toBe(JSON.stringify({ status: 'suggested' }));
    expect(record.afterValue).toBe(JSON.stringify({ status: PLAN_ORDER_VOIDED, reason: '重复下单' }));
    expect(record.operator).toBe('planner');
  });
});

describe('状态机 · 支线③ 变更（已确认 → 生成新版本，保留旧版）', () => {
  const previous = {
    planId: 'PL-1',
    runId: 'RUN-1',
    materialId: 'M-1',
    materialCode: 'PCB-A',
    suggestedQty: 100,
    demandDate: '2026-12-20',
    status: 'confirmed' as const,
    version: 3,
  };

  it('进入边只认已确认，原因必填', () => {
    expect(walk('confirmed', 'change', '客户改量')).toBe('suggested');
    const err = expectErr('change', 'confirmed');
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toContain('原因');
    expectErr('change', 'suggested');
    expectErr('change', 'released');
  });

  it('生成新版本（version+1）并回到建议态，旧版原样保留', () => {
    const { previous: kept, revision, change } = createPlanOrderRevision({
      previous,
      changes: { suggestedQty: 150 },
      reason: '客户改量',
      operator: 'planner',
      occurredAt: '2026-12-14T08:00:00.000Z',
    });

    // ① 旧版保留：版本号与状态都不动（「保留旧版本」）
    expect(kept).toEqual(previous);
    expect(kept.version).toBe(3);
    expect(kept.status).toBe('confirmed');
    expect(kept.suggestedQty).toBe(100);

    // ② 新版：version+1，状态回建议态重新走审批链路，其余字段继承
    expect(revision.version).toBe(4);
    expect(revision.status).toBe('suggested');
    expect(revision.suggestedQty).toBe(150);
    expect(revision.demandDate).toBe('2026-12-20');
    expect(revision).not.toBe(previous);

    // ③ 变更记录：变更字段 + 原因 + 操作人 + 时间（6.4 三要素）
    expect(change).toEqual({
      planId: 'PL-1',
      runId: 'RUN-1',
      fromVersion: 3,
      toVersion: 4,
      changes: [{ field: 'suggestedQty', before: 100, after: 150 }],
      reason: '客户改量',
      operator: 'planner',
      occurredAt: '2026-12-14T08:00:00.000Z',
    });
  });

  it('与旧版同值的字段**不进**变更清单（记录的是「变更」字段）', () => {
    const { change, revision } = createPlanOrderRevision({
      previous,
      changes: { suggestedQty: 100, demandDate: '2026-12-22' },
      reason: '提前两天',
      operator: 'planner',
      occurredAt: '2026-12-14T08:00:00.000Z',
    });
    expect(change.changes).toEqual([{ field: 'demandDate', before: '2026-12-20', after: '2026-12-22' }]);
    expect(revision.suggestedQty).toBe(100);
  });

  it('没有实际变更 / 原因为空 → 不产生新版本（VALIDATION_FAILED）', () => {
    const noChange = expectError(
      () =>
        createPlanOrderRevision({
          previous,
          changes: { suggestedQty: 100 },
          reason: '手滑',
          operator: 'planner',
          occurredAt: '2026-12-14T08:00:00.000Z',
        }),
      'VALIDATION_FAILED',
    );
    expect(noChange.message).toContain('没有实际变更');

    const noReason = expectError(
      () =>
        createPlanOrderRevision({
          previous,
          changes: { suggestedQty: 150 },
          reason: '   ',
          operator: 'planner',
          occurredAt: '2026-12-14T08:00:00.000Z',
        }),
      'VALIDATION_FAILED',
    );
    expect(noReason.message).toContain('原因');
    expect(detailsOf(noReason).field).toBe('reason');
  });
});

describe('状态机 · 支线④ 强制关闭（已投放 → 已关闭）', () => {
  it('只认已投放进入边，且消息点明「只有已投放」', () => {
    expect(walk('released', 'force-close', '客户取消订单')).toBe('closed');
    for (const from of ['suggested', 'pending-review', 'confirmed'] as const) {
      const err = expectErr('force-close', from, '想直接关');
      expect(err.code, from).toBe('VALIDATION_FAILED');
      expect(err.message, from).toContain('只有已投放');
      // 建议 / 待审核想关掉走作废支线 —— 消息里要点明，避免用户以为没有出路
      if (from === 'suggested' || from === 'pending-review') {
        expect(err.message, from).toContain('作废');
      }
    }
  });

  it('已关闭重复强制关闭 → CONFLICT（409 语义，不是 500）', () => {
    const err = expectError(() => walk('closed', 'force-close', '再关一次'), 'CONFLICT');
    expect(err.message).toContain('终态');
  });

  it('原因必填（接入层与领域层同一口径）', () => {
    const err = expectErr('force-close', 'released');
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toContain('强制关闭必须填写原因');
    expect(detailsOf(err).field).toBe('reason');
  });
});

/* ───────────── 4 · 非法输入与权限位 ───────────── */

describe('状态机 · 非法输入', () => {
  it('动作不在状态机内 → VALIDATION_FAILED（不自创 PRD 没有的动作）', () => {
    const err = expectErr('execute-complete' as never, 'suggested');
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toContain('不在状态机内');
    expect(findTransition('execute-complete' as never)).toBeNull();
  });

  it('状态值非法 → VALIDATION_FAILED', () => {
    const err = expectErr('submit', 'nonsense');
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toContain('非法');
  });

  it('迁移表自洽：每条规则的 from 都是合法状态、to 都有标签', () => {
    for (const t of PLAN_ORDER_TRANSITIONS) {
      for (const from of t.from) expect(isPlanOrderState(from), `${t.action}.from`).toBe(true);
      expect(isPlanOrderState(t.to), `${t.action}.to`).toBe(true);
      expect(stateLabel(t.to)).not.toBe(t.to);
      expect(t.label).toBe(PLAN_ORDER_ACTION_LABELS[t.action]);
    }
  });

  /*
   * **断言迁移（docs/91 · M2）**：M1 时这条断言是「只有 approve 与 force-close 两条
   * 接入了 guardRules，其余五条为 null」。M2 · A-4 把七条动作全部接入 `guardRules`
   * （`apps/personal/server/guardRules.ts`），故 `null` 这一档已不存在 ——
   * 断言随既成事实**收紧**而不是放宽：
   *  ① 七条动作一律带权限位（不再出现 null）；
   *  ② 每一位都必须在角色矩阵里至少授予某个角色（**不自创权限位**，
   *     词表唯一一份在 `domain/platform/roles.ts`）；
   *  ③ 归属与 guardRules 登记一致（计划员提交、**处置任一即可**、审批人确认）。
   *
   * ⚠️ doc 45 · O4c 改了主位：驳回 / 作废 从 `confirm-plan` 换成计划员的 `trigger-run`，
   * 并保留 `confirm-plan` 作为**替代位**（PRD 6.3 把「驳回」逐字列给审批人，只换一个位会静默丢掉审批人）。
   * 所以这里既断言主位、也断言「可接受位集合」，两者都要与词表对得上。
   */
  it('七条动作全部带权限位，且每一位都在角色矩阵词表内（不自创权限位）', () => {
    const expected: readonly [string, string][] = [
      ['submit', 'trigger-run'],
      ['approve', 'confirm-plan'],
      ['reject', 'trigger-run'],
      ['void', 'trigger-run'],
      ['release', 'confirm-plan'],
      ['change', 'confirm-plan'],
      ['force-close', 'force-close-plan'],
    ];
    // 角色矩阵里出现过的全部权限位（= 词表的运行时那份）
    const vocabulary = new Set(ROLES.flatMap((role) => permissionsOf(role)));
    for (const [action, permission] of expected) {
      const bit = findTransition(action as PlanOrderAction)?.permission;
      expect(bit, `${action} 必须带权限位（M2 起不再为 null）`).toBe(permission);
      expect(vocabulary.has(permission as Permission), `${permission} 不在角色矩阵词表内`).toBe(true);
    }
    // 反向：没有任何动作指向词表外的自创位（**含替代位**——加替代位同样是造词表外的东西）
    for (const t of PLAN_ORDER_TRANSITIONS) {
      for (const bit of allowedPermissions(t.action)) {
        expect(vocabulary.has(bit as Permission), `${t.action} 的权限位 ${bit}`).toBe(true);
      }
    }
    // 词表仍是十三位（0 新增权限位）
    expect(vocabulary.size).toBe(13);
  });

  it('权限归属符合 PRD 6.3：提交确认归计划员，处置四件归审批人；管理员无确认位', () => {
    expect(hasPermission('planner', 'trigger-run')).toBe(true);
    expect(hasPermission('planner', 'confirm-plan')).toBe(false);
    expect(hasPermission('approver', 'confirm-plan')).toBe(true);
    expect(hasPermission('approver', 'force-close-plan')).toBe(true);
    // 反向约束：管理员不能代替审批人确认
    expect(hasPermission('admin', 'confirm-plan')).toBe(false);
    expect(hasPermission('admin', 'force-close-plan')).toBe(false);
  });
});

/* ───────────── doc 42 · O4b：执行 / 处置的归属声明 ───────────── */

describe('状态机 · 执行闭环 vs 处置（doc 42 · O4b「处置 ≠ 执行」）', () => {
  /**
   * 这条分组是**跨三处共用的唯一判定**：
   * `apps/personal/server/licenseRules.ts`（档位表）、`screens/src/mrp/editionGate.tsx`（置灰）、
   * 本表（声明处）。两侧各有一份镜像清单，机检对账在
   * `licenseFeatureRoutes.test.ts` / `licenseLimits.test.ts` / `planExecutionGate.test.ts`。
   * 所以这里的断言改一个字，另两处不改就会判红——这是刻意的耦合，不是巧合。
   */
  it('五条执行动作受档位门禁，两条处置动作不受', () => {
    expect(PLAN_EXECUTION_GATED_ACTIONS).toEqual(['submit', 'approve', 'release', 'change', 'force-close']);
    expect(PLAN_DISPOSITION_ONLY_ACTIONS).toEqual(['reject', 'void']);
  });

  it('七个动作恰好被两组不重不漏地覆盖（新增动作必须显式选组）', () => {
    const union = [...PLAN_EXECUTION_GATED_ACTIONS, ...PLAN_DISPOSITION_ONLY_ACTIONS];
    expect(union.sort()).toEqual([...(PLAN_ORDER_ACTIONS as readonly string[])].sort());
    expect(new Set(union).size).toBe(union.length);
    // 每条迁移规则都必须带归属声明（字段是必填的，这里防的是有人改成可选后漏写）
    for (const transition of PLAN_ORDER_TRANSITIONS) {
      expect(typeof transition.executionGated, transition.action).toBe('boolean');
    }
  });

  it('判定入口与分组一致，且驳回 / 作废仍要权限位与原因（拆档位没拆鉴权）', () => {
    expect(isPlanExecutionGated('submit')).toBe(true);
    expect(isPlanExecutionGated('force-close')).toBe(true);
    expect(isPlanExecutionGated('reject')).toBe(false);
    expect(isPlanExecutionGated('void')).toBe(false);
    // 状态机之外的动作名一律按「受门禁」处理（fail-closed：拼错动作名不得静默放行）
    expect(isPlanExecutionGated('lock')).toBe(true);
    expect(isPlanExecutionGated('完全没听过的动作')).toBe(true);
    /**
     * doc 45 · O4c：主位 = 计划员的运算链路位；审批人凭替代位仍可处置（6.3 原文）。
     * 原因仍必填（6.4 留痕口径一字未改）。
     */
    for (const action of PLAN_DISPOSITION_ONLY_ACTIONS) {
      const transition = findTransition(action as PlanOrderAction)!;
      expect(transition.permission, action).toBe('trigger-run');
      expect([...allowedPermissions(action)], action).toEqual(['trigger-run', 'confirm-plan']);
      expect(transition.requiresReason, action).toBe(true);
      // 两个位各自真实存在的角色（实读 roles.ts 的矩阵，不靠注释声称）
      expect(hasPermission('planner', 'trigger-run'), `${action} 计划员` ).toBe(true);
      expect(hasPermission('approver', 'confirm-plan'), `${action} 审批员`).toBe(true);
      // 只读与接口调用方两个位都没有 ⇒ 处置入口对它们仍然不存在
      for (const role of ['readonly', 'api-caller'] as const) {
        for (const bit of allowedPermissions(action)) {
          expect(hasPermission(role, bit as Permission), `${role} 不该持有 ${bit}`).toBe(false);
        }
      }
    }
    // 已登记的推论（doc 45 §1）：planner 的位集是 admin 的真子集 → 管理员随案 A 获得处置权，
    // 但**仍不能确认 / 投放 / 变更 / 强制关闭**（那四位需要 admin 没有的位）
    expect(hasPermission('admin', 'trigger-run')).toBe(true);
    for (const action of ['approve', 'release', 'change'] as const) {
      expect(hasPermission('admin', allowedPermissions(action)[0] as Permission), action).toBe(false);
    }
    expect(hasPermission('admin', 'force-close-plan')).toBe(false);
  });

  it('处置两条的落点仍是流程内退回 / 终态，不产生执行后果（6.1 进入边原样）', () => {
    // 驳回：待审核 → 建议（回到计划员手上）
    expect(findTransition('reject')!.to).toBe('suggested');
    // 作废：建议 / 待审核 → 已作废（终态、不可恢复，且不到已投放 / 已关闭）
    expect(findTransition('void')!.to).toBe(PLAN_ORDER_VOIDED);
    expect(findTransition('void')!.from).toEqual(['suggested', 'pending-review']);
    // 执行五条的落点里含「对外有效」的状态：已确认 / 已投放 / 已关闭
    const executionTargets = PLAN_EXECUTION_GATED_ACTIONS.map((action) => findTransition(action)!.to);
    expect(executionTargets).toContain('confirmed');
    expect(executionTargets).toContain('released');
    expect(executionTargets).toContain('closed');
  });
});

/* ───────────── 辅助 ───────────── */

/** 断言「这么走会抛错」，返回错误对象供进一步断言（错误码由调用方钉） */
function expectErr(action: string, from: string, reason?: string): DomainError {
  return expectError(() => walk(from, action, reason), 'VALIDATION_FAILED');
}

function expectErrVoidWithoutReason(): DomainError {
  return expectError(() => walk('suggested', 'void'), 'VALIDATION_FAILED');
}