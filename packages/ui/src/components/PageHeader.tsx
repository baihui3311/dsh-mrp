/** 页面头 —— 顶行动作槽：标题与动作同一基线，动作槽 32px secondary。 */
import type { ReactNode } from 'react';

export interface PageHeaderProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: ReactNode;
}

export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  return (
    <div className="mrp-page__head">
      <div>
        <h1 className="mrp-page__title">{title}</h1>
        {subtitle ? <p className="mrp-page__subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="mrp-page__actions">{actions}</div> : null}
    </div>
  );
}
