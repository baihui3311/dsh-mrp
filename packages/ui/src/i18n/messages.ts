/**
 * 中文语言包 —— 覆盖库内硬编码英文（改造报告遗留项 6 / 19 / 20）。
 *
 * 硬约束：**不改 vendor 组件源码**。库内文案分两类：
 *  ① prop 驱动（如 StepperForm 的 submitLabel、Dropzone 的 hint）→ 由 wrapper 传中文；
 *  ② 库内硬编码（如 Pagination 的 "Rows per page"、Login 的 "WELCOME BACK"）
 *     → 由 `LocaleScope` 在 DOM 层按本词典替换可见文案与 aria-label。
 *
 * 本轮只交付中文包与回退逻辑（`10` 章 §2.5：多语言完整交付不在本轮范围）。
 */

/** 库内硬编码英文 → 中文。只收录「可见文案」与 aria-label，不含字体名、按键名、图标名。 */
export const ZH_CN_TEXT: Readonly<Record<string, string>> = {
  /* ── 英文占位 / 下拉默认文案（UX S0：vendor 默认英文不上屏） ── */
  'Choose…': '请选择',
  'Select…': '请选择',
  'Search…': '搜索…',
  'Pick a date': '选择日期',
  'No results': '无匹配结果',
  'name@company.com': '请输入内容',
  'Everything is saved. You can change it any time.': '已全部保存，可随时修改。',

  /* ── stepper-form ── */
  Continue: '继续',
  Finish: '完成',
  'Check this step': '请检查本步骤',
  'All done': '全部完成',
  'All set': '已就绪',
  'Add another': '再添加一项',
  'Already on the list': '已在列表中',
  Optional: '可选',

  /* ── dropzone ── */
  Files: '文件',
  'Any file': '任意文件',
  'Upload failed': '上传失败',
  'Connection lost': '连接中断',

  /* ── data-table ── */
  'No rows yet': '暂无数据',
  Untitled: '未命名',
  'Select all rows': '全选所有行',
  'Add row': '添加行',
  'Double-click a cell to edit': '双击单元格编辑',
  Delete: '删除',
  Clear: '清空',
  of: '共',

  /* ── pagination ── */
  Pagination: '分页',
  'Rows per page': '每页行数',

  /* ── breakdown-chart ── */
  Measure: '度量',
  Segment: '分段',
  Slice: '切片',
  None: '无',

  /* ── compact-breakdown ── */
  Breakdown: '构成',
  Largest: '最大',
  Total: '合计',

  /* ── text-field ── */
  Copy: '复制',
  Copied: '已复制',
  'Show password': '显示密码',
  'Hide password': '隐藏密码',

  /* ── kevinui-login（遗留项 19） ──
     item 37：vendor 登录卡 h2 已是「欢迎回来」，kicker `WELCOME BACK` 若也译「欢迎回来」
     会出现两遍。此处改译为「本地账号登录」（中文口径、非空，且不与 h2 重复）。 */
  'WELCOME BACK': '本地账号登录',
  'Digital Manufacturing': 'BHMRP 物料需求计划',
  KevinUI: 'BHMRP',

  /* ── ai-answer ── */
  Answer: '回答',
  Related: '相关',
  Writing: '生成中',
  Stopped: '已停止',
  'Copy answer': '复制回答',
  'Thanks for the feedback': '感谢反馈',
  'Not accurate': '不准确',
  'Out of date': '已过时',
  'Too long': '过长',
  'Wrong source': '来源有误',
};

/** aria-label 词典（与可见文案分开，避免误替换 title 文本） */
export const ZH_CN_ARIA: Readonly<Record<string, string>> = {
  /* stepper-form */
  Progress: '进度',
  Added: '已添加',
  /* select / combobox / date-picker */
  Selected: '已选',
  'Open list': '展开列表',
  'Close list': '收起列表',
  'Previous month': '上个月',
  'Next month': '下个月',
  /* dropzone */
  Uploads: '上传',
  Uploaded: '已上传',
  /* pagination */
  'Next page': '下一页',
  'Previous page': '上一页',
  Pagination: '分页',
  /* text-field / data-table 动态 aria */
  Clear: '清空',
  Copy: '复制',
  Copied: '已复制',
  'Show password': '显示密码',
  'Hide password': '隐藏密码',
  'Select all rows': '全选所有行',
  /* compact-breakdown */
  Period: '周期',
  /* ai-answer */
  Sources: '来源',
  Regenerate: '重新生成',
  'Good answer': '回答有帮助',
  'Bad answer': '回答没帮助',
};

/** 前缀型文案（如 "Answered in 3s"）→ 按前缀匹配后拼接 */
export const ZH_CN_PREFIX: ReadonlyArray<readonly [string, string]> = [
  ['Answered in ', '用时 '],
];

/**
 * 字面量覆盖（与语言无关，优先级最高）—— 用于库内**硬编码的中文**也必须改口径的场景。
 * 依据：改造报告遗留项 19 的 6 类固定文案。
 */
export const LITERAL_REPLACE: Readonly<Record<string, string>> = {
  /* 遗留项 19：BHMRP 是本地账号体系，不是「工号或手机号」 */
  '请输入工号或手机号': '请输入账号',
  /* 遗留项 19：BHMRP 不是演示环境 */
  '演示环境：请联系系统管理员重置密码。': '请联系系统管理员重置密码。',
  '© 2026 BHMRP. All rights reserved.': '© 2026 BHMRP 保留所有权利',
  '. All rights reserved.': ' 保留所有权利',
  '演示登录成功，可接入真实认证接口。': '登录成功。',
  /* 遗留项 19：「企业级安全防护」不适用于本地部署口径 */
  企业级安全防护: '本地部署 · 单机运行',
  /* 本地部署走 127.0.0.1，「传输全程加密」不成立，属不可核实文案 */
  '传输全程加密，登录行为安全审计': '数据保存在本机 · 登录行为写入本地审计',
};

/** 遗留项 19：登录页固定文案口径（BHMRP 不是演示环境；本地账号体系） */
export const LOGIN_COPY = {
  /** 账号 placeholder：BHMRP 是本地账号体系，不用「工号或手机号」 */
  accountPlaceholder: '请输入账号',
  passwordPlaceholder: '请输入密码',
  accountLabel: '账号',
  passwordLabel: '密码',
  rememberLabel: '记住登录状态',
  forgotLabel: '忘记密码？',
  submitLabel: '登录',
  submittingLabel: '登录中…',
  /** 遗留项 19：BHMRP 不是演示环境，不得出现「演示环境：请联系系统管理员重置密码」 */
  forgotHint: '请联系系统管理员重置密码。',
  /** 遗留项 19：「企业级安全防护」不适用于本地部署口径 */
  securityNote: '本地部署 · 数据保存在本机',
  /** 遗留项 19：密码最少 6 位（原库为 10 位） */
  passwordMinLength: 6,
} as const;

export type LocaleKey = keyof typeof ZH_CN_TEXT;

/**
 * 遗留项 19 现状核对：库内 `kevinui-login` 的密码校验已是 `password.length < 6`，
 * 与本轮口径「密码最少 6 位」一致，**无需包装层再改**（原报告记的 10 位已不成立）。
 */

/** 回退逻辑：查不到 key 时原样返回，绝不抛错、绝不返回空串 */
export function t(key: string): string {
  return ZH_CN_TEXT[key] ?? key;
}

export function aria(key: string): string {
  return ZH_CN_ARIA[key] ?? key;
}
