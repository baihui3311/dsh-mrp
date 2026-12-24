/**
 * 浏览器侧禁止 `@mrp/core` 桶导入（2026-12-17 4318 整页空白回归防线）。
 *
 * 根因：`screens/src/auth/keyFormat.ts` 薄再导出曾写 `from '@mrp/core'`，桶把
 * `jws.ts` / `machineFingerprint.ts` 的 `node:crypto` 拖进浏览器，Vite externalize
 * 后运行时抛错、#root 整页空白。这里用源码静态机检钉住：
 *  1) keyFormat 薄壳必须走纯子路径；
 *  2) 全部浏览器源码目录不得有值导入 `@mrp/core` 桶（type-only 允许，注释忽略）；
 *  3) keyFormat 的静态依赖闭包不含桶入口、`node:crypto`、jws、machineFingerprint。
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY_FORMAT_SHELL = join(ROOT, 'screens/src/auth/keyFormat.ts');
const CORE_BUCKET = join(ROOT, 'packages/core/src/index.ts');
const BROWSER_SOURCE_DIRS = [
  'screens/src',
  'apps/preview/src',
  'apps/key-portal/web/src',
  'packages/ui/src',
  'packages/ui-shell/src',
];

/** 去掉 // 与 /* *\/ 注释，保留字符串/模板字面量内容（避免 URL、正则被误删） */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '`') state = 'template';
      out += ch;
      i += 1;
    } else if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += ch;
      }
      i += 1;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      if (ch === '\n') out += ch;
      i += 1;
    } else {
      // 字符串/模板：原样保留，处理转义与结束引号
      out += ch;
      if (ch === '\\') {
        if (next !== undefined) {
          out += next;
          i += 2;
          continue;
        }
      } else if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code';
      }
      i += 1;
    }
  }
  return out;
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...walkFiles(full));
    else if (/\.(ts|tsx|js|jsx|mts|cts)$/.test(name) && !/\.(test|spec)\./.test(name)) files.push(full);
  }
  return files;
}

interface StaticModuleRef {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly kind: 'import' | 'export' | 'side-effect' | 'dynamic';
}

/** 提取静态/动态模块引用（已去注释）；type-only import/export 单独标记 */
function collectModuleRefs(source: string): StaticModuleRef[] {
  const code = stripComments(source);
  const refs: StaticModuleRef[] = [];
  // import/export ... from 'x'；以行首或分号后的语句为边界，支持多行大括号
  const fromRe = /(^|[;\n])\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(fromRe)) {
    refs.push({
      specifier: m[5]!,
      typeOnly: Boolean(m[3]),
      kind: m[2] === 'import' ? 'import' : 'export',
    });
  }
  const sideEffectRe = /(^|[;\n])\s*import\s+['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(sideEffectRe)) {
    refs.push({ specifier: m[2]!, typeOnly: false, kind: 'side-effect' });
  }
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of code.matchAll(dynamicRe)) {
    refs.push({ specifier: m[1]!, typeOnly: false, kind: 'dynamic' });
  }
  return refs;
}

function resolveModule(fromFile: string, specifier: string): string | null {
  if (specifier === '@mrp/core') return CORE_BUCKET;
  if (specifier.startsWith('@mrp/core/')) {
    const base = join(ROOT, 'packages/core/src', specifier.slice('@mrp/core/'.length));
    return resolveWithExtensions(base);
  }
  if (specifier.startsWith('.')) return resolveWithExtensions(resolve(dirname(fromFile), specifier));
  return null;
}

function resolveWithExtensions(base: string): string | null {
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mts`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

describe('浏览器侧禁止 @mrp/core 桶导入（4318 空白回归防线）', () => {
  it('screens/src/auth/keyFormat.ts 必须走纯子路径，不得从 @mrp/core 桶再导出', () => {
    const src = readFileSync(KEY_FORMAT_SHELL, 'utf8');
    const refs = collectModuleRefs(src);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.map((r) => r.specifier)).toContain('@mrp/core/domain/licensing/keyFormat');
    expect(refs.some((r) => r.specifier === '@mrp/core')).toBe(false);
    expect(stripComments(src)).not.toMatch(/from\s+['"]@mrp\/core['"]/);
  });

  it('浏览器侧源码目录不得值导入 @mrp/core 桶或 node:crypto（type-only 与注释除外）', () => {
    const violations: string[] = [];
    for (const relDir of BROWSER_SOURCE_DIRS) {
      for (const file of walkFiles(join(ROOT, relDir))) {
        const src = readFileSync(file, 'utf8');
        for (const ref of collectModuleRefs(src)) {
          if (ref.typeOnly) continue;
          if (ref.specifier === '@mrp/core') {
            violations.push(`${relative(ROOT, file)} → @mrp/core（${ref.kind}）`);
          }
          if (ref.specifier === 'node:crypto' || ref.specifier.startsWith('crypto')) {
            violations.push(`${relative(ROOT, file)} → ${ref.specifier}（${ref.kind}）`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keyFormat 静态依赖闭包不含 @mrp/core 桶 / node:crypto / jws / machineFingerprint', () => {
    const visited = new Set<string>();
    const queue: string[] = [KEY_FORMAT_SHELL];
    const refsAll: string[] = [];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const src = readFileSync(file, 'utf8');
      for (const ref of collectModuleRefs(src)) {
        refsAll.push(ref.specifier);
        const target = resolveModule(file, ref.specifier);
        if (target === null) {
          if (!ref.typeOnly && (ref.specifier.startsWith('@mrp/core') || ref.specifier.startsWith('.'))) {
            throw new Error(`无法解析 ${relative(ROOT, file)} 的依赖 ${ref.specifier}`);
          }
          continue;
        }
        queue.push(target);
      }
    }
    const closure = [...visited].map((f) => relative(ROOT, f)).sort();
    expect(closure).toContain('screens/src/auth/keyFormat.ts');
    expect(closure).toContain('packages/core/src/domain/licensing/keyFormat.ts');
    expect(closure).not.toContain('packages/core/src/index.ts');
    for (const file of closure) {
      expect(file).not.toMatch(/node:crypto|jws\.ts$|machineFingerprint\.ts$/);
    }
    expect(refsAll).not.toContain('@mrp/core');
    expect(refsAll.some((s) => s.includes('node:crypto') || s.includes('jws') || s.includes('machineFingerprint'))).toBe(false);
  });
});
