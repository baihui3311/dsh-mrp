/**
 * B-09 防回归：门户返回**非 JSON** 4xx 时被归类为 `INTERNAL`。
 *
 * 修复前：`payload.code` 为空 → 一律 `INTERNAL`（分类错误：4xx 是业务错误，
 * §1.6「业务错误不重试，立即按错误码进入对应状态」；只有 5xx 才是 INTERNAL）。
 *
 * 手法：stub `globalThis.fetch` 返回**非 JSON** 响应体（text/plain），
 * 断言 `createActivationClient` 抛出的 `ActivationError.code` 按 HTTP 状态码归类。
 * 不在 key-portal 加仅测试用的端点（避免污染生产服务）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivationError } from '@mrp/core';
import { createActivationClient } from '../server/activationClient';

afterEach(() => { vi.unstubAllGlobals(); });

const client = createActivationClient({ baseUrl: 'http://127.0.0.1:8790' });

const REQ = {
  key: 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V',
  machineFingerprint: 'a'.repeat(32),
  fingerprintComponents: {
    platform: 'darwin', arch: 'arm64', cpuModel: 'M2', cpuCores: 8, diskSerial: 'D', hostname: 'h',
  },
  clientVersion: '1.0.0',
  productLine: 'mrp' as const,
  requestedAt: '2026-12-08T06:00:00.000Z',
  idempotencyKey: 'idem',
};

function stubNonJson(status: number): void {
  vi.stubGlobal('fetch', async () =>
    new Response('<html>gateway error</html>', {
      status,
      headers: { 'content-type': 'text/html' },
    }),
  );
}

function stubJson(status: number, body: unknown): void {
  vi.stubGlobal('fetch', async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

describe('B-09 · 非 JSON 响应按 HTTP 状态码归类', () => {
  const cases: readonly [number, string][] = [
    [400, 'KEY_FORMAT_INVALID'],
    [401, 'KEY_REVOKED'],
    [403, 'KEY_REVOKED'],
    [404, 'KEY_NOT_FOUND'],
    [409, 'MACHINE_LIMIT_EXCEEDED'],
    [429, 'RATE_LIMITED'],
    [500, 'INTERNAL'],
    [502, 'INTERNAL'],
  ];

  for (const [status, expected] of cases) {
    it(`非 JSON ${status} → ${expected}`, async () => {
      stubNonJson(status);
      await expect(client.activate(REQ)).rejects.toBeInstanceOf(ActivationError);
      try {
        await client.activate(REQ);
        throw new Error('应当抛错');
      } catch (e) {
        expect((e as ActivationError).code).toBe(expected);
      }
    });
  }

  it('4xx 不得落 INTERNAL（修复前的错误行为）', async () => {
    for (const status of [400, 401, 403, 404, 409, 429]) {
      stubNonJson(status);
      try {
        await client.activate(REQ);
        throw new Error('应当抛错');
      } catch (e) {
        expect((e as ActivationError).code).not.toBe('INTERNAL');
      }
    }
  });
});

describe('B-09 · JSON 响应仍走原有解析路径（不被状态码兜底破坏）', () => {
  it('JSON 里有明确 code → 用响应体的 code，不用状态码兜底', async () => {
    stubJson(403, { code: 'LINE_NOT_ENTITLED', message: '该 key 未购买该产品线' });
    try {
      await client.activate(REQ);
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as ActivationError;
      expect(err.code).toBe('LINE_NOT_ENTITLED');
      expect(err.message).toContain('未购买该产品线');
    }
  });

  it('JSON 里 code 不可识别 → 仍回退状态码归类', async () => {
    stubJson(429, { code: 'SOMETHING_UNKNOWN', message: 'x' });
    try {
      await client.activate(REQ);
      throw new Error('应当抛错');
    } catch (e) {
      expect((e as ActivationError).code).toBe('RATE_LIMITED');
    }
  });

  it('JSON 200 正常返回', async () => {
    stubJson(200, { activationId: 'a'.repeat(32), status: 'ACTIVE', serverTime: '2026-12-08T06:00:00.000Z' });
    const result = await client.activate(REQ);
    expect(result.activationId).toBe('a'.repeat(32));
  });
});
