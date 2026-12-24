/**
 * P-04 用户 CRUD 路由 —— `05` §5.4 / 权限位 `manage-users`。
 *
 * **个人版与企业版共用同一份实现**（docs/66）：此前这四条路由内联在
 * `apps/personal/server/main.ts` 里，企业版一个用户管理入口都没有，
 * `verify.limits.userLimit`（PRD 管理模块「用户数上限：超限时不允许新增账号」）在企业版没有执行点。
 * 本轮抽成共享注册函数，两版都调它 —— **代码逐字段原样搬移**，个人版行为不变。
 *
 * ## 与 `orgs.ts` 同构的两条约定
 * 1. **接入层二次判定**：`roleGuard` 的 `manage-users` 权限位之外，
 *    这里再做一次 `role === 'admin'` 判定（与个人版原实现一字不差，双保险不因抽函数而消失）；
 * 2. **`verify` 可选**：传入才做数量上限判定（docs/59 的 `userCount` 维度）；
 *    两版装配**都必须传**（漏接由 `packages/server/test/licenseLimits.test.ts` 的机检抓出）。
 *
 * ## 明确不做（docs/59/62 已述）
 * - `userLimit` 的数值来自许可本身，不在代码里臆造；
 * - 不实现「删除账号」（PRD 与既有实现都只有停用 `status`）。
 */
import { randomBytes, scryptSync } from 'node:crypto';
import type { RequestContext, Router } from '../http/router';
import { HttpError } from '../http/router';
import { ASSIGNABLE_ROLES, validatePassword, type Permission, type Role, type User, type VerifyResult } from '@mrp/core';
import { assertLicenseLimit } from '../middleware/licenseLimits';
import { writeAuditedIfEnabled, type AuditTrail } from './audit';

export interface UserRoutesDeps {
  listUsers(): User[];
  findUser(account: string): User | null;
  /** `passwordHash` 为 `salt:scrypt` 十六进制摘要（与个人版既有实现同一格式）；改档可不传 */
  saveUser(user: User, passwordHash?: string): void;
  /** 当前会话用户（requireAdmin / 二次判定用） */
  /** @deprecated docs/71 起不再用于鉴权判定（改用 ctx.user，按请求令牌解析）；保留仅为兼容旧装配 */
  currentUser?(): User | null;
  /** 用户 id 生成（个人版传 `ids.next('USR')`） */
  nextUserId(): string;
  /**
   * 当前内存许可态（docs/59 的 `userCount` 额度判定用）。
   * 缺省不校验数量上限 —— 但两版装配都必须传（机检钉住），企业版由此获得 `userLimit` 执行点。
   */
  verify?(): VerifyResult | Promise<VerifyResult>;
  /** docs/97 · M3 · A-11：写端点审计（两版装配必传；测试桩可缺省） */
  readonly audit?: AuditTrail;
}

export function registerUserRoutes(router: Router, deps: UserRoutesDeps): void {
  /**
   * docs/71：二次判定用 **ctx.user**（resolveSession 按 `x-session` 令牌解析的档案）。
   * 此前用 `deps.currentUser()`（内存单例）——多账号并行时后登录者会顶掉先登录者的权限，
   * 与令牌身份不一致。`deps.currentUser` 保留为可选遗留字段，不再参与鉴权判定。
   */
  const requireAdmin = (ctx: RequestContext): User => {
    const user = ctx.user ?? null;
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '尚未登录，请先登录。');
    if (user.role !== 'admin') {
      throw new HttpError(403, 'FORBIDDEN', `当前角色无管理账号的权限。`, { role: user.role });
    }
    return user;
  };

  router.get('/api/v1/users', async (ctx) => {
    requireAdmin(ctx);
    const items = deps.listUsers();
    return { items, total: items.length, page: 1, pageSize: items.length };
  });

  router.get('/api/v1/users/{account}', async (ctx) => {
    requireAdmin(ctx);
    const user = deps.findUser(ctx.params.account!);
    if (!user) throw new HttpError(404, 'NOT_FOUND', `账号 ${ctx.params.account} 不存在。`);
    return user;
  });

  router.post('/api/v1/users', async (ctx) => {
    requireAdmin(ctx);
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const account = typeof body.account === 'string' ? body.account.trim() : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const role = typeof body.role === 'string' ? body.role : 'readonly';
    const orgIds = Array.isArray(body.orgIds) ? body.orgIds.map(String) : [];

    if (account === '') throw new HttpError(400, 'VALIDATION_FAILED', '账号必填。', { field: 'account' });
    if (displayName === '') throw new HttpError(400, 'VALIDATION_FAILED', '显示名称必填。', { field: 'displayName' });
    /*
     * 17 号决策 17 · 新建账号只接受 `ASSIGNABLE_ROLES`（5 个单一职责角色）。
     *
     * 为什么不能拿 `ROLES` 校验：`ROLES` 现在含复合角色 `solo`（服务端要能把它写进 `role` 列），
     * 而 `solo` = admin 十项 + 三项计划处置权 = **十三项**。若这里放行 `solo`，
     * 管理员就能把任意账号提成 `solo`，**绕过 PRD 6.3 的职责分离**
     * （「管理员不能代替审批人确认」正是靠 admin 没有 `confirm-plan` 实现的）——
     * 那等于给权限矩阵开了一条 API 侧的后门。`solo` 只属于首次初始化的那个唯一账号
     * （`accountStore.setup()` 直接写库，不走这条路由）。
     */
    if (!(ASSIGNABLE_ROLES as readonly string[]).includes(role)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `角色必须是 ${ASSIGNABLE_ROLES.join(' / ')} 之一。`, { field: 'role' });
    }
    const pw = validatePassword(password);
    if (!pw.ok) throw new HttpError(400, 'VALIDATION_FAILED', pw.reason ?? '密码不合规。', { field: 'password' });
    if (deps.findUser(account)) throw new HttpError(409, 'CONFLICT', `账号 ${account} 已存在。`, { field: 'account' });

    /**
     * 用户数上限（docs/59，PRD shared/mod_admin {{M}}.3「用户数上限：超限时不允许新增账号」）。
     * 额度取自许可本身（`verify.limits.userLimit`），不在代码里臆造数值；
     * 判定复用 `withinLimits()`，与组织数同一套码 `LICENSE_LIMIT_EXCEEDED`。
     */
    if (deps.verify) {
      const verify = await deps.verify();
      assertLicenseLimit(verify, 'userCount', deps.listUsers().length + 1, {
        method: 'POST',
        path: '/api/v1/users',
      });
    }

    const now = new Date().toISOString();
    const user: User = {
      userId: deps.nextUserId(),
      account,
      displayName,
      role: role as Role,
      orgIds,
      grantedPermissions: Array.isArray(body.grantedPermissions) ? (body.grantedPermissions.map(String) as Permission[]) : [],
      status: 'enabled',
      createdAt: now,
      updatedAt: now,
    };
    const salt = randomBytes(16).toString('hex');
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'user',
        objectId: user.account,
        beforeValue: () => null,
        // 口令 / salt / 哈希永不入审计：只记账号档案与角色
        afterValue: (created: User) => ({
          userId: created.userId,
          account: created.account,
          displayName: created.displayName,
          role: created.role,
          orgIds: created.orgIds,
          status: created.status,
        }),
      },
      async () => {
        deps.saveUser(user, `${salt}:${scryptSync(password, salt, 64).toString('hex')}`);
        return user;
      },
    );
  });

  router.put('/api/v1/users/{account}', async (ctx) => {
    requireAdmin(ctx);
    const existing = deps.findUser(ctx.params.account!);
    if (!existing) throw new HttpError(404, 'NOT_FOUND', `账号 ${ctx.params.account} 不存在。`);
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const role = typeof body.role === 'string' ? body.role : existing.role;
    /*
     * 17 号决策 17 · 改角色同样只接受 `ASSIGNABLE_ROLES`，但**允许「角色没变」**。
     *
     * 「允许没变」不是宽容，是必需：个人版首账号的角色就是 `solo`（复合角色，不在可指派清单里），
     * 若这里一律按 `ASSIGNABLE_ROLES` 校验，用户改自己的显示名称（请求体不带 `role`，
     * 于是 `role` 回落成 `existing.role` = `solo`）就会吃 400 —— 改个名字都被拒，属误伤。
     * 判定因此是「**换**成不可指派角色才拒」：`role === existing.role` 直接放行。
     */
    if (role !== existing.role && !(ASSIGNABLE_ROLES as readonly string[]).includes(role)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `角色必须是 ${ASSIGNABLE_ROLES.join(' / ')} 之一。`, { field: 'role' });
    }
    const updated: User = {
      ...existing,
      displayName: typeof body.displayName === 'string' ? body.displayName.trim() : existing.displayName,
      role: role as Role,
      orgIds: Array.isArray(body.orgIds) ? body.orgIds.map(String) : existing.orgIds,
      grantedPermissions: Array.isArray(body.grantedPermissions)
        ? (body.grantedPermissions.map(String) as Permission[])
        : existing.grantedPermissions,
      status: body.status === 'disabled' ? 'disabled' : existing.status,
      updatedAt: new Date().toISOString(),
    };
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'user',
        objectId: existing.account,
        beforeValue: () => ({
          userId: existing.userId,
          account: existing.account,
          displayName: existing.displayName,
          role: existing.role,
          orgIds: existing.orgIds,
          grantedPermissions: existing.grantedPermissions,
          status: existing.status,
        }),
        afterValue: (next: User) => ({
          userId: next.userId,
          account: next.account,
          displayName: next.displayName,
          role: next.role,
          orgIds: next.orgIds,
          grantedPermissions: next.grantedPermissions,
          status: next.status,
        }),
      },
      async () => {
        deps.saveUser(updated);
        return updated;
      },
    );
  });
}
