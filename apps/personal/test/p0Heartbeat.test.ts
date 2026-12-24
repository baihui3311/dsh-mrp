/**
 * P0-4 / P0-5 防回归：心跳路径的降级与缓存失效。
 *
 * P0-4（评审 B-03）：心跳收到 `KEY_REVOKED` 原先只写事件、**不降级**，
 *   与 HTTP 路由的 `rethrowWithDowngrade` 不一致 → key 已吊销但客户端仍可写。
 * P0-5（评审 B-04）：心跳写入后不失效 30 秒许可态缓存 → 降级滞后。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivationError } from '@mrp/core';
import type { LocalLicenseSnapshot } from '@mrp/core';
import { startRenewalHeartbeat } from '../server/heartbeat';

function baseSnapshot(): LocalLicenseSnapshot {
  return {
    record: {
      status: 'active',
      renewIntervalDays: 7,
      graceDays: 14,
      lastSuccessHeartbeatAt: new Date('2026-12-08T00:00:00.000Z'),
      renewDueAt: new Date('2026-12-08T00:00:00.000Z'),
      graceEndsAt: new Date('2026-12-22T00:00:00.000Z'),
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

function makeDeps(renewImpl: () => Promise<never>) {
  const writes: LocalLicenseSnapshot[] = [];
  const onStateChanged = vi.fn();
  let current = baseSnapshot();

  const deps = {
    stateReader: {
      read: async () => current,
      write: async (s: LocalLicenseSnapshot) => { writes.push(s); current = s; },
      appendEvent: async () => {},
    },
    client: {
      activate: async () => { throw new Error('unused'); },
      renew: renewImpl,
      transfer: async () => { throw new Error('unused'); },
      verifyResponseSignature: () => true,
    },
    machineIdentity: () => ({
      machineId: 'm',
      fingerprint: 'a'.repeat(32),
      components: { platform: 'darwin', arch: 'arm64', cpuModel: 'M2', cpuCores: 8, diskSerial: 'D', hostname: 'h' },
    }),
    getKey: () => 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V',
    getActivationId: () => 'act-1',
    clientVersion: '0.1.0',
    hasher: { sha256Hex: (s: string) => `h-${s.length}` },
    now: () => new Date('2026-12-08T06:00:00.000Z'),
    log: () => {},
    random: () => 0,
    onStateChanged,
  } as never;

  return { deps, writes, onStateChanged, getCurrent: () => current };
}

// 心跳首次调度有 5 分钟初始延迟（HEARTBEAT_INITIAL_DELAY_MS），必须用假定时器推进
afterEach(() => { vi.useRealTimers(); });

async function runHeartbeat(deps: unknown): Promise<void> {
  vi.useFakeTimers();
  const handle = startRenewalHeartbeat(deps as never);
  await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
  handle.stop();
}

describe('P0-4 · 心跳收到 KEY_REVOKED 必须降级', () => {
  it('本地态转 revoked、revokedAt 非空', async () => {
    const { deps, writes, getCurrent } = makeDeps(async () => {
      throw new ActivationError('KEY_REVOKED', '该 key 已被吊销，请联系发放方。');
    });
    await runHeartbeat(deps);

    expect(writes.length).toBeGreaterThan(0);
    const snap = getCurrent();
    expect(snap.record!.status).toBe('revoked');
    expect(snap.record!.revokedAt).not.toBeNull();
    expect(snap.record!.revokeReason).toContain('吊销');
  });

  it('KEY_EXPIRED 同样降级为 expired', async () => {
    const { deps, getCurrent } = makeDeps(async () => {
      throw new ActivationError('KEY_EXPIRED', '该 key 已过有效期。');
    });
    await runHeartbeat(deps);
    expect(getCurrent().record!.status).toBe('expired');
  });

  it('门户不可达不得误降级（一次网络抖动不能把用户降级）', async () => {
    const { deps, writes } = makeDeps(async () => {
      throw new Error('fetch failed');
    });
    await runHeartbeat(deps);
    // 只允许写事件（appendEvent），不允许改许可态
    expect(writes.length).toBe(0);
  });
});

describe('P0-5 · 心跳状态变更立即失效缓存', () => {
  it('降级写入后必须回调 onStateChanged（不等 30 秒兜底）', async () => {
    const { deps, onStateChanged } = makeDeps(async () => {
      throw new ActivationError('KEY_REVOKED', '该 key 已被吊销。');
    });
    await runHeartbeat(deps);
    expect(onStateChanged).toHaveBeenCalled();
  });
});
