/**
 * docs/97 · M3 · 决策 18 —— 展示层多时区补接线机检（不重叠屏）。
 *
 * 口径（PRD 7.7）：UTC 存储不变，展示按当前组织时区（会话 `timeZone` / organization.timezone）；
 * 新建组织表单的默认值可以保留 `Asia/Shanghai`（那是**表单默认值**，不是展示取值）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatOrgBusinessDate, formatOrgDateTime } from '../src/mrp/orgTimeZone';
import { dateInOrgTimeZone } from '@mrp/core';

const REPO = resolve(import.meta.dirname, '../..');
const screens = [
  'screens/src/mrp/MRP03Runs.tsx',
  'screens/src/mrp/MRP12DemandPool.tsx',
  'screens/src/mrp/MRP13Inventory.tsx',
  'screens/src/mrp/MRP14SupplyBatch.tsx',
  'screens/src/mrp/MRP22Audit.tsx',
] as const;

function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

describe('M3 · 展示层多时区接线（不重叠屏）', () => {
  it('相关屏源码不再写死展示时区；统一走 useOrgTimeZone + timeZone prop + orgTimeZone 工具', () => {
    for (const rel of screens) {
      const code = stripComments(readFileSync(resolve(REPO, rel), 'utf8'));
      expect(code, `${rel} 不应再写死展示时区 Asia/Shanghai`).not.toContain("'Asia/Shanghai'");
      expect(code, `${rel} 不应写死展示时区变量`).not.toMatch(/const\s+tz\s*=\s*['"]/);
      expect(code, `${rel} 应使用 useOrgTimeZone 取会话组织时区`).toContain('useOrgTimeZone');
      expect(code, `${rel} 应支持显式 timeZone prop 覆盖`).toMatch(/timeZone\s*\?\?\s*sessionTimeZone/);
    }
  });

  it('展示工具：时间戳按组织时区换算；纯业务日期 YYYY-MM-DD 原样展示（负偏移不差一天）', () => {
    expect(formatOrgDateTime('2026-12-08T02:00:00.000Z', 'America/New_York')).toBe('2026-12-07 21:00');
    expect(formatOrgDateTime('2026-12-08T02:00:00.000Z', 'Asia/Shanghai')).toBe('2026-12-08 10:00');
    expect(formatOrgDateTime(null, 'America/New_York')).toBe('—');
    expect(formatOrgBusinessDate('2026-12-08', 'America/New_York')).toBe('2026-12-08');
    expect(formatOrgBusinessDate('2026-12-08', 'Asia/Shanghai')).toBe('2026-12-08');
    expect(formatOrgBusinessDate('2026-12-08T02:00:00.000Z', 'America/New_York')).toBe('2026-12-07');
    // 与 core 的日期口径一致（业务日期不二次换算）
    expect(dateInOrgTimeZone('2026-12-08', 'America/New_York')).toBe('2026-12-08');
  });

  it('会话契约含 timeZone；新建组织表单默认值保留 Asia/Shanghai（默认值 ≠ 展示取值）', () => {
    const sessionType = readFileSync(resolve(REPO, 'packages/api-client/src/mrp.ts'), 'utf8');
    expect(sessionType).toContain('timeZone?: string');
    // 表单默认值允许保留（MRP-19 组织与账套；该屏属美工 item 25 并发领地，本批未改）
    const orgScreen = readFileSync(resolve(REPO, 'screens/src/mrp/MRP19Organization.tsx'), 'utf8');
    expect(orgScreen).toContain("timezone: 'Asia/Shanghai'");
  });
});
