/**
 * docs/89 · C-3 + C-12 · 接口地址（baseUrl）可由环境变量注入。
 *
 * 缺陷（14 号清单 C-3/C-12）：`packages/api-client/src/client.ts` 的默认地址写死
 * `http://127.0.0.1:5089`，preview 端 `createApiClient()` 不传参 → 换部署地址必须改源码，
 * 企业版预览会打到 personal 的 5089。
 *
 * 口径：
 *  - `createApiClient({ baseUrl })` 显式传参（一直支持，本轮把它接到环境变量上）；
 *  - 环境变量 `MRP_API_BASE_URL`（Node 侧读真实 env；浏览器侧由 vite `define` 注入编译期常量）；
 *  - **缺省仍是 5089** —— 当前运行行为零变化。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_BASE_URL_ENV_KEYS,
  DEFAULT_API_BASE_URL,
  apiBaseUrlFromEnv,
  createApiClient,
  resolveApiBaseUrl,
} from '@mrp/api-client';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_TSX = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const VITE_CONFIG = readFileSync(join(REPO, 'apps/preview/vite.config.ts'), 'utf8');
const CLIENT_SRC = readFileSync(join(REPO, 'packages/api-client/src/client.ts'), 'utf8');

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env['MRP_API_BASE_URL'];
});

describe('docs/89 C-3 · baseUrl 可配置（显式 + 环境变量），缺省不变', () => {
  it('缺省仍是 5089（`DEFAULT_API_BASE_URL` 未被改动）', () => {
    expect(DEFAULT_API_BASE_URL).toBe('http://127.0.0.1:5089');
    expect(resolveApiBaseUrl({})).toBe(DEFAULT_API_BASE_URL);
    expect(apiBaseUrlFromEnv()).toBe(DEFAULT_API_BASE_URL);
  });

  it('环境变量键位固定且两个前缀都认（MRP_ 与 VITE_）', () => {
    expect([...API_BASE_URL_ENV_KEYS]).toEqual(['MRP_API_BASE_URL', 'VITE_MRP_API_BASE_URL']);
    expect(resolveApiBaseUrl({ MRP_API_BASE_URL: 'http://10.0.0.5:4320' })).toBe('http://10.0.0.5:4320');
    expect(resolveApiBaseUrl({ VITE_MRP_API_BASE_URL: 'http://10.0.0.6:4320' })).toBe('http://10.0.0.6:4320');
  });

  it('空串 / 空白串视为未设置（不产生 `http://` 这种坏地址）', () => {
    expect(resolveApiBaseUrl({ MRP_API_BASE_URL: '' })).toBe(DEFAULT_API_BASE_URL);
    expect(resolveApiBaseUrl({ MRP_API_BASE_URL: '   ' })).toBe(DEFAULT_API_BASE_URL);
  });

  it('Node 侧：`process.env.MRP_API_BASE_URL` 生效（部署与端口分离的入口）', () => {
    process.env['MRP_API_BASE_URL'] = 'http://127.0.0.1:5092';
    expect(apiBaseUrlFromEnv()).toBe('http://127.0.0.1:5092');
  });

  it('`createApiClient({ baseUrl })` 显式传参优先于环境变量', async () => {
    process.env['MRP_API_BASE_URL'] = 'http://from-env:1111';
    const seen: string[] = [];
    const client = createApiClient({
      baseUrl: 'http://explicit:2222',
      fetchImpl: (async (input: RequestInfo | URL) => {
        seen.push(String(input));
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
    });
    await client.request('/api/v1/session');
    expect(seen[0]).toBe('http://explicit:2222/api/v1/session');
  });

  it('不传 baseUrl 时按环境变量取址（客户端请求打到注入的地址）', async () => {
    process.env['MRP_API_BASE_URL'] = 'http://from-env:3333';
    const seen: string[] = [];
    const client = createApiClient({
      fetchImpl: (async (input: RequestInfo | URL) => {
        seen.push(String(input));
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
    });
    await client.request('/api/v1/orgs');
    expect(seen[0]).toBe('http://from-env:3333/api/v1/orgs');
  });

  it('装配层接线：preview 显式传 `apiBaseUrlFromEnv()`；vite 侧有编译期注入', () => {
    expect(APP_TSX).toContain('createApiClient({ baseUrl: apiBaseUrlFromEnv() })');
    expect(VITE_CONFIG).toContain('__MRP_API_BASE_URL__');
    expect(VITE_CONFIG).toContain('MRP_API_BASE_URL');
    // api-client 侧读取该常量（Node 侧读 process.env）
    expect(CLIENT_SRC).toContain('__MRP_API_BASE_URL__');
    expect(CLIENT_SRC).toContain('process.env');
  });

  it('C-11：App.tsx 头注释不再宣称「尚未建立」（与实盘矛盾）', () => {
    expect(APP_TSX).not.toContain('尚未建立');
    expect(APP_TSX).toContain('已建立');
  });
});
