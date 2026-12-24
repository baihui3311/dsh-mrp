/** 筛选条 —— 复用收编的 `kevinui-filter-bar` 标准件；筛选行去 label。 */
import {
  KevinuiFilterBar,
  type KevinuiFilterBarProps,
  type KevinuiFilterField,
} from '../vendor/kevinui-screens/kevinui-filter-bar';

export type { KevinuiFilterBarProps, KevinuiFilterField };

export function FilterBar(props: KevinuiFilterBarProps) {
  return <KevinuiFilterBar {...props} />;
}
