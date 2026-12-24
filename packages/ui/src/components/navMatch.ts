/**
 * 导航当前态的**唯一匹配规则**（docs/63）。
 *
 * ## 为什么抽出来
 *
 * 上一轮（docs/61 P0-2）只在装配侧（`MRP05AppShell.buildMrpNavItems`）实现了
 * 「段归一化 + 最长段匹配唯一胜出」，而 `AppShell.tsx:112` 的**模块层**仍是自己一套
 * `item.current || isOnPath(item, path)`（精确相等或 `startsWith(to + '/')`）。
 * 真实视口复测因此仍然看到两颗平级模块胶囊同时 `is-active`：
 * 「概览」与「运算与计划」两个模块里都有 `to = '/runs'` 的条目，
 * 同一条路径被两个模块各自前缀命中 → 双高。
 *
 * 规则只留一份在这里，装配层与渲染层都调它，避免再各写一套而互相打架。
 *
 * ## 规则（可推导，不含任何具体路径的特例名单）
 * 1. **段归一化**：按 `/` 切段并丢掉空段；
 *    `current` 与真实 id 段（16 位以上十六进制）在路由里是**同一个参数位**
 *    （`/runs/:runId/plans` ↔ 链接里的 `/runs/current/plans`），统一压成占位段 `*`；
 * 2. **命中**：条目的段序列是路径段序列的前缀（含全等），`*` 匹配任意单段；
 * 3. **唯一**：所有命中条目里取**段数最多**的那一个；段数相同按声明顺序取第一个。
 *    段数最多 = 最具体的路由，因此「工作台 runs」与「计划结果 runs/占位段/plans」两条规则
 *    在 /runs 上只会命中前者，在 /runs/&lt;真实 id&gt;/plans 上只会命中后者。
 */

export interface NavMatchable {
  readonly key: string;
  readonly to: string;
}

/** 占位段（参数位） */
export const NAV_WILDCARD_SEGMENT = '*';

/** 段归一化：`current` / 长十六进制段 → 占位段 */
export function normalizePathSegments(path: string): string[] {
  return path
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) =>
      segment === 'current' || /^[0-9a-f]{16,}$/i.test(segment) ? NAV_WILDCARD_SEGMENT : segment,
    );
}

/** `matchPaths` 是可选字段（老条目没有），取 `to` + 等价入口路径 */
function itemPatterns(item: NavMatchable): string[] {
  const extras = (item as { readonly matchPaths?: readonly string[] }).matchPaths ?? [];
  return [item.to, ...extras];
}

/** 单条路径形状的命中判定（段前缀 + 占位段匹配） */
function patternMatchesPath(patternPath: string, currentPath: string): number | null {
  const pattern = normalizePathSegments(patternPath);
  const path = normalizePathSegments(currentPath);
  // **根路由只精确匹配根路径**：空模式的 `every` 恒真，会把「未命中的任何页面」都判成命中，
  // 于是鉴权屏的 `routeTitles` 面包屑被根条目抢走（doc 68 加助手段前先钉这条）
  if (pattern.length === 0) return path.length === 0 ? 0 : null;
  if (pattern.length > path.length) return null;
  const hit = pattern.every((segment, index) => segment === path[index] || segment === NAV_WILDCARD_SEGMENT);
  return hit ? pattern.length : null;
}

/** 条目是否命中路径（任一形状命中即命中） */
export function navItemMatchesPath(item: NavMatchable, currentPath: string): boolean {
  return itemMatchDepth(item, currentPath) !== null;
}

/** 命中深度（取该条目所有形状里**命中的最深**一条）；未命中返回 null */
export function itemMatchDepth(item: NavMatchable, currentPath: string): number | null {
  let best: number | null = null;
  for (const patternPath of itemPatterns(item)) {
    const depth = patternMatchesPath(patternPath, currentPath);
    if (depth !== null && (best === null || depth > best)) best = depth;
  }
  return best;
}

/**
 * 找出**唯一**胜出条目：段数最多者，段数相同取声明顺序在前者。
 * 没有命中返回 null（例如尚未导航到任何已知路由）。
 */
export function findActiveNavItem<T extends NavMatchable>(
  items: readonly T[],
  currentPath: string,
): T | null {
  let winner: T | null = null;
  let winnerDepth = -1;
  for (const item of items) {
    const depth = itemMatchDepth(item, currentPath);
    if (depth === null) continue;
    if (depth > winnerDepth) {
      winner = item;
      winnerDepth = depth;
    }
  }
  return winner;
}
