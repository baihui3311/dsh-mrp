/**
 * MRP-19 · 组织（`04` §MRP-19-organization，PRD 5.2.1 / 8.4.1 / shared/mod_org.md §{{M}}.1）。
 *
 * 组织编码创建后不可改；校验组织编码唯一与组织树无环；停用组织不参与运算但保留历史。
 * 读真实接口 `GET /api/v1/orgs`（只返回当前用户可见组织）。
 * docs/72：补**新增组织表单**（PRD 2.6「尝试新增第二个组织时给出明确提示并拒绝」的前提是
 * 界面上有新增入口）——字段口径来自 shared/mod_org.md §{{M}}.1，不臆造；
 * 提交被拒走 `CreateFormError` → `LicenseErrorState` 结构化错误态（四码互异，docs/67/70）。
 * 权限口径：无 `manage-orgs` 的角色**不渲染新增入口**并给页内说明（角色无权限 = 不渲染，非置灰）。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  DataTable,
  PageHeader,
  TextField,
  permissionLabel,
  useResource,
  type DataColumn,
  type DataRow,
} from '@mrp/ui';
import { ApiError, createApiClient } from '@mrp/api-client';
import { CreateFormError, validateOrgForm, type NewOrgValues } from './createForms';

const client = createApiClient();

export interface MRP19OrganizationProps {
  /** 服务端会话权限位（`GET /api/v1/session`）；无 `manage-orgs` → 不渲染新增入口 */
  readonly permissions?: readonly string[];
  /** 提交注入（测试桩）；默认走真实 `POST /api/v1/orgs`（自动携带会话头） */
  readonly createOrg?: (body: Record<string, unknown>) => Promise<unknown>;
}

const COLUMNS: DataColumn[] = [
  { key: 'orgCode', label: '组织编码', type: 'title' },
  { key: 'orgName', label: '组织名称', type: 'text' },
  { key: 'timezone', label: '时区', type: 'text' },
  { key: 'defaultCalendarId', label: '默认日历', type: 'text' },
  { key: 'erpOrgCode', label: 'ERP 组织编码', type: 'text' },
  { key: 'status', label: '状态', type: 'tag' },
];

interface OrgRow {
  organizationId: string;
  orgCode: string;
  orgName: string;
  timezone: string;
  defaultCalendarId: string;
  erpOrgCode: string | null;
  status: string;
}

interface OrgsData {
  items: OrgRow[];
  total: number;
}

const EMPTY_FORM: NewOrgValues = {
  orgCode: '',
  orgName: '',
  timezone: 'Asia/Shanghai',
  defaultCalendarId: 'CAL-STD',
  parentOrganizationId: '',
};

export function MRP19Organization({ permissions, createOrg }: MRP19OrganizationProps) {
  const res = useResource<OrgsData>(() => client.request('/api/v1/orgs'), []);
  const canCreate = permissions?.includes('manage-orgs') === true;

  const [values, setValues] = useState<NewOrgValues>(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [createdOrgCode, setCreatedOrgCode] = useState<string | null>(null);

  function setField(key: keyof NewOrgValues) {
    return (event: React.ChangeEvent<HTMLInputElement>) => {
      setValues((v) => ({ ...v, [key]: event.target.value }));
      setFieldErrors((e) => ({ ...e, [key]: '' }));
    };
  }

  async function handleSubmit() {
    setSubmitError(null);
    setCreatedOrgCode(null);
    // docs/72：前端校验不过 → **不发请求**（early return 在 createOrg 之前）
    const errors = validateOrgForm(values);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        orgCode: values.orgCode.trim(),
        orgName: values.orgName.trim(),
        timezone: values.timezone.trim(),
        defaultCalendarId: values.defaultCalendarId.trim(),
      };
      if (values.parentOrganizationId.trim() !== '') body.parentOrganizationId = values.parentOrganizationId.trim();
      await (createOrg ?? ((b: Record<string, unknown>) => client.request('/api/v1/orgs', { method: 'POST', body: b })))(body);
      setCreatedOrgCode(values.orgCode.trim());
      setValues(EMPTY_FORM);
      setFieldErrors({});
      res.reload(); // 成功后刷新列表
    } catch (error) {
      // docs/72：失败走结构化错误态漏斗（LicenseErrorState），不得退化成空态/通用提示
      setSubmitError(
        error instanceof ApiError
          ? error
          : new ApiError('/api/v1/orgs', 0, 'UNAVAILABLE', '网络不可达，请确认服务已启动。'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mrp-page">
      <PageHeader title="组织" subtitle="组织编码创建后不可改；停用组织不参与新运算但保留历史数据。" />
      <Card>
        <CardHeader title="组织列表" description="只显示当前账号可见的组织。" />
        <CardContent>
          <DataState state={res} hasData={(d) => d.items.length > 0} emptyTitle="暂无组织" emptyText="当前账号没有可见组织。">
            {(data) => (
              <DataTable editable={false}
                title="组织列表"
                columns={COLUMNS}
                rows={data.items.map((o): DataRow => ({
                  id: o.organizationId,
                  orgCode: o.orgCode,
                  orgName: o.orgName,
                  timezone: o.timezone,
                  defaultCalendarId: o.defaultCalendarId,
                  erpOrgCode: o.erpOrgCode ?? '—',
                  status: o.status === 'enabled' ? '启用' : '停用',
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      {canCreate ? (
        <Card>
          <CardHeader title="新增组织" description="组织编码创建后不可改；标准版新增第二个组织会被许可拒绝并给出明确提示。" />
          <CardContent>
            <div style={{ display: 'grid', gap: 10, maxWidth: 460 }}>
              {createdOrgCode ? (
                <Badge tone="info">已创建组织 {createdOrgCode}，列表已刷新。</Badge>
              ) : null}
              <CreateFormError error={submitError} />
              <TextField
                label="组织编码（必填）"
                placeholder="例如 SZFAC1"
                value={values.orgCode}
                onChange={setField('orgCode')}
                error={fieldErrors.orgCode}
                aria-invalid={fieldErrors.orgCode ? true : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <TextField
                label="组织名称（必填）"
                placeholder="例如 苏州工厂"
                value={values.orgName}
                onChange={setField('orgName')}
                error={fieldErrors.orgName}
                aria-invalid={fieldErrors.orgName ? true : undefined}
              />
              <TextField
                label="时区（必填，如 Asia/Shanghai）"
                placeholder="Asia/Shanghai"
                value={values.timezone}
                onChange={setField('timezone')}
                error={fieldErrors.timezone}
                aria-invalid={fieldErrors.timezone ? true : undefined}
              />
              <TextField
                label="默认日历（必填）"
                placeholder="CAL-STD"
                value={values.defaultCalendarId}
                onChange={setField('defaultCalendarId')}
                error={fieldErrors.defaultCalendarId}
                aria-invalid={fieldErrors.defaultCalendarId ? true : undefined}
              />
              <TextField
                label="上级组织（可选）"
                placeholder="留空为顶级组织"
                value={values.parentOrganizationId}
                onChange={setField('parentOrganizationId')}
                autoComplete="off"
              />
              <Button variant="primary" loading={submitting} onClick={handleSubmit}>
                创建组织
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent>
            <span className="mrp-readonly-hint">当前账号没有{permissionLabel('manage-orgs')}权限；请联系管理员为你的角色开通，新增组织入口不显示。</span>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
