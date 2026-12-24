/**
 * B-07 / B-08 / B-09 防回归。
 *
 * B-07：`assertWritable` 零调用、`FEATURE_NOT_ENTITLED` 永不可达 —— 许可功能位形同虚设。
 * B-08：导出放行用 `path.includes('/export')` **子串**匹配 → 越权放行风险。
 * B-09：门户返回非 JSON 4xx 时被归类为 `INTERNAL`（应为按状态码归类）。
 */
import { describe, expect, it } from 'vitest';
import { createLicenseGuard, type LicenseRouteRule } from '../src/middleware/licenseGuard';
import type { VerifyResult } from '@mrp/core';

function verify(overrides: Partial<VerifyResult> = {}): VerifyResult {
  return {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: 'ok',
    ...overrides,
  } as VerifyResult;
}

describe('B-07 · 功能位校验必须可达', () => {
  const rules: LicenseRouteRule[] = [
    { path: '/api/v1/scheduled-runs', method: 'POST', feature: 'scheduled-run' },
    { path: '/api/v1/erp/sync', method: 'POST', feature: 'erp-adapter' },
  ];

  it('未购买功能位 → FEATURE_NOT_ENTITLED（不是 200）', () => {
    const guard = createLicenseGuard({ productLine: 'mrp', routes: rules });
    const decision = guard({ method: 'POST', path: '/api/v1/scheduled-runs', verify: verify() });
    expect(decision.allowed).toBe(false);
    const denied = decision as { code: string; status: number };
    expect(denied.code).toBe('FEATURE_NOT_ENTITLED');
    expect(denied.status).toBe(403);
  });

  it('已购买功能位 → 放行', () => {
    const guard = createLicenseGuard({ productLine: 'mrp', routes: rules });
    const decision = guard({
      method: 'POST',
      path: '/api/v1/scheduled-runs',
      verify: verify({ entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'scheduled-run'] }] }),
    });
    expect(decision.allowed).toBe(true);
  });

  it('未启用该产品线 → FEATURE_NOT_ENTITLED', () => {
    const guard = createLicenseGuard({ productLine: 'mrp', routes: rules });
    const decision = guard({
      method: 'POST',
      path: '/api/v1/erp/sync',
      verify: verify({ entitlements: [{ line: 'mrp', enabled: false, features: [] }] }),
    });
    expect((decision as { code: string }).code).toBe('FEATURE_NOT_ENTITLED');
  });

  it('只读态优先于功能位判定 → LICENSE_READ_ONLY', () => {
    const guard = createLicenseGuard({ productLine: 'mrp', routes: rules });
    const decision = guard({
      method: 'POST',
      path: '/api/v1/scheduled-runs',
      verify: verify({ status: 'revoked', readOnly: true }),
    });
    expect((decision as { code: string }).code).toBe('LICENSE_READ_ONLY');
  });

  it('读操作永不因功能位被拦', () => {
    const guard = createLicenseGuard({ productLine: 'mrp', routes: rules });
    expect(guard({ method: 'GET', path: '/api/v1/scheduled-runs', verify: verify() }).allowed).toBe(true);
  });
});

describe('B-08 · 导出放行必须精确匹配', () => {
  const guard = createLicenseGuard({ productLine: 'mrp' });
  const readonlyVerify = verify({ status: 'revoked', readOnly: true });

  it('真正的导出端点放行', () => {
    expect(guard({ method: 'POST', path: '/api/v1/export', verify: readonlyVerify }).allowed).toBe(true);
    expect(guard({ method: 'POST', path: '/api/v1/backup', verify: readonlyVerify }).allowed).toBe(true);
  });

  it('路径里含 /export 子串但不是导出端点 → 不得放行（修复前会被越权放行）', () => {
    const decision = guard({ method: 'POST', path: '/api/v1/admin/export-something', verify: readonlyVerify });
    expect(decision.allowed).toBe(false);
    expect((decision as { code: string }).code).toBe('LICENSE_READ_ONLY');
  });

  it('路径含 /export 前缀但非端点 → 不得放行', () => {
    expect(guard({ method: 'POST', path: '/api/v1/exportable', verify: readonlyVerify }).allowed).toBe(false);
  });

  it(':export 后缀仍放行', () => {
    expect(guard({ method: 'POST', path: '/api/v1/runs/x:export', verify: readonlyVerify }).allowed).toBe(true);
  });
});
