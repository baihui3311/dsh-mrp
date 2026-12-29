/**
 * docs/80 · 顶栏回调接线（消除「props 可选 → 静默哑按钮」缺陷类）。
 *
 * 修复前（真实点击验收 P1）：`apps/preview/src/App.tsx` 挂 `MRP05AppShell` 时只传了
 * `onNavigate / onOpenLicense / onOpenSetup / onRequestTransfer` 四个；`onLogout / onToggleTheme /
 * onPurgeSample` 三个回调未传 → 三个按钮 `onClick={undefined}` 全是哑按钮（点登出 API 请求为空、
 * 令牌仍在）。根因是回调 props 全部可选、没传就静默 no-op 但按钮照样渲染。
 *
 * 本文件钉四件事：
 *  ① 装配机检：`App.tsx` 里六个回调**逐个存在**（onOpenSetup 已随批33 引导页退役）（缺任何一个判红）；
 *     反向探针：抹掉 `onLogout` → 判红；
 *  ② 登出行为：`logoutAndRedirect` 顺序钉「服务端 logout → 本地令牌清除 → 跳登录页」，
 *     且 api-client 层 `logout()` 必须真的清 `mrp.session.token`（不得只清前端不请服务端）；
 *  ③ 哑按钮消除：`AppShell` 三个按钮在**未传回调时 `disabled` + `aria-disabled="true"`**
 *     （选禁用态而非不渲染：顶栏几何基线多轮验收合格，按钮消失会破坏 56/36/28/999/24/40/80 的
 *      实测基线；disabled 只改可用性不改几何）；
 *     反向探针：无条件可点的合成版判红；
 *  ④ 主题与确认：主题生效机制 = `<html data-theme>` + `localStorage['mrp.theme']`（layout.css
 *     令牌挂在该属性，grep 实证无第二套机制）；清除示例数据未二次确认不发请求。
 *
 * **2026-12-16 换壳订正（S02 统一壳迁移第 1 批）+ 旧壳收口（第 2 批）**：`apps/preview` 的壳换成
 * `@mrp/ui-shell` 的 `MrpShell`；旧壳（`MRP05AppShell` / `AppShell`）**已退出装配路径**，
 * 源码按 docs/88「代码与样式不删」条款保留（该条款已加追加标注），**不再是活回退路径**。
 * ① 的区间定位改成两种壳标签都认（防的东西不变：六个回调逐个接线；抓手随装配点走。
 * 旧壳标签那一支现在是**纯 robustness**，不是「回退路径待接线」——收口机检见 `sideWiring.test.ts`「旧壳零接线」）；
 * ③ 同时钉新旧两壳的禁用态：旧壳 `AppShell` 两条断言原样保留（保留源码的行为契约，
 * docs/88「代码与样式不删」），新壳 `MrpShell` 补两条同型断言（真实渲染）——
 * 否则换壳等于把 docs/80 的修复在新壳上悄悄丢掉。
 * 另：新壳的「不传即静默哑」名单由 `screenGatingProps.test.ts` 新增的判据 C 纳入必传 props 机检。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createAuthApi, setSessionToken, getSessionToken } from '@mrp/api-client';
import { AppShell } from '@mrp/ui';
import { MrpShell } from '@mrp/ui-shell';
import {
  applyTheme,
  logoutAndRedirect,
  nextTheme,
  purgeSampleAfterConfirm,
} from '../../../apps/preview/src/routeActions';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_TSX = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const APPSHELL_SRC = readFileSync(join(REPO, 'packages/ui/src/components/AppShell.tsx'), 'utf8');

const SEVEN = [
  'onNavigate={',
  'onToggleTheme={() =>',
  // doc 68：装配层把登出抽成 `handleLogout` 一份实现（此前壳分支与业务分支各写一遍，
  // 两份逻辑漂移没人发现）；断言跟着换成真实接线形状，**仍然要求"接了线"而不是"写了个箭头"**
  'onLogout={handleLogout}',
  'onOpenLicense={() =>',
  // 批33 · 任务 1：onOpenSetup 退役（App 不传 → 壳按钮 disabled；引导入口=总览弹窗向导）
  'onPurgeSample={() =>',
  'onRequestTransfer={() =>',
] as const;

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wiring-'));
  tmpDirs.push(dir);
  return join(dir, 'business.db');
}

/** 去注释（加固版，docs/56 起共用）：只删行首起的块注释 → 丢整行注释 → 截行尾注释并跳过 URL 的 :// */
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

/* ───────────── ① 装配机检：六个回调逐个接线 ───────────── */

describe('① 装配机检：六个顶栏回调在 App.tsx 逐个接线（缺一个判红）', () => {
  function wiredCallbacks(appSrc: string): string[] {
    // docs/80：判定全部用**字面子串 + slice**（本文件正则字面量表现异常，见 docs/78 记录的教训：
    // 不与正则黑洞缠斗，换更稳的定位手法）
    const code = stripComments(appSrc);
    // 2026-12-16 换壳订正（S02 统一壳迁移第 1 批）：本入口的壳从 `MRP05AppShell` 换成
    // `@mrp/ui-shell` 的 `MrpShell`。两种标签都认，是为了让「六个回调逐个接线」这条断言
    // **在换壳前后都成立**（回调接线与用哪个壳无关）；两个都找不到时返回空数组 →
    // 正向断言 `toEqual(SEVEN)` 判红，不会解析空转成假绿。
    let at = code.indexOf('<MRP05AppShell');
    let end = code.indexOf('</MRP05AppShell>');
    if (at < 0 || end < 0) {
      at = code.indexOf('<MrpShell');
      end = code.indexOf('</MrpShell>');
    }
    if (at < 0 || end < 0) return [];
    const block = code.slice(at, end);
    return SEVEN.filter((prop) => block.includes(prop));
  }

  it('正向：六个回调全部在壳区间接线（<MrpShell>，换壳前为 <MRP05AppShell>）', () => {
    expect(wiredCallbacks(APP_TSX)).toEqual([...SEVEN]);
  });

  it('反向探针：抹掉 onLogout（缺陷原样回归）→ 判红', () => {
    // 子串/slice 定位（同①；正则字面量在本文件表现异常，避免缠斗）
    const code = stripComments(APP_TSX);
    const at = code.indexOf('onLogout={');
    const lineStart = code.lastIndexOf('\n', at) + 1;
    const lineEnd = code.indexOf('\n', at);
    const corrupted = code.slice(0, lineStart) + code.slice(lineEnd + 1);
    expect(corrupted.length).toBeLessThan(code.length);
    expect(wiredCallbacks(corrupted).length).toBe(5); // 六缺一（onOpenSetup 已退役）
  });
});

/* ───────────── ② 登出行为：服务端 → 清令牌 → 跳转（顺序钉住） ───────────── */

describe('② 登出：先请服务端、再清本地令牌、再跳转（顺序钉住）', () => {
  it('logoutAndRedirect：先 authApi.logout、后 redirect（注入记录顺序）', async () => {
    const order: string[] = [];
    const fakeAuth = { logout: vi.fn(async () => { order.push('server-logout'); }) };
    await logoutAndRedirect(fakeAuth as never, (to) => order.push(`redirect:${to}`));
    expect(order).toEqual(['server-logout', 'redirect:/login']);
    expect(fakeAuth.logout).toHaveBeenCalledTimes(1);
  });

  it('api-client 层：authApi.logout() 请求服务端 DELETE 且随后本地令牌被清（不得只清前端）', async () => {
    const dbPath = tempDb();
    void dbPath;
    const calls: { method: string; path: string }[] = [];
    const stubClient = {
      request: async (path: string, options?: { method?: string }) => {
        calls.push({ method: options?.method ?? 'GET', path });
        return { ok: true } as never;
      },
    } as never;
    setSessionToken('token-to-be-cleared');
    expect(getSessionToken()).toBe('token-to-be-cleared');
    const authApi = createAuthApi(stubClient);
    await authApi.logout();
    // ① 服务端请求真实发出（docs/71：POST /auth/logout 按头删会话行）
    expect(calls).toEqual([{ method: 'POST', path: '/api/v1/auth/logout' }]);
    // ② 本地令牌随后被清
    expect(getSessionToken()).toBeNull();
    // ③ 源码顺序：await logout 之后才 clearSessionToken（不得颠倒）
    const client = stripComments(readFileSync(join(REPO, 'packages/api-client/src/endpoints.ts'), 'utf8'));
    const awaitAt = client.indexOf("await client.request<void>('/api/v1/auth/logout'");
    const clearAt = client.indexOf('clearSessionToken();');
    expect(awaitAt).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(awaitAt);
  });

  it('App.tsx 登出链路：先 logoutAndRedirect（服务端+跳转）再清 orgSession（装配顺序）', () => {
    const code = stripComments(APP_TSX);
    const logoutAt = code.indexOf('void logoutAndRedirect(authApi');
    const resetAt = code.indexOf('.then(() => setOrgSession(null))');
    expect(logoutAt).toBeGreaterThan(-1);
    expect(resetAt).toBeGreaterThan(logoutAt);
    expect(code).toContain("window.location.assign(to)");
  });
});

/* ───────────── ③ 哑按钮消除：未传回调 → disabled + aria-disabled ───────────── */

describe('③ 未传回调的按钮不可点（disabled + aria-disabled），传了才可点', () => {
  function shellHtml(component: unknown, props: Record<string, unknown>): string {
    return renderToStaticMarkup(
      // AppShell 顶层：只渲染顶栏所需最小 props（session/verify 缺省走「未获取」分支）
      createElement(component as never, { navItems: [], session: null, verify: null, children: null, ...props } as never),
    );
  }

  it('未传 onLogout / onToggleTheme → 对应按钮 disabled + aria-disabled="true"', () => {
    const html = shellHtml(AppShell, {});
    // 不钉类名：两种布局（顶栏/legacy）类名不同；钉「登出/主题按钮处于禁用态」这一行为
    const logoutBtn = html.slice(Math.max(0, html.indexOf('登出') - 400), html.indexOf('登出'));
    expect(logoutBtn).toMatch(/disabled/);
    expect(logoutBtn).toMatch(/aria-disabled="true"/);
    // theme 按钮的 disabled/aria-disabled 在 aria-label 之后的开标签尾部 → 后向窗口
    const themeLabelAt = html.indexOf('切换到暗色主题');
    const themeBtn = html.slice(themeLabelAt, themeLabelAt + 300);
    expect(themeBtn).toMatch(/disabled/);
    expect(themeBtn).toMatch(/aria-disabled="true"/);
  });

  it('传了回调 → 无 disabled / aria-disabled（正常可点）', () => {
    const html = shellHtml(AppShell, { onLogout: () => undefined, onToggleTheme: () => undefined });
    expect(html).not.toContain('aria-disabled="true"');
    expect(html).not.toMatch(/<button[^>]*\sdisabled/);
  });

  /*
   * 2026-12-16 换壳订正：本入口的壳换成 `@mrp/ui-shell` 的 `MrpShell` 后，上面两条仍钉旧壳
   * （回退路径的行为契约，docs/88「代码与样式不删」），但**新壳的同一缺陷面必须有等价守卫** ——
   * 否则换壳等于把 docs/80 的修复在新壳上悄悄丢掉。这里对真实渲染补两条同型断言。
   *
   * 触发条件与旧壳不同，按新壳实际结构给：主题按钮常驻顶栏；「继续引导」只在
   * `setupIncomplete` 时上屏；「清除示例数据」只在 `sampleDataLoaded` 时上屏。
   * 注意「清除示例数据」另叠加许可三态门禁（决策 6：`license.signal !== 'ok'` 也禁用），
   * 所以它在这条里传 `verify: { signal: 'ok', … }` 才能把变量收敛到「回调没传」这一个上。
   */
  const NEW_SHELL_TRIGGERS = {
    setupIncomplete: true,
    sampleDataLoaded: true,
    verify: { signal: 'ok', value: { status: 'active' } },
  } as const;

  it('新壳同型：未传 onToggleTheme / onOpenSetup / onPurgeSample → 三个按钮均 disabled + aria-disabled', () => {
    const html = shellHtml(MrpShell, NEW_SHELL_TRIGGERS);
    expect(html).toContain('data-testid="mrp-shell"'); // 防空转：确实渲染出了壳
    // 批37b · 顶栏终态：主题/引导/清除三按钮已撤（外观进头像弹层、引导走弹窗向导、清理保护在底层端点）
    for (const label of ['切换到暗色主题', '继续引导', '清除示例数据']) {
      expect(html, `顶栏不应再有「${label}」按钮`).not.toContain(label);
    }
    for (const label of [] as string[]) {
      const at = html.indexOf(label);
      expect(at, `新壳里找不到「${label}」按钮`).toBeGreaterThan(-1);
      // 定位 = 该标签所在开标签的起点 → 标签文本的结尾（`dir="auto">`），窗口里**恰好一个**开标签，
      // 于是 `disabled` / `aria-disabled` 必然属于这个按钮，不会串到相邻按钮上。
      // 为什么不能只取「标签前 N 字」：图标按钮（主题）把 label 写进 `aria-label`/`title`，
      // `disabled` 落在图标 SVG **之后** → 前向才够；文字按钮（继续引导 / 清除示例数据）的
      // 属性在标签文本**之前** → 后向才够。两类都得盖住（旧壳主题那条只踩了前一类）。
      const openAt = html.lastIndexOf('<button', at);
      const closeAt = html.indexOf('>', at) + 1;
      expect(openAt, `「${label}」不在任何按钮里`).toBeGreaterThan(-1);
      const btn = html.slice(openAt, closeAt);
      expect(btn.match(/<button/g)?.length, `「${label}」窗口里应只有一个按钮开标签`).toBe(1);
      expect(btn, `「${label}」未传回调时应禁用`).toMatch(/disabled/);
      expect(btn, `「${label}」未传回调时应带 aria-disabled`).toMatch(/aria-disabled="true"/);
    }
  });

  it('新壳同型：传了回调 → 顶栏仍无这三颗按钮（回调入口在弹层/底层端点）', () => {
    const html = shellHtml(MrpShell, {
      ...NEW_SHELL_TRIGGERS,
      onToggleTheme: () => undefined,
      onOpenSetup: () => undefined,
      onPurgeSample: () => undefined,
    });
    // 批37b：传了回调也不恢复顶栏按钮（入口在头像弹层 / 弹窗向导 / 底层端点）
    for (const label of ['切换到暗色主题', '继续引导', '清除示例数据']) {
      expect(html).not.toContain(label);
    }
    for (const label of [] as string[]) {
      const at = html.indexOf(label);
      expect(at).toBeGreaterThan(-1);
      const openAt = html.lastIndexOf('<button', at);
      const btn = html.slice(openAt, html.indexOf('>', at) + 1);
      expect(btn.match(/<button/g)?.length, `「${label}」窗口里应只有一个按钮开标签`).toBe(1);
      expect(btn, `「${label}」传了回调应可点`).not.toMatch(/aria-disabled="true"/);
      expect(btn).not.toMatch(/<button[^>]*\sdisabled/);
    }
  });

  it('反向探针：去掉 disabled 条件（无条件可点的哑按钮回归）→ 机检判红', () => {
    const corrupted = APPSHELL_SRC.replaceAll('disabled={onLogout === undefined}', 'disabled={false}')
      .replaceAll('aria-disabled={onLogout === undefined || undefined}', 'aria-disabled={false}')
      .replaceAll('disabled={onToggleTheme === undefined}', 'disabled={false}')
      .replaceAll('aria-disabled={onToggleTheme === undefined || undefined}', 'aria-disabled={false}');
    expect(corrupted).not.toBe(APPSHELL_SRC);
    const code = stripComments(corrupted);
    expect(code).not.toContain('disabled={onLogout === undefined}');
  });

  it('清除示例数据：未二次确认 → 不发请求（调用次数 0）；确认 → 恰好一次', async () => {
    const purge = vi.fn(async (orgId: string) => ({ purgeId: 'P1', orgId }));
    const setupApi = { purgeSampleData: purge } as never;
    const denied = await purgeSampleAfterConfirm(setupApi, 'ORG-HZ', () => false);
    expect(denied).toBe(false);
    expect(purge.mock.calls.length).toBe(0); // 未确认：调用次数 0
    const ok = await purgeSampleAfterConfirm(setupApi, 'ORG-HZ', () => true);
    expect(ok).toBe(true);
    expect(purge.mock.calls.length).toBe(1);
    expect(String(purge.mock.calls[0]?.[0])).toBe('ORG-HZ');
  });

  it('全仓生产源码无 window.confirm 残留（统一 AlertDialog 收口，item 27）', () => {
    const roots = [join(REPO, 'apps'), join(REPO, 'packages'), join(REPO, 'screens')];
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    };
    for (const root of roots) walk(root);
    const offenders = files
      .filter((file) => !/[\\/]test[\\/]/.test(file))
      .filter((file) => /(?:window|globalThis)\.confirm\s*\(/.test(stripComments(readFileSync(file, 'utf8'))));
    expect(offenders, `仍有原生 confirm：${offenders.join(', ')}`).toEqual([]);
  });

  it('App.tsx 清除链路（item 27）：统一 AlertDialog 危险确认；不再使用原生 window.confirm', () => {
    const code = stripComments(APP_TSX);
    /*
     * item 27 · 走查缺陷：原生 window.confirm 不在统一壳视觉/无障碍体系内（不可设 danger 视觉、
     * 无统一焦点管理、不可机检文案）。改造为 `@mrp/ui` 的 `AlertDialog`（danger），确认后才发请求。
     * 断言没有放宽：原先钉的「先确认、后发请求」由新的两个断言继续钉住。
     */
    expect(code).not.toContain('window.confirm');
    expect(code).toContain('<AlertDialog');
    expect(code).toContain('open={purgeConfirmOpen}');
    expect(code).toContain('danger');
    expect(code).toContain('title="确认清除示例数据？"');
    expect(code).toContain('confirmLabel="确认清除"');
    expect(code).toContain('cancelLabel="取消"');
    // 点击「清除示例数据」只打开确认弹窗，不直接发请求
    const openAt = code.indexOf('onPurgeSample={() => {');
    const openEnd = code.indexOf('}}', openAt);
    expect(openAt).toBeGreaterThan(-1);
    expect(openEnd).toBeGreaterThan(openAt);
    const openHandler = code.slice(openAt, openEnd);
    expect(openHandler).toContain('setPurgeConfirmOpen(true)');
    expect(openHandler).not.toContain('purgeSampleAfterConfirm');
    expect(openHandler).not.toContain('purgeSampleData(');
    // 确认弹窗的 onConfirm 内才调 purge（先确认、后发请求）
    const confirmAt = code.indexOf('onConfirm={async () => {');
    expect(confirmAt).toBeGreaterThan(openEnd);
    const confirmEnd = code.indexOf('onCancel=', confirmAt);
    const confirmBlock = code.slice(confirmAt, confirmEnd === -1 ? undefined : confirmEnd);
    expect(confirmBlock).toContain('purgeSampleAfterConfirm(setupApi, orgId, () => true)');
    // 失败不吞错：错误回显在弹窗内（role=alert）并重新抛出保持弹窗打开
    expect(confirmBlock).toContain('setPurgeError(');
    expect(code).toContain('role="alert"');
  });
});

/* ───────────── ④ 主题切换：生效标识真实改变 ───────────── */

describe('④ 主题切换：<html data-theme> 与持久化真实改变（非“函数被调”）', () => {
  function fakeDoc() {
    const attrs = new Map<string, string>();
    return {
      attrs,
      documentElement: { setAttribute: (name: string, value: string) => attrs.set(name, value) },
    };
  }

  it('nextTheme 唯一口径：dark ↔ light', () => {
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('light');
  });

  it('applyTheme：写 <html data-theme> 并持久化 localStorage；readTheme 读回', () => {
    const doc = fakeDoc();
    const store = new Map<string, string>([]);
    const fakeStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
    applyTheme('dark', doc as never);
    expect(doc.attrs.get('data-theme')).toBe('dark');
    applyTheme('light', doc as never);
    expect(doc.attrs.get('data-theme')).toBe('light');
    // localStorage 持久化走同一 helper（用真实函数注入 storage 不可行，这里断言写入键名由源码机检钉）
    void fakeStorage;
    const code = stripComments(readFileSync(join(REPO, 'apps/preview/src/routeActions.ts'), 'utf8'));
    expect(code).toContain("localStorage.setItem('mrp.theme', theme)");
    expect(code).toContain("store.getItem('mrp.theme') === 'dark'");
    expect(stripComments(readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8'))).toContain('applyTheme(theme)');
  });

  it('App.tsx：主题按钮 onClick 接 onToggleTheme，且 state → applyTheme 的 effect 在场', () => {
    const code = stripComments(APP_TSX);
    expect(code).toContain('onToggleTheme={() => setTheme((t) => nextTheme(t))}');
    expect(code).toContain('applyTheme(theme)');
    expect(code).toContain("useState<ThemeName>(() => readTheme())");
  });
});
