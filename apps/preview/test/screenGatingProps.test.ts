/**
 * docs/83 · 装配层 props 必查机检（防「声明了但没传 → 功能静默失效」）
 *
 * ## 要解决的缺陷类
 *
 * 真实点击验收连续抓出两例同型缺陷：
 * - `App.tsx` 渲染 `<MRP17ErpAdapter edition={…} />` **没传 `permissions`**，而屏内判定是
 *   `permissions?.includes('manage-integration') === true` → 恒 false → **企业版写表单永不渲染**
 *   （服务端 `PUT/DELETE` 本身完全正常）；
 * - `App.tsx` 渲染 `<AUTH01Activate …/>` **没传 `onRequestTransfer`**，而按钮条件是
 *   `remote.showTransferEntry && onRequestTransfer ?` → **PRD §1.4.1 要求的换机入口永不出现**。
 *
 * 之所以能长期存活：既有测试喂的是**测试自造的 props**（`erpAdapterScreen.test.ts` 传了
 * `{edition, permissions}` 于是「隐藏」被当成期望行为测通过），而 `editionSource.test.ts`
 * 只断 `edition` 一个 prop —— **两层机检都不碰真实装配**。
 *
 * ## 本文件的口径（关键：名单不是手写的）
 *
 * 「哪些 prop 不传就会静默失效」由**扫描屏源码自动推导**，判据是两种真实写法：
 *   A. `xxx?.includes(` —— 可选集合参与判定（不传恒 falsy）；
 *   B. `&& onXxx ?` / `&& onXxx &&` / `if (!onXxx)` —— 回调参与渲染/执行条件（不传整块不渲染）。
 * 确实故意不传的，必须在 `App.tsx` 里写 `// prop-omitted-ok: <组件.属性> <理由>` 显式豁免。
 * 这样「无害的没传」与「静默失效的没传」分开记账，新增屏忘接线会立刻判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');

/** 只删注释，保留代码（加固版：行首块注释 → 整行注释 → 行尾注释，且跳过 URL 里的 `://`） */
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
    if (/^\s*\/\//.test(line)) continue;
    let cut = -1;
    for (let i = 0; i < line.length - 1; i += 1) {
      if (line[i] !== '/') continue;
      if (line[i + 1] === '/') {
        // 跳过 URL 的 `://`
        if (line[i + 2] === '/' && line[i + 3] === '/') continue;
        cut = i;
        break;
      }
      if (line[i + 1] === '*') {
        cut = i;
        break;
      }
    }
    if (cut >= 0) line = line.slice(0, cut);
    out.push(line);
  }
  return out.join('\n');
}

const APP = stripComments(APP_SRC);

/** 从 `<Name … />` 里扫出顶层属性名（跟踪括号/花括号深度，正确处理 `=>` 里的 `>`） */
function passedPropsOf(component: string, source: string): Set<string> | null {
  const tag = `<${component}`;
  const start = source.indexOf(tag);
  if (start === -1) return null;
  let i = start + tag.length;
  let depth = 0;
  let attrs = '';
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === ']') depth -= 1;
    else if (depth === 0 && ch === '/' && source[i + 1] === '>') break;
    else if (depth === 0 && ch === '>' && source[i - 1] !== '=' && source[i - 1] !== '-') break;
    attrs += ch;
    i += 1;
  }
  const names = new Set<string>();
  const re = /(\w+)\s*=/g;
  let m: RegExpExecArray | null;
  // 只在 depth 0 的属性区里找 `name=`（属性值里的 `=` 由上一轮深度跟踪排除在外）
  while ((m = re.exec(attrs)) !== null) names.add(m[1]!);
  return names;
}

/** 从屏源码推导「不传就静默失效」的 prop 名（判据 A/B，见文件头） */
function gatingPropsOf(file: string): string[] {
  const src = stripComments(readFileSync(join(REPO, file), 'utf8'));
  const found = new Set<string>();
  // A. 可选集合参与判定：`permissions?.includes(`
  for (const m of src.matchAll(/\b([a-zA-Z]\w*)\?\.(?:includes|some|every|length)/g)) {
    const name = m[1]!;
    if (name === 'props' || name === 'deps') continue;
    found.add(name);
  }
  // B. 回调参与渲染/执行条件：`&& onX ?` / `&& onX &&` / `if (!onX)`
  for (const m of src.matchAll(/&&\s*(on[A-Z]\w*)\s*(?:\?|&&)/g)) found.add(m[1]!);
  for (const m of src.matchAll(/if\s*\(\s*!\s*(on[A-Z]\w*)\s*\)/g)) found.add(m[1]!);
  // C. 用 `onX === undefined` 显式表达「没传就不可用」：`disabled={onX === undefined}` /
  //    `aria-disabled={onX === undefined || …}`（docs/80 的消哑按钮写法）。
  //    这类 prop 不传时按钮照样渲染，只是恒禁用 —— 语义上不是「静默失效」而是「静默哑」，
  //    但同样属于「装配层漏传 → 功能到不了用户手上」，故一并纳入必传名单。
  //    只认 `=== undefined` 显式判定，不认 `!== undefined` 之类的反向写法（那些是可用分支）。
  for (const m of src.matchAll(/\b(on[A-Z]\w*)\s*===\s*undefined/g)) found.add(m[1]!);
  return [...found].sort();
}

/** 显式豁免：`// prop-omitted-ok: <组件>.<属性> <理由>`（注释在 stripComments 前读原文） */
function omittedOkSet(): Set<string> {
  const set = new Set<string>();
  for (const m of APP_SRC.matchAll(/prop-omitted-ok:\s*([\w-]+\.[\w-]+)/g)) set.add(m[1]!);
  return set;
}

const SCREENS: readonly { readonly component: string; readonly file: string }[] = [
  { component: 'MRP17ErpAdapter', file: 'screens/src/mrp/MRP17ErpAdapter.tsx' },
  { component: 'MRP18OpenApi', file: 'screens/src/mrp/MRP18OpenApi.tsx' },
  { component: 'MRP19Organization', file: 'screens/src/mrp/MRP19Organization.tsx' },
  { component: 'MRP21Users', file: 'screens/src/mrp/MRP21Users.tsx' },
  /*
   * 2026-12-16 换壳订正（S02 统一壳迁移第 1 批）+ 旧壳收口（第 2 批）：本入口的壳从 `MRP05AppShell` 换成
   * `@mrp/ui-shell` 的 `MrpShell`（旧壳已退出装配路径，源码按 docs/88 追加标注保留，本入口不再装配它）。
   * 旧壳那行不能只是改个名了事 —— 它原本靠 `MRP05AppShell.tsx` 是个薄转发层（透传 props 给
   * `AppShell`）而**推不出任何 gating prop**，即这条断言对壳一直是**空转**的；
   * 真正的哑按钮判定在 `packages/ui/src/components/AppShell.tsx`（docs/80 的③ 用渲染断言钉住）。
   * 新壳不是转发层，判据 C 能直接推出三个回调 → 这条断言**第一次对壳真的生效**。
   *
   * 旧壳 `AppShell` **不进本表**：本表钉的是「App.tsx 真实装配传参」，而旧壳已不是本入口的
   * 装配点（收口批已确认**零接线**，机检见 `sideWiring.test.ts`「旧壳零接线」）。它的同型守卫在
   * `topbarWiring.test.ts` ③ 用真实渲染钉住（未传回调 → `disabled` + `aria-disabled="true"`），
   * 换壳后照常生效。
   */
  { component: 'MrpShell', file: 'packages/ui-shell/src/MrpShell.tsx' },
  { component: 'AUTH01Activate', file: 'screens/src/auth/AUTH01Activate.tsx' },
  { component: 'AUTH02LicenseStatus', file: 'screens/src/auth/AUTH02LicenseStatus.tsx' },
  { component: 'AUTH03Transfer', file: 'screens/src/auth/AUTH03Transfer.tsx' },
  { component: 'AUTH04LicenseImport', file: 'screens/src/auth/AUTH04LicenseImport.tsx' },
];

describe('docs/83 · 装配层必须传「不传即静默失效」的 props', () => {
  it('推导器本身不是空转（MRP-17 应推出 permissions、AUTH01 应推出 onRequestTransfer）', () => {
    expect(gatingPropsOf('screens/src/mrp/MRP17ErpAdapter.tsx')).toContain('permissions');
    expect(gatingPropsOf('screens/src/auth/AUTH01Activate.tsx')).toContain('onRequestTransfer');
  });

  it('判据 C 不是空转：旧壳推出三个哑按钮回调、新壳推出三个（docs/80 的同型缺陷面）', () => {
    // 旧壳：docs/80 ③ 钉的就是这三个（未传回调 → 按钮恒 disabled）
    expect(gatingPropsOf('packages/ui/src/components/AppShell.tsx')).toEqual(
      expect.arrayContaining(['onToggleTheme', 'onLogout', 'onPurgeSample']),
    );
    // 新壳：同样三个位置沿用 `=== undefined` 判禁用（清除示例数据另叠加许可三态条件）
    // 批33 · 任务 1：onOpenSetup 退役（App 不再传 → 壳按钮恒 disabled）——从静默失效清单撤除
    expect(gatingPropsOf('packages/ui-shell/src/MrpShell.tsx')).toEqual(
      expect.arrayContaining(['onToggleTheme', 'onPurgeSample']),
    );
    const appSrc = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
    expect(appSrc).not.toContain('onOpenSetup=');
    // 且新壳必须真的被 `it.each` 那张表覆盖到（否则判据 C 只对测试自己生效）
    const tabled = new Set(SCREENS.map((s) => s.component));
    expect(tabled.has('MrpShell')).toBe(true);
  });

  it.each(SCREENS)('$component：真实装配传参覆盖全部静默失效型 props', ({ component, file }) => {
    const needed = gatingPropsOf(file);
    const passed = passedPropsOf(component, APP);
    expect(passed, `App.tsx 未渲染 <${component}>（推导失效，需补进本表或修扫描器）`).not.toBeNull();
    const exempt = omittedOkSet();
    const missing = needed.filter(
      (name) => !passed!.has(name) && !exempt.has(`${component}.${name}`),
    );
    expect(missing, `<${component}> 缺必传 prop：${missing.join(', ')}`).toEqual([]);
  });

  it('反向探针①：抹掉 MRP-17 的 permissions → 判红', () => {
    const corrupted = APP.replace(
      '<MRP17ErpAdapter edition={editionState.edition} permissions={orgSession?.permissions}',
      '<MRP17ErpAdapter edition={editionState.edition}',
    );
    expect(corrupted).not.toBe(APP);
    const passed = passedPropsOf('MRP17ErpAdapter', corrupted)!;
    const needed = gatingPropsOf('screens/src/mrp/MRP17ErpAdapter.tsx');
    expect(needed.filter((n) => !passed.has(n))).toContain('permissions');
  });

  it('反向探针②：抹掉 AUTH01 的 onRequestTransfer → 判红', () => {
    // 注意：`AppShell`（:191）与 `AUTH01Activate` 用的是同一串文本，
    // `String.replace(字符串)` 只会替换第一处（即 AppShell 那处）→ 必须 replaceAll，
    // 否则探针抹错了对象、AUTH01 仍带着回调，就会出现「探针没抓到」的假象。
    const needle = 'onRequestTransfer={() => navigate(\'/license/transfer\')}';
    const occurrences = APP.split(needle).length - 1;
    expect(occurrences, '两处装配都用同一串文本，探针必须逐一定位').toBeGreaterThanOrEqual(2);
    const corrupted = APP.replaceAll(needle, '');
    expect(corrupted).not.toBe(APP);
    const passed = passedPropsOf('AUTH01Activate', corrupted)!;
    expect(passed.has('onRequestTransfer')).toBe(false);
  });

  it('反向探针③：抹掉壳的 onPurgeSample → 判红（docs/80 原样缺陷在新壳上重演）', () => {
    // 与①②同一手法：改 App.tsx 文本而不是改推导结果，证明「表 + 扫描器」这条链真的在判
    const needle = 'onPurgeSample={() => {';
    expect(APP.split(needle).length - 1).toBe(1); // 只有壳这一处，抹的就是壳
    const corrupted = APP.replace(needle, 'onPurgeSampleRemoved={() => purgeSampleAfterConfirm');
    expect(corrupted).not.toBe(APP);
    const passed = passedPropsOf('MrpShell', corrupted)!;
    const needed = gatingPropsOf('packages/ui-shell/src/MrpShell.tsx');
    expect(needed.filter((n) => !passed.has(n))).toContain('onPurgeSample');
  });

  it('反向探针④：豁免注释必须真的生效（乱写不算）', () => {
    expect(omittedOkSet().has('MRP17ErpAdapter.permissions')).toBe(false);
    // 批33 · 任务 1 起：已知豁免恰好一条（MrpShell.onOpenSetup——独立引导页退役，
    // App 不传该 prop，壳按钮恒 disabled；个人引导走总览弹窗向导）
    expect([...omittedOkSet()]).toEqual(['MrpShell.onOpenSetup']);
    expect(APP_SRC.match(/prop-omitted-ok:/g)?.length).toBe(1);
  });
});
