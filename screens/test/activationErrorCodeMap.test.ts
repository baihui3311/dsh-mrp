/**
 * docs/68 · 证明 docs/67 的错误码解析修复把「码 → 文案」映射表从死代码救活。
 *
 * 修复前：`@mrp/api-client` 的 `client.ts` 只读**顶层** `payload.code`，而服务端线格式是
 * `{ error: { code, message, details? } }`（`router.ts:193 errorBody`）→ 真实码丢成 `HTTP_4xx`、
 * details 丢失。对 `AUTH01Activate` 的后果比「死文案」更糟：
 * `ACTIVATION_ERROR_PRESENTATION['HTTP_403']` 为 undefined → `remote` 为 null →
 * **激活失败时错误区整块不渲染（静默失败）**，11 个码的整套错误 UX 从未生效。
 *
 * 全仓同类映射表实盘清单（见 docs/68 §1）：
 *  - 曾死（走 `@mrp/api-client`，docs/67 修复后复活）：`AUTH01Activate` 的
 *    `ACTIVATION_ERROR_PRESENTATION`（11 码）—— 本文件逐码覆盖；
 *  - 本来就好（各自客户端读嵌套，不经 `@mrp/api-client` 解析）：滚动线 `apps/preview/src/api.ts:57-58`、
 *    key-portal `apps/key-portal/web/src/api.ts:128-129`（两仓均**无**按码映射文案表，错误码直接透传）；
 *  - 与 wire 无关（本地校验/表单选项驱动，不经 ApiError）：`KEY_FORMAT_ERROR_TEXT`（keyFormat.ts）、
 *    `JWS_PARSE_ERROR_TEXT`（jws.ts，AUTH04 的 `result.error` 来自本地 `parseJws`）、
 *    `TRANSFER_REASON_LABEL`（AUTH03 表单选项）、`LicenseErrorState` 四码（docs/67 已测）。
 *
 * 本文件只加测试不改实现；三层链路逐环钉住：
 *  ① 线格式 → 真实 client：11 码逐个喂嵌套响应，断言 `err.code` 是真实码（不是 `HTTP_4xx`）且 details 透传；
 *  ② 码 → 文案表：11 条文案两两互异、tone 档位（手写预期，不从表读回断）、换机/升级标志各归其码；
 *  ③ 表 → 屏：真 ApiError 进 DataState 的静态渲染 + AUTH01 屏源码机检（catch 读 error.code、
 *    渲染走 `ACTIVATION_ERROR_PRESENTATION` 的 text/tone），反向探针钉「写死码 / 写死文案」退化；
 *  ④ 防回归机检（client.ts 必须嵌套优先 + 顶层回退 + details 透传）+ **行为级反向探针**：
 *    把「修复前形态」以纯函数重建，喂同一线格式实测它真的丢码成 `HTTP_429`，机检对该形态判红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ACTIVATION_ERROR_HTTP,
  ApiError,
  createActivationApi,
  createApiClient,
  createLicenseApi,
  LICENSE_CONCURRENT_ACTIVATIONS,
  type ActivationErrorCode,
} from '@mrp/api-client';
import { ACTIVATION_ERROR_PRESENTATION, AUTH01Activate } from '@mrp/screens';
import { DataState, type ResourceState } from '@mrp/ui';

const SCREENS_SRC = resolve(import.meta.dirname, '../src');
const AUTH01_SRC = readFileSync(resolve(SCREENS_SRC, 'auth/AUTH01Activate.tsx'), 'utf8');
const CLIENT_SRC = readFileSync(
  resolve(import.meta.dirname, '../../packages/api-client/src/client.ts'),
  'utf8',
);

/** 去注释（加固版，docs/56 起共用）：只删行首起的块注释 → 丢整行注释 → 截行尾注释并跳过 URL 的 :// */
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

const CODES = Object.keys(ACTIVATION_ERROR_HTTP) as ActivationErrorCode[];

/** 喂真实线格式（嵌套 error{}）的桩 fetch */
function stubFetch(status: number, body: unknown) {
  return (async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
}

/** 经真实 client 解析一个嵌套错误响应 */
async function rejectWith(code: ActivationErrorCode): Promise<ApiError> {
  const status = ACTIVATION_ERROR_HTTP[code];
  const client = createApiClient({
    baseUrl: 'http://stub',
    fetchImpl: stubFetch(status, {
      error: { code, message: `服务端消息（${code}）`, details: { scope: 'activation', code } },
    }),
  });
  const api = createActivationApi(client);
  try {
    await api.activate({
      key: 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXX',
      machineFingerprint: 'fp',
      components: { platform: '', arch: '', cpuModel: '', cpuCores: 0, diskSerial: '', hostname: '' },
      clientVersion: '0.0.0',
    });
    throw new Error(`预期 ${code} 被拒，实际成功`);
  } catch (error) {
    return error as ApiError;
  }
}

/* ───────────── ① 线格式 → 真实 client：11 码逐个，码不丢、details 透传 ───────────── */

describe('① 真实 client 解析嵌套线格式：11 码逐个都是真实码（不是 HTTP_4xx）', () => {
  for (const code of CODES) {
    it(`${code}（HTTP ${String(ACTIVATION_ERROR_HTTP[code])}）`, async () => {
      const err = await rejectWith(code);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(ACTIVATION_ERROR_HTTP[code]);
      expect(err.code).toBe(code); // 修复前这里是 `HTTP_4xx` → 文案表查不到 → 屏静默
      expect(err.code).not.toMatch(/^HTTP_/);
      expect(err.message).toContain(`服务端消息（${code}）`);
      expect(err.details).not.toBeNull(); // details 透传（修复前直接丢失）
      expect(err.details).toMatchObject({ scope: 'activation', code });
    });
  }
});

/* ───────────── ② 码 → 文案表：11 条专属文案 + tone 档位 + 特有标志 ───────────── */

describe('② ACTIVATION_ERROR_PRESENTATION：逐码专属文案与 tone（预期手写，不读表回断）', () => {
  it('11 条文案两两互异且非占位（修复前整张表不可达，这里钉「复活后仍各有其词」）', () => {
    const texts = CODES.map((code) => ACTIVATION_ERROR_PRESENTATION[code].text);
    expect(new Set(texts).size).toBe(11);
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(8);
      expect(text).not.toMatch(/TODO|占位|通用错误/);
    }
  });

  it('tone 档位：提醒类 4 码 warning，拒绝类 7 码 danger（预期手写）', () => {
    const warningCodes: ActivationErrorCode[] = [
      'MACHINE_LIMIT_EXCEEDED',
      'KEY_ALREADY_ACTIVATED',
      'CLOCK_SKEW_DETECTED',
      'RATE_LIMITED',
    ];
    for (const code of CODES) {
      const expected = warningCodes.includes(code) ? 'warning' : 'danger';
      expect(ACTIVATION_ERROR_PRESENTATION[code].tone, code).toBe(expected);
    }
  });

  it('换机入口只属于 MACHINE_LIMIT_EXCEEDED；强制升级只属于 CLIENT_VERSION_TOO_OLD', () => {
    for (const code of CODES) {
      const p = ACTIVATION_ERROR_PRESENTATION[code];
      expect(p.showTransferEntry === true, code).toBe(code === 'MACHINE_LIMIT_EXCEEDED');
      expect(p.forceUpgrade === true, code).toBe(code === 'CLIENT_VERSION_TOO_OLD');
    }
    expect(ACTIVATION_ERROR_PRESENTATION.MACHINE_LIMIT_EXCEEDED.text).toContain(
      String(LICENSE_CONCURRENT_ACTIVATIONS),
    );
    expect(ACTIVATION_ERROR_PRESENTATION.CLIENT_VERSION_TOO_OLD.text).toContain('升级');
    expect(ACTIVATION_ERROR_PRESENTATION.RATE_LIMITED.text).toContain('重试');
    expect(ACTIVATION_ERROR_PRESENTATION.KEY_ALREADY_ACTIVATED.text).toContain('幂等');
  });
});

/* ───────────── ③ 真 ApiError → DataState 渲染 + 屏源码机检 ───────────── */

describe('③ 真 ApiError 进 DataState 的静态渲染（AUTH 屏与所有 useResource 屏共用此漏斗）', () => {
  it('429 RATE_LIMITED 的真解析错误渲染业务错误态（不裸出错误码），不是空态', async () => {
    const err = await rejectWith('RATE_LIMITED');
    const html = renderToStaticMarkup(
      createElement(DataState as never, {
        state: { data: null, loading: false, unavailable: false, error: err, reload: () => {} } as ResourceState<never>,
        children: () => null,
      }),
    );
    expect(html).toContain('alert'); // 错误态（role="alert"）
    expect(html).toContain('操作未完成');
    expect(html).toContain('请联系管理员');
    expect(html).not.toContain('RATE_LIMITED');
    expect(html).not.toContain('服务端消息');
    expect(html).not.toContain('暂无'); // 不是空态
  });

  /**
   * 机检（UX S0 改写）：AUTH01 的未知码兜底必须走通用 UNKNOWN_ERROR_CODE，
   * 不得伪装成 KEY_NOT_FOUND 等具体原因，也**不得把原始响应码/技术码直接上屏**。返回 true = 通过。
   */
  function auth01FallbackOk(auth01Src: string): boolean {
    const src = stripComments(auth01Src);
    // ① catch 仍读真实 error.code（不得写死码）
    if (!src.includes('const code = (error as { code?: string }).code')) return false;
    // ② 兜底走通用码：已知码查表、否则 UNKNOWN_ERROR_CODE（不得再出现 ?? 'KEY_NOT_FOUND' 形态）
    if (!src.includes('const known = typeof code === \'string\' && code in ACTIVATION_ERROR_PRESENTATION;')) return false;
    if (!src.includes('setRemoteError(known ? (code as ActivationErrorCode) : UNKNOWN_ERROR_CODE);')) return false;
    if (src.includes("?? 'KEY_NOT_FOUND'")) return false;
    // ③ 原始码不上屏（不允许任何原始响应码 / rawErrorCode 展示位）
    if (src.includes('rawErrorCode')) return false;
    if (src.includes('原始响应码')) return false;
    // ④ 渲染走文案表的 text 与 tone，错误区 role="alert"
    if (!src.includes('ACTIVATION_ERROR_PRESENTATION[remoteError]')) return false;
    if (!src.includes('remote.tone') || !src.includes('remote.text')) return false;
    if (!src.includes('role="alert"')) return false;
    return true;
  }

  it('机检：AUTH01 未知码兜底走 UNKNOWN_ERROR_CODE 且原始码不上屏（UX S0）', () => {
    expect(auth01FallbackOk(AUTH01_SRC)).toBe(true);
  });

  it('未知码（如 SOME_FUTURE_CODE）显示通用兜底文案且不裸出原始码，而不是「未找到该激活 key」', () => {
    // 表级：兜底条目存在、不臆断原因、不含任何具体旧归属文案
    const fallback = ACTIVATION_ERROR_PRESENTATION.UNKNOWN_ERROR_CODE;
    expect(fallback.text).toContain('未识别的结果');
    expect(fallback.text).toContain('无法判断具体原因');
    expect(fallback.text).not.toContain('原始响应码');
    expect(fallback.text).not.toContain('未找到该激活 key');
    expect(fallback.tone).toBe('danger');
    // 11 个已收录码 + 1 个通用兜底 = 12 条，且已知 11 条文案一字未改（互异性沿用 §② 的 11 码断言）
    for (const code of CODES) {
      expect(ACTIVATION_ERROR_PRESENTATION[code]).toBeDefined();
    }
    expect(new Set([...CODES, 'UNKNOWN_ERROR_CODE'].map((c) => ACTIVATION_ERROR_PRESENTATION[c as keyof typeof ACTIVATION_ERROR_PRESENTATION].text)).size).toBe(12);
  });

  it('反向探针①：兜底改回 ?? KEY_NOT_FOUND（旧误导口径）的合成版 → 机检判红', () => {
    const corrupted = AUTH01_SRC.replace(
      'setRemoteError(known ? (code as ActivationErrorCode) : UNKNOWN_ERROR_CODE);',
      "setRemoteError((code ?? 'KEY_NOT_FOUND') as ActivationErrorCode);",
    );
    expect(corrupted).not.toBe(AUTH01_SRC);
    expect(auth01FallbackOk(corrupted)).toBe(false);
  });

  it('反向探针①b：把原始响应码重新上屏的合成版 → 机检判红', () => {
    const corrupted = AUTH01_SRC.replace(
      '<Badge tone={remote.tone}>{remote.text}</Badge>',
      '<Badge tone={remote.tone}>{remote.text}</Badge><span>原始响应码：{String(code)}</span>',
    );
    expect(corrupted).not.toBe(AUTH01_SRC);
    expect(auth01FallbackOk(corrupted)).toBe(false);
  });

  it('反向探针②：渲染块写死文案（绕开文案表）的合成版 → 机检判红', () => {
    const corrupted = AUTH01_SRC.replace('<Badge tone={remote.tone}>{remote.text}</Badge>', '<Badge tone="danger">通用错误</Badge>');
    expect(corrupted).not.toBe(AUTH01_SRC);
    expect(auth01FallbackOk(corrupted)).toBe(false);
  });
});

/* ───────────── ④ 防回归机检（client.ts）+ 行为级反向探针 ───────────── */

/** 机检：client.ts 必须嵌套优先 + 顶层回退，且 code 来自嵌套源、details 透传进 ApiError */
function clientParsesNested(clientSrc: string): boolean {
  const src = stripComments(clientSrc);
  if (!/const source = payload\.error \?\? payload;/.test(src)) return false; // 嵌套优先 + 顶层回退
  if (!/if \(source\.code\) code = source\.code;/.test(src)) return false; // 码来自嵌套源（退化成顶层 → HTTP_4xx）
  if (!/if \(source\.message\) message = source\.message;/.test(src)) return false;
  if (!/new ApiError\(path, response\.status, code, message, details\)/.test(src)) return false; // details 透传
  return true;
}

describe('④ client.ts 解析防回归机检 + 行为级反向探针', () => {
  it('正向：现行 client.ts 通过机检', () => {
    expect(clientParsesNested(CLIENT_SRC)).toBe(true);
  });

  it('行为级反向探针：「修复前形态」（只读顶层）以纯函数重建，喂同一线格式实测丢码成 HTTP_429', () => {
    // 逐字复刻 docs/67 修复前的解析逻辑（纯 JS，new Function 构造）
    const parsePreFix = new Function(
      'payload',
      'status',
      `
      let code = 'HTTP_' + status;
      let message = 'statusText';
      let details = null;
      try {
        const payload2 = payload;
        if (payload2.code) code = payload2.code;
        if (payload2.message) message = payload2.message;
      } catch {}
      return { code, message, details };
      `,
    );
    const wire = { error: { code: 'RATE_LIMITED', message: '请求过于频繁', details: { scope: 'activation' } } };
    const parsed = parsePreFix(wire, 429) as { code: string; details: unknown };
    // 修复前形态的行为证据：真实码丢失、details 丢失 —— 正是文案表查不到、屏静默的根因
    expect(parsed.code).toBe('HTTP_429');
    expect(parsed.code).not.toBe('RATE_LIMITED');
    expect(parsed.details).toBeNull();
    // 同一响应喂修复后形态 → 真实码保留
    const parseFixed = new Function(
      'payload',
      'status',
      `
      let code = 'HTTP_' + status;
      let message = 'statusText';
      let details = null;
      const source = payload.error ?? payload;
      if (source.code) code = source.code;
      if (source.message) message = source.message;
      details = payload.error?.details ?? payload.details ?? null;
      return { code, message, details };
      `,
    )(wire, 429) as { code: string; details: unknown };
    expect(parseFixed.code).toBe('RATE_LIMITED');
    expect(parseFixed.details).toMatchObject({ scope: 'activation' });
  });

  it('反向探针③：把解析改回只读顶层（修复前形态）的合成 client 源码 → 机检判红', () => {
    // docs/71 起该解析表达式在 client.ts 出现两处（request 与 downloadWithSession），机检的是
    // request 路径那一处 —— 探针必须**两处同改**，否则 request 路径仍在、机检仍绿（假探针）
    const corrupted = CLIENT_SRC.replaceAll(
      'const source = payload.error ?? payload;',
      'const source = payload;',
    );
    expect(corrupted).not.toBe(CLIENT_SRC);
    expect(clientParsesNested(corrupted)).toBe(false);
  });

  it('反向探针④：摘掉 details 透传的合成 client 源码 → 机检判红', () => {
    const corrupted = CLIENT_SRC.replace(
      'new ApiError(path, response.status, code, message, details)',
      'new ApiError(path, response.status, code, message)',
    );
    expect(corrupted).not.toBe(CLIENT_SRC);
    expect(clientParsesNested(corrupted)).toBe(false);
  });
});
