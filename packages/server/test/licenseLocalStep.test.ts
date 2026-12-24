/**
 * doc 61 · 评审 58 必须修①（第 2 项）—— **许可写端点「本地环节」与「门户外呼」的失败必须分开定性**。
 *
 * 改造前的缺陷形状：`activate` / `renew` / `transfer` 把「门户外呼 + 验签 + 本地 persist + 审计」
 * 全塞进同一个 try，catch 一律 `toHttpError` ⇒
 *  ① 本地库写失败（迁移缺列、约束冲突、审计闸门）被冠上 `ACTIVATION_PORTAL_UNREACHABLE`
 *     +「key-portal 不可达，激活未完成」+ `retryable: true`，把用户支去查网络，真因在本地；
 *  ② `error.message` 原样进响应体（驱动文案自带表名 / 列名）。
 * 本文件只用假依赖（不启停服务、不碰真库文件），钉三件事：
 *  ① 本地 persist 失败 ⇒ 500 `INTERNAL`，文本已脱敏，**没有**「不可达」字样；
 *  ② 门户外呼失败 ⇒ 仍是 502 `ACTIVATION_PORTAL_UNREACHABLE`（拆分没有把正路判据一起改掉）；
 *  ③ 本地审计写失败 ⇒ 同样是本地口径，不回退成门户口径。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HttpError, REDACTED_INTERNAL_MESSAGE, Router } from '../src/http/router';
import { registerLicenseRoutes, type LicensingDeps } from '../src/routes/licensing';
import type { ActivationResponse, AuditRecord, LocalLicenseSnapshot, VerifyResult } from '@mrp/core';

const KEY = 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V';
/** 真库实测形态的驱动文案（自带表名列名 —— 正是必须被闸掉的那一类） */
const DRIVER_TEXT = 'UNIQUE constraint failed: license.license_id';

function snapshot(): LocalLicenseSnapshot {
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

function activationResponse(): ActivationResponse {
  return {
    activationId: 'ACT-LOCAL-1',
    keyId: 'KEY-LOCAL-1',
    status: 'ACTIVE',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    renewIntervalDays: 7,
    renewDueAt: '2026-12-15T00:00:00.000Z',
    graceDays: 14,
    graceEndsAt: '2026-12-29T00:00:00.000Z',
    serverTime: '2026-12-08T00:00:00.000Z',
    transferRemaining: 3,
    signature: 'sig',
    kid: 'kid-1',
  };
}

type Failing = 'none' | 'portal-call' | 'local-write' | 'local-audit';

function setup(failing: Failing) {
  const verify: VerifyResult = {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: 'ok',
  };
  const deps = {
    verifier: { verify: async () => verify },
    stateReader: {
      read: async () => snapshot(),
      write: async () => {
        if (failing === 'local-write') throw new Error(DRIVER_TEXT);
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
      activate: async () => {
        if (failing === 'portal-call') throw new TypeError('fetch failed: connect ECONNREFUSED 127.0.0.1:8790');
        return activationResponse();
      },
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
    audit: {
      auditRepo: {
        append: async (_record: AuditRecord) => {
          if (failing === 'local-audit') throw new Error('no such table: audit_log');
        },
      },
      unitOfWork: { transaction: async <T,>(fn: () => Promise<T>): Promise<T> => fn() },
      ids: { next: (prefix = 'AUD') => `${prefix}-1` },
      clock: { now: () => new Date('2026-12-08T06:00:00.000Z') },
    },
  } as unknown as LicensingDeps;
  const router = new Router();
  registerLicenseRoutes(router, deps);
  const call = async (path: string, body: unknown) => {
    const matched = router.match('POST', path)!;
    return matched.handler({
      method: 'POST',
      path,
      query: new URLSearchParams(),
      params: matched.params,
      headers: {},
      body,
      orgId: 'ORG',
      operator: 'admin',
      idempotencyKey: null,
    } as never);
  };
  return { call };
}

/** 取 handler 抛出的 HttpError（不抛则失败） */
async function expectHttp(setupArg: Failing): Promise<HttpError> {
  const { call } = setup(setupArg);
  try {
    await call('/api/v1/activation/activate', { key: KEY });
  } catch (error) {
    expect(error, '不是 HttpError 说明错误映射没走到路由层').toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  throw new Error(`${setupArg} 场景本应抛错，却成功了`);
}

describe('doc 61 · 许可写端点本地环节与门户外呼分开定性', () => {
  it('① 本地 persist 失败 ⇒ 500 INTERNAL（不得说成 key-portal 不可达），响应文本不含表名列名', async () => {
    const err = await expectHttp('local-write');
    expect(err.status).toBe(500);
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toBe(REDACTED_INTERNAL_MESSAGE);
    expect((err.details as { retryable?: unknown } | undefined)?.retryable ?? null).not.toBe(true);
    const text = `${err.message} ${JSON.stringify(err.details ?? {})}`;
    for (const needle of ['license_id', 'UNIQUE constraint', '不可达', 'PORTAL', 'SQLITE']) {
      expect(text, `仍含 ${needle}`).not.toContain(needle);
    }
  });

  it('② 门户外呼失败仍是 502 ACTIVATION_PORTAL_UNREACHABLE + retryable（拆分没把正路口径改掉）', async () => {
    const err = await expectHttp('portal-call');
    expect(err.status).toBe(502);
    expect(err.code).toBe('ACTIVATION_PORTAL_UNREACHABLE');
    expect(err.message).toContain('key-portal 不可达');
    expect(err.details).toMatchObject({ retryable: true });
  });

  it('③ 本地审计写失败 ⇒ 本地口径 INTERNAL，不回退成门户口径', async () => {
    const err = await expectHttp('local-audit');
    expect(err.code).toBe('INTERNAL');
    expect(err.status).toBe(500);
    expect(err.message).not.toContain('不可达');
    expect(err.message).not.toContain('audit_log');
  });

  it('④ 机检：本地步骤逐段包 try，且不存在「整段共用一个 catch 全归门户」的回退形态', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/routes/licensing.ts'), 'utf8');
    for (const phase of ['activate:persist', 'activate:audit', 'renew:persist', 'transfer:persist']) {
      expect(src, `缺少本地步骤 ${phase}`).toContain(`runLocalStep('${phase}'`);
    }
    expect(src).toContain("new HttpError(500, 'INTERNAL', redactInternalError(`license-local:${phase}`");
  });
});
