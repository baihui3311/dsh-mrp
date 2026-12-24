/**
 * MRP-20 · 语言与区域（`04` §MRP-20-locale，PRD 5.2.2）。
 *
 * 读真实会话（组织 / 时区 / 语言），并提供**界面语言切换**。
 * 缺键时回退中文基线，**绝不报错、绝不显示空白**。
 */
import { Badge, Card, CardContent, CardHeader, DataState, PageHeader, Select, useResource, useLocale, LOCALE_LABEL, coverage } from '@mrp/ui';
import { createApiClient } from '@mrp/api-client';

const client = createApiClient();

interface SessionData {
  orgId: string;
  orgCode: string;
  orgName: string;
  timeZone: string;
  locale: string;
}

export function MRP20Locale() {
  const res = useResource<SessionData>(() => client.request('/api/v1/session'), []);
  const { locale, setLocale, t, options } = useLocale();
  const cov = coverage(locale);

  return (
    <div className="mrp-page">
      <PageHeader title={t('screen.locale')} subtitle="切换界面语言与区域显示。" />

      <Card>
        <CardHeader title="当前区域设置" />
        <CardContent>
          <DataState state={res} emptyTitle={t('state.empty')} emptyText="登录后可查看当前组织与区域设置。">
            {(data) => (
              <div className="mrp-field-grid">
                <span className="mrp-field-grid__label">{t('label.organization')}</span>
                <span className="mrp-field-grid__value">{data.orgName}（{data.orgCode}）</span>
                <span className="mrp-field-grid__label">{t('label.timezone')}</span>
                <span className="mrp-field-grid__value">{data.timeZone}</span>
                <span className="mrp-field-grid__label">{t('label.language')}</span>
                <span className="mrp-field-grid__value">{LOCALE_LABEL[data.locale as keyof typeof LOCALE_LABEL] ?? "其他语言"}</span>
              </div>
            )}
          </DataState>
        </CardContent>
      </Card>

      <Card>
        <CardHeader title={t('label.language')} description={`当前语言覆盖 ${cov.covered} / ${cov.total} 项；未覆盖部分显示中文。`} />
        <CardContent>
          <div style={{ display: 'grid', gap: 10, maxWidth: 420 }}>
            <Select
              label={t('label.language')}
              value={locale}
              onChange={(v) => setLocale(v as typeof locale)}
              options={options.map((o) => ({ value: o.value, label: o.label }))}
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {options.map((o) => (
                <Badge key={o.value} tone={o.value === locale ? 'success' : 'neutral'}>
                  {LOCALE_LABEL[o.value]}
                </Badge>
              ))}
            </div>
            <div className="mrp-field-grid">
              <span className="mrp-field-grid__label">{t('nav.runs')}</span>
              <span className="mrp-field-grid__value">{t('nav.runs')}</span>
              <span className="mrp-field-grid__label">{t('action.export')}</span>
              <span className="mrp-field-grid__value">{t('action.export')}</span>
              <span className="mrp-field-grid__label">{t('state.empty')}</span>
              <span className="mrp-field-grid__value">{t('state.empty')}</span>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
