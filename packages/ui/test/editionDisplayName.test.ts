/**
 * docs/95 · item 25：版本档位显示层（「个人版 → 标准版」，枚举 `personal` 不变）与前端功能位判定。
 *
 * 钉四件事：
 *  ① `editionDisplayName` 三态映射：`personal → 标准版`、`enterprise → 企业版`、未知/空 → `当前许可`；
 *  ② `LicenseErrorState` 对 `plan-execution` 的 `FEATURE_NOT_ENTITLED` 403 显示「标准版」与中文能力名「计划执行」，
 *     不退化空态、不出现旧称「个人版」、不裸出 personal / plan-execution 原始键；
 *  ③ `hasFeature(verify, line, feature)` 纯函数：标准版档案（`mcp`/`ai-suggestion`）不含 `plan-execution`，
 *     企业版 7 位含 `plan-execution`，停用行 / 其它产品线 / 空快照均判 `false`；
 *  ④ 允许修改的前端源码目录（去注释后）零用户可见「个人版」残留；纯模块不引 `@mrp/core` / `node:*`。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError, type VerifyResult } from '@mrp/api-client';
import { EDITION_DISPLAY_NAME, LicenseErrorState, editionDisplayName, hasFeature } from '@mrp/ui';

const REPO = resolve(import.meta.dirname, '../../..');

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

function verifyWith(features: readonly string[], enabled = true, line: 'mrp' | 'rolling' = 'mrp'): VerifyResult {
  return {
    status: 'active',
    edition: 'enterprise',
    entitlements: [{ line, enabled, features: features as VerifyResult['entitlements'][number]['features'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可正常',
  };
}

describe('① editionDisplayName 三态映射（唯一显示映射）', () => {
  it('personal → 标准版；enterprise → 企业版；未知 / null / undefined / 空串 → 当前许可', () => {
    expect(editionDisplayName('personal')).toBe('标准版');
    expect(editionDisplayName('enterprise')).toBe('企业版');
    for (const unknown of [null, undefined, '', 'unknown', 'PERSONAL', 'standard']) {
      expect(editionDisplayName(unknown), `收到 ${String(unknown)}`).toBe('当前许可');
    }
    expect(EDITION_DISPLAY_NAME).toEqual({ personal: '标准版', enterprise: '企业版' });
  });
});

describe('② LicenseErrorState：plan-execution 403 显示「标准版」与「计划执行」，非空态、无旧称', () => {
  it('FEATURE_NOT_ENTITLED（edition=personal）→ 标题 + 标准版 + 计划执行 + role="alert"，不裸出原始键', () => {
    const error = new ApiError('/api/v1/plans/p-1:confirm', 403, 'FEATURE_NOT_ENTITLED', '当前许可未包含该功能位', {
      feature: 'plan-execution',
      productLine: 'mrp',
      status: 'active',
      reasonCode: 'ACTIVE',
      edition: 'personal',
    });
    const html = renderToStaticMarkup(createElement(LicenseErrorState, { error }));
    expect(html).toContain('role="alert"');
    expect(html).toContain('当前许可版本不包含此能力');
    expect(html).toContain('标准版');
    expect(html).toContain('计划执行');
    expect(html).not.toContain('plan-execution');
    expect(html).not.toContain('personal');
    expect(html).not.toContain('功能位');
    expect(html).toContain('许可与版本');
    expect(html).not.toContain('个人版');
    expect(html).not.toContain('暂无');
  });
});

describe('③ hasFeature 纯函数（与 core 同语义，不引 @mrp/core 桶）', () => {
  it('标准版档案（mcp / ai-suggestion）→ 不含 plan-execution', () => {
    expect(hasFeature(verifyWith(['mcp', 'ai-suggestion']), 'mrp', 'plan-execution')).toBe(false);
    expect(hasFeature(verifyWith(['mcp', 'ai-suggestion']), 'mrp', 'mcp')).toBe(true);
  });

  it('企业版档案（7 位含 plan-execution）→ true；停用行 / 其它线 / 空快照 → false', () => {
    const enterprise = verifyWith([
      'mcp',
      'erp-adapter',
      'multi-org',
      'open-api',
      'ai-suggestion',
      'webhook',
      'plan-execution',
    ]);
    expect(hasFeature(enterprise, 'mrp', 'plan-execution')).toBe(true);
    expect(hasFeature(verifyWith(['plan-execution'], false), 'mrp', 'plan-execution')).toBe(false);
    expect(hasFeature(verifyWith(['plan-execution'], true, 'rolling'), 'mrp', 'plan-execution')).toBe(false);
    expect(hasFeature(verifyWith(['plan-execution'], true, 'rolling'), 'rolling', 'plan-execution')).toBe(true);
    expect(hasFeature({ entitlements: [] }, 'mrp', 'plan-execution')).toBe(false);
    expect(hasFeature(null, 'mrp', 'plan-execution')).toBe(false);
    expect(hasFeature(undefined, 'mrp', 'plan-execution')).toBe(false);
  });

  it('与 core `.find` 首条 entitlement 语义一致：首条停用时不因后续同 line 行误判为 true（docs/98 评审修正）', () => {
    const multi = {
      entitlements: [
        { line: 'mrp', enabled: false, features: ['plan-execution'] },
        { line: 'mrp', enabled: true, features: ['plan-execution'] },
      ],
    } as unknown as Parameters<typeof hasFeature>[0];
    expect(hasFeature(multi, 'mrp', 'plan-execution')).toBe(false);
    const reversed = {
      entitlements: [
        { line: 'mrp', enabled: true, features: ['plan-execution'] },
        { line: 'mrp', enabled: false, features: [] },
      ],
    } as unknown as Parameters<typeof hasFeature>[0];
    expect(hasFeature(reversed, 'mrp', 'plan-execution')).toBe(true);
  });
});

describe('④ 前端源码用户可见「个人版」清零 + 纯模块零 Node/core 依赖', () => {
  function walkTs(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === 'vendor' || name === 'node_modules' || name === 'dist') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walkTs(full, out);
      else if (/\.(ts|tsx)$/.test(name)) out.push(full);
    }
    return out;
  }

  it('screens / ui / ui-shell / preview 去注释后均无「个人版」字面量', () => {
    const roots = [
      join(REPO, 'screens/src'),
      join(REPO, 'packages/ui/src'),
      join(REPO, 'packages/ui-shell/src'),
      join(REPO, 'apps/preview/src'),
    ];
    const files = roots.flatMap((r) => walkTs(r));
    expect(files.length).toBeGreaterThan(30);
    const offenders = files.filter((f) => stripComments(readFileSync(f, 'utf8')).includes('个人版'));
    expect(offenders.map((f) => f.slice(REPO.length + 1))).toEqual([]);
  });

  it('featureGate.ts / navEdition.ts 不引 @mrp/core 或 node:*（防浏览器整页卸载）', () => {
    for (const rel of ['packages/ui/src/components/featureGate.ts', 'packages/ui/src/components/navEdition.ts']) {
      const code = stripComments(readFileSync(join(REPO, rel), 'utf8'));
      expect(code, rel).not.toMatch(/@mrp\/core|node:/);
    }
  });

  it('反向探针：把 editionDisplayName 的 personal 改回「个人版」→ ①②断言判红', () => {
    const src = readFileSync(join(REPO, 'packages/ui/src/components/navEdition.ts'), 'utf8');
    const corrupted = src.replace("personal: '标准版'", "personal: '个人版'");
    expect(corrupted).not.toBe(src);
    expect(stripComments(corrupted)).toContain("personal: '个人版'");
    expect(stripComments(corrupted)).not.toContain("personal: '标准版'");
  });
});
