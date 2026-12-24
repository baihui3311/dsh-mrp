/**
 * docs/95 · item 25（含增量口径）：`apps/preview` 装配接线与门禁样式令牌机检。
 *
 * 防「屏内实现了、装配层没传 / 传错来源 / 样式写死色值」的静默失效：
 *  ① `edition.ts` 从 `@mrp/ui` 引纯函数 `hasFeature`（**禁止 `@mrp/core` 桶**），
 *     并导出 `derivePlanExecutionEntitlement` 区分 license / override / unknown 三态；
 *  ② `App.tsx` 的 `PlansRoute` 接收整个 `editionState`，用 `derivePlanExecutionEntitlement(editionState, verify)`
 *     派生 `hasPlanExecution` 传入 `MRP04Plans`；
 *  ③ AUTH 四屏均接收 `edition={editionState.edition}`，且 `MrpShell` 接收 `routeTitles={AUTH_ROUTE_TITLES}`；
 *  ④ `overrides.css` 新增门禁规则只消费 `--aui-*` 令牌，无硬编码 hex；
 *  ⑤ 反向探针：抹掉 prop / 改引 `@mrp/core` / 注入 hex 色值均判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const EDITION_SRC = readFileSync(join(REPO, 'apps/preview/src/edition.ts'), 'utf8');
const OVERRIDES_SRC = readFileSync(join(REPO, 'packages/ui/src/styles/overrides.css'), 'utf8');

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

function appWired(src: string, editionSrc: string = EDITION_SRC): boolean {
  const code = stripComments(src);
  const ed = stripComments(editionSrc);
  if (!ed.includes("import { editionDisplayName, hasFeature } from '@mrp/ui'")) return false;
  if (/@mrp\/core/.test(code) || /@mrp\/core/.test(ed)) return false;
  if (!ed.includes("hasFeature(verify, 'mrp', 'plan-execution')")) return false;
  if (!ed.includes("if (state.source === 'override')")) return false;
  if (!code.includes('derivePlanExecutionEntitlement(editionState, verify)')) return false;
  if (!code.includes('const verify = useLicenseSnapshot()?.verify ?? null;')) return false;
  if (!code.includes('hasPlanExecution={hasPlanExecution}')) return false;
  if (!code.includes('<PlansRoute editionState={editionState} />')) return false;
  if (!code.includes('routeTitles={AUTH_ROUTE_TITLES}')) return false;
  for (const route of ['/activate', '/license/status', '/license/transfer', '/license/import']) {
    if (!code.includes(`'${route}'`)) return false;
  }
  for (const comp of ['AUTH01Activate', 'AUTH02LicenseStatus', 'AUTH03Transfer', 'AUTH04LicenseImport']) {
    if (!new RegExp(`<${comp}[\\s\\S]{0,240}?edition=\\{editionState\\.edition\\}`).test(code)) return false;
  }
  return true;
}

describe('docs/95 · preview 装配与样式令牌机检（含增量）', () => {
  it('正向：App.tsx / edition.ts 的 plan-execution、AUTH 四屏 edition 与面包屑 routeTitles 接线齐全，未引 @mrp/core', () => {
    expect(appWired(APP_SRC)).toBe(true);
  });

  it('反向探针①：抹掉 MRP04Plans 的 hasPlanExecution 传参 → 判红', () => {
    const corrupted = APP_SRC.replace('hasPlanExecution={hasPlanExecution}', '');
    expect(corrupted).not.toBe(APP_SRC);
    expect(appWired(corrupted)).toBe(false);
  });

  it('反向探针②：把 hasFeature 改从 @mrp/core 桶导入 → 判红', () => {
    const corrupted = EDITION_SRC.replace("import { editionDisplayName, hasFeature } from '@mrp/ui';", "import { hasFeature } from '@mrp/core';");
    expect(corrupted).not.toBe(EDITION_SRC);
    expect(appWired(APP_SRC, corrupted)).toBe(false);
  });

  it('反向探针③：抹掉 AUTH-04 或 AUTH-01 的 edition 传参 / 抹掉 routeTitles → 判红', () => {
    for (const comp of ['AUTH04LicenseImport', 'AUTH01Activate']) {
      const corrupted = APP_SRC.replace(
        new RegExp(`(<${comp}[\\s\\S]{0,240}?)edition=\\{editionState\\.edition\\}`),
        '$1',
      );
      expect(corrupted, comp).not.toBe(APP_SRC);
      expect(appWired(corrupted), comp).toBe(false);
    }
    const noTitles = APP_SRC.replace('routeTitles={AUTH_ROUTE_TITLES}', '');
    expect(noTitles).not.toBe(APP_SRC);
    expect(appWired(noTitles)).toBe(false);
  });

  it('overrides.css 新增门禁样式只消费 --aui-* 令牌，无硬编码 hex 色值', () => {
    const clean = OVERRIDES_SRC.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const at = clean.indexOf('.mrp-plan-execution-gate');
    expect(at).toBeGreaterThan(-1);
    const block = clean.slice(at);
    expect(block).toContain('var(--aui-muted)');
    expect(block).toContain('var(--aui-border)');
    expect(block).toContain('var(--aui-subtle)');
    expect(block).toContain('overflow-wrap: anywhere');
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('反向探针④：门禁样式注入硬编码 hex → 判红', () => {
    const clean = OVERRIDES_SRC.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const block = clean.slice(clean.indexOf('.mrp-plan-execution-gate')) + '\n.mrp-plan-action { color: #ff0000; }';
    expect(block).toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
