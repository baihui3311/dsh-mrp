/**
 * ERP 适配器配置路由（docs/78 · 功能位清单 I-1 前半；PRD 5.9.1）。
 *
 * 两条写路由 + 一条读取（供前端回显脱敏配置）：
 *  - `PUT /api/v1/integration/erp/config`  保存配置（幂等覆盖，每组织一份）；
 *  - `DELETE /api/v1/integration/erp/config` 清除配置；
 *  - `GET /api/v1/integration/erp/config`  读取脱敏配置（`hasCredential` + 掩码尾号，**凭据不回显**）。
 *
 * 功能位（docs/75 修正后的双闸）：
 *  - **中间件层**：`MRP_LICENSE_RULES` 已登记 PUT/DELETE → `erp-adapter`（licenseGuard 拦）；
 *  - **handler 层**：本文件的 `assertFeature` **读写都过**（照滚动线 `integration/deps.ts:156` 先例，
 *    该函数已核实存在且行为如此）；两闸并存，中间件 403 先于 handler。
 *  - `licenseGuard` 对 GET/HEAD/OPTIONS 放行的既有不变量（`b07b08b09.test.ts:70`，PRD D-AUTH-01）
 *    **不被破坏**——handler 内 assertFeature 是业务层二次判定，不是中间件读拦截。
 *
 * roleGuard：PUT/DELETE 登记 `manage-integration` 权限位（fail-closed，未登记会 ROUTE_RULE_MISSING
 * ——那是期望行为）；GET 由既有 `/api/v1/integration/*` GET `read` 规则覆盖。
 *
 * 凭据红线：任何响应体 / 错误 details 都**不含明文或密文原文**，只回 `hasCredential` + 掩码尾号。
 */
import type { SqliteConnection } from '@mrp/data';
import { effectivePermissions, type VerifyResult } from '@mrp/core';
import { HttpError } from '../http/router';
import { Router } from '../http/router';
import type { ErpCredentialVault } from '../integration/erpCredentialVault';
import { writeAuditedIfEnabled, type AuditTrail } from './audit';
import { assertFeature } from './featureGate';

export interface ErpAdapterConfigRecord {
  readonly configId: string;
  readonly organizationId: string;
  readonly connector: string;
  readonly authType: string;
  readonly credentialCiphertext: string | null;
  readonly direction: string;
  readonly objects: readonly string[];
  readonly syncCursor: string | null;
  readonly lastSyncStatus: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ErpAdapterDeps {
  /** 许可态来源（assertFeature 用）；缺省 → 403 LICENSE_NOT_CONFIGURED（照滚动线先例） */
  readonly resolveVerify: () => VerifyResult | Promise<VerifyResult>;
  /** 凭据保险库（缺主钥装配即 fail-fast，见 erpCredentialVault） */
  readonly vault: ErpCredentialVault;
  /** 业务库连接（`erp_adapter_config` 表由迁移 0010 建出） */
  readonly connection: SqliteConnection;
  /** 新 config_id */
  readonly newConfigId: () => string;
  readonly now: () => Date;
  /** docs/97 · M3 · A-11：写端点审计（两版装配必传；测试桩可缺省） */
  readonly audit?: AuditTrail;
}

/** PRD 5.9.1 枚举（handler 校验；与字段表逐字对应） */
const CONNECTORS = ['云星空', 'U9', 'Business One', 'NetSuite'];
const AUTH_TYPES = ['用户名密码', 'API Key', 'OAuth2'];
const DIRECTIONS = ['入向', '出向', '双向'];
const OBJECTS = ['物料', 'BOM', '销售订单', '采购订单', '库存', '在制', '计划订单'];

export function registerErpAdapterRoutes(router: Router, deps: ErpAdapterDeps): void {
  const readRow = (orgId: string): ErpAdapterConfigRecord | null => {
    const row = deps.connection.all<Record<string, string | null>>(
      'SELECT * FROM erp_adapter_config WHERE organization_id = ?',
      [orgId],
    )[0];
    if (!row) return null;
    return {
      configId: String(row.config_id),
      organizationId: String(row.organization_id),
      connector: String(row.connector),
      authType: String(row.auth_type),
      credentialCiphertext: row.credential_ciphertext === null ? null : String(row.credential_ciphertext),
      direction: String(row.direction),
      objects: JSON.parse(String(row.objects)) as string[],
      syncCursor: row.sync_cursor === null ? null : String(row.sync_cursor),
      lastSyncStatus: row.last_sync_status === null ? null : String(row.last_sync_status),
      lastErrorCode: row.last_error_code === null ? null : String(row.last_error_code),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  };

  /** 脱敏视图：**凭据不回显**——只回 `hasCredential` + 掩码尾号（密文摘要尾 4 位） */
  const redacted = (record: ErpAdapterConfigRecord): Record<string, unknown> => ({
    organizationId: record.organizationId,
    connector: record.connector,
    authType: record.authType,
    direction: record.direction,
    objects: record.objects,
    syncCursor: record.syncCursor,
    lastSyncStatus: record.lastSyncStatus,
    lastErrorCode: record.lastErrorCode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    hasCredential: record.credentialCiphertext !== null,
    credentialHint: record.credentialCiphertext === null ? null : deps.vault.hint(record.credentialCiphertext),
  });

  const requireManageIntegration = (user: import('@mrp/core').User | null): void => {
    const allowed =
      user !== null && effectivePermissions(user).includes('manage-integration');
    if (!allowed) {
      throw new HttpError(403, 'FORBIDDEN', '当前角色无管理 ERP 集成配置的权限。', {
        requiredPermission: 'manage-integration',
        ...(user ? { role: user.role } : {}),
      });
    }
  };

  /** GET 读取脱敏配置（读路由：licenseGuard 放行不变量不破坏；handler 内 assertFeature 读写都过） */
  router.get('/api/v1/integration/erp/config', async (ctx) => {
    const verify = await assertFeature(deps, 'erp-adapter');
    requireManageIntegration(ctx.user ?? null);
    void verify;
    const record = readRow(ctx.orgId);
    if (record === null) {
      return { configured: false, organizationId: ctx.orgId, hasCredential: false, credentialHint: null };
    }
    return { configured: true, ...redacted(record) };
  });

  /** PUT 保存配置（幂等覆盖；凭据只存密文） */
  router.put('/api/v1/integration/erp/config', async (ctx) => {
    await assertFeature(deps, 'erp-adapter');
    requireManageIntegration(ctx.user ?? null);

    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const connector = typeof body.connector === 'string' ? body.connector.trim() : '';
    const authType = typeof body.authType === 'string' ? body.authType.trim() : '';
    const direction = typeof body.direction === 'string' ? body.direction.trim() : '';
    const objects = Array.isArray(body.objects) ? body.objects.map(String) : [];
    const password = typeof body.credential === 'string' ? body.credential : null;

    if (!CONNECTORS.includes(connector)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `连接器必须是 ${CONNECTORS.join(' / ')} 之一。`, { field: 'connector' });
    }
    if (!AUTH_TYPES.includes(authType)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `认证方式必须是 ${AUTH_TYPES.join(' / ')} 之一。`, { field: 'authType' });
    }
    if (!DIRECTIONS.includes(direction)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `同步方向必须是 ${DIRECTIONS.join(' / ')} 之一。`, { field: 'direction' });
    }
    if (objects.length === 0 || objects.some((o) => !OBJECTS.includes(o))) {
      throw new HttpError(400, 'VALIDATION_FAILED', `对象必须是 ${OBJECTS.join(' / ')} 的非空子集。`, { field: 'objects' });
    }
    if (password !== null && password === '') {
      throw new HttpError(400, 'VALIDATION_FAILED', '凭据不能为空字符串（留空表示不修改已有凭据）。', { field: 'credential' });
    }

    const orgId = ctx.orgId;
    const existing = readRow(orgId);
    const now = deps.now().toISOString();
    const configId = existing?.configId ?? deps.newConfigId();
    // 凭据写入策略：提交了新凭据 → 加密覆盖；未提交 → 保留既有密文（幂等更新不误清凭据）
    const credentialCiphertext =
      password !== null ? deps.vault.encrypt(password) : (existing?.credentialCiphertext ?? null);

    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'erp-adapter-config',
        objectId: orgId,
        // 审计只记脱敏视图（hasCredential / 掩码尾号），**绝不写凭据明文或密文**
        beforeValue: () =>
          existing === null ? { configured: false, organizationId: orgId } : redacted(existing),
        afterValue: (result: Record<string, unknown>) => ({
          ...result,
          credentialUpdated: password !== null,
        }),
      },
      async () => {
        if (existing === null) {
          deps.connection.run(
            `INSERT INTO erp_adapter_config
               (config_id, organization_id, connector, auth_type, credential_ciphertext, direction, objects,
                sync_cursor, last_sync_status, last_error_code, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
            [configId, orgId, connector, authType, credentialCiphertext, direction, JSON.stringify(objects), now, now],
          );
        } else {
          deps.connection.run(
            `UPDATE erp_adapter_config
                SET connector = ?, auth_type = ?, credential_ciphertext = ?, direction = ?, objects = ?, updated_at = ?
              WHERE organization_id = ?`,
            [connector, authType, credentialCiphertext, direction, JSON.stringify(objects), now, orgId],
          );
        }
        const saved = readRow(orgId)!;
        return { ok: true, configured: true, ...redacted(saved) };
      },
    );
  });

  /** DELETE 清除配置 */
  // Router 无 delete 快捷方法：显式 add('DELETE')（与既有路由清单扫描口径一致）
  router.add('DELETE', '/api/v1/integration/erp/config', async (ctx) => {
    await assertFeature(deps, 'erp-adapter');
    requireManageIntegration(ctx.user ?? null);
    const existing = readRow(ctx.orgId);
    return writeAuditedIfEnabled(
      deps.audit,
      ctx,
      {
        objectType: 'erp-adapter-config',
        objectId: ctx.orgId,
        beforeValue: () =>
          existing === null ? { configured: false, organizationId: ctx.orgId } : redacted(existing),
        afterValue: () => ({ ok: true, configured: false, organizationId: ctx.orgId }),
      },
      async () => {
        deps.connection.run('DELETE FROM erp_adapter_config WHERE organization_id = ?', [ctx.orgId]);
        return { ok: true, configured: false };
      },
    );
  });
}
