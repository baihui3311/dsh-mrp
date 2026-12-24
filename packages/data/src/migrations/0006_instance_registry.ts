/**
 * 0006 —— `instance_registry`（企业版部署实例登记）。
 *
 * 依据 `05` §4.4：`bindMode=instance`（**推荐默认**）用 `instanceLimit` 控制服务实例数，
 * 不绑定具体机器，客户扩容只需换 license 文件。
 * 「`instance_registry` 表由 `packages/data` 维护（两版共用迁移定义；个人版恒为 1 行）。
 *  企业版多实例靠 PRD 2.6「多实例靠行级锁分派任务」的同一套机制登记与清理
 *  （实例超过 5 分钟无心跳视为已下线）。」
 *
 * 补表后业务表 **30 → 31**。
 */
import { NOW, T, column, textDefault } from '../dialect/types';
import type { IndexDef, TableDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

export const instanceRegistry: TableDef = {
  name: 'instance_registry',
  comment: '05 §4.4 部署实例登记（bindMode=instance）',
  primaryKey: ['instance_id'],
  columns: [
    column('instance_id', T.id(), false, { comment: '实例标识（启动时生成，32 位十六进制）' }),
    column('organization_id', T.id(), false, { comment: '所属组织' }),
    column('started_at', T.datetime(), false, { default: NOW, comment: '启动时间 UTC' }),
    column('last_heartbeat_at', T.datetime(), false, { default: NOW, comment: '最近心跳 UTC' }),
    column('hostname', T.text(256), true, { comment: '便于运维识别' }),
    column('status', T.enum(['online', 'offline']), false, { default: textDefault('online') }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

export const INSTANCE_REGISTRY_INDEXES: readonly IndexDef[] = [
  { name: 'idx_instance_registry_org', table: 'instance_registry', columns: ['organization_id'] },
  { name: 'idx_instance_registry_heartbeat', table: 'instance_registry', columns: ['last_heartbeat_at'] },
];

export const migration0006: MigrationDefinition = {
  version: 6,
  name: 'instance_registry',
  target: 'business',
  tables: [instanceRegistry],
  indexes: INSTANCE_REGISTRY_INDEXES,
};
