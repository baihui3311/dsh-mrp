/**
 * 0003 —— 示例数据集（PRD 5.1.4）。
 *
 * 全部行带示例标记；按编码 / 主键去重，重跑幂等。载入**不触发运算**：
 * 数据集里的 4 次运算是预先固化的历史快照（`08` 章 §6.2 ⑥ 要求每次快照都有计划数据）。
 */
import { seedSampleData } from '../sample/seed';
import type { MigrationDefinition } from './types';

export { seedSampleData } from '../sample/seed';
export { SNAPSHOTS, MATERIALS, SALES_ORDER_LINES, FORECAST_LINES } from '../sample/dataset';

export const migration0003: MigrationDefinition = {
  version: 3,
  name: '0003_seed_sample_data',
  target: 'business',
  data: (ctx) => {
    seedSampleData(ctx.connection);
  },
};
