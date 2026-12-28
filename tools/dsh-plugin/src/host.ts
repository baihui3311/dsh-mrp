/**
 * BHMRP 个人版 · DeepSeek Harness 插件（路线 A · 整体子进程，doc 75）。
 *
 * ## 做什么
 *  1. 用宿主的 `ctx.subprocess`（`@deepseek-ai/dsh-subprocess` seam，**契约经 GitHub
 *     源码实读**：`SubprocessRuntime.spawn(spec)` / `terminate()`，spec = argv/cwd/stdio/graceMs/env）
 *     把 BHMRP personal server **原样拉起为子进程**——数据落位维持现路径（D-A5，不 profile 化）；
 *  2. `ctx.effect` 注册卸载钩子：Harness 卸载/重载插件即终止子进程（terminate 阶梯 + 退出等待）；
 *  3. `ctx.connection.fetch.register` 挂健康透传路由 `/api/v1/auth/status`（公开端点，免会话）；
 *  4. 注册 **1 个只读工具** `bhmrp_demand_pool`：HTTP 读本机 server 的需求池
 *     （`GET /api/v1/demand/pool`，冲销明细 + 需求订单）并渲染简表。
 *
 * ## 安全声明（D-A4，务必读完再用）
 *  - DeepSeek Harness 是**开发者预览**且官方明示**未接受安全审计**（SAFETY.zh.md）；
 *  - BHMRP server 含 **ERP 内网外呼**与**许可校验/机器指纹**逻辑；
 *  - 宿主子进程环境会**剥除 KEY/PASSWORD/SECRET/TOKEN 形态的环境变量**
 *    （`@deepseek-ai/dsh-subprocess` 的 scrubbedParentEnv，源码实读）——
 *    因此 `MRP_ERP_CREDENTIAL_KEY` 默认到不了子进程 ⇒ **ERP 适配器按 fail-closed 拒装配**；
 *    若确需 ERP 能力，用 config `env` 显式选择性放行（责任在使用者）。
 *  ⇒ 建议：本插件运行于沙箱外，或使用者知悉上述风险后再开启。
 *
 * ## 依赖与边界
 *  - **零 npm 依赖**：宿主服务（subprocess/tools/connection）按 Cordis 结构性类型消费
 *    （不 import 宿主包 —— 宿主 loader 负责真实类型与校验）；
 *  - server 启动命令由 config 提供（缺省 = 宿主 Node 直跑 TS 源，Node ≥22.6 类型剥离）；
 *    serverCommand 含路径时请给**绝对路径**（seam 的 resolveExecutable 拒绝含分隔符的相对路径）。
 */
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';

export const name = 'bhmrp'
// doc 83 · D-2：宿主实跑修正——Cordis 语义要求**用到的每个服务都必须列入 inject**，
// 否则属性访问即抛 `cannot get property ... without inject`（O-D1 的 mock-ctx 单测盖不住这条）。
// 三服务在 web profile 组合中都有提供：subprocess（dsh-subprocess）/ tools（dsh-tools，base bundle）/
// connection（dsh-client-connection，web-app bundle）。
export const inject = ['subprocess', 'tools', 'connection', 'connection:authentication', 'webServer'] as const

/* ───────────── 配置契约（cordis.patch.yml 的 config: 块） ───────────── */

export interface BhmrpPluginConfig {
  /** 拉起 BHMRP server 的可执行文件；缺省 = 宿主 Node（`process.execPath`，直跑 TS 源） */
  readonly serverCommand?: string
  /** server 参数；缺省 = `['apps/personal/server/main.ts']`（staging 仓内的 TS 源入口） */
  readonly serverArgs?: readonly string[]
  /** server 基址（健康透传与工具出站请求的目标）；缺省 `http://127.0.0.1:5089` */
  readonly baseUrl?: string
  /** 工作目录；缺省 = 从本文件上溯到 BHMRP 仓根 */
  readonly cwd?: string
  /** 可选：使用者的 BHMRP 会话令牌（只进本插件出站请求头；本批不读写任何凭据文件） */
  readonly token?: string
  /**
   * doc 83 · D-2：传给 BHMRP server 子进程的环境变量（如 `MRP_PERSONAL_PORT` /
   * `MRP_PERSONAL_DATA_DIR` / `MRP_ERP_CREDENTIAL_KEY`）。
   * 宿主 `scrubbedParentEnv` 会剥除父环境里 KEY/PASSWORD/SECRET/TOKEN 形态的变量
   * （doc 75 D-A4 实读）⇒ 这些值**必须**经 config 显式给，缺省不透传任何父环境变量。
   */
  readonly env?: Readonly<Record<string, string>>
  /**
   * doc 83 · D-2：env 文件路径（每行 `KEY=VALUE`，`#` 注释行跳过）。
   * 与 `env` 合并（文件先、显式 env 后）；给 `MRP_ERP_CREDENTIAL_KEY` 这类敏感值用——
   * 值放 gitignored 文件（如 `dsh-erp-key.txt`，0600），不进 cordis.patch.yml / git。
   */
  readonly envFile?: string
  /**
   * doc 84 · O-D2：MRP 界面（`apps/preview/dist`，`MRP_API_BASE_URL=/bhmrp/api` 构建版）的目录
   * （含 index.html）。缺省 = 插件内 `dist/preview`；由 webServer 前缀路由 `/bhmrp/` 静态托管
   * （无文件路径回退 index.html ⇒ `/bhmrp/runs` 深链可用），`/bhmrp/api/*` 反代到 `baseUrl`（5091）。
   */
  readonly previewDist?: string
}

/** 缺省值收口（doc 73 §6 D-A5：数据落位维持现路径，不在插件层重定向） */
function readEnvFile(file: string): Record<string, string> {
  const text = readFileSync(file, 'utf8')
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return out
}

function withDefaults(config: BhmrpPluginConfig) {
  // 本文件位于 tools/dsh-plugin/src ⇒ 上溯三级到 BHMRP 仓根（server 源的运行 cwd）
  const cwd = config.cwd ?? resolve(import.meta.dirname, '../../..')
  // 文件先、显式 env 后（显式 config 覆盖文件值）
  const env: Record<string, string> = {
    ...(config.envFile !== undefined ? readEnvFile(config.envFile) : {}),
    ...config.env,
  }
  // doc 83 · D-2：演示会话令牌可经 envFile 的 `BHMRP_SESSION_TOKEN=<值>` 提供
  // （与本机 5091 实例的会话绑定；不进 patch.yml / git）。取出后不再透传给 server 子进程。
  const token = config.token ?? env['BHMRP_SESSION_TOKEN']
  delete env['BHMRP_SESSION_TOKEN']
  // 批12（doc 102 §2 · doc 103）：DSH SSO 共享密钥——envFile 的 `MRP_SSO_SECRET` 行（0600 gitignored，
  // 可与 dsh-erp-key.txt 同文件共存）。**密钥即开关**：不配 = SSO 桥关闭（反代只做宿主认证门）；
  // 配了则 host.ts 与 server 子进程**同读一份值**（env 照常透传给子进程装配同名路由），两端一致。
  const ssoSecret = env['MRP_SSO_SECRET'] ?? ''
  return {
    serverCommand: config.serverCommand ?? process.execPath,
    serverArgs: config.serverArgs ?? ['apps/personal/server/main.ts'],
    baseUrl: (config.baseUrl ?? 'http://127.0.0.1:5089').replace(/\/+$/, ''),
    cwd,
    previewDist: config.previewDist ?? resolve(import.meta.dirname, '../dist/preview'),
    token,
    ssoSecret,
    // doc 83 · D-2：文件先、显式 env 后；空对象不透传（保持 doc 75「缺省零环境」形状）
    env: Object.keys(env).length > 0 ? env : undefined,
  }
}

/* ───────────── 宿主服务：结构性类型（不 import 宿主包） ───────────── */

interface SubprocessHandleLike {
  terminate?: () => unknown | Promise<unknown>
  waitForExit?: () => Promise<unknown>
}

interface SubprocessSeam {
  /** 实读契约：`SubprocessRuntime.spawn(spec) → handle`（spec 全显式，无 shell 解释） */
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: { stdin: 'ignore' | 'pipe'; stdout: 'inherit'; stderr: 'inherit' }
    graceMs: number
    /** doc 83 · D-2：显式给子进程的环境变量（scrubbedParentEnv 之外的唯一通道） */
    env?: Readonly<Record<string, string>>
  }): SubprocessHandleLike
}

interface ToolRegistrar {
  register(tool: Record<string, unknown>): void
}

interface ConnectionSeam {
  fetch: {
    register(route: {
      path: string
      methods: readonly string[]
      requestBody?: string
      fetch(req: Request): Promise<Response>
    }): void
  }
  /**
   * 批12（doc 102 §1.1 · doc 103）：宿主原生认证判定（`dsh-client-connection` admit）——
   * 校验请求的宿主签名 cookie / launch token（isTrusted + browserAuth），通过返回 `{ peer }`
   * （principal=owner）、否则 `{ rejection: 401 | 403 }`。插件与宿主同进程（cordis patch），
   * secret 一致 ⇒ 反代用它作「宿主已登录」门，不自行验宿主 cookie。
   */
  admit(request: unknown): { peer?: unknown; rejection?: number }
}

/** doc 84 · O-D2：宿主 WebServer seam（packages/host/webserver：exact/prefix + resource/handler + auth） */
interface WebServerSeam {
  register(route: {
    kind: 'exact' | 'prefix'
    /** 绝对路径，无尾斜杠；prefix p 匹配 p 与 p/<anything> */
    path: string
    /** GET/HEAD 形态（Fetch in/out）——静态托管用 */
    resource?: (request: Request, peer?: unknown) => Promise<Response>
    /** 全方法形态（IncomingMessage/ServerResponse）——反代用 */
    handler?: (req: unknown, res: unknown, peer?: unknown) => void | Promise<void>
    /** 缺省 required（宿主已认证 Peer 才可达） */
    auth?: string
  }): () => void
}

interface HarnessContext {
  subprocess: SubprocessSeam
  tools: ToolRegistrar
  connection: ConnectionSeam
  webServer: WebServerSeam
  /** cordis 事件（官方 authentication-token 同形状）：webserver/entry-url 收集启动入口 */
  on(event: 'webserver/entry-url', listener: (baseUrl: string, entries: { label: string; url: string; open: boolean }[]) => void): unknown
  effect(fn: () => void | (() => void | Promise<void>)): void
}

/** 宿主 `defineTool` 的本地恒等形式（宿主注册时自会校验结构；此处不 import 宿主 sdk） */
const defineTool = <T extends Record<string, unknown>>(tool: T): T => tool

/* ───────────── apply ───────────── */

export function apply(ctx: HarnessContext, config: BhmrpPluginConfig = {}): void {
  const cfg = withDefaults(config)
  let started = false

  // ① 拉起 BHMRP personal server（原样子进程；D-A5：数据目录沿用 server 自身的现路径）
  const handle = ctx.subprocess.spawn({
    argv: [cfg.serverCommand, ...cfg.serverArgs],
    cwd: cfg.cwd,
    stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
    graceMs: 3_000,
    ...(cfg.env !== undefined ? { env: cfg.env } : {}),
  })
  started = true

  // ② 卸载即停：terminate 阶梯 + 退出等待（handle 的方法名经 GitHub 源码实读）
  ctx.effect(() => () => {
    if (!started) return
    started = false
    try {
      void (handle.terminate?.() as unknown)
    } catch {
      // terminate 已在退出阶梯中处理；这里吞掉重复终止的同步错误
    }
    if (typeof handle.waitForExit === 'function') void handle.waitForExit().catch(() => undefined)
  })

  // ③ 健康透传：`/api/v1/auth/status` 是 server 的**公开端点**（免会话，实读 guardRules）
  ctx.connection.fetch.register({
    path: '/api/v1/auth/status',
    methods: ['GET'],
    async fetch(): Promise<Response> {
      const upstream = await fetch(`${cfg.baseUrl}/api/v1/auth/status`)
      const body = await upstream.text()
      return new Response(body, {
        status: upstream.status,
        headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
      })
    },
  })

  // ④ 只读工具：需求池（MRP-12；冲销明细 + 需求订单）
  ctx.tools.register(
    defineTool({
      name: 'bhmrp_demand_pool',
      description:
        '读取本机 BHMRP 服务的需求池（MRP-12：冲销明细与需求订单，分页）。只读；需要 BHMRP 已启动且持有有效会话令牌。',
      parameters: {
        type: 'object',
        properties: {
          organizationId: {
            type: 'string',
            description: '组织 ID（可选；服务端以登录会话为准，传值仅作展示提示）',
          },
          material: { type: 'string', description: '物料编码（可选；仅作提示性过滤说明）' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            details: { type: 'array' },
            orders: { type: 'array' },
          },
        },
        render: renderDemandPool,
      },
      execute: async (args: { organizationId?: string; material?: string } = {}) => {
        const headers: Record<string, string> = { accept: 'application/json' }
        // doc 83 · D-2 实读修正：BHMRP server 只认 `x-session` 头（main.ts resolveSession，库驱动会话）；
        // O-D1 写的 `Authorization: Bearer` 不会被认（工具将永远 401）。
        if (cfg.token) headers['x-session'] = cfg.token
        const response = await fetch(`${cfg.baseUrl}/api/v1/demand/pool`, { headers })
        const text = await response.text()
        let payload: unknown
        try {
          payload = JSON.parse(text) as unknown
        } catch {
          payload = { raw: text.slice(0, 500) }
        }
        if (!response.ok) {
          // 诚实失败：401/403 带出「需要会话令牌」的处置说法，不伪造空数据
          return {
            ok: false as const,
            status: response.status,
            hint:
              response.status === 401 || response.status === 403
                ? '需要 BHMRP 登录会话：请把会话令牌填入插件 config.token，或改从 BHMRP Web 界面查看。'
                : `上游返回 ${String(response.status)}，未取得需求池数据。`,
            material: args.material ?? null,
            organizationId: args.organizationId ?? null,
          }
        }
        return {
          ok: true as const,
          status: response.status,
          organizationId: args.organizationId ?? null,
          material: args.material ?? null,
          pool: payload as { details?: unknown[]; orders?: unknown[] },
        }
      },
    }),
  )

  /* ── 批12（doc 102 §2 · doc 103）：DSH SSO 会话桥 ──
   * `ssoSecret` 配置了才启用：反代对**无 `x-session` 头**的请求注入 host.ts 换来的 MRP 会话令牌
   * （先经一次 `POST {baseUrl}/api/v1/auth/sso` 握手：HMAC-SHA256(secret, `${ts}\n${subject}`)，
   * subject 固定 `dsh-host`——宿主身份模型只有 owner，见 doc 102 §1.1）。令牌只存内存、不落盘；
   * 握手失败或注入后上游 401 ⇒ 清缓存并在下一请求重握手；握手失败不阻塞原请求（透传 ⇒ server 401，诚实）。
   * 用户手动登录（浏览器带 `x-session`）优先，绝不被 SSO 令牌覆盖。 */
  const ssoEnabled = cfg.ssoSecret !== ''
  let ssoToken: string | null = null
  const ssoHandshake = async (): Promise<string | null> => {
    const ts = String(Math.floor(Date.now() / 1000))
    const subject = 'dsh-host'
    const sign = createHmac('sha256', cfg.ssoSecret).update(`${ts}\n${subject}`).digest('hex')
    try {
      const res = await fetch(`${cfg.baseUrl}/api/v1/auth/sso`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-bhmrp-sso': 'v1',
          'x-bhmrp-sso-ts': ts,
          'x-bhmrp-sso-subject': subject,
          'x-bhmrp-sso-sign': sign,
        },
        body: '{}',
      })
      if (!res.ok) return null
      const payload = (await res.json()) as { token?: unknown }
      return typeof payload.token === 'string' && payload.token !== '' ? payload.token : null
    } catch {
      return null
    }
  }

  /* ── doc 84 · O-D2：MRP 界面投影（webServer 前缀路由） ──
   * 实读结论（doc 73 §1.4 的「待实测」在此闭环）：宿主 webServer 支持 exact/prefix 两类路由
   * （最长前缀匹配；resource=GET/HEAD Fetch 形态、handler=全方法 IncomingMessage 形态）；
   * fallback 座位由宿主 SPA dist server 持有 ⇒ 只用自有前缀 `/bhmrp/`，零冲突。
   * `webApp` 并非独立 inject 服务——宿主 GUI 入口的实际机制是 `webserver/entry-url` 事件
   * （bundle/web-app 发射，启动打印/浏览器交接收集），本插件监听追加入口。 */
  const previewDist = resolve(cfg.previewDist)
  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.map': 'application/json',
  }
  const MOUNT = '/bhmrp'
  const API_MOUNT = `${MOUNT}/api`

  /** 静态托管 + SPA fallback：/bhmrp/<path> 命中 dist 文件按 MIME 回；无文件 → index.html（深链可用） */
  const servePreview = (request: Request): Response => {
    const url = new URL(request.url, 'http://dsh.local') // 宿主 0.2.1-rc.5 起传相对路径——带基座兼容两种形状（绝对不受影响）
    const rel = decodeURIComponent(url.pathname.slice(MOUNT.length)) // '/xxx' 或 '/'
    const target = normalize(join(previewDist, rel === '/' || rel === '' ? 'index.html' : rel.replace(/^\/+/, '')))
    if (!target.startsWith(normalize(previewDist))) return new Response('Forbidden', { status: 403 })
    if (existsSync(target) && statSync(target).isFile()) {
      const dot = target.lastIndexOf('.')
      const type = dot >= 0 ? (MIME[target.slice(dot)] ?? 'application/octet-stream') : 'application/octet-stream'
      return new Response(readFileSync(target), { headers: { 'content-type': type } })
    }
    const index = join(previewDist, 'index.html')
    if (existsSync(index)) {
      return new Response(readFileSync(index), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    return new Response('preview dist missing', { status: 404 })
  }

  /** 反代 `/bhmrp/api/*` → `${baseUrl}/*`（5091）：全方法转发（登录/写入都要），剥宿主侧 cookie/host 等头 */
  const hopByHop = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'cookie', 'origin', 'referer'])
  const proxyApi = async (req: unknown, res: unknown): Promise<void> => {
    const incoming = req as {
      url?: string
      method?: string
      headers: Record<string, string | string[] | undefined>
      on(event: string, cb: (chunk: Buffer) => void): void
    }
    const outgoing = res as {
      writeHead(status: number, headers: Record<string, string>): unknown
      end(body?: Uint8Array): unknown
    }
    // ① 宿主认证门（批12）：宿主未登录（cookie/launch token 无效）⇒ 透传宿主 401/403，
    // 行为与宿主原生页一致——iframe 内不会出现「宿主已登出而 MRP 仍可操作」的错位。
    let admission: { peer?: unknown; rejection?: number }
    try {
      admission = ctx.connection.admit(incoming) as { peer?: unknown; rejection?: number }
    } catch (e) {
      console.error('[bhmrp] admit 判定异常（fail-open 放行，宿主认证门本次跳过）:', String(e))
      admission = {}
    }
    if ('rejection' in admission && typeof admission.rejection === 'number') {
      outgoing.writeHead(admission.rejection, { 'content-type': 'text/plain; charset=utf-8' })
      outgoing.end(Buffer.from('dsh web authentication required; reopen the URL printed by dsh web.\n'))
      return
    }
    const path = incoming.url ?? '/'
    // 只剥挂载段 `/bhmrp`：`/bhmrp/api/v1/…` → `${baseUrl}/api/v1/…`（/api 段属于 server 路由，必须保留）
    const rest = path.startsWith(MOUNT) ? path.slice(MOUNT.length) : path
    const target = `${cfg.baseUrl}${rest === '' ? '/' : rest}`
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (value === undefined || hopByHop.has(key.toLowerCase())) continue
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value
    }
    // ② SSO 会话桥（批12；批19 死锁修复）：请求未带 `x-session` 且 SSO 已配 ⇒ 注入换来的
    // MRP 会话令牌；用户手动登录的 `x-session` 优先——**但旧失效令牌会死锁**（每请求带旧值
    // → 401 → 前端永远拿不到新令牌）。修法：带 `x-session` 的请求上游 401 且 SSO 已配 ⇒
    // 剥离旧令牌 → 重握手换新令牌 → **重放一次**（只一次，防循环），并经 `x-bhmrp-session`
    // 响应头回填给前端（api-client 读头自愈 localStorage）。无 SSO 配置保持透传 401。
    let usedSsoToken = false
    if (ssoEnabled && headers['x-session'] === undefined) {
      if (ssoToken === null) ssoToken = await ssoHandshake()
      if (ssoToken !== null) {
        headers['x-session'] = ssoToken
        usedSsoToken = true
      }
    }
    const chunks: Buffer[] = []
    if (incoming.method !== 'GET' && incoming.method !== 'HEAD') {
      await new Promise<void>((done) => {
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
        incoming.on('end', () => done())
      })
    }
    const payload = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : undefined
    const fetchUpstream = (hdrs: Record<string, string>) =>
      fetch(target, {
        method: incoming.method ?? 'GET',
        headers: hdrs,
        body: payload,
      })
    let upstream = await fetchUpstream(headers)
    if (usedSsoToken && upstream.status === 401) {
      ssoToken = null // 令牌过期/被登出 ⇒ 下次重握手
    }
    // 批19（doc 111 · SSO 死锁修复）：请求**自带** `x-session`（前端 localStorage 旧失效令牌）
    // 且上游 401 且 SSO 已配 ⇒ 剥离旧令牌 → 重握手取新令牌 → 以新令牌**重放一次**；
    // 新令牌经 `x-bhmrp-session` 响应头回填，前端 api-client 读头自愈更新本地存储。
    // 只重放一次：新令牌仍 401（会话被服务端拒）就透传 401，不循环。
    if (
      upstream.status === 401 &&
      ssoEnabled &&
      headers['x-session'] !== undefined &&
      headers['x-session'] !== ssoToken
    ) {
      const fresh = await ssoHandshake()
      if (fresh !== null) {
        ssoToken = fresh
        const retryHeaders = { ...headers, 'x-session': fresh }
        upstream = await fetchUpstream(retryHeaders)
      }
    }
    const outHeaders: Record<string, string> = {}
    upstream.headers.forEach((value, key) => {
      if (key === 'content-length' || key === 'transfer-encoding') return
      outHeaders[key] = value
    })
    // 批16（doc 108 · SSO 未生效根因②）：前端登录态判定依赖本地令牌（api-client localStorage）——
    // 桥注入只让单次请求通，前端仍显「未登录」。桥生效时在响应头回填会话令牌，api-client
    // 读到即 `setSessionToken` 自愈（standalone 无此头 ⇒ 永不触发）。
    if (ssoEnabled && ssoToken !== null) outHeaders['x-bhmrp-session'] = ssoToken
    outgoing.writeHead(upstream.status, outHeaders)
    // GET 也要回上游响应体（此前三元把无请求体的 GET 一并置空 ⇒ 反代响应空体，真机暴露）
    const bytes = incoming.method === 'HEAD' ? undefined : new Uint8Array(await upstream.arrayBuffer())
    outgoing.end(incoming.method === 'HEAD' ? undefined : bytes)
  }

  ctx.webServer.register({ kind: 'prefix', path: API_MOUNT, handler: (req, res) => proxyApi(req, res) })
  ctx.webServer.register({ kind: 'prefix', path: MOUNT, resource: (request) => Promise.resolve(servePreview(request)) })

  // 宿主启动入口：启动打印 / 浏览器交接处出现 BHMRP（不自动开窗——open:false）
  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    entries.push({ label: 'BHMRP', url: `${baseUrl}${MOUNT}/`, open: false })
  })
}

/** 面向模型的简表渲染（明细/订单各取前几条 + 计数；截断明示，不假装全量） */
function renderDemandPool(result: unknown): string {
  const shape = result as {
    ok?: boolean
    status?: number
    hint?: string
    pool?: { details?: unknown[]; orders?: unknown[] }
  }
  if (shape.ok === false) {
    return `BHMRP 需求池读取失败（HTTP ${String(shape.status ?? '?')}）。${shape.hint ?? ''}`
  }
  const details = Array.isArray(shape.pool?.details) ? shape.pool?.details ?? [] : []
  const orders = Array.isArray(shape.pool?.orders) ? shape.pool?.orders ?? [] : []
  const head = (rows: unknown[], limit: number): string => {
    const shown = rows.slice(0, limit).map((row) => JSON.stringify(row))
    return shown.length === 0 ? '（空）' : `${shown.join('\n')}${rows.length > limit ? `\n…共 ${String(rows.length)} 行，已截断` : ''}`
  }
  return [
    `BHMRP 需求池：冲销明细 ${String(details.length)} 行 / 需求订单 ${String(orders.length)} 行`,
    details.length > 0 ? `— 冲销明细（前 5 行）—\n${head(details, 5)}` : '',
    orders.length > 0 ? `— 需求订单（前 5 行）—\n${head(orders, 5)}` : '',
  ]
    .filter((part) => part !== '')
    .join('\n')
}
