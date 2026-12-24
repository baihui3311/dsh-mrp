/**
 * 限流与幂等（进程内）—— `05` §2.4 / §2.5 / §1.8。
 *
 * - 限流：固定窗口计数器，超限返回 `{ allowed: false, retryAfterSeconds }`，
 *   响应头带 `Retry-After` / `X-RateLimit-*`。
 * - 幂等：TTL 缓存「幂等键 → 已产生的响应体」，重复提交返回同一份结果、不重复写库。
 *   **activate / renew / transfer / revoke 的幂等另有数据库唯一约束兜底**
 *   （`activation_record` 部分唯一索引、`renewal_record` / `revocation_record` /
 *   `transfer_record` 的幂等键唯一索引），进程内缓存只是加速与 1 小时窗口的口径实现。
 *
 * 单进程内存实现适用于开发 / 演示期（§2.6）；正式期多实例部署需换成共享存储
 * （Redis 或库表），本文件是唯一落点，替换时不动业务代码。
 */

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetSeconds: number;
  readonly retryAfterSeconds: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** 固定窗口计数；`limit` 次 / `windowMs` */
  check(bucket: string, limit: number, windowMs: number): RateLimitDecision {
    const now = this.now();
    const existing = this.windows.get(bucket);
    const window: Window =
      existing && existing.resetAt > now ? existing : { count: 0, resetAt: now + windowMs };
    window.count += 1;
    this.windows.set(bucket, window);
    const resetSeconds = Math.max(1, Math.ceil((window.resetAt - now) / 1000));
    const allowed = window.count <= limit;
    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - window.count),
      resetSeconds,
      retryAfterSeconds: allowed ? 0 : resetSeconds,
    };
  }

  /** 只读探测（不计数），用于「同一 IP 连续 5 次 KEY_NOT_FOUND → 封禁 15 分钟」 */
  peek(bucket: string): number {
    const window = this.windows.get(bucket);
    if (!window || window.resetAt <= this.now()) return 0;
    return window.count;
  }

  /**
   * 主动封禁一个桶到 `now + windowMs`（docs/54 的来源越界冷却）。
   *
   * 仍复用**同一个**固定窗口容器，不引入第二份限流器：实现方式是把计数写成
   * 一个不可能被任何阈值放过的值，于是后续 `check(bucket, 任何阈值, …)` 必然拒绝。
   *
   * **重复调用不延长**已有窗口 —— 否则攻击者可以用持续流量把自己的封禁无限续期，
   * 运维也就看不到「什么时候会自然放行」。
   */
  block(bucket: string, windowMs: number): void {
    const now = this.now();
    const existing = this.windows.get(bucket);
    if (existing && existing.resetAt > now) return;
    this.windows.set(bucket, { count: Number.MAX_SAFE_INTEGER, resetAt: now + windowMs });
  }

  /** 只读探测：该桶是否处于封禁期，是则返回剩余秒数（否则 0） */
  blockedSeconds(bucket: string): number {
    const window = this.windows.get(bucket);
    if (!window || window.resetAt <= this.now()) return 0;
    return Math.max(1, Math.ceil((window.resetAt - this.now()) / 1000));
  }

  reset(bucket?: string): void {
    if (bucket === undefined) this.windows.clear();
    else this.windows.delete(bucket);
  }
}

interface CacheEntry {
  readonly value: unknown;
  readonly expiresAt: number;
}

/** TTL 幂等缓存：同一 `Idempotency-Key` 在 TTL 内返回同一份结果 */
export class IdempotencyCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  get(key: string): unknown | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: unknown, ttlMs: number): void {
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 幂等键 TTL（§1.4.1 / §1.4.2 / §1.4.4 / §2.5） */
export const IDEMPOTENCY_TTL_MS = {
  activate: 24 * 60 * 60 * 1000,
  transfer: 24 * 60 * 60 * 1000,
  renew: 8 * 24 * 60 * 60 * 1000,
  admin: 60 * 60 * 1000,
} as const;

/** 限流口径（§2.4 / §2.5） */
export const RATE_LIMITS = {
  activatePerIpPerMinute: 10,
  activatePerKeyPerMinute: 3,
  activatePerKeyPerDay: 20,
  renewPerIpPerMinute: 60,
  renewPerActivationPerMinute: 10,
  /** P0-3：续期每日上限，防止幂等键绕过后的无限续期 */
  renewPerActivationPerDay: 20,
  transferPerActivationPerDay: 5,
  statusPerIpPerMinute: 30,
  adminReadPerAccountPerMinute: 120,
  adminWritePerAccountPerMinute: 30,
  /**
   * 导出桶（`admin:export:${accountId}`，docs/87 P0-1 由 5 调整为 10）。
   *
   * 依据（`30-output/plan/mrp-dual-edition/05-鉴权方案设计.md:513`「导出接口每账号 5 次/分钟」）：
   * 接入层把 **7 个分页列表路由**（`portal.ts` 的 #5/#10/#17–#21）都标了 `exportRoute: true`，
   * 它们共用这一个桶，于是「正常翻一页」也要花桶里的额度：
   *  - 单页真实读取数：KPT-02 / KPT-04 / KPT-06 各 1 次，**KPT-05 最重 = 2 次**（key 列表 + 换机记录）；
   *  - 验收口径「加载该页 + 刷新一次」= 2 × 2 = **4 次**，5 的阈值只剩 1 次余量；
   *  - 再叠加一次跨页导航（KPT-04 → KPT-05，+1）与分页（KPT-05「加载更多 / 上一页」，+1/次）
   *    即 6 次 > 5 → 用户看到「接口返回错误 RATE_LIMITED」，而他没有做任何导出动作。
   * 取 **10**：覆盖 KPT-05 的 5 个「加载 + 刷新」周期，或一次跨页浏览（4 页 + 刷新 + 2 次分页 = 9 次）。
   *
   * 代价如实登记：该桶同时服务唯一带「导出」语义的 #17 `/records/activations`，
   * 阈值翻倍等于把它的防滥用额度放宽一倍。**更准确的修法是把列表路由从导出桶里分出来**
   * （读 → `admin:read` 120/分钟），但那属于改桶结构，本轮硬约束不允许，交团长裁决。
   * 前端侧另有并发读去重（`web/src/api.ts`）消掉 StrictMode 双取，两者叠加才是完整修复。
   * **其它桶阈值一字未动**（读 120 / 写 30 / 客户端 4 桶 / 登录 3 桶），由
   * `apps/key-portal/test/exportRateLimitBucket.test.ts` 钉住。
   */
  adminExportPerAccountPerMinute: 10,
  /**
   * 管理侧登录（docs/54）——**不依赖会话**的三层口径，全部比按账号锁定更靠外：
   * 阈值只加不减，既有的 `loginMaxFailures=5 / 15min` 一字未动。
   */
  adminLoginPerIpPerMinute: 10,
  adminLoginFailuresPerIpPerWindow: 10,
  adminLoginFailuresGlobalPerWindow: 50,
} as const;

export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;
