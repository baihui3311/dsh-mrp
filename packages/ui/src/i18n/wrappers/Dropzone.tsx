/** Dropzone i18n 包装层 —— 默认提示走中文；库内 "Files" / "Any file" 等由 LocaleScope 替换。 */
import { Dropzone as VendorDropzone, type DropzoneProps } from '../../vendor/kevinui/dropzone';
import { LocaleScope } from '../LocaleScope';

export type { DropzoneProps };

export function Dropzone(props: DropzoneProps) {
  return (
    <LocaleScope>
      <VendorDropzone hint="拖拽文件到此处，或点击选择文件" {...props} />
    </LocaleScope>
  );
}
