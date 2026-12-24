/**
 * 最小 REST 接入层 —— R-12。
 *
 * 规范：`/api/v1`、统一错误体、分页返回总数、UTC 存储按组织时区展示、幂等键、限流。
 * **鉴权不信任前端传入的组织标识** —— 组织标识一律取自服务端会话。
 * 接入层只做路由 / 鉴权 / 参数校验 / 限流，**不含业务规则**。
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DomainError, type VerifyResult } from '@mrp/core';
import type { LicenseGuard, LicenseGuardDecision } from '../middleware/licenseGuard';

export interface RequestContext {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
  /** 服务端会话解析出的组织标识；**不取自请求体或查询参数** */
  readonly orgId: string;
  readonly operator: string;
  /** 服务端会话解析出的用户档案（P-04）；未登录为 null */
  readonly user?: import('@mrp/core').User | null;
  /** 幂等键 */
  readonly idempotencyKey: string | null;
}

export type Handler = (ctx: RequestContext) => Promise<unknown>;

/**
 * 流式响应上下文（SSE 等）—— item 46。
 *
 * 路由管线（resolveSession → roleGuard → rateLimit → licenseGuard）**原样先跑完**，
 * 只有通过全部守卫才进入流式处理器；处理器按真实执行顺序逐事件写出（不缓冲到结束）。
 * 首个事件写出时才发送 200 + `text/event-stream` 响应头：这样在此之前的参数校验 /
 * 会话归属错误仍可走既有统一 HTTP JSON 错误体；一旦开始流式输出，后续异常统一发
 * `event: error` 并结束，不再改状态码。
 */
export interface StreamContext {
  readonly started: boolean;
  readonly writable: boolean;
  readonly signal: AbortSignal;
  readonly res: ServerResponse;
  /** 写一条 SSE 事件（`event: <name>\ndata: <json>\n\n`）；首个事件触发响应头与 flush */
  writeEvent(event: string, data: unknown): boolean;
  /** 写注释心跳（`:<text>\n\n`，客户端忽略；用于长连接保活） */
  writeComment(text: string): void;
  /** 幂等结束响应 */
  end(): void;
}

export type StreamHandler = (ctx: RequestContext, stream: StreamContext) => Promise<void>;

/** 标记「这是流式处理器」的唯一符号（避免用函数参数个数猜测） */
export const STREAM_HANDLER_MARKER = Symbol('mrp.streamHandler');

/** 把流式处理器标记为流式（Router.add 据此走 SSE 管线，而不是等 handler 返回后 JSON 序列化） */
export function streamHandler(handler: StreamHandler): StreamHandler {
  const wrapped: StreamHandler = (ctx, stream) => handler(ctx, stream);
  Object.defineProperty(wrapped, STREAM_HANDLER_MARKER, { value: true, enumerable: false });
  return wrapped;
}

const SSE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/** SSE 单条事件编码（唯一格式：`event: X\ndata: JSON\n\n`） */
export function formatSseEvent(event: string, data: unknown): string {
  let payload: string;
  try {
    payload = JSON.stringify(data ?? null);
  } catch {
    payload = 'null';
  }
  return `event: ${event}\ndata: ${payload}\n\n`;
}

interface Route {
  readonly method: string;
  readonly pattern: RegExp;
  readonly paramNames: readonly string[];
  readonly handler: Handler;
  readonly streamHandler?: StreamHandler;
}

export interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

/**
 * 把路由声明转成正则。
 *
 * 支持「参数 + 后缀」段，例如 `{runId}:retry`、`{stepId}:complete`。
 * 参数用**惰性**匹配，否则贪婪的 `[^/]+` 会把 `:retry` 后缀一起吞掉。
 */
function toPattern(path: string): { pattern: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const source = path
    .split('/')
    .map((segment) => {
      const match = /^\{([^}]+)\}(.*)$/.exec(segment);
      if (!match) return escape(segment);
      paramNames.push(match[1]!);
      const suffix = match[2] ?? '';
      return `([^/]+?)${escape(suffix)}`;
    })
    .join('/');
  return { pattern: new RegExp(`^${source}$`), paramNames };
}

export interface RouterOptions {
  /** 解析会话：返回组织标识、操作人与**用户档案**；未登录时抛错 */
  readonly resolveSession: (
    headers: IncomingMessage['headers'],
    path: string,
  ) => Promise<{ orgId: string; operator: string; user?: import('@mrp/core').User | null }>;
  /**
   * **鉴权之前的粗粒度限流**（docs/55）—— 第一道闸门。
   *
   * 为什么需要：下面那个 `rateLimit` 细桶在 `roleGuard` **之后**，而
   * 会话解析 / 权限守卫 / licenseGuard 的拒绝分支都是提前 `return`，**根本不经过细桶**。
   * 独立评审实机确认：未登录打 `/api/v1/runs` → 401 不占桶、打 `/api/v1/nope` → 404 不占桶，
   * 于是 401 洪泛、404 路径扫描、403 权限位探测全是零成本；
   * `OPTIONS` 更早（在路由匹配之前）就短路返回 204，连细桶带 CORS 一起旁路。
   *
   * 口径：
   * - 桶键只取 `req.socket.remoteAddress`（见 `coarseIpOf`），**不读 `x-forwarded-for`**
   *   —— 客户端可控的头不能当限流身份（同类问题在 key-portal 侧的修法见 `mrp/docs/52`）；
   * - 阈值必须比细桶**宽得多**（细桶默认 120 次/60 秒，粗桶默认 3000 次/60 秒）：
   *   它防的是洪泛与扫描，不是正常业务；同一 socket 地址（NAT / 本机部署）可能承载多个用户；
   * - **不改变**细桶的分桶规则与相对顺序：会话解析 → 权限守卫 → 细限流 → licenseGuard 原样；
   * - 判定形态与细桶一致（布尔或 `{ allowed, retryAfterSeconds }`），429 走统一出口 `sendError`。
   */
  readonly coarseRateLimit?: (ctx: {
    ip: string;
    method: string;
    path: string;
  }) => boolean | { readonly allowed: boolean; readonly retryAfterSeconds?: number };
  /**
   * 限流：`true` / `allowed: true` 表示放行。
   * 返回带 `retryAfterSeconds` 的判定对象时，429 会同时带 `Retry-After` 响应头
   * 与错误体里的 `details.retryAfterSeconds`（docs/51）。
   */
  readonly rateLimit?: (ctx: {
    path: string;
    operator: string;
  }) => boolean | { readonly allowed: boolean; readonly retryAfterSeconds?: number };
  /**
   * 角色守卫（P-04）。返回 null 放行；返回 HttpError 则拒绝。
   * 缺省不启用（保持既有行为）。
   */
  readonly roleGuard?: (req: {
    method: string;
    path: string;
    user: import('@mrp/core').User | null;
    requestedOrgId: string | null;
  }) => HttpError | null;
  /**
   * `licenseGuard` 中间件（`05` §4.3 / §5.1）。**缺省时行为与本文件此前完全一致**。
   * 只做内存态校验：中间件拿到的是 `resolveVerify()` 给出的当前 `VerifyResult`，
   * 不重复读 license 文件、不重复验签。
   */
  readonly licenseGuard?: LicenseGuard;
  /** 提供当前内存许可态；仅在装配了 `licenseGuard` 时被调用 */
  readonly resolveVerify?: () => Promise<VerifyResult> | VerifyResult;
}

/** 接入层显式 HTTP 错误（用于鉴权错误码按 §1.4.1 的状态码返回） */
export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: number,
    readonly code: string,
    override readonly message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export class Router {
  private readonly routes: Route[] = [];

  add(method: string, path: string, handler: Handler): void;
  add(method: string, path: string, handler: StreamHandler): void;
  add(method: string, path: string, handler: Handler | StreamHandler): void {
    const { pattern, paramNames } = toPattern(path);
    const marked = (handler as unknown as Record<symbol, unknown>)[STREAM_HANDLER_MARKER] === true;
    if (marked) {
      this.routes.push({
        method,
        pattern,
        paramNames,
        handler: async () => {
          throw new HttpError(500, 'INTERNAL', '流式路由只能通过流式入口调用。');
        },
        streamHandler: handler as StreamHandler,
      });
      return;
    }
    this.routes.push({ method, pattern, paramNames, handler: handler as Handler });
  }

  /** 显式注册流式路由（POST 等写方法；仍走完整鉴权 / 守卫 / 限流管线） */
  stream(method: string, path: string, handler: StreamHandler): void {
    this.add(method, path, streamHandler(handler) as unknown as Handler);
  }
  /** 便捷：POST 流式路由 */
  postStream(path: string, handler: StreamHandler): void {
    this.stream('POST', path, handler);
  }

  get(path: string, handler: Handler) {
    this.add('GET', path, handler);
  }
  post(path: string, handler: Handler): void;
  post(path: string, handler: StreamHandler): void;
  post(path: string, handler: Handler | StreamHandler) {
    this.add('POST', path, handler as Handler);
  }
  put(path: string, handler: Handler) {
    this.add('PUT', path, handler);
  }

  match(
    method: string,
    path: string,
  ): { handler: Handler; params: Record<string, string>; streamHandler?: StreamHandler } | null {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(path);
      if (!match) continue;
      const params: Record<string, string> = {};
      route.paramNames.forEach((name, index) => {
        params[name] = decodeURIComponent(match[index + 1] ?? '');
      });
      return {
        handler: route.handler,
        params,
        ...(route.streamHandler === undefined ? {} : { streamHandler: route.streamHandler }),
      };
    }
    return null;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DomainError('VALIDATION_FAILED', '请求体不是合法 JSON。');
  }
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}

/**
 * **驱动 / 底层错误文本的响应体外泄闸门**（doc 57 · D-1）。
 *
 * 为什么需要：`catch` 兜底分支原先把 `error.message` 原样回传（`INTERNAL` / 500）。
 * SQLite 与 PostgreSQL 的约束冲突文案**自带表名、列名、约束名**
 * （实测 `UNIQUE constraint failed: replay_task.replay_id`、
 * `SQLiteError: UNIQUE constraint failed: snapshot_header.snapshot_no`），
 * 于是任何一条没走 `DomainError` 的写冲突都会把库表结构画给客户端——
 * 那既是信息泄露，也是把「程序 bug」伪装成「用户可懂的错误」。
 *
 * 口径：**只裁文本、不裁代码**（code 仍是 `INTERNAL`、status 仍是 500，调用方分支不变）；
 * 命中判据是「底层错误指纹」而不是全量替换，
 * 因为领域代码里那些诚实的中文异常（如「许可档案读取失败」）本来就该让用户看见。
 * 指纹集按两版驱动（SQLite / MSSQL）+ 本仓数据层守卫的实际文案取，宁窄勿宽但不漏已实测的形状。
 */
const DRIVER_ERROR_SIGNATURES: readonly RegExp[] = [
  /\bUNIQUE constraint failed\b/i,
  /\bFOREIGN KEY constraint failed\b/i,
  /\bNOT NULL constraint failed\b/i,
  /\bCHECK constraint failed\b/i,
  /\bno such (table|column|index|view|trigger)\b/i,
  /\bhas no column named\b/i,
  /\bSqlite(Error|Exception)\b/i,
  /\bSQLITE_[A-Z_]+\b/,
  // node:sqlite 的错误码串（`ERR_SQLITE_ERROR` / `ERR_SQLITE_CONSTRAINT_*`）与 MSSQL 状态码族
  /\bERR_SQLITE[A-Z_]*\b/,
  /\bER_DUP_ENTRY\b|\bSQLSTATE\[|state 23\d\d\d\b/i,
  /\bnear "[^"]*": syntax error\b/i,
  /\bSQLException\b|\bMicrosoft\.Data\.SqlClient\b/,
  /\bViolation of (UNIQUE KEY|PRIMARY KEY|FOREIGN KEY|CHECK|UNIQUE INDEX)/i,
  /\bCannot insert duplicate key\b/i,
  /\bi\/o error\b/i,
  /\bdatabase is (locked|busy)\b/i,
];

/** 命中底层指纹时的对外文本（不含表名 / 列名 / 约束名；原文只走下面 `logInternalError` 的进程标准错误，不进响应体） */
export const REDACTED_INTERNAL_MESSAGE = '服务内部错误（数据层冲突或驱动异常），响应体不回传原始底层文本，请按错误码排查装配与迁移。';

/** 该文本是否属于「不许外传」的底层错误指纹（导出给测试与屏侧复用，判据只有一份） */
export function isDriverErrorMessage(message: string): boolean {
  return DRIVER_ERROR_SIGNATURES.some((pattern) => pattern.test(message));
}

/** 兜底分支用：底层指纹 → 固定文本；其余（领域代码自己抛的诚实中文）原样保留 */
export function redactUnexpectedErrorMessage(message: string): string {
  return isDriverErrorMessage(message) ? REDACTED_INTERNAL_MESSAGE : message;
}

/**
 * 「被脱敏掉的原始文本去哪了」的唯一答案（doc 61 · 必须修①）：
 * 命中底层指纹的原文**只写服务进程标准错误**，绝不进响应体、也绝不进任何可回读字段
 * （如 `mcp_call_log.error_message` 会被 `GET /api/v1/mcp/logs` 原样读回 —— 落库就等于泄露）。
 * 本仓没有集中式日志组件，进程标准错误就是运维能看到的那一处；
 * 因此**新增可回读字段时，写库前必须先过 `redactUnexpectedErrorMessage`**（机检 `redactionCoverage.test.ts` 守这条）。
 */
export function logInternalError(scope: string, error: unknown): void {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  try {
    process.stderr.write(`[mrp:internal] ${scope} ${detail}\n`);
  } catch {
    // 诊断通道本身失败不能改变业务结果（也不能因此把原文塞回响应体）
  }
}

/**
 * 一处式处理：**先脱敏、命中就把原文写进程标准错误**。
 * 返回的文本可以安全地进响应体或可回读字段。
 */
export function redactInternalError(scope: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const safe = redactUnexpectedErrorMessage(raw);
  if (safe !== raw) logInternalError(scope, error);
  return safe;
}

/**
 * 从错误 `details` 里取「还要等多久」的秒数。
 * 只认正整数：`undefined`、非数字、0、负数、小数一律视为「没有该信息」，不写响应头。
 */
function retryAfterSecondsOf(details: unknown): number | undefined {
  if (details === null || typeof details !== 'object') return undefined;
  const raw = (details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/**
 * 统一的错误出口：**任何** 429（不限中间件那一路径）只要 `details.retryAfterSeconds`
 * 是正整数，就同时写 `Retry-After` 响应头，保证头与体同源。
 *
 * 为什么需要它：接入层的 `rateLimit` 回调在 router 里发 429 时会带头，
 * 但业务 handler（如滚动线集成模块的**令牌级**限流）是 `throw new HttpError(429, …, {retryAfterSeconds})`，
 * 走的是这里的 catch 分支 —— 于是同一个 429 有两种响应形态。
 * 布尔形式的回调不带 details，行为保持不变：429 但没有该头。
 */
function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  if (status === 429) {
    const seconds = retryAfterSecondsOf(details);
    if (seconds !== undefined) res.setHeader('retry-after', String(seconds));
  }
  send(res, status, errorBody(code, message, details));
}

/**
 * 粗桶（鉴权前第一道闸门）的来源标识 —— **只取 socket 地址**。
 *
 * 客户端可控的头一律不用：`X-Forwarded-For` 的最左段是攻击者自己填的，
 * 拿它建桶等于每请求换一个值就能绕开（那条路已在 key-portal 侧按可信代理修掉，
 * 见 `mrp/docs/52`；这三条产品线不再新开同类口子）。
 * 取不到 socket 地址时归到 `unknown` 一格（保守：宁可共用一格也不放过）。
 */
export function coarseIpOf(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/** 粗桶键（唯一构造点，实现与机检共用同一个字符串口径） */
export const COARSE_BUCKET_PREFIX = 'coarse:';
export function coarseBucketOf(ip: string): string {
  return `${COARSE_BUCKET_PREFIX}${ip}`;
}

/**
 * 粗桶阈值：独立环境变量覆盖，**非正整数直接拒绝启动**（与各服务既有的细桶阈值口径一致，
 * 不静默退化成 `NaN` / 0 —— 0 会让粗桶把所有请求都判成超限）。
 */
export function positiveIntFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  const value = Number(raw ?? String(fallback));
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} 必须是正整数，收到 ${raw ?? '未设置（默认 ' + String(fallback) + '）'}。`);
  }
  return value;
}

/**
 * 接入层的**第一道**闸门：鉴权之前的粗粒度限流。
 * 未装配 `coarseRateLimit` 时行为与本文件此前完全一致（返回 `undefined` 表示未启用）。
 */
function checkCoarseRateLimit(
  options: RouterOptions,
  req: IncomingMessage,
  method: string,
  path: string,
): { allowed: boolean; retryAfterSeconds?: number } | undefined {
  if (!options.coarseRateLimit) return undefined;
  const decision = options.coarseRateLimit({ ip: coarseIpOf(req), method, path });
  return typeof decision === 'boolean' ? { allowed: decision } : decision;
}

async function runStreamRoute(
  handler: StreamHandler,
  ctx: RequestContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const abort = new AbortController();
  let started = false;
  let ended = false;
  const stream: StreamContext = {
    get started() {
      return started;
    },
    get writable() {
      return !ended && !res.writableEnded && !abort.signal.aborted;
    },
    get signal() {
      return abort.signal;
    },
    res,
    writeEvent(event: string, data: unknown): boolean {
      if (ended || res.writableEnded || abort.signal.aborted) return false;
      if (!started) {
        started = true;
        res.writeHead(200, SSE_HEADERS);
        res.flushHeaders?.();
      }
      try {
        res.write(formatSseEvent(event, data));
        return true;
      } catch {
        ended = true;
        return false;
      }
    },
    writeComment(text: string): void {
      if (!started || ended || res.writableEnded) return;
      try {
        res.write(`: ${text.replace(/[\r\n]+/g, ' ')}\n\n`);
      } catch {
        ended = true;
      }
    },
    end(): void {
      if (ended) return;
      ended = true;
      try {
        if (!res.writableEnded) res.end();
      } catch {
        /* 客户端已断开：忽略 */
      }
    },
  };
  const onAbort = () => {
    if (!ended && !res.writableEnded) abort.abort();
  };
  req.on('aborted', onAbort);
  res.on('close', onAbort);

  try {
    await handler(ctx, stream);
    stream.end();
  } catch (error) {
    if (!started) throw error; // 尚未开始流：交回外层统一 HTTP JSON 错误出口
    const message =
      error instanceof HttpError || error instanceof DomainError
        ? error.message
        : '服务内部错误，请稍后重试。';
    // 已开始流：不再改状态码，发 error 事件后结束（不把内部异常细节/凭据写进事件）
    stream.writeEvent('error', { message });
    stream.end();
  } finally {
    req.off('aborted', onAbort);
    res.off('close', onAbort);
  }
}

export function createServer(router: Router, options: RouterOptions) {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';

    // CORS：本地开发，允许 4318 预览访问
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, x-idempotency-key, x-session');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');

    /**
     * 粗桶放在**这里**（CORS 头之后、OPTIONS 短路与路由匹配之前）：
     * - 401（会话解析拒绝）、403（权限守卫拒绝）、404（路由不存在）、429 之前的任何分支
     *   都是提前 `return`，不会经过后面那道细桶，所以洪泛必须在这里挡；
     * - `OPTIONS` 原先在本行之前就短路，等于对所有闸门免检 —— 现在先过粗桶再短路，
     *   放行的 204 与三个 CORS 头**一字未改**；
     * - 429 仍走统一出口（`retry-after` 与体同源）。
     */
    const coarse = checkCoarseRateLimit(options, req, method, url.pathname);
    if (coarse && !coarse.allowed) {
      sendError(
        res,
        429,
        'RATE_LIMITED',
        '请求过于频繁，请稍后重试。',
        coarse.retryAfterSeconds === undefined
          ? undefined
          : { retryAfterSeconds: coarse.retryAfterSeconds, scope: 'coarse' },
      );
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const matched = router.match(method, url.pathname);
    if (!matched) {
      sendError(res, 404, 'NOT_FOUND', `未找到接口：${method} ${url.pathname}`);
      return;
    }

    try {
      const session = await options.resolveSession(req.headers, url.pathname);
      const ctx: RequestContext = {
        method,
        path: url.pathname,
        query: url.searchParams,
        params: matched.params,
        headers: req.headers,
        body: await readBody(req),
        orgId: session.orgId,
        operator: session.operator,
        user: session.user ?? null,
        idempotencyKey: (req.headers['x-idempotency-key'] as string | undefined) ?? null,
      };

      // P-04：角色守卫 —— 不信任前端传入的组织标识
      if (options.roleGuard) {
        const denied = options.roleGuard({
          method,
          path: url.pathname,
          user: ctx.user ?? null,
          requestedOrgId: url.searchParams.get('orgId'),
        });
        if (denied) {
          sendError(res, denied.status, denied.code, denied.message, denied.details);
          return;
        }
      }

      const rateDecision = options.rateLimit?.({ path: url.pathname, operator: ctx.operator });
      const rateAllowed = typeof rateDecision === 'boolean' ? rateDecision : rateDecision?.allowed;
      if (rateDecision !== undefined && rateAllowed === false) {
        const retryAfter = typeof rateDecision === 'boolean' ? undefined : rateDecision.retryAfterSeconds;
        // 布尔分支：details 为空 → 走 sendError 也不会写该头（行为与之前完全一致）
        sendError(
          res,
          429,
          'RATE_LIMITED',
          '请求过于频繁，请稍后重试。',
          retryAfter === undefined ? undefined : { retryAfterSeconds: retryAfter },
        );
        return;
      }

      // licenseGuard：每个请求都过一遍（§4.3「每次请求」）。
      // 只读态拦截写操作；按路由所需功能位拦截越权。GET 与导出端点永不被拦截。
      if (options.licenseGuard) {
        if (!options.resolveVerify) {
          send(
            res,
            500,
            errorBody('INTERNAL', '已装配 licenseGuard，但未提供 resolveVerify（当前内存许可态）。'),
          );
          return;
        }
        const verify = await options.resolveVerify();
        const decision: LicenseGuardDecision = options.licenseGuard({
          method,
          path: url.pathname,
          verify,
        });
        if (!decision.allowed) {
          sendError(res, decision.status, decision.code, decision.message, decision.details);
          return;
        }
      }

      if (matched.streamHandler) {
        await runStreamRoute(matched.streamHandler, ctx, req, res);
        return;
      }

      const result = await matched.handler(ctx);
      send(res, 200, result ?? { ok: true });
    } catch (error) {
      if (error instanceof HttpError) {
        // doc 61 · 必须修①：判据落在**文本**上而不是抛出者身份 —— HttpError 也可以是被别人
        // 用 `new HttpError(500, 'X', err.message)` 转手包进来的驱动原文，闸门对固定中文是无损直通。
        sendError(res, error.status, error.code, redactInternalError(`http:${error.code}`, error), error.details);
        return;
      }
      if (error instanceof DomainError) {
        const status =
          error.code === 'NOT_FOUND'
            ? 404
            : error.code === 'CONFLICT' || error.code === 'RUN_ALREADY_RUNNING' || error.code === 'SAMPLE_DATA_CONFLICT'
              ? 409
              : error.code === 'SETUP_BLOCKED'
                ? 422
                : error.code === 'UNAUTHORIZED'
            ? 401
            : error.code === 'NOT_IMPLEMENTED'
                  ? 501
                  : error.code === 'LICENSE_READ_ONLY'
                    ? 403
                    : 400;
        sendError(res, status, error.code, redactInternalError(`domain:${error.code}`, error), error.details);
        return;
      }
      // D-1：兜底文本过一道驱动指纹闸门（DomainError / HttpError 走上面两条分支，不受影响）
      sendError(
        res,
        500,
        'INTERNAL',
        redactUnexpectedErrorMessage(error instanceof Error ? error.message : '服务内部错误。'),
      );
    }
  });
}

/* ───────────── 分页 ───────────── */

export interface PagedResult<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export function paginate<T>(items: readonly T[], query: URLSearchParams): PagedResult<T> {
  const page = Math.max(1, Number(query.get('page') ?? '1') || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.get('pageSize') ?? '20') || 20));
  const start = (page - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    total: items.length,
    page,
    pageSize,
  };
}
