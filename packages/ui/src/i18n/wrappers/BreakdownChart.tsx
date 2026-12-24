/** BreakdownChart i18n 包装层 —— 库内 "Measure" / "Segment" / "Slice" / "None" 由 LocaleScope 替换。 */
import {
  BreakdownChart as VendorBreakdownChart,
  type BreakdownChartProps,
} from '../../vendor/kevinui/breakdown-chart';
import { LocaleScope } from '../LocaleScope';

export type { BreakdownChartProps };

export function BreakdownChart(props: BreakdownChartProps) {
  return (
    <LocaleScope>
      <VendorBreakdownChart {...props} />
    </LocaleScope>
  );
}
