/**
 * 0010 —— ERP 适配器配置表 `erp_adapter_config`（功能位清单 I-1 前半，docs/78；PRD 5.9.1）。
 *
 * 字段口径全部来自 PRD `shared/mod_integration.md` §{{M}}.1「ERP 适配器」字段表（**不臆造**）：
 *
 * | PRD 字段 | 列 | 必填 | 说明 |
 * |---|---|---|---|
 * | 连接器（枚举：云星空 / U9 / Business One / NetSuite） | `connector` | 是 | 枚举校验在 handler |
 * | 认证方式（枚举；**「凭据加密存储」**） | `auth_type` + `credential_ciphertext` | 是 / 否（未录入时 NULL） | 凭据列**只存 AES-256-GCM 密文**，明文永不落库 |
 * | 同步方向（枚举：入向 / 出向 / 双向） | `direction` | 是 | |
 * | 对象（枚举：物料 / BOM / …） | `objects`（JSON 数组） | 是 | |
 * | 游标（系统） | `sync_cursor` | 系统 | 上次同步修改时间 |
 * | 同步结果（系统） | `last_sync_status` | 系统 | 成功 / 部分成功 / 失败 |
 * | 错误码（条件） | `last_error_code` | 条件 | 失败时必填，可重放 |
 *
 * 结构性字段（PRD 2.3「所有业务表带组织标识」隐含）：`organization_id`（每组织一份配置，
 * UNIQUE 支撑 PUT 幂等覆盖）、`config_id` 主键、`created_at` / `updated_at`。
 *
 * 授权范围：**只追加本迁移文件**；不改 0001–0009。
 * 幂等由执行器按版本号跳过保证；`statements` 通道按方言渲染（sqlite / mssql 一致）。
 */
import { NOW, T, column, type TableDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

/**
 * docs/78：`erp_adapter_config` 的逻辑表定义（登记进 `schema.ts` 的业务表清单，
 * 与 `instanceRegistry` 同模式——DDL 由下方 statements 提供，这里承载元数据口径）。
 */
export const erpAdapterConfig: TableDef = {
  name: 'erp_adapter_config',
  comment: 'PRD 5.9.1 ERP 适配器配置（docs/78 I-1 前半；凭据列只存 AES-256-GCM 密文）',
  primaryKey: ['config_id'],
  uniques: [{ name: 'uq_erp_adapter_config_org', columns: ['organization_id'] }],
  columns: [
    column('config_id', T.id(), false, { comment: '配置标识' }),
    column('organization_id', T.id(), false, { comment: '所属组织（每组织一份，UNIQUE）' }),
    column('connector', T.enum(['云星空', 'U9', 'Business One', 'NetSuite']), false, { comment: '连接器（PRD 5.9.1）' }),
    column('auth_type', T.text(128), false, { comment: '认证方式（PRD 5.9.1：凭据加密存储）' }),
    column('credential_ciphertext', T.text(4096), true, { comment: '凭据密文（AES-256-GCM，v1:iv:tag:data）；NULL=未录入' }),
    column('direction', T.enum(['入向', '出向', '双向']), false, { comment: '同步方向（PRD 5.9.1）' }),
    column('objects', T.text(1024), false, { comment: '同步对象 JSON 数组（PRD 5.9.1 枚举子集）' }),
    column('sync_cursor', T.text(512), true, { comment: '同步游标（系统）' }),
    column('last_sync_status', T.enum(['成功', '部分成功', '失败']), true, { comment: '同步结果（系统）' }),
    column('last_error_code', T.text(64), true, { comment: '失败时必填，可重放（PRD 5.9.1）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

export const migration0010: MigrationDefinition = {
  version: 10,
  name: 'erp_adapter_config',
  target: 'business',
  // 跨线契约：rolling 侧的 expectedBusinessTables() 从各迁移的 `tables` 声明收集业务库表集合
  //（漏声明 = MRP/rolling 两线表集合契约断言红，docs/78 实测抓到）
  // 建表走声明式 `tables`（runner 按方言渲染 CREATE TABLE；sqlite/mssql 双方言一致）。
  // **不得再另写 statements 的 CREATE TABLE**——runner 会把两者都执行，导致「table already exists」
  //（docs/78 实测抓到）。UNIQUE(organization_id) 由 `uniques` 声明承载。
  tables: [erpAdapterConfig],
};
