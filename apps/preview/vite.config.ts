import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** MRP 线前端固定 4318（4317 已被 bhmrp-web 占用且不能停 —— `10` 章 M-01 / S-04） */
export default defineConfig(({ mode }) => {
  const envDir = fileURLToPath(new URL('.', import.meta.url));
  return {
  root: envDir,
  plugins: [react()],
  /**
   * docs/89 · C-3/C-12：接口地址可由环境变量注入（部署与端口分离）。
   * `MRP_API_BASE_URL` → 编译期常量 `__MRP_API_BASE_URL__`（api-client 读取它）。
   * 同时支持 shell 环境变量与 `.env` 文件（`loadEnv` 读 `MRP_` / `VITE_` 前缀）。
   * 缺省仍是 5089（注入空串 → 视为未设置）。
   */
  define: {
    __MRP_API_BASE_URL__: JSON.stringify(process.env.MRP_API_BASE_URL ?? loadEnv(mode, envDir, ['MRP_', 'VITE_']).MRP_API_BASE_URL ?? ''),
  },
  envPrefix: ['VITE_', 'MRP_'],
  resolve: {
    alias: {
      '@/components/ui': fileURLToPath(new URL('../../packages/ui/src/vendor/kevinui', import.meta.url)),
      '@mrp/ui': fileURLToPath(new URL('../../packages/ui/src/index.ts', import.meta.url)),
      /* S02 统一壳骨架包（21-S02统一壳迁移方案.md 第 1 批）：`apps/preview` 是它的第一个装配点 */
      '@mrp/ui-shell': fileURLToPath(new URL('../../packages/ui-shell/src/index.ts', import.meta.url)),
      '@mrp/api-client': fileURLToPath(new URL('../../packages/api-client/src/index.ts', import.meta.url)),
      /* 浏览器侧只走纯子路径；`@mrp/core` 桶含 `node:crypto`，不得被前端引 */
      '@mrp/core/domain/licensing/keyFormat': fileURLToPath(new URL('../../packages/core/src/domain/licensing/keyFormat.ts', import.meta.url)),
      '@mrp/screens': fileURLToPath(new URL('../../screens/src/index.ts', import.meta.url)),
    },
  },
  server: {
    port: 4318,
    strictPort: true,
    host: '127.0.0.1',
    fs: { allow: [root] },
  },
  preview: {
    port: 4318,
    strictPort: true,
    host: '127.0.0.1',
  },
  };
});
