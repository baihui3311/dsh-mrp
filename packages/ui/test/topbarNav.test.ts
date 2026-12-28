/**
 * 顶栏导航覆盖率与 IA 规范一致性实测（IA 规范 §1.2 的现存缺陷验收项）。
 * **docs/88：顶栏模式专用** —— MRP 默认装配已切回侧栏（layout="side"），
 * 本文件钉的是「带 `module` 导航在顶栏模式下的语义」（模块划分 / 唯一选中态 / 覆盖率），
 * 该模式保留为非默认回退路径，断言随之保留；侧栏形态的对应断言见 `sideShell.test.ts`。
 *
 * 关键断言：**导航覆盖数 = 实盘套外壳的业务路由数（22，doc 78 全页录入 +1）**。
 * 路由清单直接从 `apps/preview/src/App.tsx` 源码里抠，不手抄，
 * 免得测试与实际路由各自漂移。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildMrpNavItems,
  MRP_GROUPS,
  MRP_MODULES,
} from '../../../screens/src/mrp/MRP05AppShell';
// 模块层视图直接取组件真实实现（在测试里复刻一份判定会变成同义反复）
import { toModules } from '../../../packages/ui/src/components/AppShell';

const ROOT = join(__dirname, '../../..');
/** 鉴权四屏按 §2.1 不进主导航，改由许可徽标下钻 */
const AUTH_PATHS = ['/activate', '/license/status', '/license/transfer', '/license/import'];

/**
 * 从 App.tsx 抠出「套在壳里」的业务路由。
 *
 * **2026-12-16（S02 统一壳迁移第 1 批）**：装配点的壳从 `MRP05AppShell` 换成 `@mrp/ui-shell` 的
 * `MrpShell`（旧壳保留为非默认回退路径，本入口不再使用）。这里两种标签都认，
 * 是为了让「导航覆盖 = 实盘业务路由数」这条断言**在换壳前后都成立**（覆盖率与用哪个壳无关）；
 * 两个都找不到时照旧抛错，避免解析空转成假绿。
 */
const SHELL_TAGS = ['MrpShell', 'MRP05AppShell'] as const;

function shellRoutes(): string[] {
  const src = readFileSync(join(ROOT, 'apps/preview/src/App.tsx'), 'utf8');
  for (const tag of SHELL_TAGS) {
    const start = src.indexOf(`<${tag}`);
    const end = src.indexOf(`</${tag}>`);
    if (start < 0 || end < 0) continue;
    const found = [...src.slice(start, end).matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]!);
    // `/` 与 `*` 只是重定向，不算业务屏；
    // doc 68 起助手两条路由（`/` 与 `/agent/sessions/:sessionId`）也在壳内，但它们同属**一个入口**
    // （导航项 `mrp-agent`，靠 `matchPaths` 覆盖会话中路由），不计入业务屏数，另有机检单独钉。
    return [...new Set(found)].filter(
      (p) => p !== '/' && !p.startsWith('*') && !p.startsWith('/agent/') && !AUTH_PATHS.includes(p),
    );
  }
  throw new Error(`App.tsx 里找不到壳区间（${SHELL_TAGS.join(' / ')}），解析方式需要更新`);
}

/** 子项 ≤3 的模块，点主模块的直达落点 */
/** 详情 / 子页路由按归属导航项覆盖（沿用 `/runs/:runId/plans` 先例） */
const ROUTE_COVERS: Readonly<Record<string, string>> = {
  '/runs/:runId/plans': '/runs/current/plans',
  // doc 78 · 全页录入（新增与编辑 `?lineId=` 共用一条路由）：入口挂在销售订单列表上
  '/demand/orders/new': '/demand/orders',
};

const LANDING: Readonly<Record<string, string>> = {
  [MRP_MODULES.overview]: '/runs',
  [MRP_MODULES.demand]: '/demand/forecasts',
  [MRP_MODULES.supply]: '/supply/inventory',
  [MRP_MODULES.compute]: '/runs',
};

describe('顶栏导航覆盖（IA 规范 §1.2 缺陷修复验收）', () => {
  const nav = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
  const routes = shellRoutes();

  it('App.tsx 实盘套外壳的业务路由是 24 条（鉴权 4 屏另计）', () => {
    expect(routes).toHaveLength(24); // doc 88 投放生成链：采购申请/生产订单两路由
  });

  it('导航覆盖全部 24 条业务路由', () => {
    const covered = new Set(nav.map((n) => n.to));
    const missing = routes.filter((r) => !covered.has(ROUTE_COVERS[r] ?? r));
    expect(missing, `未被导航覆盖：${missing.join(', ')}`).toEqual([]);
  });

  /**
   * doc 68 · Agent 页 S02 对齐批：助手页从「绕过统一壳的自成一档」搬进壳内后，
   * 两条助手路由必须由 rail 里的**一条**导航项覆盖（不做第二份导航清单）。
   */
  it('助手两条路由由 mrp-agent 一条导航项覆盖（壳内路由总数 = 22 业务 + 2 助手）', () => {
    const src = readFileSync(join(ROOT, 'apps/preview/src/App.tsx'), 'utf8');
    const start = src.indexOf('<MrpShell');
    const end = src.indexOf('</MrpShell>');
    const all = [...new Set([...src.slice(start, end).matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]!))];
    const agentRoutes = all.filter((r) => r === '/' || r.startsWith('/agent/'));
    expect(agentRoutes.sort()).toEqual(['/', '/agent/sessions/:sessionId']);
    // 壳内路由 = 22 条业务屏 + 助手 2 条 + 鉴权 4 屏（§2.1 不进主导航）+ `*` 兜底，一条不多一条不少
    expect(all).toHaveLength(routes.length + agentRoutes.length + AUTH_PATHS.length + 1);
    expect(all.filter((r) => !routes.includes(r) && !AUTH_PATHS.includes(r)).sort()).toEqual([
      '*',
      '/',
      '/agent/sessions/:sessionId',
    ]);

    const agent = nav.find((n) => n.key === 'mrp-agent');
    expect(agent?.to, 'rail 里缺 AI 助手入口').toBe('/');
    expect(agent?.label).toBe('AI 助手');
    expect(agent?.group, '助手入口应归入 PRD 05 原词分组，不自创组名').toBe(MRP_GROUPS.ai);
    expect([...(agent?.matchPaths ?? [])]).toContain('/agent/sessions');

    // 当前态：根路径与会话中路径都点亮这一条，且业务路由不会被它抢走
    const atRoot = buildMrpNavItems({ edition: 'enterprise', currentPath: '/' });
    expect(atRoot.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-agent']);
    const inSession = buildMrpNavItems({ edition: 'enterprise', currentPath: '/agent/sessions/AGSESS-1' });
    expect(inSession.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-agent']);
    const onRuns = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(onRuns.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-03-overview']);
    // 鉴权屏路由不在导航里，也不能被根条目抢走当前态（否则 routeTitles 面包屑失效）
    const onLicense = buildMrpNavItems({ edition: 'enterprise', currentPath: '/license/status' });
    expect(onLicense.filter((n) => n.current)).toEqual([]);
  });

  it('鉴权四屏不进主导航（§2.1 / D-NAV-02）', () => {
    const to = new Set(nav.map((n) => n.to));
    for (const auth of AUTH_PATHS) {
      expect(to.has(auth), `${auth} 不应出现在主导航`).toBe(false);
    }
  });

  it('顶栏主模块恰好 6 个，顺序与 §2.1 一致', () => {
    expect([...new Set(nav.map((n) => n.module))]).toEqual([
      MRP_MODULES.overview,
      MRP_MODULES.prepare,
      MRP_MODULES.demand,
      MRP_MODULES.compute,
      MRP_MODULES.supply,
      MRP_MODULES.system,
    ]); // doc 85b/88：显示序业务优先 ⇒ module 首现顺序随 rail 组序（供应在运算与计划后）
    // doc 88：需求域 4 子项（预测/订单/需求池/采购申请）⇒ 走下拉（不再 ≤3 直达）
  });

  it('下拉分组标题逐字取大类原词（批10 四类）或为空（概览置顶不入类），不自创', () => {
    for (const g of [...new Set(nav.map((n) => n.group))]) {
      if (g === '') continue; // 批10 · doc 100：概览无组头置顶
      expect(Object.values(MRP_GROUPS), `分组「${g}」不在四大类词表里`).toContain(g);
    }
  });

  it('组织与账套归「数据准备」，路径不改（D-NAV-01）', () => {
    expect(nav.find((n) => n.to === '/settings/organizations')?.module).toBe(MRP_MODULES.prepare);
  });

  it('子项 ≥4 走下拉；≤3 直达且落点符合 §2.1', () => {
    const size = (m: string) => nav.filter((n) => n.module === m).length;
    expect(size(MRP_MODULES.prepare)).toBeGreaterThanOrEqual(4);
    expect(size(MRP_MODULES.system)).toBeGreaterThanOrEqual(4);
    for (const m of [MRP_MODULES.overview, MRP_MODULES.supply]) {
      expect(size(m), `${m} 子项应 ≤3 走直达`).toBeLessThanOrEqual(3);
      expect(nav.find((n) => n.module === m)?.to, `${m} 直达落点`).toBe(LANDING[m]);
    }
    // doc 88：需求域与运算域各 4 子项（采购申请/生产订单新增）⇒ 走下拉是主模块行为，不再钉 ≤3
  });

  it('每张屏 ≤2 次点击可达（主模块 1 次 + 直达或下拉子项 1 次）', () => {
    for (const n of nav) {
      const siblings = nav.filter((x) => x.module === n.module);
      const index = siblings.findIndex((x) => x.key === n.key);
      const clicks = siblings.length <= 3 || index === 0 ? 1 : 2;
      expect(clicks, `${n.to} 需要 ${String(clicks)} 次点击`).toBeLessThanOrEqual(2);
    }
  });

  /**
   * 口径变更（用户拍板）：企业版两屏在个人版**照样列出并标「企业版」+ 置灰不可点**，
   * 不再隐式消失 —— 与 key-portal「无权限不隐藏入口」同一口径。
   * 因此个人版的导航覆盖也回到 22/22（doc 78 全页录入 +1 同口径）。
   */
  it('个人版覆盖集合恰缺供应两路由（批8 菜单撤入口，路由保留直链可达）：其余逐条覆盖、企业版屏列出但置灰', () => {
    const personal = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    const to = new Set(personal.map((n) => n.to));
    const uncovered = shellRoutes().filter((r) => !to.has(ROUTE_COVERS[r] ?? r));
    // 批8（doc 98 · PRD V2.29）：供应与库存两屏菜单撤入口——personal 覆盖集合恰缺这两条，
    // 多撤任何第三条都判红；两屏路由保留，直链访问走屏头口径提示（supplyMenuEdition.test 钉）。
    expect(
      [...uncovered].sort(),
      `个人版覆盖缺口（应恰为供应两路由）：${uncovered.join(', ')}`,
    ).toEqual(['/supply/batches', '/supply/inventory']);

    for (const p of ['/integration/erp', '/integration/api']) {
      const locked = personal.find((n) => n.to === p);
      expect(locked, `${p} 必须出现在个人版导航里`).toBeDefined();
      expect(locked!.locked, `${p} 在个人版应置灰不可点`).toBe(true);
      expect(locked!.tag).toBe('企业版');
    }
  });

  it('企业版下这两屏可点（不被 locked 卡住）', () => {
    for (const p of ['/integration/erp', '/integration/api']) {
      expect(nav.find((n) => n.to === p)?.locked).toBeFalsy();
    }
  });

  it('计划结果按前缀高亮，真实 runId 路由也算命中', () => {
    const deep = buildMrpNavItems({
      edition: 'personal',
      currentPath: '/runs/80aefe1054c148f3b1d845e62fa49b1b/plans',
    });
    expect(deep.find((n) => n.to === '/runs/current/plans')?.current).toBe(true);
  });

  it('初始化引导条目仍在（批10 归基础管理类；模块原词全部可达）', () => {
    expect(nav.some((n) => n.group === MRP_GROUPS.foundation && n.key === 'mrp-02')).toBe(true);
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * docs/61 P0-2：任意路径下 `.is-active` 必须 ≤ 1（唯一选中态）
 *
 * 真实视口在 `/runs` 上量到两个实心胶囊（「概览/运算工作台」+「计划结果」），
 * 根因是逐条 `startsWith` 判定互不排斥。这里从 **App.tsx 的路由表**取路径
 * （不手抄清单），逐条跑 `buildMrpNavItems` 断言唯一选中态；
 * 再用旧判定做反向探针，证明这套扫描确实能抓住回归。
 * ───────────────────────────────────────────────────────────────────────── */
/** 参数段换成真实形态，模拟实际访问的路径 */
function samplePaths(path: string): string {
  return path.replace(/:runId/g, '80aefe1054c148f3b1d845e62fa49b1b').replace(/:\w+/g, 'ZZ1');
}

describe('唯一选中态（docs/61 P0-2）', () => {
  /** 参数段换成真实形态，模拟实际访问的路径 */
  function sample(path: string): string {
    return path.replace(/:runId/g, '80aefe1054c148f3b1d845e62fa49b1b').replace(/:\w+/g, 'ZZ1');
  }

  // 路由清单从 App.tsx 实盘（复用上面 shellRoutes），不手抄
  const scanned = [...shellRoutes(), ...shellRoutes().map(sample)];

  it('扫描集非空且含参数化路由（防解析空转假绿）', () => {
    expect(scanned.length).toBeGreaterThan(30);
    expect(scanned.some((p) => /\/[0-9a-f]{32}\//.test(p))).toBe(true);
  });

  it('全路由扫描：每条路径最多一个 current', () => {
    const offenders: string[] = [];
    for (const path of scanned) {
      for (const edition of ['enterprise', 'personal', null] as const) {
        const nav = buildMrpNavItems({ edition, currentPath: path });
        const active = nav.filter((n) => n.current).map((n) => `${n.key}(${n.to})`);
        if (active.length > 1) offenders.push(`${String(edition)} ${path} → ${active.join(' + ')}`);
      }
    }
    expect(offenders, `以下路径出现多重选中：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('关键路径的选中项符合预期（工作台 vs 计划结果不再互抢）', () => {
    const runs = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(runs.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-03-overview']);

    const deep = buildMrpNavItems({
      edition: 'enterprise',
      currentPath: '/runs/80aefe1054c148f3b1d845e62fa49b1b/plans',
    });
    expect(deep.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-04']);

    const literal = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs/current/plans' });
    expect(literal.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-04']);
  });

  it('反向探针：旧判定（逐条 startsWith）在同一路径上确实会多重命中', () => {
    // 复刻修复前的口径：exact 或 startsWith(to + '/')，外加 plans 的特例去掉尾段再比
    const legacyActive = (path: string): string[] => {
      const nav = buildMrpNavItems({ edition: 'enterprise', currentPath: path });
      return nav
        .filter((n) => path === n.to || path.startsWith(`${n.to}/`) || (n.key === 'mrp-04' && path === '/runs'))
        .map((n) => n.key);
    };
    expect(legacyActive('/runs').length).toBeGreaterThan(1);
    // 而新判定在同一批路由上恒为 0/1
    const modern = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(modern.filter((n) => n.current)).toHaveLength(1);
    for (const path of scanned) {
      expect(buildMrpNavItems({ edition: 'enterprise', currentPath: path }).filter((n) => n.current).length)
        .toBeLessThanOrEqual(1);
    }
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * docs/63 P0-1：模块层唯一选中（复测报的「两颗平级胶囊同时 is-active」在这一层）
 * ───────────────────────────────────────────────────────────────────────── */
describe('模块层唯一选中（docs/63 P0-1）', () => {
  /** 与上面同一套路由来源：从 App.tsx 实盘 + 参数段实例化 */
  const scannedPaths = [...shellRoutes(), ...shellRoutes().map(samplePaths)];
  /** 模块层判定走的是 AppShell 真实实现；装配层给的 current 只有一条 */
  function activeModules(path: string): string[] {
    const items = buildMrpNavItems({ edition: 'enterprise', currentPath: path });
    return toModules(items, path).filter((m) => m.active).map((m) => m.name);
  }

  it('组件侧模块视图确实被调用到（防空转）', () => {
    const items = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(toModules(items, '/runs').length).toBe(6);
  });

  it('全路由扫描：模块层 is-active ≤ 1，且子项层 current ≤ 1', () => {
    const offenders: string[] = [];
    const itemOffenders: string[] = [];
    for (const raw of scannedPaths) {
      const items = buildMrpNavItems({ edition: 'enterprise', currentPath: raw });
      const activeModuleCount = toModules(items, raw).filter((m) => m.active).length;
      const activeItemCount = items.filter((i) => i.current).length;
      if (activeModuleCount > 1) offenders.push(`${raw} → ${activeModuleCount} 个模块`);
      if (activeItemCount > 1) itemOffenders.push(`${raw} → ${activeItemCount} 个子项`);
    }
    expect(offenders, `模块层多重高亮：\n${offenders.join('\n')}`).toEqual([]);
    expect(itemOffenders, `子项层多重高亮：\n${itemOffenders.join('\n')}`).toEqual([]);
  });

  it('复测点名的三条路径：只有「概览」或「运算与计划」其一，不同时出现', () => {
    const runs = activeModules('/runs');
    console.log('P0-1 /runs 模块高亮 ->', JSON.stringify(runs));
    expect(runs).toEqual(['概览']);

    const literalPlans = activeModules('/runs/current/plans');
    console.log('P0-1 /runs/current/plans ->', JSON.stringify(literalPlans));
    expect(literalPlans).toEqual(['运算与计划']);

    const realPlans = activeModules('/runs/80aefe1054c148f3b1d845e62fa49b1b/plans');
    console.log('P0-1 真实 runId 计划页 ->', JSON.stringify(realPlans));
    expect(realPlans).toEqual(['运算与计划']);
  });

  it('反向探针：复刻修复前的模块层判定（i.current || startsWith）→ 确实会双高', () => {
    // 修复前 AppShell:112 的口径：每个模块独立判断「自己有没有条目命中」
    const legacyActiveModules = (path: string): string[] => {
      const items = buildMrpNavItems({ edition: 'enterprise', currentPath: path });
      const buckets = new Map<string, typeof items>();
      for (const item of items) {
        const name = item.module ?? '其他';
        if (!buckets.has(name)) buckets.set(name, []);
        buckets.get(name)!.push(item);
      }
      return [...buckets.entries()]
        .filter(([, list]) => list.some((i) => i.current || path === i.to || path.startsWith(`${i.to}/`)))
        .map(([name]) => name);
    };
    expect(legacyActiveModules('/runs').length).toBeGreaterThan(1);
    // 而真实组件实现只剩一颗
    expect(activeModules('/runs')).toHaveLength(1);
  });
});
