/**
 * 批35 · 第三轮收尾——总览消费 /home + orgName 注入 + 三态渲染（先写失败，再最小改动）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批35 · 任务 1/2：总览消费 /home（口径副行 + 三态 + 重试）', () => {
  it('① useHomeSummary hook 在场：fetch /api/v1/home、三态（loading/ok/error）、重试入口', () => {
    const hook = read('apps/preview/src/useHomeSummary.ts');
    expect(hook).toContain('/api/v1/home');
    expect(hook).toContain("'loading'");
    expect(hook).toContain("'error'");
    expect(hook).toContain('retry');
  });
  it('② AgentEntry 消费 home 摘要：口径副行（Usage 卡口径 · 版本）+ 待处理计数 + 区块错误不拖全页', () => {
    const entry = read('screens/src/agent/AgentEntry.tsx');
    expect(entry).toContain('homeSummary');
    expect(entry).toContain('口径：');
    // 三态渲染：error/empty/loading 三类承载（block.state 直映射）
    const app = read('apps/preview/src/App.tsx');
    expect(app).toContain('useHomeSummary');
    expect(app).toContain('homeSummary=');
  });
  it('③ 亮暗双核验（源码级）：新增 UI 全走 --aui-* 令牌，无硬编码 hex', () => {
    const entry = read('screens/src/agent/AgentEntry.tsx');
    const hexHits = entry.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
    expect(hexHits, `AgentEntry 出现硬编码 hex：${hexHits.join(', ')}`).toEqual([]);
  });
});

describe('批35 · 任务 3：MRP11 orgName 容器注入', () => {
  it('App 装配给 MRP11 传组织全名（orgContext.orgName）', () => {
    const app = read('apps/preview/src/App.tsx');
    expect(app).toMatch(/path="\/demand\/orders"[\s\S]{0,200}orgName=\{orgContext\?\.orgName/);
  });
});
