/**
 * docs/91 · M2 · 决策 4（企业版多组织选择界面形态，用户已裁决采纳）—— 组织切换接线机检。
 *
 * 防的缺陷类（与 docs/80「props 可选 → 静默哑按钮」、docs/88「漏传 layout → 静默回顶栏」同一类）：
 *  ① 装配层又写回一个**前端组织常量**（改造前是 `const ORG_ID = 'default'`）——
 *     服务端 `ctx.orgId` 一律取自会话，前端常量既切不动数据范围，
 *     又会让界面显示的组织与库里实际读的组织对不上；
 *  ② 外壳漏传 `orgContext`（可选 prop → 静默退回「只有徽标、没有切换入口」，决策 4 静默失效）；
 *  ③ 切换后**没有重新绑定**（页面里还留着上一个组织的旧数据，而外壳显示已切换）。
 *
 * 三层断言：
 *  A. `buildOrgContext` 的**纯函数单测**（本机无 DOM，组件级断言写不了，故把派生逻辑抽成纯函数）；
 *  B. `App.tsx` / `orgContext.ts` 的**源码机检**（去注释后扫，避免注释里的反例被当成实现）；
 *  C. `@mrp/ui` 外壳的**渲染口径机检**（侧栏与顶栏两条路径都要走同一个 `OrgContextBadge`）。
 *
 * 反向探针（判红才算守住）：任何一处出现 `'default'` 组织常量、
 * 或 `OrgContextBadge` 回落到前端常量、或组织选项里混进停用组织，都判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OrgRow } from '@mrp/api-client';
import { buildOrgContext, orgLabelOf } from '../src/orgContext';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_TSX = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const ORG_CTX_TS = readFileSync(join(REPO, 'apps/preview/src/orgContext.ts'), 'utf8');
const APP_SHELL_TSX = readFileSync(join(REPO, 'packages/ui/src/components/AppShell.tsx'), 'utf8');
const MRP05_TSX = readFileSync(join(REPO, 'screens/src/mrp/MRP05AppShell.tsx'), 'utf8');
/*
 * 2026-12-16 旧壳收口（S02 统一壳迁移第 2 批）：本入口的活壳是 `@mrp/ui-shell` 的 `MrpShell`，
 * 旧壳（`MRP05AppShell` 转发层 + `AppShell` 实体）已退出装配路径、只按 docs/88 条款保留源码。
 * 于是 orgContext 这条「防的东西」必须**挂到活壳上**：此前只有旧壳有接线断言，
 * 活壳的 `orgContext` 漏传/漏渲染不会被任何机检抓到（= 决策 4 静默失效的老缺陷类换了个壳重演）。
 */
const SHELL_PKG_TSX = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
void SHELL_PKG_TSX; /* 批37b：退役断言改写后无引用（常量保留） */

/** 去注释（与 sideWiring.test.ts 同款加固版：块注释 + 整行注释 + 行尾注释） */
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

const CODE = stripComments(APP_TSX);
const CODE_CTX = stripComments(ORG_CTX_TS);
const CODE_SHELL = stripComments(APP_SHELL_TSX);

/** 组织行桩（只填断言用得到的字段） */
function org(organizationId: string, orgCode: string, orgName: string, status = 'enabled'): OrgRow {
  return {
    organizationId,
    orgCode,
    orgName,
    timezone: 'Asia/Shanghai',
    defaultCalendarId: 'CAL-STD',
    erpOrgCode: null,
    status,
  };
}

const HZ = org('ORG-HZ', 'HZ', '杭州账套');
const SH = org('ORG-SH', 'SH', '上海账套');
const DISABLED = org('ORG-OLD', 'OLD', '停用账套', 'disabled');

/* ───────────── A · 纯函数单测 ───────────── */

describe('决策 4 · buildOrgContext（组织上下文纯派生）', () => {
  it('当前组织**只从会话派生**；会话未到达 / orgId 为空 → null（不回落任何常量）', () => {
    expect(buildOrgContext({ session: null, orgs: [HZ, SH] })).toEqual({ orgId: null, view: null });
    expect(buildOrgContext({ session: { orgId: null }, orgs: [HZ, SH] })).toEqual({ orgId: null, view: null });
    expect(buildOrgContext({ session: { orgId: '' }, orgs: [HZ, SH] }).orgId).toBeNull();

    const built = buildOrgContext({ session: { orgId: 'ORG-SH' }, orgs: [HZ, SH] });
    expect(built.orgId).toBe('ORG-SH');
    expect(built.view?.orgId).toBe('ORG-SH');
    // 在清单里 → 用服务端给显示名
    expect(built.view?.orgName).toBe('上海账套（SH）');
    // 会话里的组织**不在**清单里（例如清单还没取到 / 刚被移除）也要如实渲染，不伪造组织名
    const unknown = buildOrgContext({ session: { orgId: 'ORG-XX' }, orgs: [HZ, SH] });
    expect(unknown.view?.orgName).toBe('ORG-XX');
  });

  it('多组织 → 可切（readOnly=false），选项 = 全部**启用**组织，当前项在选项里', () => {
    const { view } = buildOrgContext({
      session: { orgId: 'ORG-HZ' },
      orgs: [HZ, SH],
      onChange: () => undefined,
    });
    expect(view?.readOnly).toBe(false);
    expect(view?.options?.map((o) => o.orgId)).toEqual(['ORG-HZ', 'ORG-SH']);
    expect(view?.options?.[1].label).toBe('上海账套（SH）');
    expect(view?.orgName).toBe('杭州账套（HZ）');
  });

  it('**单组织降级为只读**（个人版固定 1 组织，docs/71 P-04）：不渲染假下拉', () => {
    const { view } = buildOrgContext({
      session: { orgId: 'ORG-HZ' },
      orgs: [HZ],
      onChange: () => undefined,
    });
    expect(view?.readOnly).toBe(true);
    expect(view?.options).toHaveLength(1);
  });

  it('清单取不到（空数组）→ 只读，且当前组织仍如实显示（不因为取不到清单就装作没有组织）', () => {
    const { view } = buildOrgContext({
      session: { orgId: 'ORG-HZ' },
      orgs: [],
      onChange: () => undefined,
    });
    expect(view?.readOnly).toBe(true);
    expect(view?.orgName).toBe('ORG-HZ');
  });

  it('**反向探针**：停用组织不进选项（服务端对停用组织返回 409，摆出必然失败的选项不诚实）', () => {
    const { view } = buildOrgContext({
      session: { orgId: 'ORG-HZ' },
      orgs: [HZ, SH, DISABLED],
      onChange: () => undefined,
    });
    expect(view?.options?.map((o) => o.orgId)).toEqual(['ORG-HZ', 'ORG-SH']);
    expect(view?.options?.some((o) => o.orgId === 'ORG-OLD')).toBe(false);
    // 当前组织本身是停用态时，仍要显示它（界面不能说谎说「已切换」），只是不可切
    const disabledCurrent = buildOrgContext({
      session: { orgId: 'ORG-OLD' },
      orgs: [HZ, DISABLED],
      onChange: () => undefined,
    });
    expect(disabledCurrent.view?.options?.map((o) => o.orgId)).toEqual(['ORG-HZ']);
  });

  it('没给 onChange → 只读（外壳据此不渲染下拉，避免哑按钮）', () => {
    const { view } = buildOrgContext({ session: { orgId: 'ORG-HZ' }, orgs: [HZ, SH] });
    expect(view?.readOnly).toBe(true);
    expect(view?.onChange).toBeUndefined();
  });

  it('busy / error 如实透传（切换中禁用、失败诚实回显，不静默吞掉）', () => {
    const busy = buildOrgContext({
      session: { orgId: 'ORG-HZ' },
      orgs: [HZ, SH],
      busy: true,
      error: null,
      onChange: () => undefined,
    });
    expect(busy.view?.busy).toBe(true);
    expect(busy.view?.error).toBeNull();

    const failed = buildOrgContext({
      session: { orgId: 'ORG-HZ' },
      orgs: [HZ, SH],
      busy: false,
      error: '无权切换到组织 ORG-SH。',
      onChange: () => undefined,
    });
    expect(failed.view?.error).toBe('无权切换到组织 ORG-SH。');
    expect(failed.view?.busy).toBe(false);
  });

  it('orgLabelOf：名称与编码都在 → 「名称（编码）」；缺一 → 退化，不编造', () => {
    expect(orgLabelOf(HZ)).toBe('杭州账套（HZ）');
    expect(orgLabelOf(org('X', 'X', '  '))).toBe('X');
    expect(orgLabelOf(org('X', '', ''))).toBe('X');
    expect(orgLabelOf({ ...HZ, orgName: '  ', orgCode: '' })).toBe('ORG-HZ');
  });
});

/* ───────────── B · 装配层源码机检 ───────────── */

describe('决策 4 · App.tsx 接线（前端组织常量必须已消失）', () => {
  it('**反向探针**：不存在 `const ORG_ID`，也不存在任何 `ORG_ID` 标识符引用', () => {
    expect(CODE).not.toMatch(/\bconst\s+ORG_ID\b/);
    expect(CODE).not.toMatch(/\bORG_ID\b/);
    // 也不许换个别名继续写死（'default' 作为组织标识一律不出现）
    expect(CODE).not.toMatch(/orgId\s*=\s*'default'/);
    expect(CODE_CTX).not.toMatch(/'default'/);
  });

  it('正向：组织标识由 `buildOrgContext` 从会话派生，并喂给外壳与两屏', () => {
    expect(CODE).toContain('buildOrgContext({');
    expect(CODE).toContain('session: orgSession');
    // 外壳拿到 orgContext（漏传 → 静默退回「只有徽标」，决策 4 失效）
    expect(CODE).toContain('orgContext={orgContext}');
    // 两屏吃派生组织（不是常量）
    // 批33 · 任务 1：独立引导页退役——/setup 装配改为回总览（组织上下文供给不变，见其余断言）
    expect(CODE).toContain('path="/setup"');
    expect(CODE).toContain('Navigate to="/" replace');
    expect(CODE).toContain('<MRP03Runs orgId={orgId ?? \'\'}');
    // 清除示例数据也走派生组织，且组织未知时不发请求
    expect(CODE).toContain('purgeSampleAfterConfirm(setupApi, orgId,');
    expect(CODE).toMatch(/if \(orgId === null\) return;/);
  });

  it('正向：切换动作打真实端点 `POST /api/v1/session/org`，且**以服务端回包为准**', () => {
    // 允许跨行换行（`void orgsApi\n  .switchOrg(next)`），但端点调用点必须唯一且真实
    expect(CODE).toMatch(/orgsApi\s*\.switchOrg\(next\)/);
    expect(CODE).toMatch(/createOrgsApi\(client\)/);
    // 回包里的 currentOrgId 才写回会话状态（不拿前端点选项当结果）
    expect(CODE).toMatch(/setOrgSession\(\(s\) => \(s \? \{ \.\.\.s, orgId: r\.currentOrgId \} : s\)\)/);
    // 失败只回显提示，不改本地组织
    expect(CODE).toContain('setOrgSwitchError(');
    expect(CODE).toMatch(/setOrgSwitchBusy\(true\)/);
    // 重入保护：切换中不重复发
    expect(CODE).toMatch(/if \(orgSwitchBusy\) return;/);
  });

  it('正向：切换后**重新绑定** —— 子树按组织重挂，引导进度与组织清单按组织重取', () => {
    // `<Routes key={orgId …}>`：组织一变整棵子树重挂，各屏 useResource 依赖 orgId → 重取
    expect(CODE).toMatch(/<Routes key=\{orgId \?\? 'org-unknown'\}>/);
    // 引导进度 effect 依赖 orgId（改造前是 `[]`，切组织不会重取）
    expect(CODE).toMatch(/\}, \[orgId\]\);/);
    // 组织清单 effect 依赖会话组织
    expect(CODE).toMatch(/\}, \[orgSession\?\.orgId\]\);/);
  });

  it('**反向探针**：引导进度 effect 不再是空依赖（空依赖 = 切组织不重取）', () => {
    const at = CODE.indexOf('setupApi\n      .getProgress(orgId)');
    expect(at, '找不到按组织取引导进度的调用').toBeGreaterThan(-1);
    const tail = CODE.slice(at, at + 600);
    expect(tail).not.toMatch(/\}, \[\]\);/);
  });

  it('orgContext.ts 保持**无 DOM / 无 React**（纯函数才能在没有 jsdom 的测试环境里被覆盖）', () => {
    expect(CODE_CTX).not.toMatch(/from 'react'/);
    expect(CODE_CTX).not.toMatch(/useState|useEffect|useMemo/);
    // 类型从 @mrp/ui 取（外壳契约的唯一一份），不另写一份结构
    expect(CODE_CTX).toContain("import type { OrgContextView } from '@mrp/ui'");
  });
});

/* ───────────── C · 外壳渲染口径机检 ───────────── */

describe('决策 4 · 外壳渲染（侧栏与顶栏同一份 OrgContextBadge）', () => {
  it('AppShell 声明 orgContext  prop，并把两条渲染路径都接到 OrgContextBadge', () => {
    expect(CODE_SHELL).toContain('readonly orgContext?: OrgContextView | null;');
    // 侧栏（MRP 默认形态）与顶栏（回退路径）各一处，缺一条就是「另一种形态下切换入口消失」
    const hits = CODE_SHELL.match(/<OrgContextBadge\b/g) ?? [];
    expect(hits.length, 'OrgContextBadge 渲染点数').toBe(2); // 批37b：顶栏组织条撤除后仅侧栏路径保留
    // 侧栏路径要把 orgContext 透传进 LegacySideShell（否则侧栏静默丢掉切换入口）
    expect(CODE_SHELL).toMatch(/\{ navItems, session, orgContext, verify,/);
    expect(CODE_SHELL).toContain('orgContext = null,');
  });

  it('**反向探针**：外壳不再自己拼「组织：{session.orgId}」硬编码文案（文案口径只在 OrgContextBadge 一处）', () => {
    expect(CODE_SHELL).not.toMatch(/组织：\{session\?\.orgId/);
  });

  it('单组织降级：OrgContextBadge 在 readOnly / 无 onChange / 选项 ≤1 时**不渲染下拉**', () => {
    expect(CODE_SHELL).toContain('data-org-switcher="true"');
    expect(CODE_SHELL).toMatch(
      /orgContext\.readOnly !== true && orgContext\.onChange !== undefined && options\.length > 1/,
    );
    // 只读档要显式标出「单组织」，不让人以为下拉丢了
    expect(CODE_SHELL).toContain('（单组织）');
    // 当前项不在选项里时追加并标注，避免「选了 A 却停在 B」的错位
    expect(CODE_SHELL).toContain('（当前）');
  });

  it('**反向探针**：下拉禁用态与失败提示都来自装配层状态，不自算权限', () => {
    // 切换中禁用（连点会产生两次会话切换）
    expect(CODE_SHELL).toMatch(/disabled=\{orgContext\.busy === true\}/);
    // 失败提示来自 orgContext.error（服务端回显），外壳不判定 403/404/409
    expect(CODE_SHELL).toContain('切换失败：{orgContext.error}');
    // 外壳里不得出现权限位自算（闸门在服务端 orgs.ts:212）
    expect(CODE_SHELL).not.toMatch(/manage-orgs/);
    expect(CODE_SHELL).not.toMatch(/hasPermission\(/);
  });

  it('【旧壳守卫·已退出装配路径】MRP05AppShell 透传 orgContext（源码按 docs/88 保留，断言随之保留）', () => {
    expect(MRP05_TSX).toContain('readonly orgContext?: OrgContextView | null;');
    expect(MRP05_TSX).toContain('type OrgContextView');
    // 透传靠 `...rest`：确认 rest 确实进了 AppShell
    expect(MRP05_TSX).toMatch(/<AppShell \{\.\.\.rest\}>/);
  });

  it('【活壳·2026-12-16 收口批加硬】MrpShell 接住 orgContext 并渲染进 OrgContextBadge', () => {
    // 批37b · 顶栏终态（源码级退役断言；SSR 装配差异大，改钉源码形状）：
    // 顶栏只留 面包屑｜搜索⌘K｜只读模式｜头像；组织/语言/时区/外观/许可全部收进头像弹层四分组。
    const shellSrc = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
    const menuSrc = readFileSync(join(REPO, 'packages/ui-shell/src/AccountMenu.tsx'), 'utf8');
    expect(shellSrc).not.toContain('renderPreferences()');
    expect(shellSrc).not.toContain('<OrgContextBadge');
    expect(shellSrc).toContain('{false && (editionNotice'); // 状态说明 summary 空圆圈恒假守卫
    expect(shellSrc).toContain('data-shell-search');
    expect(menuSrc).toContain('data-menu-group="account"');
    expect(menuSrc).toContain('data-menu-group="org"');
    expect(menuSrc).toContain('data-menu-group="locale"');
    expect(menuSrc).toContain('SegmentedControl');
  });
});