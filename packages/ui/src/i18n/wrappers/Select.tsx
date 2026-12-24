/** Select i18n 包装层 —— vendor 默认占位 `Choose…` 中文化为「请选择」（不改 vendor 源码）。 */
import { Select as VendorSelect, type SelectProps } from '../../vendor/kevinui/select';

export type { SelectProps };

export function Select(props: SelectProps) {
  return <VendorSelect {...props} placeholder={props.placeholder ?? '请选择'} />;
}
