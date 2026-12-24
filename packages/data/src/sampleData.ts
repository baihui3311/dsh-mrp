/**
 * 示例数据集入口 —— PRD 5.1.4 重造，**不沿用既有演示数据**（D-04）。
 *
 * 全部行带 `is_sample = 1`；按编码 / 主键去重保证重试幂等。
 * 数据集可复现 PRD 07 章算例：
 * - 7.1 订单剩余 7,100 / 预测剩余 4,300 / 毛需求 11,400
 * - 7.2 子件毛需求 10,800；孙件 32,160；0603 电阻 388,400；0805 电容 425,160
 * - 7.3 净需求 27,160（2026-12-04）与 533,200（2026-12-01）
 * - 7.6 倒排两口径（2026-12-08 / 2026-12-04），日历含 2027 春节两个节假日
 *
 * 权威实现在 `sample/dataset.ts`（固定数据集）与 `sample/seed.ts`（写入 + 内核实算）。
 */
export * from './sample/dataset';
export { seedSampleData, type SeedResult } from './sample/seed';
// item 9 · 第 3 项：调休上班例外的独立数据集（显式播种，不默认混入 CAL-STD）
export * from './sample/makeupWorkdayDataset';
export {
  seedMakeupWorkdaySample,
  type MakeupWorkdaySeedResult,
} from './sample/makeupWorkdaySeed';
export { previewPurge, purgeSampleData, type PurgePreview, type PurgeResult } from './purge';
