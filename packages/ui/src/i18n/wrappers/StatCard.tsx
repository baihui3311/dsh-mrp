/** StatCard i18n 包装层 —— 遗留项 23：data-link 模式下只有标题/数值/页脚可点，库行为不改。 */
import { StatCard as VendorStatCard, type StatCardProps } from '../../vendor/kevinui/stat-card';
import { LocaleScope } from '../LocaleScope';

export type { StatCardProps };

export function StatCard(props: StatCardProps) {
  return (
    <LocaleScope>
      <VendorStatCard {...props} />
    </LocaleScope>
  );
}
