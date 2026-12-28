import { expect, it } from 'vitest';
import { resolveConfig } from 'vite';
import { resolve } from 'node:path';

it('A-16 根目录构建使用 preview 入口', async () => {
  const config = await resolveConfig({}, 'build');
  expect(config.root).toBe(resolve(import.meta.dirname, '..'));
});
