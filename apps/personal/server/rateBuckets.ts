/**
 * 限流分桶键 —— 把「匿名侧只有一格」改成按路径组分桶（docs/53）。
 *
 * ## 为什么必须改
 *
 * 三处装配原先都是 `operator === '' ? 'anonymous' : operator`：
 * 所有未登录请求共用**同一个桶**。独立评审在 5089 实机复现：
 * 只把 `GET /api/v1/auth/status` 打满 120 次/分钟，
 * 随后 `POST /api/v1/auth/login` 与 `POST /api/v1/activation/activate` 全部变 429。
 *
 * 危害不止「登录被顺带限掉」：个人版免登录入口是
 * `guardRules.ts` 的引导 4 条 + 激活 3 条，而**激活 / 续期 / 换机是许可到期或被吊销后
 * 唯一的自助恢复通道** —— 一格占满等于把恢复路径一起关掉，
 * 而且用户按提示「稍后重试」会继续占满同一格。
 *
 * ## 口径
 *
 * - **认证态按 `operator` 分桶，行为一字未改**；
 * - 匿名侧按「组 + 路径」分桶：`anonymous:<组>:<路径>`，组为 `auth` / `activation` / `open` / `other`
 *   （只按组还不够：`auth/status` 是页面轮询接口，与 `auth/login` 同组会互相打死）；
 * - 每组阈值沿用既有 `RATE_LIMIT_PER_WINDOW / WINDOW_MS`（默认 120 次 / 60 秒），
 *   **不放宽**：单组额度与改动前同一格时的单请求额度一致；
 *   代价是匿名侧合计可承载的请求数按组数上升（这是拆桶本身的必然结果，写在 docs/53 §5）；
 * - 不读 `X-Forwarded-For`：这三个服务目前一律用 socket/会话主体，
 *   IP 维度分桶另行统一处理（key-portal 侧的可信代理问题在 docs/52 修）。
 *
 * 分桶只是键的构造规则，不引入第二份限流器：计数器仍是各自的 `RateLimiter` / `createRateLimiter`。
 */

/** 认证态之外的分组前缀（便于日志与测试里一眼看出是匿名桶） */
export const ANONYMOUS_BUCKET_PREFIX = 'anonymous:';

export const ANONYMOUS_GROUPS = {
  auth: 'anonymous:auth',
  activation: 'anonymous:activation',
  open: 'anonymous:open',
  other: 'anonymous:other',
} as const;

/**
 * 路径 → 匿名分组。
 *
 * 只按**已知公开前缀**分组；未匹配到的公开条目落到 `other`，
 * 绝不落回任何一组（避免「新加公开接口顺手蹭别人的额度」）。
 */
export function anonymousGroupOf(path: string): string {
  if (path.startsWith('/api/v1/auth/')) return ANONYMOUS_GROUPS.auth;
  if (path.startsWith('/api/v1/activation/')) return ANONYMOUS_GROUPS.activation;
  if (path.startsWith('/api/v1/open/')) return ANONYMOUS_GROUPS.open;
  return ANONYMOUS_GROUPS.other;
}

/**
 * 限流桶键：已登录 → `operator`（与改动前完全一致）；
 * 未登录 → `anonymous:<组>:<路径>`。
 *
 * 为什么还要带上路径：只按组拆（`auth` / `activation` / `open`）仍然不够 ——
 * `GET /api/v1/auth/status` 是前端每次进页面都要打的轮询接口，
 * 它与 `POST /api/v1/auth/login` 同属 `auth` 组，评审复现的「打满 status 就登不进去」
 * 在组级别依旧存在。所以匿名侧按**路径**建格，组名保留在键里便于排障与日志归类。
 *
 * 内存不会失控：只有 `publicPaths` 命中且在 `router` 里注册过的路径才可能建匿名格
 * （其余未登录请求在会话解析阶段就 401，走不到限流器），路径集合是有界的。
 */
export function rateBucketOf(operator: string, path: string): string {
  if (operator !== '' && operator !== 'anonymous') return operator;
  return `${ANONYMOUS_BUCKET_PREFIX}${anonymousGroupOf(path).slice(ANONYMOUS_BUCKET_PREFIX.length)}:${path}`;
}
