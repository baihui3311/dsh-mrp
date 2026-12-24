/*
 * 来源：S02 定稿目录 `src/components/Icon.tsx`（`s02-test-20261214-r3`），**逐字复制**后仅做两处增补。
 * 原件 md5 `f0498f9b9d0835d94b5e25969d23efca`（复制时刻核对，与 S02 源一致）。
 *
 * 为什么它能零依赖进 BHMRP：图标是**手搓的内联 SVG path 常量**（24×24 viewBox、strokeWidth 1.7、
 * stroke=currentColor），**不引任何图标库** —— S02 的 `@hugeicons/*` 与 MRP 全仓的零图标库现状都不受影响，
 * 「零新增依赖」约束在这里天然成立。
 *
 * 仓内增补（只增不改，S02 原有 31 个图标名与 path 一字未动）：
 *   + `calendar`（MRP-09 工作日历）、`box`（MRP-13 库存快照 / MRP-14 供应批次）——
 *     S02 图标集里没有日历与仓储语义，而 MRP 侧栏收起态**只显示图标**，缺图标会让收起态不可用。
 *   + `menu`（三横线汉堡）与 `close`（叉号）—— B5（2026-12-16 · 壳缺口修复批）窄屏导航回退所需：
 *     ≤900px 时 rail 被藏掉，顶栏必须有一颗「打开导航」按钮与抽屉的「关闭」按钮。
 *     改造前 KPT 的内联胶囊壳自带这两颗（`ICON_MENU` 内联 SVG），随 B4 换壳一起消失 → 缺口 ⑥。
 *
 * S02 原件是冻结只读定稿（`FREEZE-20261214.md`），本文件是仓内副本，改动不回写 S02。
 */
export type IconName =
  | 'calendar'
  | 'box'
  | 'menu'
  | 'close'
  | 'home'
  | 'gap'
  | 'review'
  | 'advice'
  | 'intel'
  | 'tasks'
  | 'quality'
  | 'models'
  | 'org'
  | 'design'
  | 'search'
  | 'sun'
  | 'moon'
  | 'bell'
  | 'spark'
  | 'assistant'
  | 'arrow-right'
  | 'layers'
  | 'merge'
  | 'scan'
  | 'globe'
  | 'clock'
  | 'chevron-left'
  | 'chevron-right'
  | 'sliders'
  | 'settings'
  | 'plus'
  | 'paperclip'
  | 'mic'
  | 'lock'
  | 'arrow-up'
  | 'image'
  | 'guide'

const PATHS: Record<IconName, string[]> = {
  /* 仓内增补的两个（见文件头注源）：日历与仓储，沿用原件的 24×24 / 单线几何风格 */
  calendar: ['M5 6h14v14H5z', 'M5 10h14', 'M9 4v4', 'M15 4v4'],
  box: ['M12 3 20 7v10l-8 4-8-4V7z', 'M4 7l8 4 8-4', 'M12 11v10'],
  /* 窄屏导航回退的两颗（B5）：汉堡三横线与关闭叉号，沿用原件 24×24 / 单线几何风格 */
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  close: ['m6 6 12 12', 'm18 6-12 12'],
  guide: [
    'M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z',
    'M14.9 9.1 13.3 13.3 9.1 14.9 10.7 10.7z'
  ],
  home: ['M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z'],
  gap: ['M12 3 2.8 20h18.4z', 'M12 9v5', 'M12 17.2v.1'],
  review: ['M3.5 7.5A3.5 3.5 0 0 1 7 4h10a3.5 3.5 0 0 1 3.5 3.5v9A3.5 3.5 0 0 1 17 20H7a3.5 3.5 0 0 1-3.5-3.5z', 'm8 12 2.6 2.6 5.4-5.9'],
  advice: ['m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'm18.6 15 .7 1.7 1.7.7-1.7.7-.7 1.7-.7-1.7-1.7-.7 1.7-.7z'],
  intel: ['M4 19V5', 'M4 19h16', 'm7 15 4-4 3 2.5L20 7'],
  tasks: ['M9 6h11M9 12h11M9 18h11', 'm3.5 6 .8.8L5.8 5', 'm3.5 12 .8.8 1.5-1.8', 'm3.5 18 .8.8 1.5-1.8'],
  quality: ['M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6z', 'm9 12 2 2 4-4'],
  models: ['M7 7h10v10H7z', 'M10 10h4v4h-4z', 'M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4'],
  org: ['M9 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', 'M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6', 'M16 5.5a3 3 0 0 1 0 7', 'M18 14.5c2 .8 3 2.6 3 5.5'],
  design: ['M12 3a9 9 0 0 0 0 18h1.2a2 2 0 0 0 0-4H12a2 2 0 0 1 0-4h5a4 4 0 0 0 4-4c0-3.3-4-6-9-6z', 'M7.5 10h.1', 'M10 7h.1', 'M14 7h.1'],
  search: ['M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z', 'm16 16 4 4'],
  sun: ['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', 'M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19'],
  moon: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'],
  bell: ['M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6', 'M10 20a2 2 0 0 0 4 0'],
  spark: ['m12 6 1.7 4.3L18 12l-4.3 1.7L12 18l-1.7-4.3L6 12l4.3-1.7z'],
  assistant: ['M4 5h16v11H9l-5 4z', 'M9 10.5h.01', 'M12.5 10.5h.01', 'M16 10.5h.01'],
  'arrow-right': ['M5 12h14', 'm14 7 5 5-5 5'],
  layers: ['m12 3 9 5-9 5-9-5z', 'm3 12 9 5 9-5', 'm3 16 9 5 9-5'],
  merge: ['M4 5h4l4 7 4-7h4', 'M4 19h4l4-7', 'm16 16 4 3-4 3'],
  scan: ['M4 9V5a1 1 0 0 1 1-1h4', 'M20 9V5a1 1 0 0 0-1-1h-4', 'M4 15v4a1 1 0 0 0 1 1h4', 'M20 15v4a1 1 0 0 1-1 1h-4', 'M4 12h16'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c3 3 3 15 0 18', 'M12 3c-3 3-3 15 0 18'],
  clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7.5v5l3.2 1.9'],
  'chevron-left': ['m15 5-7 7 7 7'],
  'chevron-right': ['m9 5 7 7-7 7'],
  sliders: ['M4 6h6', 'M14 6h6', 'M12 4v4', 'M4 12h10', 'M18 12h2', 'M16 10v4', 'M4 18h3', 'M11 18h9', 'M9 16v4'],
  plus: ['M12 5v14', 'M5 12h14'],
  paperclip: ['M9 12.5l6-6a3 3 0 0 1 4.2 4.2l-7.7 7.7a5 5 0 0 1-7.1-7.1l7.2-7.2'],
  mic: ['M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z', 'M5 11a7 7 0 0 0 14 0', 'M12 18v3'],
  lock: ['M6 10V7a6 6 0 0 1 12 0v3', 'M5 10h14v10H5z', 'M12 14v3'],
  'arrow-up': ['M12 20V4', 'm5 11 7-7 7 7'],
  image: ['M4 5h16v14H4z', 'm4 15 4.5-4.5 4 4L16 11l4 4', 'M9 9h.1'],
  settings: [
    'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5',
    'M12 3v2.4', 'M12 18.6V21', 'M3 12h2.4', 'M18.6 12H21',
    'M5.6 5.6l1.7 1.7', 'M16.7 16.7l1.7 1.7', 'M18.4 5.6l-1.7 1.7', 'M7.3 16.7l-1.7 1.7'
  ]
}

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name].map((path) => <path key={path} d={path} />)}
    </svg>
  )
}
