/** DataTable i18n 包装层 —— 库内 "No rows yet" / "Select all rows" / "Untitled" 由 LocaleScope 替换。 */
import { DataTable as VendorDataTable, type DataTableProps } from '../../vendor/kevinui/data-table';
import { LocaleScope } from '../LocaleScope';

export type { DataTableProps };

export function DataTable(props: DataTableProps) {
  return (
    <LocaleScope>
      <VendorDataTable {...props} />
    </LocaleScope>
  );
}
