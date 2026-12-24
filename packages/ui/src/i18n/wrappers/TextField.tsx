/** TextField i18n 包装层 —— 库内 "Optional" / "Copy" / "Copied" / aria "Clear" 等由 LocaleScope 替换。 */
import { TextField as VendorTextField, type TextFieldProps } from '../../vendor/kevinui/text-field';
import { LocaleScope } from '../LocaleScope';

export type { TextFieldProps };

export function TextField(props: TextFieldProps) {
  return (
    <LocaleScope>
      <VendorTextField {...props} />
    </LocaleScope>
  );
}
