/**
 * 会话凭据解析器（docs/71）—— 个人版与企业版**共用同一份**，口径与滚动线对齐：
 *
 * `resolveSession` **只认 `x-session` 头里的服务端会话令牌**，经 `findSession` 反查
 * （库驱动，进程重启后令牌仍有效）；未命中且路径不在免登录清单 → **401 `UNAUTHORIZED`**。
 * **严禁回退到「当前活动会话」**——那是 docs/71 修复前的缺陷形态：登录后任何不带凭据的
 * 请求（含浏览器里任意网页发起的跨源请求，CORS 不阻止请求执行）都会被当成已登录账号。
 *
 * 免登录清单行为不变：激活 / 续期 / 换机 / 引导类路径在未登录时仍以匿名身份放行
 * （那是许可降级后唯一的自助恢复通道，不得挡住）。
 */
import { DomainError } from '@mrp/core';
import type { User } from '@mrp/core';

export interface SessionRecord {
  readonly orgId: string;
  readonly operator: string;
  readonly user?: User | null;
}

export interface SessionResolverDeps {
  /** 按令牌反查服务端会话（实现为库驱动；无效 / 过期 / 未提供 → null） */
  readonly findSession: (token: string | undefined) => SessionRecord | null;
  /** 免登录路径名集合（与 roleGuard 的 publicPaths 同一来源，不得在此放宽） */
  readonly publicPaths: readonly string[];
  /** 匿名会话的组织标识（各版装配自定） */
  readonly anonymousOrgId: string;
  readonly anonymousOperator?: string;
}

export type SessionResolver = (
  headers: import('node:http').IncomingMessage['headers'],
  path: string,
) => Promise<SessionRecord>;

export function createSessionResolver(deps: SessionResolverDeps): SessionResolver {
  return async (headers, path) => {
    const token = headers['x-session'];
    const session = deps.findSession(typeof token === 'string' ? token : undefined);
    if (session) return session;
    if (deps.publicPaths.includes(path)) {
      return { orgId: deps.anonymousOrgId, operator: deps.anonymousOperator ?? 'anonymous' };
    }
    throw new DomainError('UNAUTHORIZED', '尚未登录，请先登录。');
  };
}
