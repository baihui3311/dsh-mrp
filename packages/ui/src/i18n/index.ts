/**
 * i18n 包装层出口 —— 业务代码一律从这里引用组件，**不直接引用 vendor**。
 * 语言包本轮只交付中文与回退逻辑（`10` 章 §2.5：多语言完整交付不在本轮范围）。
 */
export { LocaleScope, type LocaleScopeProps } from './LocaleScope';
export {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  LOCALE_LABEL,
  MESSAGES,
  translate,
  coverage,
  isSupportedLocale,
  type LocaleCode,
  type MessageKey,
} from './locales';
export { LocaleProvider, useLocale, type LocaleProviderProps, type LocaleContextValue } from './LocaleProvider';
export {
  ZH_CN_ARIA,
  ZH_CN_PREFIX,
  ZH_CN_TEXT,
  LITERAL_REPLACE,
  LOGIN_COPY,
  t,
  aria,
  type LocaleKey,
} from './messages';

export { StepperForm, type StepperFormProps } from './wrappers/StepperForm';
export { Dropzone, type DropzoneProps } from './wrappers/Dropzone';
export { DataTable, type DataTableProps } from './wrappers/DataTable';
export { Pagination, type PaginationProps } from './wrappers/Pagination';
export { BreakdownChart, type BreakdownChartProps } from './wrappers/BreakdownChart';
export { CompactBreakdown, type CompactBreakdownProps } from './wrappers/CompactBreakdown';
export { TextField, type TextFieldProps } from './wrappers/TextField';
export { Select, type SelectProps } from './wrappers/Select';
export { StatCard, type StatCardProps } from './wrappers/StatCard';
export {
  KevinuiLogin,
  type KevinuiLoginProps,
  type KevinuiLoginValues,
} from './wrappers/KevinuiLogin';
export { AIAnswer, type AIAnswerProps } from './wrappers/AIAnswer';
