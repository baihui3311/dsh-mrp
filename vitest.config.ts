import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@/components/ui': fileURLToPath(new URL('./packages/ui/src/vendor/kevinui', import.meta.url)),
      /* 长前缀排在短前缀之前（与下面 `@mrp/screens/` 的既有顺序同理）：避免 `@mrp/ui-shell` 被 `@mrp/ui` 抢匹配 */
      '@mrp/ui-shell/': fileURLToPath(new URL('./packages/ui-shell/src/', import.meta.url)),
      '@mrp/ui-shell': fileURLToPath(new URL('./packages/ui-shell/src/index.ts', import.meta.url)),
      '@mrp/ui': fileURLToPath(new URL('./packages/ui/src/index.ts', import.meta.url)),
      /* 长前缀排在短前缀之前：`@mrp/core/...` 纯子路径不得被 `@mrp/core` 桶别名截胡 */
      '@mrp/core/domain/licensing/keyFormat': fileURLToPath(new URL('./packages/core/src/domain/licensing/keyFormat.ts', import.meta.url)),
      '@mrp/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@mrp/data': fileURLToPath(new URL('./packages/data/src/index.ts', import.meta.url)),
      '@mrp/server': fileURLToPath(new URL('./packages/server/src/index.ts', import.meta.url)),
      '@mrp/api-client': fileURLToPath(new URL('./packages/api-client/src/index.ts', import.meta.url)),
      '@mrp/screens/': fileURLToPath(new URL('./screens/src/', import.meta.url)),
      '@mrp/screens': fileURLToPath(new URL('./screens/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: [
      'packages/core/test/**/*.test.ts',
      // item 40：api-client 纯函数（SSE 解析 / 流式读取 / 401 统一钩子）纳入被测目录
      'packages/api-client/test/**/*.test.ts',
      'packages/data/test/**/*.test.ts',
      'packages/server/test/**/*.test.ts',
      'packages/ui/test/**/*.test.ts',
      // S02 统一壳骨架包（第 1 批迁移）：壳的分组聚合 / 门禁 / 搜索池 / 静态渲染要有被测目录
      'packages/ui-shell/test/**/*.test.ts',
      'apps/personal/test/**/*.test.ts',
      // docs/50：企业版此前没有纳入 include（等于企业版专属用例一次都没跑过）
      'apps/enterprise/test/**/*.test.ts',
      'apps/key-portal/test/**/*.test.ts',
      'apps/key-portal/web/test/**/*.test.ts',
      // docs/60：预览装配的 edition 派生要有被测目录（此前 include 里没有 apps/preview）
      'apps/preview/test/**/*.test.ts',
      // docs/68：screens 的码→文案映射测试此前没有被测目录（include 缺失 = 永不执行的假绿灯）
      'screens/test/**/*.test.ts',
    ],
    environment: 'node',
  },
});
