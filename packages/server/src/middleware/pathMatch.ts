/**
 * 路径规则匹配器 —— `roleGuard` 与 `licenseGuard` **共用同一份语义**（docs/82）。
 *
 * ## 为什么必须共用
 *
 * 此前两个守卫各写了一份匹配器，语义**不一致**：
 * - `roleGuard.ts` 的 `matchPath` 支持 `{param}` 参数段与 `{param}:suffix`；
 * - `licenseGuard.ts` 的 `matchesPath` 只支持「尾部 `*` 前缀匹配」与「完全相等」。
 *
 * 后果（真实点击 + 悬空规则机检抓出）：`licenseRules.ts` 登记的
 * `DELETE /api/v1/integration/api/tokens/{id}` → `open-api` 对真实请求路径
 * （如 `/api/v1/integration/api/tokens/OATKN-3f04…`）**永不命中** —— 功能位中间件闸
 * 成了一条静默失效的死规则。这类「规则写了但接口根本不匹配」在本仓已反复出现，
 * 根因就是**两份匹配实现分叉**，所以这里收敛成唯一一份。
 *
 * ## 语义（与 roleGuard 原实现逐字一致，未新增能力）
 *
 * 1. 完全相等 → 命中；
 * 2. 规则以 `*` 结尾且不含 `{` → 前缀匹配（去掉尾部 `*`）；
 * 3. 按 `/` 分段：段为 `{param}` 或裸 `*` → 匹配单个非空段；
 *    `{param}:suffix` → 参数段 + 固定后缀（如 `{id}:confirm`）；
 * 4. 其余段按字面量精确匹配（正则元字符转义）。
 */

/** 把规则段转成正则片段；非参数段返回转义后的字面量 */
function segmentToSource(segment: string): string {
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `{param}` 或裸 `*` 都当作单段通配，可带固定后缀（如 `{id}:confirm`）
  const matched = /^(?:\{[^}]+\}|\*)(.*)$/.exec(segment);
  if (!matched) return escape(segment);
  return `([^/]+?)${escape(matched[1] ?? '')}`;
}

/**
 * 规则 `rule` 是否命中请求路径 `path`。
 * 首命中为准（调用方用 `find`），因此**更具体的规则要排在前面**。
 */
export function matchPath(rule: string, path: string): boolean {
  if (rule === path) return true;
  if (rule.endsWith('*') && !rule.includes('{')) return path.startsWith(rule.slice(0, -1));

  const source = rule.split('/').map(segmentToSource).join('/');
  return new RegExp(`^${source}$`).test(path);
}
