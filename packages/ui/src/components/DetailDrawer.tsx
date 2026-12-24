/** 详情抽屉 —— 复用收编的 `kevinui-detail-drawer` 标准件（MRP-04 依赖组件）。 */
import type { ReactNode } from 'react';
import {
  KevinuiDetailDrawer,
  type KevinuiDetailItem,
} from '../vendor/kevinui-screens/kevinui-detail-drawer';

export type DetailDrawerProps = {
  readonly open: boolean;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly items?: readonly KevinuiDetailItem[];
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  readonly width?: 'compact' | 'default' | 'wide';
  readonly onClose: () => void;
};

export function DetailDrawer({ items, ...rest }: DetailDrawerProps) {
  return <KevinuiDetailDrawer {...rest} items={items ? [...items] : undefined} />;
}
