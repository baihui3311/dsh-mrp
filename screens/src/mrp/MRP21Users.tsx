/**
 * MRP-21 · 用户与权限（`04` §MRP-21-users，PRD 5.10.1 / shared/mod_admin.md §{{M}}.1）。
 *
 * 读真实接口 `GET /api/v1/users`（P-04 已接线）。按角色与组织裁剪菜单与数据范围；
 * 非审批人确认按钮禁用并提示。
 * docs/72：补**新增用户表单**——字段口径来自 shared/mod_admin.md §{{M}}.1（账号/显示名称/角色/
 * 授权组织必填；密码按策略校验 = 服务端最少 8 位）；授权组织固定当前可见组织（个人版单组织；
 * 多选属企业版面，PRD 未定义，见 docs/72 未定义清单）。
 * 提交被拒走 `CreateFormError` → `LicenseErrorState`（userLimit 额度 / FORBIDDEN 等四码互异提示）。
 * 权限口径：无 `manage-users` 的角色**不渲染新增入口**并给页内说明。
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
  permissionsText,
  useResource,
  type DataColumn,
  type DataRow,
} from '@mrp/ui';
import { ApiError, createApiClient } from '@mrp/api-client';
import { CreateFormError, PASSWORD_MIN_LENGTH, validateUserForm, type NewUserValues } from './createForms';

const client = createApiClient();

export interface MRP21UsersProps {
  /** 服务端会话权限位（`GET /api/v1/session`）；无 `manage-users` → 不渲染新增入口 */
  readonly permissions?: readonly string[];
  /** 提交注入（测试桩）；默认走真实 `POST /api/v1/users`（自动携带会话头） */
  readonly createUser?: (body: Record<string, unknown>) => Promise<unknown>;
}

const COLUMNS: DataColumn[] = [
  { key: 'account', label: '账号', type: 'title' },
  { key: 'displayName', label: '显示名称', type: 'text' },
  { key: 'role', label: '角色', type: 'tag' },
  { key: 'orgIds', label: '授权组织', type: 'text' },
  { key: 'grantedPermissions', label: '单独授权', type: 'text' },
  { key: 'status', label: '状态', type: 'tag' },
];

/**
 * 与服务端 `ASSIGNABLE_ROLES`（`core/domain/platform/roles.ts`）同一集合 ——
 * **刻意不含复合角色 `solo`**（17 号决策 17）：`solo` 是个人版首账号专用的复合角色
 * （admin 十项 + 三项计划处置权 = 十三项），不进角色下拉 ——
 * 用户若能在下拉里把自己改成 `readonly`，个人版只有一个账号时没有别人能改回来。
 * 服务端 `POST/PUT /api/v1/users` 同样按 `ASSIGNABLE_ROLES` 校验，两边一致：
 * 下拉里挑不出 `solo`，绕过界面硬塞也会被 400 拒。
 *
 * `screens` 包不依赖 `@mrp/core`（同 `editionGate.tsx` 的口径），所以这里是**字面量清单**；
 * 一致性由 `apps/personal/test` 的机检钉住（见该目录的 roles 一致性用例）。
 */
const ROLE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'admin', label: '管理员' },
  { value: 'approver', label: '审批人' },
  { value: 'planner', label: '计划员' },
  { value: 'readonly', label: '只读' },
  { value: 'api-caller', label: '接口调用方' },
];

/**
 * 展示用标签 = 可指派五项 **+ `solo`**。
 * 两个清单刻意分开：下拉用 `ROLE_OPTIONS`（挑不出 `solo`），
 * 表格用 `ROLE_LABEL`（列表里**要能认出**首账号是「单人账号」，而不是裸字符串 `solo`）。
 */
const ROLE_LABEL: Record<string, string> = {
  ...Object.fromEntries(ROLE_OPTIONS.map((o) => [o.value, o.label])),
  solo: '单人账号',
};

interface UserRow {
  userId: string;
  account: string;
  displayName: string;
  role: string;
  orgIds: string[];
  grantedPermissions: string[];
  status: string;
}

interface UsersData {
  items: UserRow[];
  total: number;
}

interface OrgsData {
  items: { organizationId: string; orgName: string }[];
  total: number;
}

const EMPTY_FORM: NewUserValues = { account: '', displayName: '', password: '', role: 'planner' };

export function MRP21Users({ permissions, createUser }: MRP21UsersProps) {
  const res = useResource<UsersData>(() => client.request('/api/v1/users'), []);
  // 授权组织（PRD 必填）：个人版单组织，取当前可见组织的第一行（数据驱动，不硬编码组织标识）
  const orgsRes = useResource<OrgsData>(() => client.request('/api/v1/orgs'), []);
  const defaultOrg = orgsRes.data?.items[0] ?? null;
  const orgNameOf = (id: string): string => orgsRes.data?.items.find((org) => org.organizationId === id)?.orgName ?? '已授权组织';
  const canCreate = permissions?.includes('manage-users') === true;

  const [values, setValues] = useState<NewUserValues>(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [createdAccount, setCreatedAccount] = useState<string | null>(null);

  function setField(key: keyof NewUserValues) {
    return (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      setValues((v) => ({ ...v, [key]: event.target.value }));
      setFieldErrors((e) => ({ ...e, [key]: '' }));
    };
  }

  async function handleSubmit() {
    setSubmitError(null);
    setCreatedAccount(null);
    // docs/72：前端校验不过（必填缺失 / 密码不足 8 位 / 无可见组织）→ **不发请求**
    const errors = validateUserForm(values);
    if (defaultOrg === null) errors.orgIds = '没有可见组织，无法确定授权组织；请先由管理员创建组织。';
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setSubmitting(true);
    try {
      const body = {
        account: values.account.trim(),
        displayName: values.displayName.trim(),
        password: values.password,
        role: values.role,
        orgIds: [defaultOrg!.organizationId],
      };
      await (createUser ?? ((b: Record<string, unknown>) => client.request('/api/v1/users', { method: 'POST', body: b })))(body);
      setCreatedAccount(values.account.trim());
      setValues(EMPTY_FORM);
      setFieldErrors({});
      res.reload(); // 成功后刷新列表
    } catch (error) {
      // docs/72：失败走结构化错误态漏斗（LicenseErrorState），不得退化成空态/通用提示
      setSubmitError(
        error instanceof ApiError
          ? error
          : new ApiError('/api/v1/users', 0, 'UNAVAILABLE', '网络不可达，请确认服务已启动。'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mrp-page">
      <PageHeader title="用户与权限" subtitle="按角色与组织裁剪菜单与数据范围；管理员不能代替审批人确认。" />
      <Card>
        <CardHeader title="账号列表" />
        <CardContent>
          <DataState
            state={res}
            hasData={(d) => d.items.length > 0}
            emptyTitle="暂无账号"
            emptyText="当前没有可显示的账号，或你没有查看权限。"
          >
            {(data) => (
              <DataTable editable={false}
                title="账号列表"
                columns={COLUMNS}
                rows={data.items.map((u): DataRow => ({
                  id: u.userId || u.account,
                  account: u.account,
                  displayName: u.displayName,
                  role: ROLE_LABEL[u.role] ?? u.role,
                  orgIds: u.orgIds.length === 0 ? '—' : u.orgIds.map((id) => orgNameOf(id)).join('、'),
                  grantedPermissions: permissionsText(u.grantedPermissions),
                  status: u.status === 'enabled' ? '启用' : '停用',
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      {canCreate ? (
        <Card>
          <CardHeader
            title="新增用户"
            description={`密码至少 ${PASSWORD_MIN_LENGTH} 位；授权组织默认为当前可见组织（标准版单组织）。`}
          />
          <CardContent>
            <div style={{ display: 'grid', gap: 10, maxWidth: 460 }}>
              {createdAccount ? (
                <Badge tone="info">已创建账号 {createdAccount}，列表已刷新。</Badge>
              ) : null}
              <CreateFormError error={submitError} />
              <TextField
                label="账号（必填，全局唯一）"
                placeholder="例如 u-approver"
                value={values.account}
                onChange={setField('account')}
                error={fieldErrors.account}
                aria-invalid={fieldErrors.account ? true : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <TextField
                label="显示名称（必填）"
                placeholder="例如 审批人小王"
                value={values.displayName}
                onChange={setField('displayName')}
                error={fieldErrors.displayName}
                aria-invalid={fieldErrors.displayName ? true : undefined}
              />
              <TextField
                label={`密码（必填，至少 ${PASSWORD_MIN_LENGTH} 位）`}
                type="password"
                value={values.password}
                onChange={setField('password')}
                error={fieldErrors.password}
                aria-invalid={fieldErrors.password ? true : undefined}
                autoComplete="new-password"
              />
              <label style={{ display: 'grid', gap: 4 }}>
                <span>角色（必填）</span>
                <select value={values.role} onChange={setField('role')} aria-label="角色">
                  {ROLE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              {fieldErrors.role ? <span style={{ color: 'var(--aui-danger)' }}>{fieldErrors.role}</span> : null}
              <span className="mrp-readonly-hint">
                授权组织：{defaultOrg ? `${defaultOrg.orgName}（当前可见组织）` : '无可见组织'}
                {fieldErrors.orgIds ? `；${fieldErrors.orgIds}` : ''}
              </span>
              <Button variant="primary" loading={submitting} onClick={handleSubmit}>
                创建账号
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent>
            <span className="mrp-readonly-hint">当前账号没有{permissionLabel('manage-users')}权限；请联系管理员为你的角色开通，新增用户入口不显示。</span>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
