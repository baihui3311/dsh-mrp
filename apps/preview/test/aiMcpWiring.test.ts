/**
 * docs/98 · item 28：`apps/preview` 对 MRP-15 / MRP-16 的装配接线机检。
 *
 * 防「屏内实现了、装配层漏传 → 静默失效」（同 docs/83 / docs/95 的缺陷类）：
 *  - `<MRP15AISuggestions>` 必传 `permissions` / `hasPlanExecution`（`derivePlanExecutionEntitlement` 三态）/
 *    `readOnly` / `timeZone` / `onNavigate`；
 *  - `<MRP16Mcp>` 必传 `edition`（标准版边界提示）/ `permissions`（`manage-orgs` 清理入口）/ `readOnly` / `timeZone`；
 *  - 两屏与共享模块禁止引 `@mrp/core` 桶；
 *  - `overrides.css` item 28 区块零硬编码 hex；
 *  - 反向探针：抹掉任一必传 prop 即判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const OVERRIDES_SRC = readFileSync(join(REPO, 'packages/ui/src/styles/overrides.css'), 'utf8');
const SCREEN_FILES = [
  'screens/src/mrp/MRP15AISuggestions.tsx',
  'screens/src/mrp/MRP16Mcp.tsx',
  'screens/src/ai/ClickableDataTable.tsx',
  'screens/src/ai/suggestionsModel.ts',
  'screens/src/ai/SuggestionDetail.tsx',
  'screens/src/ai/mcpLogsModel.ts',
  'screens/src/ai/McpLogDetail.tsx',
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
    if (at > 0 && line[at - 1] !== ':') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

function routeBlock(src: string, route: string): string {
  const code = stripComments(src);
  const at = code.indexOf(`path="${route}"`);
  if (at < 0) return '';
  const end = code.indexOf('/>', at);
  return end < 0 ? '' : code.slice(at, end + 2);
}

function aiMcpWired(src: string): boolean {
  const code = stripComments(src);
  if (!code.includes('orgSession?.timeZone ?? orgRows.find((o) => o.organizationId === orgId)?.timezone ?? null')) return false;
  const m15 = routeBlock(src, '/ai/suggestions');
  const m16 = routeBlock(src, '/ai/mcp');
  if (!m15.includes('<MRP15AISuggestions')) return false;
  if (!m15.includes('permissions={orgSession?.permissions}')) return false;
  if (!m15.includes('hasPlanExecution={derivePlanExecutionEntitlement(editionState, licenseSnapshot?.verify ?? null)}')) return false;
  if (!m15.includes('readOnly={licenseSnapshot?.verify?.readOnly === true}')) return false;
  if (!m15.includes('timeZone={activeOrgTimeZone}')) return false;
  if (!m15.includes('onNavigate={(to) => navigate(to)}')) return false;

  if (!m16.includes('<MRP16Mcp')) return false;
  if (!m16.includes('edition={editionState.edition}')) return false;
  if (!m16.includes('permissions={orgSession?.permissions}')) return false;
  if (!m16.includes('readOnly={licenseSnapshot?.verify?.readOnly === true}')) return false;
  if (!m16.includes('timeZone={activeOrgTimeZone}')) return false;

  // docs/98 追加：AUTH-02 与 MRP-23 同样从装配层接会话时区
  if (!routeBlock(src, '/settings/license').includes('timeZone={activeOrgTimeZone}')) return false;
  if (!routeBlock(src, '/license/status').includes('timeZone={activeOrgTimeZone}')) return false;
  return true;
}

describe('docs/98 · item 28：preview 对 MRP-15 / MRP-16 装配接线机检', () => {
  it('正向：两屏所需 props 全部接线，且两屏与共享模块均未引 `@mrp/core`', () => {
    expect(aiMcpWired(APP_SRC)).toBe(true);
    for (const file of SCREEN_FILES) {
      const code = stripComments(readFileSync(join(REPO, file), 'utf8'));
      expect(code.includes('@mrp/core'), `${file} 禁止 import @mrp/core`).toBe(false);
    }
  });

  it('反向探针①：抹掉 MRP-15 的 `hasPlanExecution` / `permissions` / `onNavigate` → 判红', () => {
    const noPlanExec = APP_SRC.replace(
      /(<MRP15AISuggestions[\s\S]*?)hasPlanExecution=\{derivePlanExecutionEntitlement\(editionState, licenseSnapshot\?\.verify \?\? null\)\}/,
      '$1',
    );
    expect(noPlanExec).not.toBe(APP_SRC);
    expect(aiMcpWired(noPlanExec)).toBe(false);

    const noNavigate = APP_SRC.replace(
      /(<MRP15AISuggestions[\s\S]*?)onNavigate=\{\(to\) => navigate\(to\)\}/,
      '$1',
    );
    expect(noNavigate).not.toBe(APP_SRC);
    expect(aiMcpWired(noNavigate)).toBe(false);

    const noM15Perm = APP_SRC.replace(
      /(<MRP15AISuggestions\s+)permissions=\{orgSession\?\.permissions\}/,
      '$1',
    );
    expect(noM15Perm).not.toBe(APP_SRC);
    expect(aiMcpWired(noM15Perm)).toBe(false);
  });

  it('反向探针②：抹掉 MRP-16 的 `edition` / `permissions` / `readOnly` → 判红', () => {
    const noEdition = APP_SRC.replace(
      /(<MRP16Mcp\s+)edition=\{editionState\.edition\}/,
      '$1',
    );
    expect(noEdition).not.toBe(APP_SRC);
    expect(aiMcpWired(noEdition)).toBe(false);

    const noPerm = APP_SRC.replace(
      /(<MRP16Mcp[\s\S]*?)permissions=\{orgSession\?\.permissions\}/,
      '$1',
    );
    expect(noPerm).not.toBe(APP_SRC);
    expect(aiMcpWired(noPerm)).toBe(false);

    const noReadOnly = APP_SRC.replace(
      /(<MRP16Mcp[\s\S]*?)readOnly=\{licenseSnapshot\?\.verify\?\.readOnly === true\}/,
      '$1',
    );
    expect(noReadOnly).not.toBe(APP_SRC);
    expect(aiMcpWired(noReadOnly)).toBe(false);
  });

  it('overrides.css item 28 区块只消费 `--aui-*` 令牌，零硬编码 hex', () => {
    const clean = OVERRIDES_SRC.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const at = clean.indexOf('.mrp-ai-table {');
    expect(at).toBeGreaterThan(-1);
    const block = clean.slice(at);
    expect(block).toContain('var(--aui-danger-soft)');
    expect(block).toContain('var(--aui-font-mono)');
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
