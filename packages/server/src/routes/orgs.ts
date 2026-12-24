/**
 * P-01 多组织 —— 组织 CRUD 与切换。
 *
 * 硬约束（PRD 2.6）：**鉴权不信任前端传入的组织标识** ——
 * 可见组织一律取自服务端会话里的用户档案；请求里的 `orgId` 只能落在可见范围内。
 *
 * 组织标识是**一等字段**，贯穿所有业务表；切换组织只改会话，不改数据归属。
 */
import type { RequestContext, Router } from '../http/router';
import { HttpError } from '../http/router';
import { canAccessOrg, effectivePermissions, isValidTimeZone, type User, type VerifyResult } from '@mrp/core';
import { assertLicenseLimit } from '../middleware/licenseLimits';
import { writeAuditedIfEnabled, type AuditTrail } from './audit';

export interface OrganizationRecord {
  readonly organizationId: string;
  readonly orgCode: string;
  readonly orgName: string;
  readonly parentOrganizationId: string | null;
  readonly timezone: string;
  readonly defaultCalendarId: string;
  readonly erpOrgCode: string | null;
  readonly status: 'enabled' | 'disabled';
}

export interface OrgDeps {
  listOrgs(): readonly OrganizationRecord[];
  findOrg(orgId: string): OrganizationRecord | undefined;
  findOrgByCode(code: string): OrganizationRecord | undefined;
  saveOrg(record: OrganizationRecord): void;
  /** 当前会话用户 */
  /** @deprecated docs/71 起不再用于鉴权判定（改用 ctx.user）；保留仅为兼容旧装配 */
  currentUser?(): User | null;
  /** 当前会话组织 */
  currentOrgId(): string;
  /** 切换会话组织 */
  /** docs/71：切换组织按请求令牌落库（多账号并行互不串用） */
  switchOrg(orgId: string, token?: string): void;
  /**
   * docs/76：新建组织落库后，把新组织写进**创建者**的授权范围（`org_ids`）——
   * PRD 2.3「用户只能访问授权组织的数据」：不写则创建成功却对所有人不可见
   * （第 4 轮真实点击验收缺陷）。可缺省（缺省=不授予，仅供旧桩），**两版装配都必须接线**
   * （机检钉住）。
   */
  grantOrgToCreator?: (account: string, orgId: string) => void;
  newId(): string;
  now(): Date;
  /**
   * 当前内存许可态（docs/59）。**不传则不做数量上限校验**（保持既有行为），
   * 因此两版装配都必须传——漏接由 `packages/server/test/licenseLimits.test.ts` 的机检抓出。
   * 语义与 `licenseGuard` 的 `resolveVerify` 相同：不重读文件、不重验签。
   */
  verify?: () => VerifyResult | Promise<VerifyResult>;
  /** docs/97 · M3 · A-11：写端点审计（两版装配必传；测试桩可缺省） */
  audit?: AuditTrail;
}

/** 组织编码：组织内唯一，创建后不可改（PRD 8.4.1） */
const ORG_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;

export function registerOrgRoutes(router: Router, deps: OrgDeps): void {
  /**
   * docs/71：二次判定用 **ctx.user**（resolveSession 按 `x-session` 令牌解析）。
   * 此前 `deps.currentUser()` 是内存单例，多账号并行时与令牌身份不一致。
   */
  const requireUser = (ctx: RequestContext): User => {
    const user = ctx.user ?? null;
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '尚未登录，请先登录。');
    if (user.status !== 'enabled') throw new HttpError(403, 'FORBIDDEN', '账号已停用。');
    return user;
  };

  /**
   * docs/77（用户产品决策）：**持 `manage-orgs` 权限位者可见/可切全部组织**。
   * 判定用**权限位**（`effectivePermissions` ∋ `manage-orgs`），与 roleGuard 的
   * `manage-orgs` 同一套口径（docs/76 待裁决 #4 的统一）——不硬判角色字符串。
   * 非 admin（无该权限位）仍按 PRD prd.src.md:121「只能访问授权组织的数据」。
   * 注：本轮依据是**用户产品决策**，不是 PRD 推导（PRD 无「管理员天然见全部」条文）。
   */
  const canSeeAllOrgs = (user: User): boolean =>
    effectivePermissions(user).includes('manage-orgs');

  /** 与 roleGuard 的 `manage-orgs` 同一口径（docs/77：不再硬判角色字符串） */
  const requireManageOrgs = (user: User): void => {
    if (!canSeeAllOrgs(user)) {
      throw new HttpError(403, 'FORBIDDEN', '当前角色无管理组织的权限。', {
        requiredPermission: 'manage-orgs',
        role: user.role,
      });
    }
  };

  /* ── 列表：只返回用户可见组织 ── */
  router.get('/api/v1/orgs', async (ctx) => {
    const user = requireUser(ctx);
    const all = deps.listOrgs();
    // docs/77：持 manage-orgs 权限位 → 全部组织；非 admin 仍按授权组织过滤（PRD :121）
    const visible = canSeeAllOrgs(user)
      ? all
      : user.orgIds.length === 0
        ? []
        : all.filter((o) => user.orgIds.includes(o.organizationId));
    return {
      items: visible,
      total: visible.length,
      page: 1,
      pageSize: visible.length,
      currentOrgId: deps.currentOrgId(),
    };
  });

  /* ── 详情 ── */
  router.get('/api/v1/orgs/{orgId}', async (ctx) => {
    const user = requireUser(ctx);
    const orgId = ctx.params.orgId!;
    // docs/77：持 manage-orgs 权限位者可访问任意组织详情（可见范围=全部）
    if (!canSeeAllOrgs(user) && !canAccessOrg(user, orgId)) {
      throw new HttpError(403, 'FORBIDDEN', `无权访问组织 ${orgId}。`, {
        role: user.role,
        orgId,
        visibleOrgs: user.orgIds,
      });
    }
    const org = deps.findOrg(orgId);
    if (!org) throw new HttpError(404, 'NOT_FOUND', `组织 ${orgId} 不存在。`);
    return org;
  });

  /* ── 新建（仅管理员） ── */
  router.post('/api/v1/orgs', async (ctx) => {
    const user = requireUser(ctx);
    requireManageOrgs(user);

    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const orgCode = typeof body.orgCode === 'string' ? body.orgCode.trim() : '';
    const orgName = typeof body.orgName === 'string' ? body.orgName.trim() : '';
    const timezone = typeof body.timezone === 'string' ? body.timezone.trim() : '';
    const defaultCalendarId =
      typeof body.defaultCalendarId === 'string' ? body.defaultCalendarId.trim() : '';

    if (!ORG_CODE_PATTERN.test(orgCode)) {
      throw new HttpError(400, 'VALIDATION_FAILED', '组织编码格式不正确（2–32 位字母数字、下划线或连字符）。', {
        field: 'orgCode',
      });
    }
    if (orgName === '') throw new HttpError(400, 'VALIDATION_FAILED', '组织名称必填。', { field: 'orgName' });
    if (timezone === '') throw new HttpError(400, 'VALIDATION_FAILED', '时区必填（IANA 标识）。', { field: 'timezone' });
    if (!isValidTimeZone(timezone)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `时区 ${timezone} 不是合法的 IANA 时区标识。`, { field: 'timezone' });
    }
    if (defaultCalendarId === '') {
      throw new HttpError(400, 'VALIDATION_FAILED', '默认日历必填。', { field: 'defaultCalendarId' });
    }
    if (deps.findOrgByCode(orgCode)) {
      throw new HttpError(409, 'CONFLICT', `组织编码 ${orgCode} 已存在。`, { field: 'orgCode' });
    }

    /**
     * 数量上限（docs/59，PRD shared/mod_admin {{M}}.3 + 2.6「尝试新增第二个组织时给出明确提示并拒绝」）。
     *
     * 放在**参数与重复校验之后、落库之前**：
     * - 表单本身不合法仍先返回 400（不让人用超限文案掩盖真实错误）；
     * - 编码重复仍先返回 409（业务冲突优先于额度提示）；
     * - 与 `licenseGuard` 的功能位判定是两件事：`FEATURE_NOT_ENTITLED` 说「这个版本没这项能力」，
     *   这里说「能力有，但组织数到额度了」，码与 details 都不同。
     */
    if (deps.verify) {
      const verify = await deps.verify();
      assertLicenseLimit(verify, 'orgCount', deps.listOrgs().length + 1, { method: 'POST', path: '/api/v1/orgs' });
    }

    const now = deps.now().toISOString();
    const record: OrganizationRecord = {
      organizationId: deps.newId(),
      orgCode,
      orgName,
      parentOrganizationId: typeof body.parentOrganizationId === 'string' ? body.parentOrganizationId : null,
      timezone,
      defaultCalendarId,
      erpOrgCode: typeof body.erpOrgCode === 'string' ? body.erpOrgCode : null,
      status: 'enabled',
    };
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'organization',
        objectId: (created: OrganizationRecord & { createdAt: string; updatedAt: string }) => created.organizationId,
        beforeValue: () => null,
      },
      async () => {
        deps.saveOrg(record);
        // docs/76：落库后把新组织授予创建者（PRD 2.3「用户只能访问授权组织的数据」）——
        // 否则「创建成功 → 列表看不到新组织」。仅授予创建者本人（其它账号的可见范围不变），
        // 幂等由实现保证；两版装配均已接线（机检钉住）。
        deps.grantOrgToCreator?.(user.account, record.organizationId);
        return { ...record, createdAt: now, updatedAt: now };
      },
    );
  });

  /* ── 更新（仅管理员；组织编码创建后不可改） ── */
  router.put('/api/v1/orgs/{orgId}', async (ctx) => {
    const user = requireUser(ctx);
    requireManageOrgs(user);
    const orgId = ctx.params.orgId!;
    const existing = deps.findOrg(orgId);
    if (!existing) throw new HttpError(404, 'NOT_FOUND', `组织 ${orgId} 不存在。`);

    const body = (ctx.body ?? {}) as Record<string, unknown>;
    if (typeof body.orgCode === 'string' && body.orgCode !== existing.orgCode) {
      throw new HttpError(400, 'VALIDATION_FAILED', '组织编码创建后不可修改（PRD 8.4.1）。', { field: 'orgCode' });
    }

    if (typeof body.timezone === 'string' && body.timezone.trim() !== '' && !isValidTimeZone(body.timezone.trim())) {
      throw new HttpError(400, 'VALIDATION_FAILED', `时区 ${body.timezone} 不是合法的 IANA 时区标识。`, {
        field: 'timezone',
      });
    }
    const updated: OrganizationRecord = {
      ...existing,
      orgName: typeof body.orgName === 'string' ? body.orgName.trim() : existing.orgName,
      timezone: typeof body.timezone === 'string' ? body.timezone.trim() : existing.timezone,
      defaultCalendarId:
        typeof body.defaultCalendarId === 'string' ? body.defaultCalendarId.trim() : existing.defaultCalendarId,
      erpOrgCode: typeof body.erpOrgCode === 'string' ? body.erpOrgCode : existing.erpOrgCode,
      status: body.status === 'disabled' ? 'disabled' : existing.status,
    };
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'organization',
        objectId: orgId,
        beforeValue: () => existing,
      },
      async () => {
        deps.saveOrg(updated);
        return updated;
      },
    );
  });

  /* ── 切换当前组织（会话级，不改数据归属） ── */
  router.post('/api/v1/session/org', async (ctx) => {
    const user = requireUser(ctx);
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const orgId = typeof body.orgId === 'string' ? body.orgId : '';

    // 不信任前端传入的组织标识：必须落在用户可见范围内
    // docs/77：持 manage-orgs 权限位者可切换到任意组织；非 admin 仍按授权组织
    if (!canSeeAllOrgs(user) && !canAccessOrg(user, orgId)) {
      throw new HttpError(403, 'FORBIDDEN', `无权切换到组织 ${orgId}。`, {
        role: user.role,
        orgId,
        visibleOrgs: user.orgIds,
      });
    }
    const org = deps.findOrg(orgId);
    if (!org) throw new HttpError(404, 'NOT_FOUND', `组织 ${orgId} 不存在。`);
    if (org.status !== 'enabled') {
      throw new HttpError(409, 'CONFLICT', `组织 ${org.orgCode} 已停用，不参与新运算。`, { orgId });
    }
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'session-org',
        objectId: orgId,
        beforeValue: () => ({ currentOrgId: ctx.orgId }),
        afterValue: (result: { currentOrgId: string; org: OrganizationRecord }) => ({
          currentOrgId: result.currentOrgId,
          orgCode: result.org.orgCode,
          timezone: result.org.timezone,
        }),
      },
      async () => {
        deps.switchOrg(orgId, typeof ctx.headers['x-session'] === 'string' ? ctx.headers['x-session'] : undefined);
        return { currentOrgId: orgId, org };
      },
    );
  });
}
