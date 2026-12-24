/**
 * P-04 用户与权限 —— 角色矩阵与数据范围（PRD 6.3 / 2.6）。
 */
import { describe, expect, it } from 'vitest';
import {
  ASSIGNABLE_ROLES,
  COMPOSITE_ROLES,
  PermissionError,
  ROLES,
  ROLE_LABEL,
  assertOrgAccess,
  assertPermission,
  canAccessOrg,
  effectivePermissions,
  hasPermission,
  permissionsOf,
  userCan,
  validatePassword,
  type Role,
  type User,
} from '../src/domain/platform/roles';

function user(overrides: Partial<User> = {}): User {
  return {
    userId: 'U1',
    account: 'zhangsan',
    displayName: '张三',
    role: 'planner',
    orgIds: ['ORG-A'],
    grantedPermissions: [],
    status: 'enabled',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

describe('P-04 · 角色矩阵（PRD 6.3）', () => {
  /**
   * 17 号决策 17：`ROLES` 是**服务端可写进 `role` 列**的全集（5 个单一职责 + 1 个复合），
   * 「可指派给用户的」是另一份清单 `ASSIGNABLE_ROLES`（5 个，排除 `solo`）。
   * 两份清单分开是刻意的：服务端要能存 `solo`（首账号与存量升级都写这一列），
   * 但角色下拉不能出现 `solo`（用户把自己降级成 readonly 后，个人版只有一个账号，没人能改回来）。
   */
  it('5 个单一职责角色 + 1 个复合角色；可指派清单只有 5 个', () => {
    expect(ROLES).toEqual(['admin', 'approver', 'planner', 'readonly', 'api-caller', 'solo']);
    expect(COMPOSITE_ROLES).toEqual(['solo']);
    expect(ASSIGNABLE_ROLES).toEqual(['admin', 'approver', 'planner', 'readonly', 'api-caller']);
    // 下拉清单必须是 ROLES 的真子集，且差集恰好是复合角色（防两份清单各自漂移）
    expect(ASSIGNABLE_ROLES.filter((r) => !ROLES.includes(r))).toEqual([]);
    expect(ROLES.filter((r) => !ASSIGNABLE_ROLES.includes(r))).toEqual([...COMPOSITE_ROLES]);
    for (const role of ROLES) expect(ROLE_LABEL[role]).toBeTruthy();
  });

  it('管理员不能代替审批人确认（无 confirm-plan）', () => {
    expect(hasPermission('admin', 'confirm-plan')).toBe(false);
    expect(hasPermission('admin', 'save-parameters')).toBe(false);
    // 但能管账号与组织
    expect(hasPermission('admin', 'manage-users')).toBe(true);
    expect(hasPermission('admin', 'manage-orgs')).toBe(true);
  });

  it('审批人可确认计划与保存参数', () => {
    expect(hasPermission('approver', 'confirm-plan')).toBe(true);
    expect(hasPermission('approver', 'save-parameters')).toBe(true);
    // 审批人不触发运算
    expect(hasPermission('approver', 'trigger-run')).toBe(false);
  });

  it('计划员参数只读（无 save-parameters），可触发运算', () => {
    expect(hasPermission('planner', 'save-parameters')).toBe(false);
    expect(hasPermission('planner', 'trigger-run')).toBe(true);
    expect(hasPermission('planner', 'confirm-plan')).toBe(false);
  });

  /**
   * PRD 6.3 的主要单据表里「计划订单」属审批人（管理员的主要单据是
   * 账号 / 角色 / 组织 / 许可 / 定时任务），且 6.3 明确「管理员不能代替审批人确认」。
   * 强制关闭作用于计划订单（6.1 已投放 → 已关闭），因此归审批人而非管理员。
   */
  it('强制关闭计划归审批人，管理员没有（PRD 6.3 主要单据表）', () => {
    expect(hasPermission('approver', 'force-close-plan')).toBe(true);
    expect(hasPermission('admin', 'force-close-plan')).toBe(false);
    expect(hasPermission('planner', 'force-close-plan')).toBe(false);
    expect(hasPermission('readonly', 'force-close-plan')).toBe(false);
    expect(hasPermission('api-caller', 'force-close-plan')).toBe(false);
    // 单独授权仍可补位（与 trigger-run 同一机制）
    expect(userCan(user({ role: 'planner', grantedPermissions: ['force-close-plan'] }), 'force-close-plan')).toBe(true);
  });

  it('只读角色只能读与导出', () => {
    expect(permissionsOf('readonly')).toEqual(['read', 'export']);
  });

  it('接口调用方默认不能触发运算（需单独授权）', () => {
    expect(hasPermission('api-caller', 'trigger-run')).toBe(false);
    const granted = user({ role: 'api-caller', grantedPermissions: ['trigger-run'] });
    expect(userCan(granted, 'trigger-run')).toBe(true);
  });

  it('停用账号无任何权限', () => {
    expect(userCan(user({ status: 'disabled' }), 'read')).toBe(false);
  });

  it('有效权限 = 角色权限 ∪ 单独授权', () => {
    const u = user({ role: 'readonly', grantedPermissions: ['trigger-run'] });
    expect(effectivePermissions(u)).toContain('read');
    expect(effectivePermissions(u)).toContain('trigger-run');
  });

  it('每个角色至少能读（否则无法使用系统）', () => {
    for (const role of ROLES as readonly Role[]) {
      expect(hasPermission(role, 'read')).toBe(true);
    }
  });

  /**
   * **docs/92 · 决策 20（O-2）钉住「词表是十三位」这个数**。
   *
   * 为什么要有这条：`apps/personal/server/guardRules.ts` 的两处注释原写「十二位」，
   * 那是 docs/78 加 `manage-integration` 之前的计数 —— 注释与实盘差一位，
   * 而读注释的人无法从代码里看出哪个数是真的（本批已订正为十三位）。
   * 订正之后仍会漂移：下次再加一位权限位，注释又成陈旧。
   * 所以把「十三」这个数**也**钉在断言里：加位时这条会判红，逼着改注释的人
   * 同时意识到「词表变了」，而不是只看到一处文案失败。
   *
   * 口径：词表 = 全部角色权限位的**并集**（`permissionsOf` 是唯一来源，不在这里另抄清单）。
   */
  it('词表共十三位（注释口径与实盘一致；加位时这条判红）', () => {
    const vocabulary = new Set(ROLES.flatMap((role) => permissionsOf(role)));
    expect([...vocabulary]).toHaveLength(13);
    expect([...vocabulary].sort()).toEqual([
      'confirm-plan',
      'export',
      'force-close-plan',
      'manage-integration',
      'manage-license',
      'manage-orgs',
      'manage-users',
      'read',
      'save-parameters',
      'trigger-run',
      'write-demand',
      'write-masterdata',
      'write-supply',
    ]);
  });
});

/**
 * 17 号决策 17 · `solo` 复合角色（PRD 6.3 第六行：「管理员的全部权限，加上确认计划、
 * 强制关闭计划与保存运算参数，共十三项权限」）。
 *
 * 为什么必须有这一档（O-7 的根治点）：PRD 6.3 的反向约束让 `admin` **刻意不含**
 * `confirm-plan`，而个人版只有一个账号 —— 若它是 `admin`，用户装完即点不动
 * 「确认 / 驳回 / 作废 / 投放 / 变更 / 强制关闭 / 保存参数」，主链路断在最后一环。
 * 下面的断言把「十三项」这个**数字**和「admin 十项 + 三项」这个**结构**都钉住：
 * 只钉数字的话，将来加一位权限就会悄悄变成十四项而没人发现结构错了。
 */
describe('P-04 · solo 复合角色（PRD 6.3 第六行 / 17 号决策 17）', () => {
  it('恰为十三项 = admin 十项 + 三项计划处置权', () => {
    const solo = permissionsOf('solo');
    expect(solo).toHaveLength(13);
    expect(new Set(solo).size).toBe(13); // 无重复位（重复会让「十三项」名不副实）
    // 结构：admin 的十项一个不少
    for (const p of permissionsOf('admin')) expect(solo).toContain(p);
    // 差集恰好是三项计划处置权（不是别的）
    const extra = solo.filter((p) => !permissionsOf('admin').includes(p));
    expect([...extra].sort()).toEqual(['confirm-plan', 'force-close-plan', 'save-parameters']);
  });

  it('不受三条反向约束：能确认、能强制关闭、能保存参数', () => {
    // 这三条反向约束只适用于五个单一职责角色（PRD 6.3 适用边界注记）
    expect(hasPermission('solo', 'confirm-plan')).toBe(true);
    expect(hasPermission('solo', 'force-close-plan')).toBe(true);
    expect(hasPermission('solo', 'save-parameters')).toBe(true);
    expect(hasPermission('solo', 'trigger-run')).toBe(true); // 计划员那条「提交确认」也在内
  });

  it('写端点不需要为 solo 另加权限位（决策 11 的前提）', () => {
    // admin 已有三位写权限，所以 solo 结构上自动覆盖 master / demand / supply 的写通道
    for (const p of ['write-masterdata', 'write-demand', 'write-supply'] as const) {
      expect(hasPermission('solo', p)).toBe(true);
    }
  });

  it('无单独授权时有效权限就是这十三项', () => {
    const u = user({ role: 'solo', grantedPermissions: [] });
    expect(effectivePermissions(u)).toHaveLength(13);
    expect(userCan(u, 'confirm-plan')).toBe(true);
  });

  it('不进角色下拉（避免用户把自己降级后锁死）', () => {
    expect(ASSIGNABLE_ROLES).not.toContain('solo');
  });
});

describe('P-04 · 数据范围（PRD 2.6 不信任前端传入的组织标识）', () => {
  it('可见组织内可访问', () => {
    expect(canAccessOrg(user({ orgIds: ['ORG-A', 'ORG-B'] }), 'ORG-B')).toBe(true);
  });

  it('不可见组织一律拒绝', () => {
    expect(canAccessOrg(user({ orgIds: ['ORG-A'] }), 'ORG-B')).toBe(false);
    expect(() => assertOrgAccess(user({ orgIds: ['ORG-A'] }), 'ORG-B')).toThrow(PermissionError);
  });

  it('空组织范围不放行任何组织（不因空数组而全放行）', () => {
    expect(canAccessOrg(user({ orgIds: [] }), 'ORG-A')).toBe(false);
  });

  it('停用账号不可访问任何组织', () => {
    expect(canAccessOrg(user({ status: 'disabled' }), 'ORG-A')).toBe(false);
  });
});

describe('P-04 · 越权必须给明确错误（PRD 2.6）', () => {
  it('assertPermission 抛 FORBIDDEN 且带角色与所需权限', () => {
    try {
      assertPermission(user({ role: 'readonly' }), 'trigger-run');
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as PermissionError;
      expect(err.code).toBe('FORBIDDEN');
      expect(err.message).toContain('只读');
      expect(err.details).toMatchObject({ requiredPermission: 'trigger-run' });
    }
  });
});

describe('P-04 · 密码策略', () => {
  it('少于 8 位被拒', () => {
    expect(validatePassword('1234567').ok).toBe(false);
    expect(validatePassword('12345678').ok).toBe(true);
  });
});
