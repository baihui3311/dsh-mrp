/**
 * MRP-05 · 应用外壳与导航。
 *
 * **形态决策（2026-12-10 用户撤销胶囊顶栏，见 `11-顶栏导航IA规范.md` 顶部「决策撤销」声明）**：
 * MRP 线默认装配切回**左侧栏**（`layout="side"`，264px 常驻 + PRD 分组标题 + 全部二级项直接可见）；
 * 顶栏主模块栏（胶囊）**保留为非默认回退路径**（`layout="top"` 仍可用），相关样式与分支不删除。
 * KPT（4 模块）与滚动线（5 模块）保持各自的胶囊外壳，不受本组件影响。
 *
 * 依据（历史，顶栏模式仍在用）：`30-output/plan/mrp-dual-edition/11-顶栏导航IA规范.md`：
 *  - §2.1 顶栏只放 5–6 个主模块；**PRD 05 章原词作为下拉面板内的分组标题**
 *  - §3 顶栏高 48px；子项 ≤3 → 直达首个 + 页内页签；≥4 → 下拉面板
 *  - §3 溢出：<1200px 主模块收为图标+首字；<960px 折成「菜单」按钮；
 *    **不产生横向滚动、不把页脚顶起来**
 *  - §4 顶栏基线 56/36/28/999/80（作废为默认形态，仅 `layout="top"` 时考核）
 *
 * **对外 props 保持兼容**：`navItems / session / verify / …` 全部沿用，
 * 因此 34 张屏与 `apps/preview` 不需要逐屏重写。
 * 不引入 Pro `app-shell`（需起 8787 并装 0.2.0 插件，本机不可用）。
 * vendor 目录只读：本文件只 import，未改其源码。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Badge } from '../vendor/kevinui/badge';
import { Button } from '../vendor/kevinui/button';
import { FrostCloud } from '../vendor/kevinui/frost-cloud';
import { IconButton } from '../vendor/kevinui/icon-button';
import type { SessionInfo, VerifyResult } from '@mrp/api-client';
import { isEnterpriseOnly } from './navEdition';
import { shellStateOf, valueOf, type ShellState } from './shellSignal';
import { LicenseBanner } from './LicenseBanner';
import { StatusBadge } from './StatusBadge';

export interface NavItem {
  readonly key: string;
  readonly label: string;
  readonly to: string;
  /** 下拉面板内的分组标题（PRD 05 章原词，如「5.3 主数据」） */
  readonly group?: string;
  readonly current?: boolean;
  /**
   * 顶栏主模块名（如「数据准备」）。
   * 只要导航里出现任意一个 `module`，外壳就按顶栏主模块模式渲染（IA 规范 §2.1）。
   */
  readonly module?: string;
  /** 主模块图标（内联 SVG）；<1200px 时只显示图标 + 首字 */
  readonly icon?: ReactNode;
  /**
   * 版本门禁项：**入口照常列出但不可点**，并带一个说明标签（如「企业版」）。
   * 与 key-portal「无权限不隐藏入口」同一口径：隐式消失会让用户以为功能不存在。
   *
   * **跨线统一字段口径（docs/89 · C-5）**：`enterpriseOnly` 是**规范字段**（MRP 线与滚动线共用
   * `packages/ui/src/components/navEdition.ts` 的 `EditionGatedNavItem`，即 `@mrp/ui` ——
   * **docs/90 · O2 订正**：此前误写为 `@mrp/core`；该模块是界面层概念，刻意落在 `packages/ui`
   * 以便滚动线按深路径 `@mrp/ui/components/*` 直接引用，落位理由见 `navEdition.ts` 头注释）；
   * `locked` 是**历史别名**，保留只为兼容既有调用点与断言，
   * 渲染以 `enterpriseOnly` 为准（`isEditionGatedNavItem` 兼顾两者，值必须一致 —— 有断言钉住）。
   */
  /**
   * 一条导航项代表**多个路由形状**时，除 `to`（链接落点）外的等价入口路径（doc 68 · Agent 页 S02 对齐批）。
   *
   * 用例：AI 助手入口的链接落在 `/agent/sessions`，而默认新会话页就在根路由 `/`。
   * 没有这个字段就得二选一：要么根路由 `/` 参与前缀匹配（于是**任何未命中页面都会被它抢走当前态**，
   * 鉴权四屏的面包屑 `routeTitles` 直接失效），要么助手段在侧栏里永不点亮。
   * **只参与「当前态匹配」，不改变链接本身**；缺省 = 只用 `to`（既有导航项行为逐字不变）。
   */
  readonly matchPaths?: readonly string[];
  readonly enterpriseOnly?: boolean;
  /** @deprecated 历史别名，等价于 `enterpriseOnly`；新代码请用 `enterpriseOnly` */
  readonly locked?: boolean;
  readonly tag?: string;
}

/**
 * 版本门禁判定（docs/89 · C-5）：规范字段 `enterpriseOnly` 优先，兼容历史别名 `locked`。
 * 两个字段由同一个布尔值派生（有断言钉住「不得分叉」）。
 */
export function isEditionGatedNavItem(item: NavItem): boolean {
  // 规范字段优先；`locked` 仅作历史别名兜底（两者由同一个布尔派生，断言钉住不得分叉）
  return isEnterpriseOnly({ enterpriseOnly: item.enterpriseOnly ?? item.locked });
}

export { isEditionGated, isEnterpriseOnly, EDITION_TAG_ENTERPRISE } from './navEdition';

export interface RunContext {
  readonly runId: string;
  readonly snapshotDate: string;
}

/**
 * 组织上下文视图（docs/91 · M2 · 决策 4「企业版多组织选择界面形态」，用户已裁决采纳）。
 *
 * 口径：**外壳只负责展示与提交选择**，真正的闸门在服务端 ——
 * `POST /api/v1/session/org`（`packages/server/src/routes/orgs.ts:212`）按
 * `canSeeAllOrgs` / `canAccessOrg` 判定可见范围，越界 403、组织不存在 404、已停用 409。
 * 因此本组件**不做权限自算**，只把装配层给它的选项渲染出来。
 *
 * 个人版固定 1 个组织（`docs/71` P-04）→ 装配层传 `readOnly: true`，
 * 降级为**只读展示**（仍显示当前组织，不渲染下拉），避免「有一个选项的下拉」这种假选择。
 */
export interface OrgContextView {
  /** 当前生效组织（会话派生，**不是**前端常量） */
  readonly orgId: string;
  /** 当前组织显示名；取不到时回落 `orgId`（不伪造组织名） */
  readonly orgName?: string;
  /** 可切换选项（= 服务端 `GET /api/v1/orgs` 返回的可见集合） */
  readonly options?: readonly { readonly orgId: string; readonly label: string }[];
  /** 只读降级（个人版单组织 / 选项还没取到）：不渲染下拉，只展示当前组织 */
  readonly readOnly?: boolean;
  /** 切换中（请求未回）：下拉禁用，避免连点产生两次会话切换 */
  readonly busy?: boolean;
  /** 切换失败的服务端提示（诚实回显，不静默吞掉） */
  readonly error?: string | null;
  readonly onChange?: (orgId: string) => void;
}

export interface AppShellProps {
  readonly navItems: readonly NavItem[];
  readonly session: SessionInfo | null;
  /**
   * 组织上下文（docs/91 · M2 · 决策 4）：侧栏 / 顶栏的「组织」位置由徽标升级为**切换下拉**。
   * **不传 = 保持此前行为**（只渲染 `session.orgId` 徽标，无切换入口），
   * 因此 KPT / 滚动线外壳与既有 34 屏不需要改动。
   */
  readonly orgContext?: OrgContextView | null;
  /**
   * 许可状态（决策 6 三态）：可传旧的可空形态（`null` = **未知**，不当正常），
   * 也可传显式 `ShellState` 以表达「异常」；归一在 `shellStateOf` 一处完成。
   */
  readonly verify: VerifyResult | ShellState<VerifyResult> | null;
  /**
   * 导航形态（2026-12-10 决策撤销胶囊顶栏后的口径）：
   *  - `'top'`（缺省）：带 `module` 的导航走顶栏主模块栏；条目没有 `module` 时仍回退旧侧栏
   *    —— **缺省行为与改造前完全一致**（顶栏模式保留为非默认回退路径，代码与样式不删）；
   *  - `'side'`：**即使条目带 `module` 也走 `LegacySideShell`**（264px 左栏 + PRD 分组），
   *    MRP 线默认装配走这一档（`apps/preview/src/App.tsx`）。
   */
  readonly layout?: 'side' | 'top';
  /** 当前运算上下文（运算编号 + 快照日）；`null` = 未知（不渲染运算徽标） */
  readonly runContext?: RunContext | ShellState<RunContext> | null;
  /** 系统健康状态；`null` = 未知（**不渲染「正常」徽标**，决策 6） */
  readonly health?: 'ok' | 'degraded' | 'down' | ShellState<'ok' | 'degraded' | 'down'> | null;
  /** 阶段一（数据就绪）未完成 → 顶部常驻引导入口 */
  readonly setupIncomplete?: boolean;
  /** 示例数据未清除 → 常驻示例标记与清除入口 */
  readonly sampleDataLoaded?: boolean;
  readonly theme?: 'light' | 'dark';
  readonly onNavigate?: (to: string) => void;
  readonly onToggleTheme?: () => void;
  readonly onLogout?: () => void;
  readonly onOpenLicense?: () => void;
  readonly onOpenSetup?: () => void;
  readonly onPurgeSample?: () => void;
  readonly onRequestTransfer?: () => void;
  readonly children: ReactNode;
}

import { findActiveNavItem } from './navMatch';

const ICON_MOON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" />
  </svg>
);

const ICON_MENU = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
    <path d="M4 7h16M4 12h16M4 17h16" />
  </svg>
);

export interface ModuleView {
  readonly name: string;
  readonly items: readonly NavItem[];
  readonly active: boolean;
}

/**
 * 按 `module` 归并成顶栏主模块，模块内再按 `group`（PRD 原词）分段。
 * **导出给测试**（docs/63）：模块层的选中态必须能被逐路由扫描断言，
 * 在测试里另写一份判定会变成同义反复，测不到组件真实行为。
 */
export function toModules(navItems: readonly NavItem[], currentPath: string): readonly ModuleView[] {
  const order: string[] = [];
  const bucket = new Map<string, NavItem[]>();
  for (const item of navItems) {
    const name = item.module ?? '其他';
    if (!bucket.has(name)) {
      bucket.set(name, []);
      order.push(name);
    }
    bucket.get(name)!.push(item);
  }
  /**
   * 模块层的当前态（docs/63 P0-1）。
   *
   * 之前这里是 `items.some(i => i.current || isOnPath(i, currentPath))` —— 自己一套前缀判定，
   * 且对**每个模块独立求值**。「概览」与「运算与计划」两个模块都有 `to = '/runs'` 的条目，
   * 于是访问 `/runs` 时两个模块各自命中 → 两颗平级胶囊同时 `is-active` + `aria-current="page"`
   * （真实视口复测实测到的就是这个）。上一轮只把**子项层**改成唯一胜出，模块层没跟着改。
   *
   * 现在与子项层共用 `navMatch.ts` 那一份规则：**先选出唯一胜出的条目，
   * 再让「拥有该条目的那个模块」为唯一 active**。任何路径下命中的模块数 ≤ 1，
   * 且不依赖具体路径白名单。
   */
  const winner = findActiveNavItem(navItems, currentPath) ?? navItems.find((i) => i.current) ?? null;
  return order.map((name) => ({
    name,
    items: bucket.get(name) ?? [],
    active: winner !== null && (bucket.get(name) ?? []).some((i) => i.key === winner.key),
  }));
}

/** 当前路径（无 router 上下文时退化成 item.current） */
function currentPathOf(navItems: readonly NavItem[]): string {
  const hit = navItems.find((i) => i.current);
  return hit?.to ?? '';
}

export interface SideNavGroup {
  readonly group: string | null;
  readonly items: readonly NavItem[];
}

/**
 * 侧栏分组（docs/88 · 决策撤销后的新形态）：
 *  - **同名分组合并**（旧实现按「连续相同 group」分段，`5.6 MRP 运算` 会被
 *    「运算工作台 / 运算任务」拆成两段 —— 侧栏里同组标题出现两次，必须修）；
 *  - **分组按 PRD 章节顺序（组号的数值序）排列**（如 5.1 → 5.2 → … → 5.10；
 *    逐段比较数字，`5.10` 排在 `5.2` 之后而不是字典序的 `5.1x`）；
 *  - 组内条目沿用**传入顺序**（buildMrpNavItems 的既有顺序，planner 过滤后的顺序不变）；
 *  - 没有 `group` 的条目成一段（标题不渲染），排在最前（历史行为，无组导航不受影响）。
 * **导出给测试**（与 `toModules` 同一理由）：分组顺序/合并必须在测试里对着真实实现断言。
 */
export function toSideGroups(navItems: readonly NavItem[]): readonly SideNavGroup[] {
  const merged = new Map<string, NavItem[]>();
  const firstSeen: string[] = [];
  for (const item of navItems) {
    const key = item.group ?? '';
    if (!merged.has(key)) {
      merged.set(key, []);
      firstSeen.push(key);
    }
    merged.get(key)!.push(item);
  }
  /**
   * 组标题的前导章节号（`5.10 …` → [5, 10]）；无组条目（key=''）排最前，
   * 使无组导航（历史形态）不受排序影响。
   */
  const rank = (key: string): readonly number[] => {
    const m = /^(\d+(?:\.\d+)*)/.exec(key);
    return m ? m[1]!.split('.').map((part) => Number.parseInt(part, 10)) : [-1];
  };
  const rankLess = (a: string, b: string): boolean => {
    const ra = rank(a);
    const rb = rank(b);
    const len = Math.max(ra.length, rb.length);
    for (let i = 0; i < len; i += 1) {
      const x = ra[i] ?? 0;
      const y = rb[i] ?? 0;
      if (x !== y) return x < y;
    }
    return false;
  };
  const sorted = [...firstSeen].sort((a, b) => (rankLess(a, b) ? -1 : rankLess(b, a) ? 1 : firstSeen.indexOf(a) - firstSeen.indexOf(b)));
  return sorted.map((key) => ({ group: key === '' ? null : key, items: merged.get(key) ?? [] }));
}

/** 分组段落：面板里显示 PRD 原词分组标题 */
function groupItems(items: readonly NavItem[]): { group: string | null; items: NavItem[] }[] {
  const out: { group: string | null; items: NavItem[] }[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && last.group === (item.group ?? null)) last.items.push(item);
    else out.push({ group: item.group ?? null, items: [item] });
  }
  return out;
}

/** 窄窗口判定：<960 折成菜单按钮，<1200 主模块收成图标+首字 */
function useWidthBreakpoint(): 'wide' | 'medium' | 'narrow' {
  const read = (): 'wide' | 'medium' | 'narrow' => {
    if (typeof window === 'undefined') return 'wide';
    const w = window.innerWidth;
    if (w < 960) return 'narrow';
    if (w < 1200) return 'medium';
    return 'wide';
  };
  const [mode, setMode] = useState<'wide' | 'medium' | 'narrow'>(read);
  useEffect(() => {
    const onResize = () => setMode(read());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return mode;
}

/**
 * 组织上下文渲染（决策 4）。
 *
 * 三档，**诚实优先**：
 *  1. 未传 `orgContext` → 与改造前完全一致（`组织：{session.orgId}` 徽标）；
 *  2. 传了但只读（个人版单组织 / 选项未取到 / 无 `onChange`）→ 徽标文案不变，**不渲染下拉**；
 *  3. 传了且可切（企业版多组织）→ 渲染 `<select>`，选项文案取服务端可见集合。
 *
 * 当前组织**永远以 `orgContext.orgId`（会话派生）为准**，不回落到前端常量；
 * 选项里找不到当前组织时（例如刚切换完、列表还没刷新）**追加一项**并标注，
 * 避免下拉显示成「选了 A 却停在 B」这种看不出来的错位。
 */
export function OrgContextBadge({
  orgContext,
  sessionOrgId,
  className,
}: {
  readonly orgContext?: OrgContextView | null;
  readonly sessionOrgId: string | null | undefined;
  readonly className?: string;
}) {
  if (!orgContext) {
    return (
      <Badge tone="neutral" className={className}>
        组织：{sessionOrgId ?? '未选择'}
      </Badge>
    );
  }
  const currentId = orgContext.orgId;
  const currentLabel = orgContext.orgName ?? currentId;
  const options = orgContext.options ?? [];
  const switchable =
    orgContext.readOnly !== true && orgContext.onChange !== undefined && options.length > 1;

  if (!switchable) {
    return (
      <Badge tone="neutral" className={className}>
        组织：{currentLabel}
        {orgContext.readOnly === true ? '（单组织）' : ''}
      </Badge>
    );
  }

  const listed = options.some((o) => o.orgId === currentId)
    ? options
    : [...options, { orgId: currentId, label: `${currentLabel}（当前）` }];

  return (
    <span className={className}>
      <label className="mrp-shell__org-switch">
        <span className="mrp-shell__org-switch-label">组织：</span>
        <select
          value={currentId}
          disabled={orgContext.busy === true}
          aria-label="切换当前组织"
          data-org-switcher="true"
          onChange={(e) => orgContext.onChange?.(e.currentTarget.value)}
        >
          {listed.map((o) => (
            <option key={o.orgId} value={o.orgId}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {orgContext.busy === true ? <Badge tone="neutral">切换中…</Badge> : null}
      {orgContext.error ? (
        <span role="alert" data-org-switch-error="true">
          <Badge tone="danger">切换失败：{orgContext.error}</Badge>
        </span>
      ) : null}
    </span>
  );
}

export function AppShell({
  navItems,
  session,
  orgContext = null,
  verify,
  layout = 'top',
  runContext = null,
  health = null,
  setupIncomplete = false,
  sampleDataLoaded = false,
  theme = 'light',
  onNavigate,
  onToggleTheme,
  onLogout,
  onOpenLicense,
  onOpenSetup,
  onPurgeSample,
  onRequestTransfer,
  children,
}: AppShellProps) {
  const topBar = navItems.some((i) => i.module !== undefined && i.module !== '');
  const path = currentPathOf(navItems);
  const modules = topBar ? toModules(navItems, path) : [];
  // docs/89 C-2 + 决策 6：三态归一在**一处**完成（消费点不再各写 `??`）
  const license = shellStateOf(verify);
  const run = shellStateOf(runContext);
  const healthState = shellStateOf(health);
  const [openModule, setOpenModule] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const mode = useWidthBreakpoint();

  // 点外面或按 Esc 关掉面板，避免下拉粘在页面上（IA 规范 §3）
  useEffect(() => {
    if (openModule === null && !menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (barRef.current !== null && !barRef.current.contains(event.target as Node)) {
        setOpenModule(null);
        setMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenModule(null);
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openModule, menuOpen]);

  const go = (to: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (onNavigate) {
      event.preventDefault();
      setOpenModule(null);
      setMenuOpen(false);
      onNavigate(to);
    }
  };

  /** 子项 ≤3 → 主模块点击直达首个；≥4 → 展开下拉面板 */
  const onModuleClick = (view: ModuleView) => (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (view.items.length <= 3) {
      const first = view.items[0];
      if (first) {
        if (onNavigate) onNavigate(first.to);
        else window.location.assign(first.to);
      }
      setOpenModule(null);
      return;
    }
    setOpenModule(openModule === view.name ? null : view.name);
  };

  /** 子项渲染：门禁项置灰不可点，并把版本标签显出来（不隐式消失；docs/89 C-5 用统一字段判定） */
  const renderSub = (item: NavItem) =>
    isEditionGatedNavItem(item) ? (
      <span
        key={item.key}
        className="mrp-topbar__sub is-locked"
        aria-disabled="true"
        title={item.tag ? `仅 ${item.tag} 可用` : '当前版本不可用'}
      >
        {item.label}
        {item.tag ? <em className="mrp-topbar__sub-tag">{item.tag}</em> : null}
      </span>
    ) : (
      <a
        key={item.key}
        className="mrp-topbar__sub"
        href={item.to}
        role="menuitem"
        aria-current={item.current ? 'page' : undefined}
        onClick={go(item.to)}
      >
        {item.label}
        {item.tag ? <em className="mrp-topbar__sub-tag">{item.tag}</em> : null}
      </a>
    );

  const renderPanel = (view: ModuleView) => (
    <div className="mrp-topbar__panel" role="menu" aria-label={view.name}>
      {/* 面板内条目显式给 white-space，避免继承 nowrap 截断（IA 规范 §3 第 10 条） */}
      {groupItems(view.items).map((seg, si) => (
        <div key={`${view.name}-${si}`} className="mrp-topbar__seg">
          {seg.group ? <div className="mrp-topbar__seg-title">{seg.group}</div> : null}
          {seg.items.map((item) => renderSub(item))}
        </div>
      ))}
    </div>
  );

  const rightSide = (
    <>
      {/* §2.1 鉴权不进主导航 → 常驻许可徽标；下钻 /license/status，再由该页进 activate / transfer / import */}
      {/* docs/89 决策 6：未知**不渲染「正常」徽标**（只给中性说明），异常显式标出 */}
      {license.signal === 'ok' && license.value !== null ? (
        <Button variant="ghost" size="sm" onClick={onOpenLicense} title="查看许可状态与下钻入口">
          <StatusBadge status={license.value.status} />
        </Button>
      ) : license.signal === 'error' ? (
        <Badge tone="danger">许可状态获取失败</Badge>
      ) : (
        <Badge tone="neutral">许可状态未知</Badge>
      )}
      <Badge tone="neutral">语言：{session?.locale ?? '简体中文'}</Badge>
      <IconButton
        className="mrp-topbar__icon"
        icon={ICON_MOON}
        label={theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
        variant="ghost"
        size="sm"
        onClick={onToggleTheme}
        disabled={onToggleTheme === undefined}
        aria-disabled={onToggleTheme === undefined || undefined}
      />
      <Button
        className="mrp-topbar__logout"
        variant="secondary"
        size="sm"
        onClick={onLogout}
        disabled={onLogout === undefined}
        aria-disabled={onLogout === undefined || undefined}>
        登出
      </Button>
    </>
  );

  if (layout === 'side' || !topBar) {
    // docs/88：MRP 默认装配传 layout="side"（即使条目带 module 也走侧栏）；
    // 条目没有 module 字段时维持改造前的回退（历史行为不变，未改造批次不受影响）。
    return <LegacySideShell {...{ navItems, session, orgContext, verify, runContext, health, setupIncomplete, sampleDataLoaded, theme, onNavigate, onToggleTheme, onLogout, onOpenLicense, onOpenSetup, onPurgeSample, onRequestTransfer }}>{children}</LegacySideShell>;
  }

  return (
    <div className={`mrp-shell mrp-shell--top mrp-shell--${mode}`}>
      <header className="mrp-topbar" ref={barRef}>
        {/*
         * 胶囊容器放在顶栏最左：IA 规范 §4 新增一条要求「胶囊容器左缘必须与内容区 24px 同线」，
         * 而 §3 又写「左：品牌 → 组织名 → 中：胶囊导航」。两者在单行顶栏里不能同时成立
         * （品牌占位会把容器右推），本轮以**可实测的 §5.2 口径 12**为准，
         * 品牌与组织名移到胶囊容器右侧。此偏离已在 docs/35 标为待确认项。
         */}
        {mode === 'narrow' ? (
          <button
            type="button"
            className="mrp-topbar__menu-btn"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {ICON_MENU}
            <span>菜单</span>
          </button>
        ) : (
          <nav className="mrp-pillbar" aria-label="主模块导航（胶囊式）">
            {modules.map((view) => (
              <div key={view.name} className="mrp-topbar__module-wrap">
                <button
                  type="button"
                  className={`mrp-topbar__module${view.active ? ' is-active' : ''}`}
                  aria-expanded={openModule === view.name}
                  /**
                   * docs/89 C-2：**任一 URL 只出现一个 `aria-current="page"`**。
                   * 面板打开时「page」由面板里的叶子项承担（它才是当前路由本身）；
                   * 面板关闭时没有叶子可标，才由模块按钮承担 —— 两处同时标会出现两个 'page'。
                   */
                  aria-current={view.active && openModule !== view.name ? 'page' : undefined}
                  onClick={onModuleClick(view)}
                >
                  {view.items[0]?.icon}
                  <span className="mrp-topbar__module-full">{view.name}</span>
                  <span className="mrp-topbar__module-short" aria-hidden="true">
                    {view.name.slice(0, 1)}
                  </span>
                </button>
                {openModule === view.name ? renderPanel(view) : null}
              </div>
            ))}
          </nav>
        )}

        <div className="mrp-topbar__brand">
          <FrostCloud background={false} className="mrp-topbar__cloud" label="BHMRP" />
          <span className="mrp-topbar__name">BHMRP</span>
        </div>
        <OrgContextBadge orgContext={orgContext} sessionOrgId={session?.orgId} className="mrp-topbar__org" />
        {run.signal === 'ok' && run.value !== null ? (
          <Badge tone="info" className="mrp-topbar__run">
            当前运算 · 快照日 {run.value.snapshotDate}
          </Badge>
        ) : null}
        {/* 决策 6：健康「未知」**不渲染徽标**（不把没取到说成「正常」） */}
        {healthState.signal === 'ok' && healthState.value !== null ? (
          <Badge tone={healthState.value === 'ok' ? 'success' : healthState.value === 'degraded' ? 'warning' : 'danger'}>
            系统：{healthState.value === 'ok' ? '正常' : healthState.value === 'degraded' ? '降级' : '不可用'}
          </Badge>
        ) : healthState.signal === 'error' ? (
          <Badge tone="danger">系统状态获取失败</Badge>
        ) : null}

        <span className="mrp-topbar__spacer" />
        <div className="mrp-topbar__status">{rightSide}</div>

        {mode === 'narrow' && menuOpen ? (
          <div className="mrp-topbar__drawer" role="menu" aria-label="全部导航">
            {modules.map((view) => (
              <div key={view.name} className="mrp-topbar__seg">
                <div className="mrp-topbar__seg-title">{view.name}</div>
                {view.items.map((item) => renderSub(item))}
              </div>
            ))}
          </div>
        ) : null}
      </header>

      <div className="mrp-shell__body">
        {/* 阶段一未完成 → 常驻引导入口（继续有效，不因改顶栏而变） */}
        {setupIncomplete ? (
          <div className="mrp-shell__notice">
            <Badge tone="info">引导</Badge>
            <span>初始化引导尚未完成（阶段一：数据就绪）。</span>
            <Button variant="secondary" size="sm" onClick={onOpenSetup}>
              继续引导
            </Button>
          </div>
        ) : null}

        {/* 示例数据未清除 → 常驻示例标记与清除入口 */}
        {sampleDataLoaded ? (
          <div className="mrp-shell__notice">
            <Badge tone="warning">示例数据</Badge>
            <span>当前库中仍含示例数据，运算结果会标注「输入含示例数据」。</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={onPurgeSample}
              /* 决策 6：关键（破坏性）写操作等服务端许可态到达后再启用 */
              disabled={onPurgeSample === undefined || license.signal !== 'ok'}
              aria-disabled={onPurgeSample === undefined || license.signal !== 'ok' || undefined}
            >
              清除示例数据
            </Button>
          </div>
        ) : null}

        {/* 全局挂载 AUTH-02 许可状态横幅 */}
        <LicenseBanner
          verify={valueOf(license)}
          onOpenDetail={onOpenLicense}
          onRequestTransfer={onRequestTransfer}
        />

        <main className="mrp-shell__content content">{children}</main>

        <footer className="mrp-shell__footer">
          BHMRP · 本地部署 · 数据保存在本机，可随时导出与备份
        </footer>
      </div>
    </div>
  );
}

/**
 * 左侧栏布局（docs/88 · 决策撤销后为 MRP 线默认形态）。
 *
 * 相比改造前（仅作未改造批次回退的版本）升级两处：
 *  ① 分组改用 `toSideGroups`：同名合并 + PRD 章节号排序（旧「连续相同 group」分段会把
 *     `5.6 MRP 运算` 拆成两段，侧栏里同组标题出现两次）；
 *  ② 版本门禁项（`locked` + `tag`）呈现为**置灰 + 「企业版」标签 + `aria-disabled` 的非链接**，
 *     不触发导航（个人版口径，docs/58「入口不隐式消失」）；企业版权限下照常可点。
 * 视觉沿用既有 `.mrp-shell--side` 样式族（`layout.css` 的 264 栏、nav-item、nav-group），
 * 不引入新视觉体系。
 */
function LegacySideShell(props: AppShellProps & { readonly children: ReactNode }) {
  const {
    navItems,
    session,
    orgContext = null,
    verify,
    runContext = null,
    health = null,
    setupIncomplete = false,
    sampleDataLoaded = false,
    theme = 'light',
    onNavigate,
    onToggleTheme,
    onLogout,
    onOpenLicense,
    onOpenSetup,
    onPurgeSample,
    onRequestTransfer,
    children,
  } = props;

  const groups = toSideGroups(navItems);
  // docs/89 C-2 + 决策 6：侧栏与顶栏**同一套三态契约**（不该有两种行为）
  const license = shellStateOf(verify);
  const run = shellStateOf(runContext);
  const healthState = shellStateOf(health);

  /** 侧栏条目：门禁项是非链接的置灰块（带版本标签），其余是可点链接（docs/89 C-5 统一字段） */
  const renderNavItem = (item: NavItem) =>
    isEditionGatedNavItem(item) ? (
      <span
        key={item.key}
        className="mrp-shell__nav-item is-locked"
        aria-disabled="true"
        title={item.tag ? `仅 ${item.tag} 可用` : '当前版本不可用'}
      >
        {item.label}
        {item.tag ? <em className="mrp-shell__nav-tag">{item.tag}</em> : null}
      </span>
    ) : (
      <a
        key={item.key}
        className="mrp-shell__nav-item"
        href={item.to}
        aria-current={item.current ? 'page' : undefined}
        onClick={(event) => {
          if (onNavigate) {
            event.preventDefault();
            onNavigate(item.to);
          }
        }}
      >
        {item.label}
      </a>
    );

  return (
    <div className="mrp-shell mrp-shell--side">
      <nav className="mrp-shell__nav" aria-label="主导航">
        <div className="mrp-shell__brand">
          <FrostCloud background={false} className="mrp-shell__cloud" label="BHMRP" />
          <span>BHMRP</span>
        </div>
        <div className="mrp-shell__nav-list">
          {groups.map((group) => (
            <div key={group.group ?? 'default'}>
              {group.group ? <div className="mrp-shell__nav-group">{group.group}</div> : null}
              {group.items.map((item) => renderNavItem(item))}
            </div>
          ))}
        </div>
      </nav>
      <div className="mrp-shell__main">
        <header className="mrp-shell__topbar">
          <OrgContextBadge orgContext={orgContext} sessionOrgId={session?.orgId} />
          <Badge tone="neutral">语言：{session?.locale ?? '简体中文'}</Badge>
          {run.signal === 'ok' && run.value !== null ? (
            <Badge tone="info">
              当前运算 · 快照日 {run.value.snapshotDate}
            </Badge>
          ) : null}
          {/* 决策 6：健康「未知」不渲染徽标（不把没取到说成「正常」） */}
          {healthState.signal === 'ok' && healthState.value !== null ? (
            <Badge tone={healthState.value === 'ok' ? 'success' : healthState.value === 'degraded' ? 'warning' : 'danger'}>
              系统：{healthState.value === 'ok' ? '正常' : healthState.value === 'degraded' ? '降级' : '不可用'}
            </Badge>
          ) : healthState.signal === 'error' ? (
            <Badge tone="danger">系统状态获取失败</Badge>
          ) : null}
          <span className="mrp-shell__topbar-spacer" />
          {/* docs/89 决策 6：未知只给中性说明（不渲染「正常」徽标），异常显式标出 */}
          {license.signal === 'ok' && license.value !== null ? (
            <Button variant="ghost" size="sm" onClick={onOpenLicense}>
              <StatusBadge status={license.value.status} />
            </Button>
          ) : license.signal === 'error' ? (
            <Badge tone="danger">许可状态获取失败</Badge>
          ) : (
            <Badge tone="neutral">许可状态未知</Badge>
          )}
          <IconButton
            icon={ICON_MOON}
            label={theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
            variant="ghost"
            size="sm"
            onClick={onToggleTheme}
            disabled={onToggleTheme === undefined}
            aria-disabled={onToggleTheme === undefined || undefined}
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={onLogout}
            disabled={onLogout === undefined}
            aria-disabled={onLogout === undefined || undefined}>
            登出
          </Button>
        </header>
        {setupIncomplete ? (
          <div className="mrp-shell__notice">
            <Badge tone="info">引导</Badge>
            <span>初始化引导尚未完成（阶段一：数据就绪）。</span>
            <Button variant="secondary" size="sm" onClick={onOpenSetup}>
              继续引导
            </Button>
          </div>
        ) : null}
        {sampleDataLoaded ? (
          <div className="mrp-shell__notice">
            <Badge tone="warning">示例数据</Badge>
            <span>当前库中仍含示例数据，运算结果会标注「输入含示例数据」。</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={onPurgeSample}
              /* 决策 6：关键（破坏性）写操作等服务端许可态到达后再启用 */
              disabled={onPurgeSample === undefined || license.signal !== 'ok'}
              aria-disabled={onPurgeSample === undefined || license.signal !== 'ok' || undefined}
            >
              清除示例数据
            </Button>
          </div>
        ) : null}
        <LicenseBanner verify={valueOf(license)} onOpenDetail={onOpenLicense} onRequestTransfer={onRequestTransfer} />
        <main className="mrp-shell__content content">{children}</main>
        <footer className="mrp-shell__footer">
          BHMRP · 本地部署 · 数据保存在本机，可随时导出与备份
        </footer>
      </div>
    </div>
  );
}
