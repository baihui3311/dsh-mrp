/**
 * 导出按钮 —— 只读降级下**导出始终可用**（`05` §1.3 / D-AUTH-01：数据可拿走）。
 * 只读态只禁用写操作，不禁用导出与备份。
 */
import { Button } from '../vendor/kevinui/button';

export interface ExportButtonProps {
  readonly label?: string;
  readonly disabled?: boolean;
  readonly onExport: () => void;
}

export function ExportButton({ label = '导出', disabled = false, onExport }: ExportButtonProps) {
  return (
    <Button variant="secondary" size="sm" disabled={disabled} onClick={onExport}>
      {label}
    </Button>
  );
}
