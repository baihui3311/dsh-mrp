/**
 * @mrp/ui 出口。
 *
 * 分三层：
 *  ① i18n 包装层（`./i18n`）—— 业务代码**优先**从这里引用，拿到中文文案与 aria；
 *  ② 业务组件（`./components`）—— AppShell / PageHeader / TabbedSections / LicenseBanner 等；
 *  ③ 基础原语（直接转出 vendor）—— 无硬编码英文的纯结构件，可直接用。
 *
 * vendor 目录只读：收编后未做任何源码修改，样式覆盖统一在 `styles/overrides.css`。
 */

/* ── ① i18n 包装层 ── */
export * from './i18n';

/* ── ② 业务组件 ── */
export * from './components/AppShell';
export * from './components/navEdition';
export * from './components/featureGate';
export * from './components/shellSignal';
// 导航当前态的唯一匹配规则（docs/63，装配层与渲染层共用一份）
export * from './components/navMatch';
export * from './components/PageHeader';
export * from './components/TabbedSections';
export * from './components/DetailDrawer';
export * from './components/FilterBar';
export * from './components/ExportButton';
export * from './components/StatusBadge';
export * from './components/LicenseBanner';
export * from './components/DataState';
export * from './components/LicenseErrorState';
export * from './components/businessCopy';

/* ── ③ 基础原语（vendor 只读转出） ── */
export { Button, type ButtonProps } from './vendor/kevinui/button';
export { Badge, type BadgeProps, type BadgeTone } from './vendor/kevinui/badge';
export { Card, CardHeader, CardContent, type CardProps } from './vendor/kevinui/card';
export { AssistantHomeScreen, type AssistantHomeScreenProps } from './vendor/kevinui/assistant-home';
export { AssistantOverviewScreen, type AssistantOverviewScreenProps } from './vendor/kevinui/assistant-overview';
export { Checkbox, type CheckboxProps } from './vendor/kevinui/checkbox';
export { Dialog, AlertDialog, type DialogProps } from './vendor/kevinui/dialog';
export { EmptyState, type EmptyStateProps } from './vendor/kevinui/empty-state';
export { IconButton, type IconButtonProps } from './vendor/kevinui/icon-button';
export { NumberInput, type NumberInputProps } from './vendor/kevinui/number-input';
export { SegmentedControl, type SegmentedControlProps, type SegmentOption } from './vendor/kevinui/segmented-control';
export { Select, type SelectProps } from './i18n/wrappers/Select';
export type { SelectOption } from './vendor/kevinui/select';
export { Skeleton, type SkeletonProps } from './vendor/kevinui/skeleton';
export { Switch, type SwitchProps } from './vendor/kevinui/switch';
export { TextArea, type TextAreaProps } from './vendor/kevinui/text-area';
export { FrostCloud, type FrostCloudProps } from './vendor/kevinui/frost-cloud';

/* ── 数据形态类型（组件本体走 i18n 包装层，此处只补类型） ── */
export type { DataColumn, DataRow, TagTone } from './vendor/kevinui/data-table';
export type { Step, StepContext, StepErrors } from './vendor/kevinui/stepper-form';
export type { UploadItem, UploadStatus } from './vendor/kevinui/dropzone';
export type { Dimension, Measure, BreakdownRecord } from './vendor/kevinui/breakdown-chart';
export type { BreakdownItem, BreakdownPeriod } from './vendor/kevinui/compact-breakdown';

/* ── 收编的 kevinui-screens 标准件 ── */
export {
  KevinuiScreenShell,
  type KevinuiScreenShellProps,
} from './vendor/kevinui-screens/kevinui-screen-shell';
export { KevinuiPanel, type KevinuiPanelProps } from './vendor/kevinui-screens/kevinui-panel';
export {
  KevinuiDetailDrawer,
  type KevinuiDetailDrawerProps,
  type KevinuiDetailItem,
} from './vendor/kevinui-screens/kevinui-detail-drawer';

export * from './components/orgTime';
