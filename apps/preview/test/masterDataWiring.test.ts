/**
 * item 26 · 主数据维护面 9 屏（MRP-06–MRP-14）在预览装配层的接线机检。
 *
 * 防「屏内实现了写入口、装配层漏传 permissions → 写入口静默消失」：
 *  - MRP-06/07/08/09 必传 `permissions`（write-masterdata）；
 *  - MRP-10/11 必传 `permissions`（write-demand）；
 *  - MRP-13/14 必传 `permissions`（write-supply）与 `timeZone`；
 *  - MRP-12 只读页必传 `timeZone` 与 `onNavigate`（跳转维护页入口）；
 *  - 共享逻辑零 `@mrp/core` 导入、零硬编码 hex。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');

const SHARED_FILES = [
  'screens/src/mrp/masterDataModel.ts',
  'screens/src/mrp/masterDataUi.tsx',
  'screens/src/mrp/MRP06Materials.tsx',
  'screens/src/mrp/MRP07Bom.tsx',
  'screens/src/mrp/MRP08Partners.tsx',
  'screens/src/mrp/MRP09Calendar.tsx',
  'screens/src/mrp/MRP10Forecasts.tsx',
  'screens/src/mrp/MRP11SalesOrders.tsx',
  'screens/src/mrp/MRP12DemandPool.tsx',
  'screens/src/mrp/MRP13Inventory.tsx',
  'screens/src/mrp/MRP14SupplyBatch.tsx',
] as const;

function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes('*/')) {
        inBlock = true;
        continue;
      }
      line = line.replace(/^\s*\/\*.*?\*\//, '');
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*\/\//.test(line)) continue;
    const at = line.indexOf('//');
    if (at > 0 && line[at - 1] !== ':' && line[at - 1] !== '/') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

function tagOf(src: string, component: string): string {
  const code = stripComments(src);
  const match = new RegExp(`<${component}\\b[\\s\\S]*?/>`).exec(code);
  return match?.[0] ?? '';
}

function wired(src: string): boolean {
  const needsPermissions = [
    'MRP06Materials',
    'MRP07Bom',
    'MRP08Partners',
    'MRP09Calendar',
    'MRP10Forecasts',
    'MRP11SalesOrders',
    'MRP13Inventory',
    'MRP14SupplyBatch',
  ];
  for (const component of needsPermissions) {
    const tag = tagOf(src, component);
    if (!tag.includes('permissions={orgSession?.permissions}')) return false;
  }
  for (const component of ['MRP12DemandPool']) {
    const tag = tagOf(src, component);
    if (!tag.includes('timeZone={activeOrgTimeZone}')) return false;
    if (!tag.includes('onNavigate={(to) => navigate(to)}')) return false;
  }
  for (const component of ['MRP13Inventory', 'MRP14SupplyBatch']) {
    if (!tagOf(src, component).includes('timeZone={activeOrgTimeZone}')) return false;
  }
  return true;
}

describe('item 26 · preview 对主数据维护面 9 屏的装配接线机检', () => {
  it('正向：9 屏所需 props 全部接线（permissions / timeZone / onNavigate）', () => {
    expect(wired(APP_SRC)).toBe(true);
  });

  it('共享逻辑与 9 屏：零 @mrp/core 导入、零硬编码 hex、零原生 <select>', () => {
    for (const rel of SHARED_FILES) {
      const code = stripComments(readFileSync(join(REPO, rel), 'utf8'));
      expect(code, `${rel} 禁止 import @mrp/core`).not.toMatch(/from\s+['"]@mrp\/core['"]/);
      expect(code, `${rel} 不应有硬编码 hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(code, `${rel} 不应使用原生 select`).not.toMatch(/<select\b/);
    }
  });

  it('反向探针：抹掉 MRP-06 的 permissions → 判红；抹掉 MRP-12 的 onNavigate → 判红', () => {
    const noPerm = APP_SRC.replace(
      '<MRP06Materials permissions={orgSession?.permissions} />',
      '<MRP06Materials />',
    );
    expect(noPerm).not.toBe(APP_SRC);
    expect(wired(noPerm)).toBe(false);

    const noNav = APP_SRC.replace(
      /(<MRP12DemandPool\b[\s\S]*?)onNavigate=\{\(to\) => navigate\(to\)\}/,
      '$1',
    );
    expect(noNav).not.toBe(APP_SRC);
    expect(wired(noNav)).toBe(false);
  });
});
