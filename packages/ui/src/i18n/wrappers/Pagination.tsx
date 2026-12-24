/** Pagination i18n 包装层 —— 库内 "Rows per page" / aria "Next page" 等由 LocaleScope 替换。 */
import { Pagination as VendorPagination, type PaginationProps } from '../../vendor/kevinui/pagination';
import { LocaleScope } from '../LocaleScope';

export type { PaginationProps };

export function Pagination(props: PaginationProps) {
  return (
    <LocaleScope>
      <VendorPagination {...props} />
    </LocaleScope>
  );
}
