/**
 * docs/89 · C-5 · **企业版专属入口的跨线统一字段口径**。
 *
 * 落位说明：放在 `packages/ui` 而不是 `packages/core` —— 这是**界面层**的概念（导航项的版本门禁标记），
 * 而滚动线的前端**已经 alias 了 `@mrp/ui/components/*`**（`rolling/apps/preview/vite.config.ts`），
 * 因此两线都能以**深路径**引用本文件（纯 `.ts`，无 JSX，滚动线的 Node 侧测试也能直接 import），
 * **不需要给滚动线新增依赖、不需要改它的 vite 配置**（改配置会触发 4321 的 dev server 自动重启）。
 *
 * 改造前两套机制（14 号清单 C-5）：
 *  - MRP 线：`NavItem.locked`（布尔）+ `NavItem.tag`（版本标签文案）；
 *  - 滚动线：`NavItem.enterpriseOnly`（布尔）。
 * 同一个概念两个字段名、两套渲染路径 → 12 号清单 §4.2「授权一个 feature → 界面置灰标企业版」
 * 时跨线无法复用。
 *
 * **统一口径**：门禁标记用 **`enterpriseOnly`（布尔）** —— 两线共用本模块的类型与判定；
 * 版本标签文案用常量 `EDITION_TAG_ENTERPRISE`（两线同一份，不再各写一个「企业版」字面量）。
 *
 * 判定口径（沿用 docs/58「入口不隐式消失」+ docs/60「许可未取到不置灰」）：
 *  - `enterpriseOnly` 为真 → **个人版**下置灰不可点并标「企业版」；
 *  - `edition === 'enterprise'` → 放行（可点）；
 *  - `edition` 为 null / undefined（许可快照还没到）→ **不置灰**（宁可让人看到一次诚实空态，
 *    也不要把可用功能误关 —— 与 `screens/src/mrp/editionGate.tsx` 的 `isEnterpriseOnlyRoute` 同口径）。
 */
export interface EditionGatedNavItem {
  /**
   * 企业版专属入口：个人版**列出但置灰不可点**（入口不隐式消失，docs/58）。
   * 跨线统一字段名 —— MRP 线与滚动线都用它。
   */
  readonly enterpriseOnly?: boolean;
  /** 版本标签文案（缺省用 `EDITION_TAG_ENTERPRISE`） */
  readonly editionTag?: string;
}

/** 版本门禁标签文案（两线同一份；不再各写一个「企业版」字面量） */
export const EDITION_TAG_ENTERPRISE = '企业版';

/**
 * 许可版本的**唯一显示映射**（docs/95 · item 25）：
 * 枚举值 `personal` / `enterprise` 不变（契约与服务端判定不动），仅显示层把 `personal` 呈现为「标准版」。
 * 各屏 StatCard / 副标题与 `LicenseErrorState` 错误漏斗统一引用 `editionDisplayName`，不再散落三元表达式。
 */
export const EDITION_DISPLAY_NAME: Readonly<Record<'personal' | 'enterprise', string>> = {
  personal: '标准版',
  enterprise: EDITION_TAG_ENTERPRISE,
};

/**
 * 许可版本 → 用户可见显示名。
 * 未知 / 未取到 / 空串 / 其它值一律返回 `'当前许可'`（不猜成某一档，也不把原始枚举裸抛给用户）。
 */
export function editionDisplayName(edition: string | null | undefined): string {
  if (edition === 'personal' || edition === 'enterprise') return EDITION_DISPLAY_NAME[edition];
  return '当前许可';
}

/** 是否标记为企业版专属（与许可版本无关；字段口径的唯一判定点） */
export function isEnterpriseOnly(item: { readonly enterpriseOnly?: boolean }): boolean {
  return item.enterpriseOnly === true;
}

/**
 * 是否处于版本门禁（置灰不可点）。
 *
 * @param item 导航项（只需 `enterpriseOnly`）
 * @param edition 当前许可版本；null / undefined = 尚未取到 → **不置灰**
 */
export function isEditionGated(
  item: { readonly enterpriseOnly?: boolean },
  edition: string | null | undefined,
): boolean {
  if (!isEnterpriseOnly(item)) return false;
  if (edition === null || edition === undefined) return false;
  return edition !== 'enterprise';
}

/** 门禁项的版本标签文案（缺省「企业版」） */
export function editionTagOf(
  item: { readonly editionTag?: string },
  fallback: string = EDITION_TAG_ENTERPRISE,
): string {
  return typeof item.editionTag === 'string' && item.editionTag !== '' ? item.editionTag : fallback;
}
