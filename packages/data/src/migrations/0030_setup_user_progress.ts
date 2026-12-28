import type { MigrationDefinition } from './types';

/**
 * 批32 · 跨端契约：引导个人进度**按用户 × 组织 × 引导版本**保存（伴表，总单 §跨端契约第二条）。
 *
 * 既有 `setup_progress`（0001）主键是 organization_id——那是**组织就绪状态**（示例数据是否
 * 已导入 / 组织级校验），保持不动、单独管理。个人「看到哪一步」是用户维度：
 * 第二位用户重看引导不继承甲的进度、也不触发示例导入；重复启动返回同一进行中记录（刷新可恢复）。
 */
export const migration0030: MigrationDefinition = {
  version: 30,
  name: 'setup_user_progress',
  target: 'business',
  statements: dialect => [dialect.name === 'mssql'
    ? `CREATE TABLE setup_user_progress (
        organization_id NVARCHAR(64) NOT NULL,
        user_id NVARCHAR(64) NOT NULL,
        setup_version NVARCHAR(32) NOT NULL,
        phase NVARCHAR(32) NOT NULL,
        current_step NVARCHAR(64) NOT NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (organization_id, user_id)
      )`
    : `CREATE TABLE setup_user_progress (
        organization_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        setup_version TEXT NOT NULL,
        phase TEXT NOT NULL,
        current_step TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (organization_id, user_id)
      )`],
};
