/**
 * 接口客户端 —— 只声明签名与错误语义，不含任何假数据。
 * 本轮（界面阶段）服务端未建（`packages/server` 属工程骨架阶段），
 * 因此所有调用都会以 `ApiUnavailableError` 失败，界面据此渲染**真实空态**。
 */

export class ApiUnavailableError extends Error {
  override readonly name = 'ApiUnavailableError';
  constructor(
    readonly path: string,
    readonly reason?: unknown,
  ) {
    super(`接口不可用：${path}`);
  }
}

export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly path: string,
    readonly status: number,
    readonly code: string,
    override readonly message: string,
    /**
     * 服务端结构化错误详情（docs/59 四码的 `error.details`：label/limit/current/prospective/edition…）。
     * 服务端线格式是 `{ error: { code, message, details? } }`（`router.ts:193 errorBody`）。
     */
    readonly details: Record<string, unknown> | null = null,
  ) {
    super(message);
  }
}

/** §4.5：MRP 个人版本机服务端口 5089（5088 已被 bhmrp-web 的 mock BFF 占用） */
export const DEFAULT_API_BASE_URL = 'http://127.0.0.1:5089';

/**
 * docs/89 · C-3/C-12：接口地址**可由环境变量注入**（部署与端口分离的前提）。
 *
 * - 浏览器侧：Vite 在**构建/启动时**把 `MRP_API_BASE_URL` 注入为常量 `__MRP_API_BASE_URL__`
 *   （见 `apps/preview/vite.config.ts` 的 `define`；同时支持 shell 环境变量与 `.env` 文件）。
 *   用「编译期常量」而不是 `import.meta.env`：后者需要 `vite/client` 类型，
 *   而本包也被滚动线的 tsconfig（只有 node 类型）一并检查 → 会让跨仓类型检查报错。
 * - Node 侧（服务端 / CLI / 测试）：读真实 `process.env.MRP_API_BASE_URL`。
 * - 缺省值不变：`DEFAULT_API_BASE_URL`（5089），**当前运行行为零变化**。
 */
declare const __MRP_API_BASE_URL__: string | undefined;
export const API_BASE_URL_ENV_KEYS = ['MRP_API_BASE_URL', 'VITE_MRP_API_BASE_URL'] as const;

/** 纯函数：给定环境变量表 → 规范化后的接口地址（空串 / 非字符串一律忽略，缺省 5089） */
export function resolveApiBaseUrl(env: Record<string, string | undefined> = {}): string {
  for (const key of API_BASE_URL_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  }
  return DEFAULT_API_BASE_URL;
}

/** 当前进程/浏览器环境变量表（浏览器侧编译期常量注入，Node 侧真实 env） */
function currentEnv(): Record<string, string | undefined> {
  const injected = typeof __MRP_API_BASE_URL__ === 'undefined' ? undefined : __MRP_API_BASE_URL__;
  const nodeEnv = typeof process === 'undefined' ? undefined : process.env;
  return {
    ...(nodeEnv ?? {}),
    ...(injected === undefined ? {} : { MRP_API_BASE_URL: injected }),
  };
}

/** 环境变量注入后的接口地址（未注入时 = `DEFAULT_API_BASE_URL`） */
export function apiBaseUrlFromEnv(): string {
  return resolveApiBaseUrl(currentEnv());
}

/* ───────────── 会话令牌（docs/71）─────────────
 * 服务端只认 `x-session` 头里的会话令牌（login/setup 响应体携带）。
 * 令牌存 localStorage（模块级共享：screens 各屏各自 `createApiClient()` 也能带上同一凭据），
 * 刷新页面不丢；服务端会话行在库里，服务重启后令牌仍有效（从库恢复）。
 * 登出时清除；任何接口返回 401 时也清除（会话已被服务端删除 / 失效）。
 */
const SESSION_STORAGE_KEY = 'mrp.session.token';

let sessionToken: string | null = null;

function readStoredToken(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(SESSION_STORAGE_KEY) ?? null) : null;
  } catch {
    return null; // 无 localStorage 环境（SSR / 测试）：仅模块内存
  }
}

sessionToken = readStoredToken();

export function setSessionToken(token: string): void {
  sessionToken = token;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SESSION_STORAGE_KEY, token);
  } catch {
    /* 无 localStorage 环境只保留内存态 */
  }
}

export function getSessionToken(): string | null {
  return sessionToken ?? readStoredToken();
}

export function clearSessionToken(): void {
  sessionToken = null;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* 同上 */
  }
}

/* ───────────── 401 统一处理（item 27 · X-01）─────────────
 * 未登录访问业务屏时，服务端返回 401。逐屏各自跳转会造成「有的屏跳、有的屏只显空态」的口径分裂，
 * 也会在屏内错误漏斗之外长出第二套跳转逻辑。这里只提供**一个进程级钩子**：
 *  - api-client 在 401 时清令牌后调用它（不吞原始 `ApiError`，屏内错误漏斗语义保持不变）；
 *  - 装配层（MRP `apps/preview/src/App.tsx`）注册「跳 /login 且避开登录/公开页」的处理器；
 *  - 没有注册处理器时（KPT / 滚动线 / 其它消费方）什么都不发生 —— **不误伤**。
 */
export type UnauthorizedHandler = (path: string) => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

/** 注册/清除 401 处理器（传 `null` 清除）。返回清除函数，便于测试或卸载恢复。 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): () => void {
  unauthorizedHandler = handler;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
  };
}

/** 读取当前 401 处理器（测试/诊断用） */
export function getUnauthorizedHandler(): UnauthorizedHandler | null {
  return unauthorizedHandler;
}

/** 通知 401 处理器；处理器自身抛错不影响原 `ApiError` 抛出（错误漏斗优先） */
export function notifyUnauthorized(path: string): void {
  const handler = unauthorizedHandler;
  if (!handler) return;
  try {
    handler(path);
  } catch {
    /* 处理器失败不得掩盖原始 API 错误 */
  }
}

/**
 * docs/71：浏览器级下载（带 `x-session` 头）。替代 `window.open`——后者带不了自定义头，
 * 在「服务端只认会话头」后必 401；fetch + Blob 不把令牌放进 URL（不落日志 / 历史）。
 * 非 2xx 抛 `ApiError`（复用同一解析口径），由调用方呈现错误态。
 */
export async function downloadWithSession(path: string, fallbackName: string, options: ApiClientOptions = {}): Promise<void> {
  // docs/89 C-3：环境变量可注入（缺省仍是 5089）
  const baseUrl = options.baseUrl ?? apiBaseUrlFromEnv();
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const token = getSessionToken();
  const response = await doFetch(`${baseUrl}${path}`, {
    headers: token ? { 'x-session': token } : undefined,
  });
  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    let message = response.statusText;
    try {
      const payload = (await response.json()) as {
        code?: string;
        message?: string;
        error?: { code?: string; message?: string };
      };
      const source = payload.error ?? payload;
      if (source.code) code = source.code;
      if (source.message) message = source.message;
    } catch {
      /* 非 JSON 错误体，保留状态码语义 */
    }
    if (response.status === 401) {
      clearSessionToken();
      notifyUnauthorized(path);
    }
    throw new ApiError(path, response.status, code, message);
  }
  const blob = await response.blob();
  const disposition = response.headers.get('content-disposition') ?? '';
  const match = /filename\*?=(?:UTF-8''|")?([^\";]+)/i.exec(disposition);
  const name = match?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  /**
   * doc 81 · O9 必须修 #1：自定义请求头透传（幂等键 `x-idempotency-key` 等契约头的唯一通道）。
   * 合入顺序在 `content-type` / `x-session` 之后 ⇒ 调用方**不能覆盖**鉴权头，只能追加业务头。
   */
  readonly headers?: Record<string, string>;
}

export interface ApiClient {
  request<T>(path: string, options?: RequestOptions): Promise<T>;
  /**
   * 纯增量（item 40 · Agent SSE）：返回原始 `Response` 供流式读取（`text/event-stream`）。
   * 鉴权头、401 清令牌 + X-01 统一跳转、错误体解析与 `request` 共用同一套实现；
   * 非 2xx 抛 `ApiError`，网络不可达抛 `ApiUnavailableError`，用户主动取消（AbortError）原样抛出。
   */
  stream(path: string, options?: RequestOptions): Promise<Response>;
}

/** 解析非 2xx 响应为 `ApiError`（`request` / `stream` 共用一份口径） */
async function parseApiError(response: Response, path: string): Promise<ApiError> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText;
  let details: Record<string, unknown> | null = null;
  try {
    // 服务端错误线格式是 `{ error: { code, message, details? } }`（`router.ts:193 errorBody`）；
    // docs/67 前只读顶层字段，真实 code 会丢成 HTTP_403、details 直接丢失
    const payload = (await response.json()) as {
      code?: string;
      message?: string;
      details?: Record<string, unknown>;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    const source = payload.error ?? payload;
    if (source.code) code = source.code;
    if (source.message) message = source.message;
    details = payload.error?.details ?? payload.details ?? null;
  } catch {
    /* 响应体非 JSON，保留状态码语义 */
  }
  // docs/71：会话被服务端删除 / 失效（401）时本地令牌一并清除，避免带着死令牌重试；
  // item 27 · X-01：同一处通知登记过的 401 处理器（装配层据此统一跳 /login），
  // 但**仍然抛出** ApiError —— 屏内错误漏斗保持原样，不因跳转逻辑改变错误语义。
  if (response.status === 401) clearSessionToken();
  if (response.status === 401) notifyUnauthorized(path);
  return new ApiError(path, response.status, code, message, details);
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  // docs/89 C-3：baseUrl 可由环境变量注入（`MRP_API_BASE_URL`）；缺省仍是 5089，行为不变
  const baseUrl = options.baseUrl ?? apiBaseUrlFromEnv();
  const doFetch = options.fetchImpl ?? globalThis.fetch;

  const buildInit = (reqOptions: RequestOptions): RequestInit => {
    const token = getSessionToken();
    return {
      method: reqOptions.method ?? 'GET',
      headers: {
        // doc 91-⑥（82-③）：调用方自定义头**先**合入，鉴权头**最后**写入——结构上保证
        // 调用方无法覆盖 `x-session` / `content-type`（82-③ 走查发现的顺序性保护缺陷）
        ...(reqOptions.headers ?? {}),
        ...(reqOptions.body === undefined ? {} : { 'content-type': 'application/json' }),
        // docs/71：服务端只认 `x-session` 头里的会话令牌；未登录（无令牌）则不带，
        // 由服务端按 publicPaths 决定放行（激活/续期等自助恢复通道）或 401
        ...(token ? { 'x-session': token } : {}),
      },
      body: reqOptions.body === undefined ? undefined : JSON.stringify(reqOptions.body),
      signal: reqOptions.signal,
    };
  };

  return {
    async request<T>(path: string, reqOptions: RequestOptions = {}): Promise<T> {
      let response: Response;
      try {
        response = await doFetch(`${baseUrl}${path}`, buildInit(reqOptions));
      } catch (error) {
        // 服务未起 / 网络不可达 —— 界面必须渲染真实空态，不得回退到假数据
        throw new ApiUnavailableError(path, error);
      }

      // 批16/批19（doc 108/111 · SSO 桥回填）：DSH 反代对桥生效的响应带 `x-bhmrp-session` 头
      //（含 **401 重放后**的响应——旧失效令牌的死锁由此解开）。读头即自愈更新本地存储，
      // 前端登录态与后续请求随之接通。standalone 无此响应头 ⇒ 永不触发。
      const bridgedSession = response.headers.get('x-bhmrp-session');
      if (bridgedSession) setSessionToken(bridgedSession); // 空串跳过（诚实空态）；真令牌自愈

      if (!response.ok) {
        throw await parseApiError(response, path);
      }

      return (await response.json()) as T;
    },

    async stream(path: string, reqOptions: RequestOptions = {}): Promise<Response> {
      let response: Response;
      try {
        response = await doFetch(`${baseUrl}${path}`, buildInit(reqOptions));
      } catch (error) {
        // 用户主动中断（AbortController）是正常流程，原样抛出；其余按接口不可达处理
        const name = (error as { name?: string } | null)?.name;
        if (reqOptions.signal?.aborted === true || name === 'AbortError') throw error;
        throw new ApiUnavailableError(path, error);
      }
      if (!response.ok) {
        throw await parseApiError(response, path);
      }
      return response;
    },
  };
}

/** 只读拦截（`05` §5.1 licenseGuard）：写操作在只读态返回 403 LICENSE_READ_ONLY */
export const LICENSE_READ_ONLY_CODE = 'LICENSE_READ_ONLY';
