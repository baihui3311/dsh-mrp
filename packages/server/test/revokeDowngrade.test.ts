/**
 * 吊销降级回归单测 —— 上一轮修复的安全缺陷。
 *
 * 缺陷：renew 的 catch 只 `throw toHttpError(error)`，从不落本地失效态；
 * 且宿主有 30 秒许可态缓存且无失效钩子 → key 已吊销但客户端仍可写。
 *
 * 本用例锁死修复后的行为：收到 `KEY_REVOKED` 时
 *  ① 本地许可态必须转 `revoked` 且 `revokedAt` 非空；
 *  ② 必须调用 `onStateChanged`（宿主据此立即失效缓存，不等 30 秒）；
 *  ③ 对外仍抛 `403 KEY_REVOKED`（不吞错）；
 *  ④ **不触碰任何业务数据**（只改许可态）。
 */
import { describe, expect, it, vi } from 'vitest';
import { Router } from '../src/http/router';
import { registerLicenseRoutes, type LicensingDeps } from '../src/routes/licensing';
import { ActivationError } from '@mrp/core';
import type { LocalLicenseSnapshot } from '@mrp/core';

function baseSnapshot(): LocalLicenseSnapshot {
  return {
    record: {
      status: 'active',
      renewIntervalDays: 7,
      graceDays: 14,
      lastSuccessHeartbeatAt: new Date('2026-12-08T00:00:00.000Z'),
      renewDueAt: new Date('2026-12-15T00:00:00.000Z'),
      graceEndsAt: new Date('2026-12-29T00:00:00.000Z'),
      lastServerTime: new Date('2026-12-08T00:00:00.000Z'),
      revokedAt: null,
      revokeReason: null,
      machineFingerprint: 'a'.repeat(32),
    },
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    transferLimit: 3,
    transferUsed: 0,
    expiresAt: null,
  };
}

function makeDeps(overrides: Partial<LicensingDeps> = {}) {
  const written: { snapshot: LocalLicenseSnapshot; event?: unknown }[] = [];
  const onStateChanged = vi.fn();
  let current = baseSnapshot();

  const deps: LicensingDeps = {
    verifier: { verify: async () => ({ status: 'active', edition: 'personal', entitlements: [], limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 }, readOnly: false, reasonCode: 'ACTIVE', reasonMessage: 'ok' }) },
    stateReader: {
      read: async () => current,
      write: async (snapshot: LocalLicenseSnapshot, event?: unknown) => {
        written.push({ snapshot, ...(event ? { event } : {}) });
        current = snapshot;
      },
      appendEvent: async () => {},
    },
    repos: {
      findCurrent: () => ({
        licenseId: 'LIC-LOCAL',
        activationId: 'act-1',
        keyId: 'key-1',
        machineFingerprint: 'a'.repeat(32),
        renewDueAt: '2026-12-15T00:00:00.000Z',
        status: 'active',
        edition: 'personal',
      }),
      listEntitlements: () => [],
      listEvents: () => [],
      listLicenseFiles: () => [],
    },
    activationClient: {
      activate: async () => { throw new Error('unused'); },
      renew: async () => { throw new ActivationError('KEY_REVOKED', '该 key 已被吊销，请联系发放方。'); },
      transfer: async () => { throw new Error('unused'); },
      verifyResponseSignature: () => true,
    },
    machineIdentity: () => ({
      machineId: 'm',
      fingerprint: 'a'.repeat(32),
      components: { platform: 'darwin', arch: 'arm64', cpuModel: 'M2', cpuCores: 8, diskSerial: 'D', hostname: 'h' },
    }),
    clientVersion: '0.1.0',
    clock: { now: () => new Date('2026-12-08T06:00:00.000Z') },
    hasher: { sha256Hex: (s: string) => `h-${s.length}` },
    onStateChanged,
    ...overrides,
  } as unknown as LicensingDeps;

  return { deps, written, onStateChanged, getCurrent: () => current };
}

function ctxFor(router: Router, path: string, body: unknown) {
  const matched = router.match('POST', path);
  if (!matched) throw new Error(`路由未命中：${path}`);
  return {
    method: 'POST',
    path,
    query: new URLSearchParams(),
    params: matched.params,
    headers: {},
    body,
    orgId: 'ORG',
    operator: 'admin',
    idempotencyKey: null,
  } as never;
}

describe('吊销降级（§1.4.2 / §1.6）', () => {
  it('收到 KEY_REVOKED → 本地态转 revoked、revokedAt 非空、只读', async () => {
    const { deps, written, getCurrent } = makeDeps();
    const router = new Router();
    registerLicenseRoutes(router, deps);

    await expect(
      router.match('POST', '/api/v1/activation/renew')!.handler(
        ctxFor(router, '/api/v1/activation/renew', { key: 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V' }),
      ),
    ).rejects.toMatchObject({ code: 'KEY_REVOKED' });

    expect(written.length).toBeGreaterThan(0);
    const snapshot = getCurrent();
    expect(snapshot.record!.status).toBe('revoked');
    expect(snapshot.record!.revokedAt).not.toBeNull();
    expect(snapshot.record!.revokeReason).toContain('吊销');
    // 只改许可态，不动业务数据
    expect(snapshot.limits).toEqual({ orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 });
  });

  it('收到 KEY_REVOKED → 必须回调 onStateChanged（宿主立即失效 30 秒缓存）', async () => {
    const { deps, onStateChanged } = makeDeps();
    const router = new Router();
    registerLicenseRoutes(router, deps);

    await expect(
      router.match('POST', '/api/v1/activation/renew')!.handler(
        ctxFor(router, '/api/v1/activation/renew', { key: 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V' }),
      ),
    ).rejects.toBeDefined();

    expect(onStateChanged).toHaveBeenCalled();
  });

  it('降级事件类型为 revoked-received，原因码为 KEY_REVOKED', async () => {
    const { deps, written } = makeDeps();
    const router = new Router();
    registerLicenseRoutes(router, deps);

    await expect(
      router.match('POST', '/api/v1/activation/renew')!.handler(
        ctxFor(router, '/api/v1/activation/renew', { key: 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V' }),
      ),
    ).rejects.toBeDefined();

    const event = written[0]?.event as { eventType?: string; reasonCode?: string } | undefined;
    expect(event?.eventType).toBe('revoked-received');
    expect(event?.reasonCode).toBe('KEY_REVOKED');
  });

  it('非失效类错误（如门户不可达）不得误降级', async () => {
    const { deps, written } = makeDeps({
      activationClient: {
        activate: async () => { throw new Error('unused'); },
        renew: async () => { throw new Error('fetch failed'); },
        transfer: async () => { throw new Error('unused'); },
        verifyResponseSignature: () => true,
      },
    } as Partial<LicensingDeps>);
    const router = new Router();
    registerLicenseRoutes(router, deps);

    await expect(
      router.match('POST', '/api/v1/activation/renew')!.handler(
        ctxFor(router, '/api/v1/activation/renew', { key: 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V' }),
      ),
    ).rejects.toMatchObject({ code: 'ACTIVATION_PORTAL_UNREACHABLE' });

    // 传输层错误不得改本地许可态（否则一次网络抖动就会把用户降级）
    expect(written.length).toBe(0);
  });
});
