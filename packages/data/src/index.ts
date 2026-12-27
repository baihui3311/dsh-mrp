/**
 * `@mrp/data` —— 数据层。
 *
 * 四层架构的第四层：领域层（`@mrp/core`）不认数据库；本层按方言适配
 * （个人版 SQLite 单文件 / 企业版 SQL Server，本轮不接驱动），
 * 两版**共用同一套迁移定义**。
 */
export * from './dialect';
export * from './connection';
export * from './config';
export * from './migrations';
export * from './schema';
export * from './repositories';
export * from './unitOfWork';
export * from './taskQueue';
export * from './purge';
export * from './dataLayer';
export * from './backup/sqliteBackup';
export * from './backup/mssqlBackup';
export * from './gates/no-license-in-business-db';
export * from './licensing/stateReader';
export { seedSampleData } from './sample/seed';
export * from './sample/dataset';
// item 9 · 第 3 项：调休上班例外的独立数据集（显式播种，不默认混入 CAL-STD）
export * from './sample/makeupWorkdayDataset';
export { seedMakeupWorkdaySample } from './sample/makeupWorkdaySeed';
export { DischargeDocRepositories } from './repositories/dischargeDocs';
