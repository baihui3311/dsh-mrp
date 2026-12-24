/**
 * 页签容器 —— 多块必页签（堆叠块改滑块页签，不做密度压缩）。
 *
 * keep-alive 防丢（MRP-05 关键交互 ⑥）：所有面板始终挂载，未激活面板用 `hidden`
 * 隐藏而非卸载，因此切换页签不会丢失滚动位置与本地输入状态。
 */
import { useState, type ReactNode } from 'react';
import { SegmentedControl } from '../vendor/kevinui/segmented-control';

export interface TabbedSection<T extends string = string> {
  readonly key: T;
  readonly label: string;
  readonly render: () => ReactNode;
}

export interface TabbedSectionsProps<T extends string = string> {
  readonly tabs: readonly TabbedSection<T>[];
  readonly value?: T;
  readonly defaultValue?: T;
  readonly onChange?: (key: T) => void;
  readonly ariaLabel?: string;
}

export function TabbedSections<T extends string = string>({
  tabs,
  value,
  defaultValue,
  onChange,
  ariaLabel = '页签',
}: TabbedSectionsProps<T>) {
  const [internal, setInternal] = useState<T>(defaultValue ?? tabs[0]!.key);
  const active = value ?? internal;

  return (
    <div className="mrp-tabs">
      <div className="mrp-tabs__bar">
        <SegmentedControl<T>
          kind="tabs"
          variant="underline"
          options={tabs.map((tab) => ({ value: tab.key, label: tab.label }))}
          value={active}
          aria-label={ariaLabel}
          onChange={(next) => {
            if (value === undefined) setInternal(next);
            onChange?.(next);
          }}
        />
      </div>
      {tabs.map((tab) => (
        <div key={tab.key} role="tabpanel" hidden={tab.key !== active}>
          {/* keep-alive：仅隐藏，不卸载 */}
          {tab.render()}
        </div>
      ))}
    </div>
  );
}
