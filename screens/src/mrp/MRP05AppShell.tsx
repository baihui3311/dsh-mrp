/**
 * MRP-05 · 应用外壳与导航（顶部主模块栏）
 *
 * 路由：全局（包住所有路由）
 * 契约对象：会话（/api/v1/session）、当前组织、当前运算上下文、引导进度、许可状态（/api/v1/license）
 * 依赖组件：icon-button、button、badge、frost-cloud（background={false} 纯容器）、skeleton、breadcrumb
 *
 * 关键交互（`11-顶栏导航IA规范.md`）：
 *  ① 顶部 6 个主模块，**PRD 05 章原词作为下拉分组标题**；
 *  ② 右侧常驻：许可徽标（AUTH-02 下钻）、语言、主题、登出；
 *  ③ 阶段一未完成时顶部常驻引导入口；④ 示例数据未清除时常驻示例标记与清除入口；
 *  ⑤ 全局挂载 AUTH-02 许可状态横幅；⑥ keep-alive 防丢（由 TabbedSections 实现）。
 *
 * **导航必须覆盖实盘全部业务路由**（IA 规范 §1.2 指出的缺陷：改造前 `buildMrpNavItems()`
 * 只给 7 项，21 条业务路由里 14 条只能手敲 URL）。下面按 §2.1 的 6 个主模块把 21 条全部列全。
 *
 * 鉴权 4 屏（AUTH-01/02/03/04）**不进主导航**（§2.1 / D-NAV-02）：
 * 顶栏右侧许可徽标 → `/license/status`，再由该页下钻 `/activate`、`/license/transfer`、`/license/import`。
 *
 * 遗留项 22（frost-cloud 持续动效）沿用登录页现状，不新增动效设计。
 */
import type { ReactNode } from 'react';
import {
  AppShell,
  findActiveNavItem,
  type NavItem,
  type OrgContextView,
  type RunContext,
  type ShellState,
} from '@mrp/ui';
import type { SessionInfo, VerifyResult } from '@mrp/api-client';
// 版本门禁的唯一清单（与页面内门禁共用，docs/58）
import { EDITION_TAG_ENTERPRISE, MRP_ENTERPRISE_ONLY_ENTRIES, isEnterpriseOnlyRoute } from './editionGate';

export interface MRP05AppShellProps {
  readonly navItems: readonly NavItem[];
  readonly session: SessionInfo | null;
  /**
   * 组织上下文（docs/91 · M2 · 决策 4，用户已裁决采纳）：外壳「组织」位置升级为切换下拉。
   * **不传 = 保持此前行为**（只渲染会话组织徽标），因此本屏其余调用点与滚动线不受影响。
   * 语义与闸门都在 `@mrp/ui` 的 `OrgContextView` / 服务端 `POST /api/v1/session/org` 一处，
   * 本屏只透传（`...rest`），**不在界面层自算权限**。
   */
  readonly orgContext?: OrgContextView | null;
  /**
   * 许可 / 运算上下文 / 健康三态（docs/89 · C-2 + 决策 6）：
   * 可传旧的可空形态（`null` = **未知**，不当正常），也可传显式 `ShellState` 表达「异常」。
   * 归一在 `@mrp/ui` 的 `shellStateOf` 一处完成，侧栏与顶栏两种形态同一套契约。
   */
  readonly verify: VerifyResult | ShellState<VerifyResult> | null;
  /**
   * 导航形态（docs/88 · 2026-12-10 用户撤销胶囊顶栏）：MRP 默认装配传 `'side'`
   * （264 左栏 + PRD 分组，全部二级项直接可见，无下拉）；缺省 `'top'` 保持顶栏回退路径。
   * 透传给 `AppShell`，语义见其 props 注释。
   */
  readonly layout?: 'side' | 'top';
  readonly runContext?: RunContext | ShellState<RunContext> | null;
  readonly health?: 'ok' | 'degraded' | 'down' | ShellState<'ok' | 'degraded' | 'down'> | null;
  readonly setupIncomplete?: boolean;
  readonly sampleDataLoaded?: boolean;
  readonly theme?: 'light' | 'dark';
  readonly onNavigate?: (to: string) => void;
  readonly onToggleTheme?: () => void;
  readonly onLogout?: () => void;
  readonly onOpenLicense?: () => void;
  readonly onOpenSetup?: () => void;
  readonly onPurgeSample?: () => void;
  readonly onRequestTransfer?: () => void;
  /**
   * 演示覆盖标记（docs/60）：`?demoEdition=` 生效时由装配层传入，界面上必须写明「演示覆盖」，
   * 不得伪装成真实许可。null / 缺省 = 不显示（正常从许可派生时就没有这行）。
   */
  readonly editionNotice?: string | null;
  readonly children: ReactNode;
}

export function MRP05AppShell({ children, editionNotice, ...rest }: MRP05AppShellProps) {
  return (
    <AppShell {...rest}>
      {editionNotice ? (
        <p className="mrp-readonly-hint" role="status" data-demo-override="true">
          {editionNotice}
        </p>
      ) : null}
      {children}
    </AppShell>
  );
}

/** 主模块顺序（IA 规范 §2.1：顶栏 6 项） */
export const MRP_MODULES = {
  overview: '概览',
  prepare: '数据准备',
  demand: '需求',
  supply: '供应',
  compute: '运算与计划',
  system: '系统与集成',
} as const;

/**
 * 下拉分组标题：**四大类**（批10 · doc 100 用户裁决：菜单归并四个大类——AI 助手、供应链管理、
 * 计划管理、基础管理；概览（运算工作台）置顶不入类，对标金蝶「首页」惯例 rail 首位）。
 *
 * 归并映射（条目 → 类）：AI 助手 = AI 助手/AI 建议/MCP 调用；供应链管理 = 销售订单/预测/需求池/
 * 采购申请/生产订单（企业版另含库存快照/供应批次——批8 edition 同源判据不变）；
 * 计划管理 = 运算任务/计划结果；基础管理 = 物料/BOM/客户供应商/工作日历/组织与账套/初始化引导/
 * 语言区域/用户与权限/审计日志/许可与版本/集成（企业版两屏）。
 * rail 显示序：概览（无组头）→ AI 助手 → 供应链管理 → 计划管理 → 基础管理（navGroups.ts）。
 * PRD V2.30 §05 导航注记与两屏归属（5.11/5.12 内容不变）同批同步。
 */
export const MRP_GROUPS = {
  ai: 'AI 助手',
  supplyChain: '供应链管理',
  plan: '计划管理',
  foundation: '基础管理',
} as const;

/**
 * MRP 线顶栏导航（个人版 / 企业版共用）。
 *
 * 覆盖 `apps/preview/src/App.tsx` 里套外壳的全部 **21 条业务路由**；
 * `edition` 只影响是否列出企业版专属屏（集成两屏 + license 导入）。
 */
export function buildMrpNavItems(options: {
  /** 许可版本；`null` = 许可快照还没取到，按「不置灰」处理（与 `editionGate` 同一口径，docs/60） */
  readonly edition: 'personal' | 'enterprise' | null;
  readonly currentPath: string;
  /**
   * 服务端会话权限位（`GET /api/v1/session`，docs/71）。
   * docs/75（用户裁决）：**角色无权限 = 不渲染入口 + 页内说明**（与「版本门禁 = 置灰标企业版」
   * 是两套口径）——缺 `manage-users` 的角色在导航里看不到「用户与权限」；
   * **路由本身不移除**：直接访问 URL 仍得到结构化 `FORBIDDEN` 错误态（docs/67），不是空态。
   * 不传（undefined，如旧调用方/未登录）时保持全集，行为与历史一致。
   */
  readonly permissions?: readonly string[];
}): NavItem[] {
  const { edition, currentPath } = options;
  const item = (
    key: string,
    label: string,
    to: string,
    module: string,
    group: string,
    // docs/89 C-5：`enterpriseOnly` 是跨线统一字段；`locked` 为历史别名（值必须相同，有断言钉住）
    extra: Partial<Pick<NavItem, 'enterpriseOnly' | 'locked' | 'tag' | 'matchPaths'>> = {},
  ): NavItem => ({
    key,
    label,
    to,
    module,
    group,
    ...extra,
    // 当前态统一交给下面的「最长段匹配唯一胜出」一遍，避免逐条判断互相打架
    current: false,
  });

  const items: NavItem[] = [
    /* 概览 —— rail 首位独立项（批10 · doc 100：不入四类，对标金蝶「首页」惯例；group 缺省 = 无组头置顶） */
    item('mrp-03-overview', '运算工作台', '/runs', MRP_MODULES.overview, ''),

    /* 基础管理（批10）：组织与账套 + 主数据（4 条）——组内相对顺序沿用既有形态 */
    item('mrp-19', '组织与账套', '/settings/organizations', MRP_MODULES.prepare, MRP_GROUPS.foundation),
    item('mrp-06', '物料档案', '/master/materials', MRP_MODULES.prepare, MRP_GROUPS.foundation),
    item('mrp-07', 'BOM 版本与行', '/master/bom', MRP_MODULES.prepare, MRP_GROUPS.foundation),
    item('mrp-08', '供应商与客户', '/master/partners', MRP_MODULES.prepare, MRP_GROUPS.foundation),
    item('mrp-09', '工作日历', '/master/calendar', MRP_MODULES.prepare, MRP_GROUPS.foundation),

    /* 供应链管理（批10）：需求 + 投放生成链两屏 */
    item('mrp-10', '预测批次与行', '/demand/forecasts', MRP_MODULES.demand, MRP_GROUPS.supplyChain),
    // doc 90 · 投放生成链：采购申请 / 生产订单（个人版单据化）
    item('mrp-24', '采购申请', '/demand/requisitions', MRP_MODULES.demand, MRP_GROUPS.supplyChain),
    item('mrp-25', '生产订单', '/production-orders', MRP_MODULES.compute, MRP_GROUPS.supplyChain),
    item('mrp-11', '销售订单', '/demand/orders', MRP_MODULES.demand, MRP_GROUPS.supplyChain),
    item('mrp-12', '需求池', '/demand/pool', MRP_MODULES.demand, MRP_GROUPS.supplyChain),

    /* 供应（批8 口径不变：个人版撤入口，见下方 editionFiltered；批10 归类入供应链管理） */
    item('mrp-13', '库存快照', '/supply/inventory', MRP_MODULES.supply, MRP_GROUPS.supplyChain),
    item('mrp-14', '供应批次', '/supply/batches', MRP_MODULES.supply, MRP_GROUPS.supplyChain),

    /* 计划管理（批10）：运算任务 + 计划结果 */
    item('mrp-03', '运算任务', '/runs', MRP_MODULES.compute, MRP_GROUPS.plan),
    item('mrp-02', '初始化引导', '/setup', MRP_MODULES.compute, MRP_GROUPS.foundation),
    item('mrp-04', '计划结果', '/runs/current/plans', MRP_MODULES.compute, MRP_GROUPS.plan),

    /* AI 助手类（批10）+ 基础管理（系统区） */
    /**
     * doc 68 · Agent 页 S02 对齐批：AI 助手**入口进 rail**（此前助手页绕过统一壳自成一档，
     * rail 里根本没有它 → 与 S02「助手在导航组内」的形状不一致）。
     * 链接落默认新会话入口 `/`；`matchPaths` 让会话中路由 `/agent/sessions/:id` 也点亮同一条
     * （规则本体在 `@mrp/ui/components/navMatch.ts`，根路由只精确匹配根路径，不抢鉴权屏面包屑）。
     */
    item('mrp-agent', 'AI 助手', '/', MRP_MODULES.system, MRP_GROUPS.ai, {
      matchPaths: ['/agent/sessions'],
    }),
    item('mrp-15', 'AI 建议', '/ai/suggestions', MRP_MODULES.system, MRP_GROUPS.ai),
    item('mrp-16', 'MCP 调用', '/ai/mcp', MRP_MODULES.system, MRP_GROUPS.ai),
    item('mrp-20', '语言与区域', '/settings/locale', MRP_MODULES.system, MRP_GROUPS.foundation),
    item('mrp-21', '用户与权限', '/settings/users', MRP_MODULES.system, MRP_GROUPS.foundation),
    item('mrp-22', '审计日志', '/settings/audit', MRP_MODULES.system, MRP_GROUPS.foundation),
    item('mrp-23', '许可与版本', '/settings/license', MRP_MODULES.system, MRP_GROUPS.foundation),
  ];

  /*
   * 5.9 集成是企业版能力，但**入口不隐式消失**（与 key-portal「无权限不隐藏入口」同一口径）：
   * 个人版照样列出、标「企业版」并置灰不可点，避免用户以为系统没有这两屏。
   *
   * 清单只有一份：`editionGate.tsx` 的 `MRP_ENTERPRISE_ONLY_ENTRIES`
   * （页面内门禁与顶栏共用，docs/58），这里不再重复写路径/文案。
   */
  for (const entry of MRP_ENTERPRISE_ONLY_ENTRIES) {
    // docs/89 C-5：规范字段 `enterpriseOnly` + 历史别名 `locked` 同值派生（渲染统一走前者）
    const enterpriseOnly = isEnterpriseOnlyRoute(entry.route, edition);
    items.push(
      item(entry.key, entry.label, entry.route, MRP_MODULES.system, MRP_GROUPS.foundation, {
        enterpriseOnly,
        locked: enterpriseOnly,
        tag: EDITION_TAG_ENTERPRISE,
      }),
    );
  }

  /**
   * 当前态判定（docs/61 P0-2 起，docs/63 收敛为**唯一一份实现**）。
   *
   * 规则本体在 `@mrp/ui` 的 `navMatch.ts`（段归一化 + 最长段匹配唯一胜出），
   * 装配层与 `AppShell` 的模块层都调它 —— 上一轮两侧各写一套，
   * 结果子项层唯一了、模块层还是两颗胶囊同时高亮（真实视口复测抓到的就是这条）。
   * 这里只负责：把胜出的那一条标 current，其余一律 false。
   */
  const winner = findActiveNavItem(items, currentPath);
  const withCurrent = items.map((entry) => ({ ...entry, current: winner !== null && entry.key === winner.key }));
  /*
   * 批8（doc 98 · PRD V2.29 定稿收口）：供应与库存两屏（mrp-13 库存快照 / mrp-14 供应批次）
   * **个人版菜单撤入口、企业版保留**（PRD 1.4 版本分层表 / 5.5 章头 / D.12·D.13）。
   * 判据与内核毛需求制分支**同源**：服务端在 `packages/server/src/routes/index.ts` 把
   * `resolveVerify().edition === 'personal'` 注入 `runMrp` 的 `grossRequirementsOnly`
   * （个人版纯毛需求运算、不读供应侧）；导航吃同一判据串 `edition === 'personal'`，
   * 不另造第二口径（机检钉同串，见 screens/test/supplyMenuEdition.test.ts）。
   * `edition === null`（许可快照未取到）**不撤**——与 editionGate「不门禁」既定口径一致。
   * **屏组件与路由保留**：直链访问仍可达，屏头按 personal 给口径提示（见 App.tsx 两 Route）；
   * 「供应与库存」组随两条目撤除自然消失（分组由条目聚合，无空组）。
   * docs/75 的「用户与权限」隐入口是**权限位**口径、保留不动；本条是**版本档位**口径。
   */
  const editionFiltered =
    edition === 'personal'
      ? withCurrent.filter((it) => it.key !== 'mrp-13' && it.key !== 'mrp-14')
      : withCurrent;
  // docs/75：无 manage-users → 隐去「用户与权限」入口（路由保留，直访仍 403 结构化错误态）
  const visible =
    options.permissions === undefined
      ? editionFiltered
      : editionFiltered.filter((it) => it.key !== 'mrp-21' || options.permissions!.includes('manage-users'));
  return visible;
}
