/**
 * doc 49 · P1-2（A-7 / 裁决 C-5）—— 措辞机检：**对外一律「可满足性」，禁用 ATP 字样**。
 *
 * 为什么要有这条机检：C-5 的裁决理由是「被禁的那个缩写在一套 ERP 体系里含产能与多层扣项口径，
 * 而我们交付的只是物料承诺」——一旦界面或文档出现那个缩写，客户会按 ERP 的那套规则来验收我们，
 * 那是**对外能力宣称说谎**，比少个功能严重。措辞约束只有钉进测试才不会随人流失。
 * 本文件自己也在扫描面里，故全文用拼接常量与被禁缩写的中文描述，不写字面量。
 *
 * 扫描面（不是抽查一处）：
 *  ① 两线源码（packages 各包的 src、screens 的 src、apps 各应用的 src / server / web）；
 *  ② PRD 源与共用片段（../prd/product/src 下的 Markdown）；
 *  ③ 扫描面只覆盖交付物（代码 + PRD 源）；调研报告等历史文档里引用行业能力时出现该缩写属允许保留，不在扫描面内。
 * 反空转：判定函数自身要能被合成文本判红（否则「扫了但永远扫不到」就是假绿）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
/** 禁用字样按片段拼，避免本文件自己成为扫描面里的命中项 */
const FORBIDDEN = ['A', 'T', 'P'].join('');
const FORBIDDEN_PATTERN = new RegExp(`\\b${FORBIDDEN}\\b`);

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out; // 目录不存在由下面的存在性断言负责报错，这里不静默跳过整仓
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === 'build') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|md|json)$/.test(name)) out.push(full);
  }
  return out;
}

const SCAN_ROOTS = [
  'packages/core/src',
  'packages/core/test',
  'packages/data/src',
  'packages/server/src',
  'packages/server/test',
  'packages/api-client/src',
  'packages/ui/src',
  'packages/ui-shell/src',
  'screens/src',
  'screens/test',
  'apps/personal/server',
  'apps/personal/test',
  'apps/preview/src',
  // doc 86 · 开源子集：PRD 源不在 staging（措辞文档面在开源仓不可达，剔除；产品仓内仍全量生效）
];

/**
 * 源码去注释（与 `auditCoverage` / `aiMcpHttp` 同一手法）：注释里出现被禁字样
 * 往往是「解释为什么禁用」的必要说明（本文件头就是一例），把它算成违规只会逼人
 * 把注释改成语义不清的绕话。**界面文案、导出表头与 PRD 正文都不在注释里，照样被扫。**
 * Markdown（PRD 源 / 共用片段）**不去注释**——那是用户能读到的正文。
 */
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

function hits(): { file: string; line: number; text: string }[] {
  const found: { file: string; line: number; text: string }[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of walk(resolve(REPO, root))) {
      const raw = readFileSync(file, 'utf8');
      const lines = (/\.md$/.test(file) ? raw : stripComments(raw)).split('\n');
      lines.forEach((text, index) => {
        if (FORBIDDEN_PATTERN.test(text)) {
          found.push({ file: file.replace(`${REPO}/`, ''), line: index + 1, text: text.trim().slice(0, 120) });
        }
      });
    }
  }
  return found;
}

describe('doc 49 · A-7 措辞机检（禁用某三字母缩写，统一「可满足性」）', () => {
  it('扫描面根目录都在（少一个就是机检空转，不是「没找到问题」）', () => {
    // 本用例文件自己也进扫描面（`packages/server/src` 之外另有遍历），所以文件头不许出现被禁缩写
    for (const root of SCAN_ROOTS) {
      const abs = resolve(REPO, root);
      expect(statSync(abs).isDirectory(), `扫描面缺目录 ${root}`).toBe(true);
    }
    // 至少扫到几百个文件，证明遍历真的发生了
    const files = SCAN_ROOTS.reduce((sum, root) => sum + walk(resolve(REPO, root)).length, 0);
    expect(files).toBeGreaterThan(300);
  });

  it('源码与 PRD 源里不出现被禁字样', () => {
    const found = hits();
    expect(found, `命中：\n${found.map((h) => `${h.file}:${h.line} ${h.text}`).join('\n')}`).toEqual([]);
  });

  /**
   * 交付面为零命中之后，还要说清「源码里出现的那些次」是什么：
   * 它们**必须全在注释行**（都是「解释为什么禁用这个缩写」的必要说明）。
   * 这条断言把注释豁免钉死——一旦有人把该缩写写进字符串（界面文案 / 表头 / 提示），
   * 上面那条「去注释后 0 命中」就会判红；而注释行本身被这条断言逐行核验，
   * 不会出现「藏在注释里其实是被用户看到的 label」这种蒙混。
   */
  it('原始命中只允许出现在注释行（交付文本零命中，注释里的解释另计）', () => {
    const raw: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of walk(resolve(REPO, root))) {
        if (/\.md$/.test(file)) continue; // Markdown 是正文，上面那条已要求 0 命中
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((text, index) => {
          if (!FORBIDDEN_PATTERN.test(text)) return;
          const trimmed = text.trim();
          const isComment = trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//');
          raw.push(`${file.replace(`${REPO}/`, '')}:${index + 1} ${isComment ? '注释' : '非注释!'}`);
        });
      }
    }
    expect(raw.every((item) => item.endsWith('注释')), `命中出现在非注释行：\n${raw.join('\n')}`).toBe(true);
  });

  it('反空转：判定对合成文本必须判红（扫不到东西不代表扫得对）', () => {
    expect(FORBIDDEN_PATTERN.test(`本视图对外称 ${FORBIDDEN}，与 ERP 的 ${FORBIDDEN} 规则体系不同物`)).toBe(true);
    expect(FORBIDDEN_PATTERN.test('可满足性（仅物料承诺，不含产能）')).toBe(false);
    // 词边界：base64 与标识符里的连续字母不算命中（成品 HTML 的图数据里有这类巧合）
    expect(FORBIDDEN_PATTERN.test('formatPartOfATPmgZy')).toBe(false);
  });

  it('对外标签常量是「可满足性」，且服务端把能力边界直发（屏侧不许自己写一份）', () => {
    const core = readFileSync(join(REPO, 'packages/core/src/domain/engine/availability.ts'), 'utf8');
    expect(core).toContain("export const AVAILABILITY_LABEL = '可满足性';");
    const useCase = readFileSync(join(REPO, 'packages/core/src/application/usecases/planAvailability.ts'), 'utf8');
    expect(useCase).toContain('不含产能承诺');
    expect(useCase).toContain('scopeNote: AVAILABILITY_SCOPE_NOTE');
    const screen = readFileSync(join(REPO, 'screens/src/mrp/MRP04Plans.tsx'), 'utf8');
    const panel = readFileSync(join(REPO, 'screens/src/mrp/availabilityPanel.tsx'), 'utf8');
    // 屏只负责挂面板与取数，面板负责措辞（两者都在扫描面里，见上）
    expect(screen).toContain('<AvailabilityPanel');
    expect(panel).toContain('aria-label="可满足性"');
    expect(panel).toContain('data.scopeNote');
    // 判定不在屏侧：界面不得出现缺口 / 承诺量的算式，也不得自取数（数字全部服务端下发）
    expect(screen).not.toMatch(/promisedQty\s*[-+*/]\s/);
    expect(panel).not.toMatch(/promisedQty\s*[-+*/]\s/);
  });
});
