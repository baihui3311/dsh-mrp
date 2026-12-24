/**
 * 语言包注册表 —— P-02 多语言（PRD 1.4「多时区 / 多语言两版原生支持」）。
 *
 * 口径：
 *  - **中文为基线**，覆盖界面全部可见文案。
 *  - 其它语言本轮只留**骨架与回退逻辑**：查不到键时回退到中文，**绝不报错、绝不显示空白**。
 *  - 库内硬编码英文（改造报告遗留项 6/19/20）由 `LocaleScope` 按 `ZH_CN_TEXT` 在 DOM 层替换，
 *    那部分不随界面语言切换（本轮范围）。
 */

export type LocaleCode = 'zh-CN' | 'zh-TW' | 'en-US';

export const SUPPORTED_LOCALES: readonly LocaleCode[] = ['zh-CN', 'zh-TW', 'en-US'];
export const DEFAULT_LOCALE: LocaleCode = 'zh-CN';

export const LOCALE_LABEL: Readonly<Record<LocaleCode, string>> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  'en-US': 'English',
};

/** 界面文案键（覆盖导航、通用动作、状态与各屏标题） */
export type MessageKey =
  | 'app.name'
  | 'nav.setup'
  | 'nav.runs'
  | 'nav.plans'
  | 'nav.license'
  | 'nav.activate'
  | 'nav.transfer'
  | 'nav.master'
  | 'nav.demand'
  | 'nav.supply'
  | 'nav.ai'
  | 'nav.integration'
  | 'nav.settings'
  | 'action.export'
  | 'action.backup'
  | 'action.logout'
  | 'action.confirm'
  | 'action.cancel'
  | 'action.save'
  | 'action.search'
  | 'action.reload'
  | 'state.empty'
  | 'state.loading'
  | 'state.error'
  | 'state.unavailable'
  | 'state.readonly'
  | 'label.organization'
  | 'label.language'
  | 'label.timezone'
  | 'label.status'
  | 'label.total'
  | 'screen.materials'
  | 'screen.bom'
  | 'screen.partners'
  | 'screen.calendar'
  | 'screen.forecasts'
  | 'screen.orders'
  | 'screen.pool'
  | 'screen.inventory'
  | 'screen.batches'
  | 'screen.organizations'
  | 'screen.locale'
  | 'screen.users'
  | 'screen.audit'
  | 'screen.license';

/** 中文基线语言包（完整） */
const ZH_CN: Readonly<Record<MessageKey, string>> = {
  'app.name': 'BHMRP',
  'nav.setup': '初始化引导',
  'nav.runs': '运算',
  'nav.plans': '计划结果',
  'nav.license': '许可状态',
  'nav.activate': 'key 激活与续期',
  'nav.transfer': '换机申请',
  'nav.master': '主数据',
  'nav.demand': '需求管理',
  'nav.supply': '供应与库存',
  'nav.ai': 'AI 与 MCP',
  'nav.integration': '集成',
  'nav.settings': '系统设置',
  'action.export': '导出',
  'action.backup': '备份',
  'action.logout': '登出',
  'action.confirm': '确认',
  'action.cancel': '取消',
  'action.save': '保存',
  'action.search': '查询',
  'action.reload': '重新加载',
  'state.empty': '暂无数据',
  'state.loading': '加载中',
  'state.error': '接口返回错误',
  'state.unavailable': '服务不可用',
  'state.readonly': '只读模式',
  'label.organization': '组织',
  'label.language': '界面语言',
  'label.timezone': '时区',
  'label.status': '状态',
  'label.total': '合计',
  'screen.materials': '物料档案',
  'screen.bom': 'BOM',
  'screen.partners': '供应商与客户',
  'screen.calendar': '工作日历',
  'screen.forecasts': '预测导入',
  'screen.orders': '销售订单',
  'screen.pool': '需求池与冲销',
  'screen.inventory': '库存快照与在途',
  'screen.batches': '供应批次与在制',
  'screen.organizations': '组织',
  'screen.locale': '语言与区域',
  'screen.users': '用户与权限',
  'screen.audit': '审计与备份',
  'screen.license': '许可与版本',
};

/**
 * 英文骨架 —— 本轮**只覆盖导航与通用动作**，其余键缺失时回退中文。
 * 这样「缺语言回退默认语言而不是显示空白」（PRD 5.2.2）。
 */
const EN_US: Partial<Record<MessageKey, string>> = {
  'app.name': 'BHMRP',
  'nav.setup': 'Setup Guide',
  'nav.runs': 'MRP Runs',
  'nav.plans': 'Plan Results',
  'nav.license': 'License Status',
  'nav.activate': 'Key Activation',
  'nav.transfer': 'Machine Transfer',
  'nav.master': 'Master Data',
  'nav.demand': 'Demand',
  'nav.supply': 'Supply & Inventory',
  'nav.ai': 'AI & MCP',
  'nav.integration': 'Integration',
  'nav.settings': 'Settings',
  'action.export': 'Export',
  'action.backup': 'Backup',
  'action.logout': 'Sign out',
  'action.confirm': 'Confirm',
  'action.cancel': 'Cancel',
  'action.save': 'Save',
  'action.search': 'Search',
  'action.reload': 'Reload',
  'state.empty': 'No data',
  'state.loading': 'Loading',
  'state.error': 'Request failed',
  'state.unavailable': 'Service unavailable',
  'state.readonly': 'Read-only',
  'label.organization': 'Organization',
  'label.language': 'Language',
  'label.timezone': 'Time zone',
  'label.status': 'Status',
  'label.total': 'Total',
};

/** 繁中骨架 —— 本轮为空，全部回退中文 */
const ZH_TW: Partial<Record<MessageKey, string>> = {};

export const MESSAGES: Readonly<Record<LocaleCode, Partial<Record<MessageKey, string>>>> = {
  'zh-CN': ZH_CN,
  'zh-TW': ZH_TW,
  'en-US': EN_US,
};

/**
 * 取文案。
 * 回退链：当前语言 → 中文基线 → **键名本身**（绝不返回空串、绝不抛错）。
 */
export function translate(locale: LocaleCode, key: MessageKey): string {
  const pack = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
  return pack[key] ?? ZH_CN[key] ?? key;
}

/** 该语言包的覆盖数（界面展示用） */
export function coverage(locale: LocaleCode): { covered: number; total: number } {
  const total = Object.keys(ZH_CN).length;
  const covered = Object.keys(MESSAGES[locale] ?? {}).length;
  return { covered, total };
}

export function isSupportedLocale(value: unknown): value is LocaleCode {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}
