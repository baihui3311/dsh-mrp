/**
 * item 27 · X-01：未登录访问业务屏统一 401 → 跳 `/login`。
 *
 * 口径：
 *  - 401 处理落在 **api-client 的唯一钩子**上（所有屏幕共用同一种 `createApiClient`），
 *    不逐屏重复实现；
 *  - 仍抛出 `ApiError`（屏内错误漏斗语义不变）；
 *  - 登录页 / 公开激活页不跳（避免循环）；同一页面生命周期只跳一次；
 *  - KPT 不注册该钩子（不误伤）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  clearSessionToken,
  createApiClient,
  downloadWithSession,
  getSessionToken,
  getUnauthorizedHandler,
  setSessionToken,
  setUnauthorizedHandler,
} from '@mrp/api-client';
import {
  AUTH_PUBLIC_PATHS,
  createUnauthorizedRedirector,
  installUnauthorizedRedirect,
  isAuthPublicPath,
} from '../src/routeActions';

const REPO = resolve(import.meta.dirname, '../../..');
const CLIENT_SRC = readFileSync(join(REPO, 'packages/api-client/src/client.ts'), 'utf8');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const ROUTE_ACTIONS_SRC = readFileSync(join(REPO, 'apps/preview/src/routeActions.ts'), 'utf8');
const SCREENS_DIR = join(REPO, 'screens/src');

function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 401 ? 'Unauthorized' : 'OK',
    headers: new Headers(), // 批16/19：桥回填头探测（fetch Response.headers 接口；空 Headers = 无回填头）
    async json() {
      return body;
    },
  } as unknown as Response;
}

afterEach(() => {
  setUnauthorizedHandler(null);
  clearSessionToken();
  vi.restoreAllMocks();
});

describe('公开页判定（避免循环跳转）', () => {
  it('登录页 / 初始化账号 / 激活与许可自助通道属于公开页；业务屏不属于', () => {
    for (const p of ['/login', '/setup-account', '/activate', '/license/status', '/license/transfer', '/license/import']) {
      expect(isAuthPublicPath(p), `${p} 应为公开页`).toBe(true);
    }
    expect(AUTH_PUBLIC_PATHS).toContain('/login');
    expect(isAuthPublicPath('/login/extra')).toBe(true);
    for (const p of ['/runs', '/master/materials', '/setup', '/', '']) {
      expect(isAuthPublicPath(p), `${p} 不应是公开页`).toBe(false);
    }
  });
});

describe('createUnauthorizedRedirector（纯逻辑）', () => {
  it('业务屏 401 → 跳一次 /login；并发多次只跳一次（不重复 assign）', () => {
    const redirect = vi.fn();
    const onUnauthorized = createUnauthorizedRedirector({ getPath: () => '/runs', redirect });
    expect(onUnauthorized('/api/v1/runs')).toBe(true);
    expect(onUnauthorized('/api/v1/session')).toBe(false);
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith('/login');
  });

  it('登录页/公开页 401 不跳（避免循环）', () => {
    for (const path of ['/login', '/setup-account', '/activate', '/license/status']) {
      const redirect = vi.fn();
      const onUnauthorized = createUnauthorizedRedirector({ getPath: () => path, redirect });
      expect(onUnauthorized('/api/v1/license'), `${path} 不该触发跳转`).toBe(false);
      expect(redirect).not.toHaveBeenCalled();
    }
  });
});

describe('api-client 唯一 401 钩子：清令牌 + 通知 + 仍抛 ApiError（错误漏斗不破）', () => {
  it('request 401：处理器收到 path、本地令牌清除、仍抛 ApiError(401/UNAUTHORIZED)', async () => {
    const calls: string[] = [];
    setUnauthorizedHandler((path) => calls.push(path));
    setSessionToken('token-before-401');
    const client = createApiClient({
      baseUrl: 'http://api.test',
      fetchImpl: async () => response(401, { error: { code: 'UNAUTHORIZED', message: '尚未登录' } }),
    });
    await expect(client.request('/api/v1/runs')).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      code: 'UNAUTHORIZED',
    });
    expect(calls).toEqual(['/api/v1/runs']);
    expect(getSessionToken()).toBeNull();
  });

  it('处理器自身抛错不掩盖原始 ApiError（错误漏斗优先）', async () => {
    setUnauthorizedHandler(() => {
      throw new Error('handler boom');
    });
    setSessionToken('t');
    const client = createApiClient({
      baseUrl: 'http://api.test',
      fetchImpl: async () => response(401, { error: { code: 'UNAUTHORIZED', message: '尚未登录' } }),
    });
    const err = await client.request('/api/v1/runs').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
  });

  it('downloadWithSession 401 同样走钩子（清令牌 + 通知 + 抛 ApiError）', async () => {
    const calls: string[] = [];
    setUnauthorizedHandler((path) => calls.push(path));
    setSessionToken('token-before-download');
    let thrown: unknown = null;
    try {
      await downloadWithSession('/api/v1/export?table=x', 'x.csv', {
        baseUrl: 'http://api.test',
        fetchImpl: async () => response(401, { error: { code: 'UNAUTHORIZED', message: '尚未登录' } }),
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).status).toBe(401);
    expect(calls).toEqual(['/api/v1/export?table=x']);
    expect(getSessionToken()).toBeNull();
  });

  it('没有注册处理器时（KPT/滚动线等）401 只清令牌并抛错，不产生跳转副作用', async () => {
    expect(getUnauthorizedHandler()).toBeNull();
    setSessionToken('t');
    const client = createApiClient({
      baseUrl: 'http://api.test',
      fetchImpl: async () => response(401, { error: { code: 'UNAUTHORIZED', message: '尚未登录' } }),
    });
    await expect(client.request('/api/v1/runs')).rejects.toMatchObject({ status: 401 });
    expect(getSessionToken()).toBeNull();
  });
});

describe('装配接线：App 注册钩子；不逐屏重复实现；KPT 不误伤', () => {
  it('App.tsx 在模块作用域调用 installUnauthorizedRedirect() 一次', () => {
    const code = stripComments(APP_SRC);
    expect(code.match(/installUnauthorizedRedirect\(\);/g)).toHaveLength(1);
    expect(code.indexOf('installUnauthorizedRedirect();')).toBeLessThan(code.indexOf('export function App()'));
  });

  it('api-client 的 client.ts 两处 401 都走 notifyUnauthorized；routeActions 是唯一注册处', () => {
    expect(CLIENT_SRC.match(/notifyUnauthorized\(path\)/g)).toHaveLength(2);
    expect(ROUTE_ACTIONS_SRC).toContain('setUnauthorizedHandler(createUnauthorizedRedirector');
    // 屏幕层不各自跳 /login（不逐屏重复实现）
    const screenFiles = ['MRP03Runs.tsx', 'MRP06Materials.tsx', 'MRP22Audit.tsx', 'MRP23License.tsx'];
    for (const file of screenFiles) {
      const src = stripComments(readFileSync(join(SCREENS_DIR, 'mrp', file), 'utf8'));
      expect(src, `${file} 不应自己实现 401 跳登录`).not.toContain('location.assign');
      expect(src).not.toContain("'/login'");
    }
  });

  // doc 86 · 开源子集：KPT 侧对照断言剔除（key-portal/web 不在 staging）

  it('installUnauthorizedRedirect 可注入、可清理（测试/卸载恢复）', () => {
    const redirect = vi.fn();
    const stop = installUnauthorizedRedirect({ getPath: () => '/runs', redirect });
    expect(getUnauthorizedHandler()).not.toBeNull();
    getUnauthorizedHandler()!('/api/v1/runs');
    expect(redirect).toHaveBeenCalledWith('/login');
    stop();
    expect(getUnauthorizedHandler()).toBeNull();
  });
});
