/**
 * P-04 角色守卫 —— 接入层鉴权（PRD 6.3 / 2.6）。
 */
import { describe, expect, it } from 'vitest';
import { createRoleGuard } from '../src/middleware/roleGuard';
import type { User } from '@mrp/core';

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

const guard = createRoleGuard({
  routes: [
    { path: '/api/v1/runs', method: 'POST', permission: 'trigger-run' },
    { path: '/api/v1/plans/*:confirm', method: 'POST', permission: 'confirm-plan' },
    { path: '/api/v1/users', permission: 'manage-users' },
  ],
});

describe('P-04 · roleGuard', () => {
  it('公开路径放行（登录/登出）', () => {
    expect(guard({ method: 'POST', path: '/api/v1/auth/login', user: null })).toBeNull();
  });

  it('未登录 → 401', () => {
    const d = guard({ method: 'POST', path: '/api/v1/runs', user: null });
    expect(d?.status).toBe(401);
    expect(d?.code).toBe('UNAUTHORIZED');
  });

  it('停用账号 → 403', () => {
    const d = guard({ method: 'POST', path: '/api/v1/runs', user: user({ status: 'disabled' }) });
    expect(d?.status).toBe(403);
  });

  it('计划员可触发运算', () => {
    expect(guard({ method: 'POST', path: '/api/v1/runs', user: user() })).toBeNull();
  });

  it('只读角色触发运算 → 403 FORBIDDEN（明确错误，非空数据）', () => {
    const d = guard({ method: 'POST', path: '/api/v1/runs', user: user({ role: 'readonly' }) });
    expect(d?.status).toBe(403);
    expect(d?.code).toBe('FORBIDDEN');
    expect(d?.message).toContain('只读');
  });

  it('管理员确认计划 → 403（不能代替审批人）', () => {
    const d = guard({ method: 'POST', path: '/api/v1/plans/PL-1:confirm', user: user({ role: 'admin' }) });
    expect(d?.status).toBe(403);
  });

  it('审批人确认计划 → 放行', () => {
    expect(guard({ method: 'POST', path: '/api/v1/plans/PL-1:confirm', user: user({ role: 'approver' }) })).toBeNull();
  });

  it('请求里的组织标识超出可见范围 → 403', () => {
    const d = guard({ method: 'POST', path: '/api/v1/runs', user: user({ orgIds: ['ORG-A'] }), requestedOrgId: 'ORG-B' });
    expect(d?.status).toBe(403);
    expect(d?.message).toContain('ORG-B');
  });

  it('未列出的路由只要登录即可', () => {
    expect(guard({ method: 'GET', path: '/api/v1/runs', user: user({ role: 'readonly' }) })).toBeNull();
  });
});
