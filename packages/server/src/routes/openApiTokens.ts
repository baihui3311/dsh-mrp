/**
 * 开放接口令牌管理路由（docs/81 · 功能位清单 I-2；PRD 5.9.2）。
 *
 * 三条路由：
 *  - `POST /api/v1/integration/api/tokens`        签发（**明文令牌只在本次响应出现一次**）；
 *  - `DELETE /api/v1/integration/api/tokens/{id}` 吊销（status='revoked' + revoked_at，**立即失效**）；
 *  - `GET /api/v1/integration/api/tokens`         列表（**只回摘要前缀与掩码，不回明文/完整摘要**）。
 *
 * 功能位双闸（docs/78 同口径）：
 *  - **中间件**：`MRP_LICENSE_RULES` 登记 `POST/DELETE → open-api`（写方法；GET 是读方法，
 *    按 docs/56 机检「只登记写路由」**不登记**——GET 的功能位由 handler 内 `assertFeature` 承担
 *    （照滚动线 `integration/deps.ts:156` 先例，**读写都过**——已核实存在且行为如此）；
 *  - **roleGuard**：三条登记 `manage-integration`（与 I-1 同一管理面权限位，不另造第二个）；
 *    fail-closed：未登记的写路由会回 `ROUTE_RULE_MISSING`——那是期望行为。
 *
 * 令牌安全（照 key-portal 先例）：明文令牌 `oa_<32 hex>`（CSPRNG）；库里只存
 * `token_digest`（SHA-256 hex，与 key-portal `session.ts` 的 `hashToken` 同式——**不新建第二套算法**）
 * 与 `token_prefix`（掩码前缀）；**任何响应体/日志不得回显明文或完整摘要**。
 *
 * 已知边界（docs/81 待裁决）：MRP 线**尚无用该令牌鉴权的开放读取消费方**（`/api/v1/open/*`
 * 与 `/api/v1/integration/api` 读取仍是空态桩）——签发/吊销链路真实可用，但「吊销后旧令牌
 * 打开放读取路径失效」暂无可验证的消费端，如实报告。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { SqlRow } from '@mrp/data';
import { effectivePermissions, type User, type VerifyResult } from '@mrp/core';
import { HttpError } from '../http/router';
import { Router } from '../http/router';
import { writeAuditedIfEnabled, type AuditTrail } from './audit';
import { assertFeature } from './featureGate';

export interface OpenApiTokenRecord {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly callerId: string;
  readonly tokenDigest: string;
  readonly tokenPrefix: string;
  readonly orgScope: readonly string[];
  readonly rateLimitPerMin: number;
  readonly webhookEventTypes: readonly string[] | null;
  readonly status: 'active' | 'revoked';
  readonly revokedAt: string | null;
  readonly issuedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OpenApiTokenDeps {
  readonly resolveVerify: () => VerifyResult | Promise<VerifyResult>;
  /** 业务库连接（`open_api_token` 表由迁移 0011 建出） */
  readonly connection: import('@mrp/data').SqliteConnection;
  readonly newTokenId: () => string;
  readonly now: () => Date;
  /** docs/97 · M3 · A-11：写端点审计（两版装配必传；测试桩可缺省） */
  readonly audit?: AuditTrail;
}

/** 令牌摘要：**SHA-256 hex**，与 key-portal `session.ts` 的 `hashToken` 同式（不新建第二套算法） */
export function digestToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 列表/日志可见的掩码前缀（不含明文，也**不是**完整摘要） */
export function tokenPrefixOf(token: string): string {
  return token.slice(0, 8);
}

interface Row extends SqlRow {
  token_id: string;
  organization_id: string;
  caller_id: string;
  token_digest: string;
  token_prefix: string;
  org_scope: string;
  rate_limit_per_min: number;
  webhook_event_types: string | null;
  status: string;
  revoked_at: string | null;
  issued_by: string;
  created_at: string;
  updated_at: string;
}

function toRecord(row: Row): OpenApiTokenRecord {
  return {
    tokenId: row.token_id,
    organizationId: row.organization_id,
    callerId: row.caller_id,
    tokenDigest: row.token_digest,
    tokenPrefix: row.token_prefix,
    orgScope: JSON.parse(row.org_scope) as string[],
    rateLimitPerMin: Number(row.rate_limit_per_min),
    webhookEventTypes: row.webhook_event_types === null ? null : (JSON.parse(row.webhook_event_types) as string[]),
    status: row.status === 'revoked' ? 'revoked' : 'active',
    revokedAt: row.revoked_at,
    issuedBy: row.issued_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 列表/日志可见的脱敏视图（**不含 tokenDigest 明文摘要**） */
function redacted(record: OpenApiTokenRecord): Record<string, unknown> {
  return {
    tokenId: record.tokenId,
    callerId: record.callerId,
    tokenPrefix: record.tokenPrefix,
    orgScope: record.orgScope,
    rateLimitPerMin: record.rateLimitPerMin,
    webhookEventTypes: record.webhookEventTypes,
    status: record.status,
    revokedAt: record.revokedAt,
    issuedBy: record.issuedBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/*
 * docs/97 · M3 · 18 号 §6⑥：原本地 `assertFeature` + `hasOpenApi` 已收敛到
 * `./featureGate.ts` 的单一 `assertFeature`（内部只用 core `hasFeature`），
 * 不再就地重写一份功能位判定；调用点 `await assertFeature(deps, 'open-api')` 形状不变。
 */

function requireManageIntegration(user: User | null): void {
  if (user === null || !effectivePermissions(user).includes('manage-integration')) {
    throw new HttpError(403, 'FORBIDDEN', '当前角色无管理开放接口令牌的权限。', {
      requiredPermission: 'manage-integration',
      ...(user ? { role: user.role } : {}),
    });
  }
}

export function registerOpenApiTokenRoutes(router: Router, deps: OpenApiTokenDeps): void {
  const db = deps.connection;
  const listRows = (): Row[] =>
    db.all<Row>('SELECT * FROM open_api_token ORDER BY created_at DESC, token_id DESC');

  /** 列表（读；handler 内 assertFeature 读写都过） */
  router.get('/api/v1/integration/api/tokens', async (ctx) => {
    await assertFeature(deps, 'open-api');
    requireManageIntegration(ctx.user ?? null);
    const items = listRows().map((row) => redacted(toRecord(row)));
    return { items, total: items.length };
  });

  /** 签发（明文只在本次响应出现一次；库里只存摘要与前缀） */
  router.post('/api/v1/integration/api/tokens', async (ctx) => {
    const verify = await assertFeature(deps, 'open-api');
    requireManageIntegration(ctx.user ?? null);

    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const callerId = typeof body.callerId === 'string' ? body.callerId.trim() : '';
    const orgScope = Array.isArray(body.orgScope) ? body.orgScope.map(String) : [];
    const rateLimitPerMin = Number(body.rateLimitPerMin);
    const webhookEventTypes = Array.isArray(body.webhookEventTypes)
      ? body.webhookEventTypes.map(String).filter((x) => x !== '')
      : null;

    if (callerId === '' || callerId.length > 128) {
      throw new HttpError(400, 'VALIDATION_FAILED', '接口标识必填（不超过 128 字符）。', { field: 'callerId' });
    }
    if (orgScope.length === 0) {
      throw new HttpError(400, 'VALIDATION_FAILED', '组织范围必填（至少一个授权组织）。', { field: 'orgScope' });
    }
    if (!Number.isInteger(rateLimitPerMin) || rateLimitPerMin <= 0) {
      throw new HttpError(400, 'VALIDATION_FAILED', '限流阈值必须是正整数（次/分钟）。', { field: 'rateLimitPerMin' });
    }
    const dup = db
      .all<Row>('SELECT * FROM open_api_token WHERE caller_id = ?', [callerId])[0];
    if (dup) throw new HttpError(409, 'CONFLICT', `接口标识 ${callerId} 已存在。`, { field: 'callerId' });

    const plaintext = `oa_${randomBytes(24).toString('hex')}`;
    const now = deps.now().toISOString();
    const tokenId = deps.newTokenId();
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'open-api-token',
        objectId: tokenId,
        beforeValue: () => null,
        // 明文令牌与摘要永不入审计：只记脱敏记录（前缀/组织范围/状态）
        afterValue: (result: { token: string } & Record<string, unknown>) => {
          const copy: Record<string, unknown> = { ...result };
          delete copy.token;
          return { ...copy, tokenIssuedOnce: true };
        },
      },
      async () => {
        db.run(
          `INSERT INTO open_api_token
             (token_id, organization_id, caller_id, token_digest, token_prefix, org_scope,
              rate_limit_per_min, webhook_event_types, status, revoked_at, issued_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)`,
          [
            tokenId,
            ctx.orgId,
            callerId,
            digestToken(plaintext),
            plaintext.slice(0, 8),
            JSON.stringify(orgScope),
            rateLimitPerMin,
            webhookEventTypes === null ? null : JSON.stringify(webhookEventTypes),
            // 两版同一口径：签发人取会话账号（edition 分支保持既有写法，不新造第二套）
            verify.edition === 'enterprise' ? ctx.user?.account ?? '' : ctx.user?.account ?? '',
            now,
            now,
          ],
        );
        const row = db.all<Row>('SELECT * FROM open_api_token WHERE token_id = ?', [tokenId])[0]!;
        return { ok: true, token: plaintext, ...redacted(toRecord(row)) };
      },
    );
  });

  /** 吊销（立即失效：status='revoked' + revoked_at；后续任何摘要比对不再命中 active） */
  router.add('DELETE', '/api/v1/integration/api/tokens/{id}', async (ctx) => {
    await assertFeature(deps, 'open-api');
    requireManageIntegration(ctx.user ?? null);
    const tokenId = ctx.params.id!;
    const row = db.all<Row>('SELECT * FROM open_api_token WHERE token_id = ?', [tokenId])[0];
    if (!row) throw new HttpError(404, 'NOT_FOUND', `令牌记录 ${tokenId} 不存在。`);
    if (row.status === 'revoked') {
      throw new HttpError(409, 'CONFLICT', `令牌记录 ${tokenId} 已处于吊销状态。`, { tokenId });
    }
    const now = deps.now().toISOString();
    const before = redacted(toRecord(row));
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'open-api-token',
        objectId: tokenId,
        beforeValue: () => before,
        afterValue: () => ({ ok: true, tokenId, status: 'revoked', revokedAt: now }),
      },
      async () => {
        db.run(`UPDATE open_api_token SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE token_id = ?`, [
          now,
          now,
          tokenId,
        ]);
        return { ok: true, tokenId, status: 'revoked', revokedAt: now };
      },
    );
  });
}
