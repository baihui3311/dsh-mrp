/**
 * 全站令牌对齐的验收（2026-12-16 · S02 统一壳收口批 · 用户裁决③）。
 *
 * ## 裁决内容（只改这三处，其余保持上游值）
 * `--aui-*` **令牌定义层**切到 S02 值：
 *   ① `--aui-font` → 中文优先字体栈（上游 Inter 优先，中文走系统兜底 → 中英不同源、字重发虚）；
 *   ② `--aui-muted` 0.45 → 0.55；
 *   ③ `--aui-border` 0.08 → 0.1。
 * 取值逐字来自 S02 `src/lib/kevinui/affectui-tokens.css`（`:17` / `:25` / `:30`），
 * 不是「调研推荐项」，是用户已裁的执行项。
 *
 * ## 这个文件防的是什么
 * `tokens.css` 头注写着「请勿手改数值：需要更新时重新从仓库同步」——
 * 也就是说**下一次从 KevinUI 上游同步会把这三处静默改回去**，而全站 27 屏的观感会跟着变，
 * 没有任何闸机会报。本文件把裁决值钉成断言：谁改回去，这里先红。
 *
 * 同时钉住**边界**：没纳入裁决的令牌（mono / placeholder / border-strong）必须仍是上游值，
 * 暗色块的 muted/border 必须没被顺手改（S02 与 MRP 暗色本来就一致），
 * 以及 `--fde-*` 桥**不重复定义**这三个令牌（壳包只补 17 个 S02 需要而 MRP 缺的桥）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const TOKENS_PATH = join(__dirname, '../src/styles/tokens.css');
const css = readFileSync(TOKENS_PATH, 'utf8');
const kevinui = readFileSync(join(__dirname, '../src/styles/kevinui.css'), 'utf8');
const layout = readFileSync(join(__dirname, '../src/styles/layout.css'), 'utf8');
const shellTokens = readFileSync(join(__dirname, '../../ui-shell/src/shell-tokens.css'), 'utf8');

/** S02 定稿值（逐字抄自 `affectui-tokens.css:17/25/30`） */
const S02_FONT =
  '"PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "HarmonyOS Sans SC", system-ui, -apple-system, "Segoe UI", Inter, Roboto, sans-serif';
const UPSTREAM_FONT =
  '"Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/**
 * 取「选择器独占一行 + { … }」的块。必须整行匹配，否则会命中组合选择器里的同名片段
 * （同 `topbarPill.test.ts` 的教训）。
 */
function block(selector: string, source = css): string {
  const lines = source.split('\n');
  for (let k = 0; k < lines.length; k += 1) {
    if (lines[k]!.trimEnd() !== `${selector} {`) continue;
    const start = source.indexOf(lines[k]!);
    const open = source.indexOf('{', start);
    return source.slice(open, source.indexOf('}', open) + 1);
  }
  throw new Error(`tokens.css 里找不到独占一行的「${selector} {」`);
}

/** 纯函数取令牌值（反向探针会对同一函数喂「改回去」的文本，证明它不是空转） */
function valueOf(b: string, name: string): string {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(b);
  if (!m) throw new Error(`该主题块里没有 ${name}`);
  return m[1]!.trim();
}

const light = block(':root');
const classic = block('[data-look="classic"]');
const dark = block(':root[data-theme="dark"], :root.dark');

describe('裁决① · 中文优先字体栈', () => {
  it('clean 块：字体栈逐字等于 S02 定稿值，且不再 Inter 优先', () => {
    expect(valueOf(light, '--aui-font')).toBe(S02_FONT);
    expect(valueOf(light, '--aui-font')).not.toBe(UPSTREAM_FONT);
    // 中文优先的判据：首个家族是中文黑体，Inter 退到栈尾附近
    expect(valueOf(light, '--aui-font').startsWith('"PingFang SC"')).toBe(true);
    expect(valueOf(light, '--aui-font')).toContain('"Microsoft YaHei UI"');
    expect(valueOf(light, '--aui-font')).toContain('"HarmonyOS Sans SC"');
    // Inter 在栈里是**不加引号**的（与 S02 逐字一致），所以按裸词找位置；
    // 判据取「Inter 排在 Segoe UI 之后」——上游 Inter 优先的栈里 Inter 在首个，这条会红。
    const font = valueOf(light, '--aui-font');
    expect(font.indexOf('Inter')).toBeGreaterThan(font.indexOf('"Segoe UI"'));
  });

  it('classic 块：与 clean 同一份字体栈（全量同类实例统一，不留第二套）', () => {
    expect(valueOf(classic, '--aui-font')).toBe(valueOf(light, '--aui-font'));
    expect(valueOf(classic, '--aui-font')).not.toBe(UPSTREAM_FONT);
  });

  it('暗色块：不重复定义字体栈（继承 :root，改一处即全站生效）', () => {
    expect(dark).not.toMatch(/--aui-font:/);
  });

  it('反向探针：把字体栈改回上游 Inter 优先，取值函数立刻分辨得出（不是空转）', () => {
    const reverted = css.replace(S02_FONT, UPSTREAM_FONT);
    expect(reverted).not.toBe(css);
    const revertedLight = block(':root', reverted);
    expect(valueOf(revertedLight, '--aui-font')).toBe(UPSTREAM_FONT);
    // 同一函数对真文件给的是裁决值 → 说明它真的在读值，而不是恒真
    expect(valueOf(revertedLight, '--aui-font')).not.toBe(valueOf(light, '--aui-font'));
  });
});

describe('裁决②③ · muted 0.55 与 border 0.1', () => {
  it('clean 块：muted = 0.55、border = 0.1（不再是 0.45 / 0.08）', () => {
    expect(valueOf(light, '--aui-muted')).toBe('rgba(0, 0, 0, 0.55)');
    expect(valueOf(light, '--aui-border')).toBe('rgba(0, 0, 0, 0.1)');
    expect(valueOf(light, '--aui-muted')).not.toBe('rgba(0, 0, 0, 0.45)');
    expect(valueOf(light, '--aui-border')).not.toBe('rgba(0, 0, 0, 0.08)');
  });

  it('暗色块：muted / border 保持原值（S02 与 MRP 暗色本来就一致，未被顺手改）', () => {
    expect(valueOf(dark, '--aui-muted')).toBe('rgba(255, 255, 255, 0.62)');
    expect(valueOf(dark, '--aui-border')).toBe('rgba(255, 255, 255, 0.08)');
  });

  it('反向探针：把 0.55 / 0.1 改回 0.45 / 0.08 时，断言会红（判据有牙）', () => {
    const reverted = css
      .replace('--aui-muted: rgba(0, 0, 0, 0.55)', '--aui-muted: rgba(0, 0, 0, 0.45)')
      .replace('--aui-border: rgba(0, 0, 0, 0.1)', '--aui-border: rgba(0, 0, 0, 0.08)');
    expect(reverted).not.toBe(css);
    const revertedLight = block(':root', reverted);
    expect(valueOf(revertedLight, '--aui-muted')).toBe('rgba(0, 0, 0, 0.45)');
    expect(valueOf(revertedLight, '--aui-border')).toBe('rgba(0, 0, 0, 0.08)');
  });
});

describe('未纳入裁决的令牌：保持上游值（边界钉死，防顺手扩大改动面）', () => {
  it('mono / placeholder / border-strong 仍是上游原值', () => {
    expect(valueOf(light, '--aui-font-mono')).toBe('ui-monospace, SFMono-Regular, Menlo, monospace');
    expect(valueOf(light, '--aui-placeholder')).toBe('rgba(0, 0, 0, 0.3)');
    expect(valueOf(light, '--aui-border-strong')).toBe('rgba(0, 0, 0, 0.13)');
    expect(valueOf(dark, '--aui-border-strong')).toBe('rgba(255, 255, 255, 0.22)');
    expect(valueOf(classic, '--aui-muted')).toBe('#8f8f8f');
    expect(valueOf(classic, '--aui-border')).toBe('#e6e6e8');
  });

  it('头注带「三处有意偏离 + 重新同步不得静默覆盖」的登记', () => {
    const head = css.slice(0, css.indexOf(':root {'));
    expect(head).toContain('2026-12-16');
    expect(head).toContain('21-S02统一壳迁移方案');
    expect(head).toContain('不得被静默覆盖');
    // 三项偏离逐条在册（只写「已偏离」不给清单等于没登记）
    expect(head).toContain('--aui-font');
    expect(head).toContain('--aui-muted');
    expect(head).toContain('--aui-border');
  });
});

describe('消费面：改动确实全站传播，且桥不重复定义', () => {
  it('--fde-* 桥把 muted / border 路由到 --aui-*（改定义层即改全站）', () => {
    expect(kevinui).toContain('--fde-text-muted: var(--aui-muted)');
    expect(kevinui).toContain('--fde-border: var(--aui-border)');
  });

  it('壳包令牌桥不重复定义这三个 --aui-* 令牌（只补 17 个 --fde-* 桥）', () => {
    const defined = shellTokens
      .split('\n')
      .filter((l) => /^\s*--aui-[a-z-]+\s*:/.test(l))
      .map((l) => l.trim());
    expect(defined, `壳包不该定义 --aui-* 令牌：${defined.join(' / ')}`).toEqual([]);
    // 壳包确实补了 --fde-* 桥（否则这条断言是空转）
    expect(shellTokens).toMatch(/^\s*--fde-[a-z-]+\s*:/m);
  });

  it('屏侧样式吃的是令牌而不是硬编码色值（layout.css 主样式表）', () => {
    expect(layout).toContain('var(--aui-border)');
    expect(layout).toContain('var(--aui-muted)');
  });

  it('字体栈由 kevinui.css 的 :root 全局落地（不是只在壳包里生效）', () => {
    // 全站 27 屏都靠这一行换字体；壳包 shell.module.css 另有一处同源消费。
    expect(kevinui).toMatch(/:root\s*\{[^}]*font-family:\s*var\(--aui-font\)/);
    const shellModule = readFileSync(join(__dirname, '../../ui-shell/src/shell.module.css'), 'utf8');
    expect(shellModule).toContain('font-family: var(--aui-font)');
  });
});