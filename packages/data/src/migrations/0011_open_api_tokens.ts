/**
 * 0011 —— 开放接口调用方令牌表 `open_api_token`（功能位清单 I-2，docs/81；PRD 5.9.2）。
 *
 * 字段口径来自 PRD `shared/mod_integration.md` §{{M}}.2「开放接口与 Webhook」字段表（**不臆造**）：
 *
 * | PRD 字段 | 列 | 必填 | 说明 |
 * |---|---|---|---|
 * | 接口标识（每调用方一个标识） | `caller_id` | 是 | 全局唯一 |
 * | 组织范围（只能访问授权组织） | `org_scope`（JSON 数组） | 是 | |
 * | 限流阈值（按调用方配置） | `rate_limit_per_min` | 是 | |
 * | 事件类型（条件：Webhook 订阅时必填） | `webhook_event_types` | 条件 | 投递属 I-3，本轮只存列 |
 *
 * **令牌安全（照 key-portal 先例）**：库里只存 `token_digest`（SHA-256 hex，与 key-portal
 * `session.ts` 的 `hashToken` 同式）与 `token_prefix`（掩码尾号），**明文只在签发响应里出现一次**。
 *
 * 结构性字段（PRD 2.3「所有业务表带组织标识」隐含）：`organization_id`、`status`
 * （active / revoked，吊销立即失效）、`revoked_at`、`created_at`、`issued_by`（审计：操作人）。
 *
 * 授权范围：**只追加本迁移文件**；不改 0001–0010。声明式 `tables`（runner 按方言渲染；
 * **不得再写 statements 的 CREATE TABLE**——两者并存会「table already exists」，docs/78 实测）。
 */
import { column, NOW, T, textDefault, type TableDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** docs/81：`open_api_token` 逻辑表定义（登记进 `schema.ts` 业务表清单，承载元数据口径） */
export const openApiToken: TableDef = {
  name: 'open_api_token',
  comment: 'PRD 5.9.2 开放接口调用方令牌（docs/81 I-2；库里只存摘要与掩码前缀，明文不落库）',
  primaryKey: ['token_id'],
  uniques: [
    { name: 'uq_open_api_token_caller', columns: ['caller_id'] },
    { name: 'uq_open_api_token_digest', columns: ['token_digest'] },
  ],
  columns: [
    column('token_id', T.id(), false, { comment: '令牌记录标识' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('caller_id', T.text(128), false, { comment: '接口标识（PRD 5.9.2：每调用方一个，唯一）' }),
    column('token_digest', T.text(64), false, { comment: '令牌 SHA-256 摘要（明文不落库，唯一）' }),
    column('token_prefix', T.text(16), false, { comment: '令牌掩码前缀（列表展示，不含明文）' }),
    column('org_scope', T.text(1024), false, { comment: '组织范围 JSON 数组（PRD 5.9.2：只能访问授权组织）' }),
    column('rate_limit_per_min', T.int(), false, { comment: '限流阈值/分钟（PRD 5.9.2：按调用方配置）' }),
    column('webhook_event_types', T.text(512), true, { comment: 'Webhook 事件类型 JSON 数组（条件字段，投递属 I-3）' }),
    column('status', T.enum(['active', 'revoked']), false, { default: textDefault('active'), comment: '吊销后立即失效' }),
    column('revoked_at', T.datetime(), true, { comment: '吊销时间' }),
    column('issued_by', T.text(128), false, { comment: '签发操作人（审计）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

export const migration0011: MigrationDefinition = {
  version: 11,
  name: 'open_api_tokens',
  target: 'business',
  // 建表走声明式 `tables`（runner 按方言渲染；与 docs/78 的 0010 同口径）
  tables: [openApiToken],
};
