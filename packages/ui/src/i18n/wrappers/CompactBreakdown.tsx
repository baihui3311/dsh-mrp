/** CompactBreakdown i18n 包装层 —— 库内 "Breakdown" / "Largest" / "Total" / aria "Period" 由 LocaleScope 替换。 */
import {
  CompactBreakdown as VendorCompactBreakdown,
  type CompactBreakdownProps,
} from '../../vendor/kevinui/compact-breakdown';
import { LocaleScope } from '../LocaleScope';

export type { CompactBreakdownProps };

export function CompactBreakdown(props: CompactBreakdownProps) {
  return (
    <LocaleScope>
      <VendorCompactBreakdown {...props} />
    </LocaleScope>
  );
}
