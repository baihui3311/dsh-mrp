/**
 * MRP-17 · ERP 适配器（PRD 5.9.1 —— 企业版能力；docs/78/79 · 功能位清单 I-1 全链）。
 *
 * 三层分开，互不混淆：
 * 1. **版本门禁（界面层，docs/58 方案 B；docs/95 合并双重堆叠）**：标准版入口**置灰 + 标「企业版」+ 页内说明**，
 *    且**不挂数据组件 ⇒ 不发请求**（清单唯一来源 `editionGate.tsx`，单一 `EditionGateView` 呈现
 *    功能位 `erp-adapter` / 与角色无关 / 可在「许可与版本」查看，不再叠加第二张错误卡）。
 * 2. **权限位（docs/71/78）**：企业版下无 `manage-integration` 的角色同样**不渲染写入口**
 *    （角色无权限 = 不渲染 + 页内说明，与版本门禁两套口径）；列表读取走
 *    `GET /api/v1/integration/erp/config`（handler 内 assertFeature + manage-integration 二次判定，
 *    403 经 `DataState → LicenseErrorState` 漏斗，不退化空态）。
 * 3. **真实读写（docs/78 服务端已就绪）**：`GET / PUT / DELETE /api/v1/integration/erp/config`。
 *    字段**只照录 PRD §{{M}}.1 枚举**（连接器 4 / 认证方式 / 同步方向 / 对象 7）；凭据输入
 *    **密码型、不回显**（提交后只显示 `hasCredential` + 掩码尾号），**明文不进 localStorage/sessionStorage**。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  PageHeader,
  TextField,
  permissionLabel,
  useResource,
} from '@mrp/ui';
import { ApiError, createApiClient } from '@mrp/api-client';
import { CreateFormError } from './createForms';
import { EnterpriseGateNotice, MRP_ENTERPRISE_ONLY_ENTRIES, isEnterpriseOnlyApi } from './editionGate';

const client = createApiClient();

/** PRD §{{M}}.1 枚举（只照录；「认证方式」的枚举值 PRD 未列，按服务端 handler 口径 —— 见 docs/79 待裁决） */
export const ERP_CONNECTORS = ['云星空', 'U9', 'Business One', 'NetSuite'] as const;
export const ERP_AUTH_TYPES = ['用户名密码', 'API Key', 'OAuth2'] as const;
export const ERP_DIRECTIONS = ['入向', '出向', '双向'] as const;
export const ERP_OBJECTS = ['物料', 'BOM', '销售订单', '采购订单', '库存', '在制', '计划订单'] as const;

export interface ErpConfigView {
  configured: boolean;
  organizationId?: string;
  connector?: string;
  authType?: string;
  direction?: string;
  objects?: readonly string[];
  hasCredential?: boolean;
  credentialHint?: string | null;
}

export interface ErpConfigApi {
  load(): Promise<ErpConfigView>;
  save(body: Record<string, unknown>): Promise<unknown>;
  clear(): Promise<unknown>;
}

/**
 * 默认实现：请求**集中在此**（个人版门禁分支不挂载数据组件 ⇒ 一个都不会发出）。
 * 路径来自共用清单的 `configApiPath`（屏内不硬编码接口路径，docs/58 机检口径）。
 */
function defaultErpConfigApi(): ErpConfigApi {
  const path = MRP17_ENTRY.configApiPath!;
  return {
    load: () => client.request(path) as Promise<ErpConfigView>,
    save: (body) => client.request(path, { method: 'PUT', body }),
    clear: () => client.request(path, { method: 'DELETE' }),
  };
}

export interface ErpFormValues {
  readonly connector: string;
  readonly authType: string;
  readonly direction: string;
  readonly objects: readonly string[];
  readonly credential: string;
}

/** 前端校验（与服务端同口径；返回字段→错误文案，空对象 = 可提交） */
export function validateErpConfig(values: ErpFormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!ERP_CONNECTORS.includes(values.connector as never)) errors.connector = '连接器必填（云星空 / U9 / Business One / NetSuite）。';
  if (!ERP_AUTH_TYPES.includes(values.authType as never)) errors.authType = '认证方式必填。';
  if (!ERP_DIRECTIONS.includes(values.direction as never)) errors.direction = '同步方向必填（入向 / 出向 / 双向）。';
  if (values.objects.length === 0 || values.objects.some((o) => !ERP_OBJECTS.includes(o as never))) {
    errors.objects = '同步对象至少选择一项。';
  }
  if (values.credential !== '' && values.credential.length < 8) errors.credential = '凭据至少 8 个字符（留空表示保留已有凭据）。';
  return errors;
}

export interface MRP17ErpAdapterProps {
  /** 当前许可版本；缺省按企业版（不误伤），由装配侧显式传入（`apps/preview/src/App.tsx`） */
  readonly edition?: string | null;
  /** 服务端会话权限位；无 `manage-integration` → 企业版下只读展示（不渲染写入口） */
  readonly permissions?: readonly string[];
  /** 数据源注入（测试桩），默认走 `@mrp/api-client`（自动携带 `x-session`） */
  readonly erpConfigApi?: ErpConfigApi;
  /** 旧空态桩数据源（docs/58 时代的注入点；保留为导出兼容，企业版真实视图不再使用） */
  readonly api?: { request: (path: string) => Promise<unknown> };
}

/** 本屏的门禁条目（清单唯一来源是 `editionGate.tsx`，这里不重复写路径） */
export const MRP17_ENTRY = MRP_ENTERPRISE_ONLY_ENTRIES.find((e) => e.key === 'mrp-17')!;

/** 配置接口路径（唯一来源：editionGate 清单的 configApiPath；docs/79 机检禁硬编码） */
const ERP_CONFIG_PATH = MRP17_ENTRY.configApiPath!;

/** docs/79：兼容导出——旧「唯一 loader」已退役，企业版视图改走 config 接口（见 defaultErpConfigApi） */
export const loadErpAdapterData = (api: { request: (path: string) => Promise<unknown> } = client): Promise<unknown> =>
  api.request(MRP17_ENTRY.configApiPath ?? MRP17_ENTRY.apiPath);

/**
 * 分发器：**不调用任何 hook**（门禁分支不挂数据组件 ⇒ 标准版零请求，docs/58 / docs/95 机检）。
 */
export function MRP17ErpAdapter(props: MRP17ErpAdapterProps = {}) {
  const { edition = null, permissions, erpConfigApi, api } = props;
  if (isEnterpriseOnlyApi(MRP17_ENTRY.apiPath, edition)) {
    return <EnterpriseGateNotice entry={MRP17_ENTRY} />;
  }
  return <MRP17ErpAdapterData erpConfigApi={erpConfigApi} permissions={permissions} api={api} />;
}

function MRP17ErpAdapterData(props: {
  readonly erpConfigApi?: ErpConfigApi;
  readonly permissions?: readonly string[];
  readonly api?: { request: (path: string) => Promise<unknown> };
}) {
  const { permissions, api } = props;
  const cfg = props.erpConfigApi ?? defaultErpConfigApi();
  const res = useResource<ErpConfigView>(() => (api ? (api.request(ERP_CONFIG_PATH) as Promise<ErpConfigView>) : cfg.load()), []);
  const canManage = permissions?.includes('manage-integration') === true;

  const [values, setValues] = useState<ErpFormValues>({
    connector: '',
    authType: '',
    direction: '',
    objects: [],
    credential: '',
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [savedOk, setSavedOk] = useState(false);
  const [clearedOk, setClearedOk] = useState(false);

  async function handleSave() {
    setSubmitError(null);
    setSavedOk(false);
    setClearedOk(false);
    // docs/79：前端校验不过 → 不发请求（early return 在 save 之前）
    const errors = validateErpConfig(values);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        connector: values.connector,
        authType: values.authType,
        direction: values.direction,
        objects: [...values.objects],
      };
      if (values.credential !== '') body.credential = values.credential; // 留空 = 保留已有凭据
      await cfg.save(body);
      setSavedOk(true);
      setValues((v) => ({ ...v, credential: '' })); // 只清凭据输入，其余保留为已保存值
      res.reload();
    } catch (error) {
      setSubmitError(
        error instanceof ApiError
          ? error
          : new ApiError(ERP_CONFIG_PATH, 0, 'UNAVAILABLE', '网络不可达，请确认服务已启动。'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleClear() {
    setSubmitError(null);
    setSavedOk(false);
    setClearedOk(false);
    setSubmitting(true);
    try {
      await cfg.clear();
      setClearedOk(true);
      setValues({ connector: '', authType: '', direction: '', objects: [], credential: '' });
      setFieldErrors({});
      res.reload();
    } catch (error) {
      setSubmitError(
        error instanceof ApiError
          ? error
          : new ApiError(ERP_CONFIG_PATH, 0, 'UNAVAILABLE', '网络不可达，请确认服务已启动。'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mrp-page">
      <PageHeader title="ERP 适配器" subtitle="配置与 ERP（云星空 / U9 / Business One / NetSuite）的连接、认证与同步范围。" />
      <Card>
        <CardHeader title="当前配置" description="凭据加密存储；界面只显示是否已配置与掩码尾号，不回显凭据。" />
        <CardContent>
          <DataState
            state={res}
            hasData={(d) => d.configured || d.hasCredential === true}
            emptyTitle="尚未配置 ERP 适配器"
            emptyText="还没有保存过连接配置；填写下方表单并保存即可。"
          >
            {(data) => (
              <div style={{ display: 'grid', gap: 6 }}>
                {data.configured ? (
                  <>
                    <Badge tone="info">连接器：{data.connector}</Badge>
                    <Badge tone="info">认证方式：{data.authType}</Badge>
                    <Badge tone="info">同步方向：{data.direction}</Badge>
                    <Badge tone="info">同步对象：{(data.objects ?? []).join('、')}</Badge>
                    <Badge tone={data.hasCredential ? 'success' : 'warning'}>
                      {data.hasCredential ? `凭据已加密存储（${data.credentialHint ?? '••••'}）` : '尚未录入凭据'}
                    </Badge>
                  </>
                ) : (
                  <Badge tone="warning">尚未配置。</Badge>
                )}
              </div>
            )}
          </DataState>
        </CardContent>
      </Card>
      {canManage ? (
        <Card>
          <CardHeader title="连接配置" description="凭据提交后加密存储；留空表示保留已有凭据。" />
          <CardContent>
            <div style={{ display: 'grid', gap: 10, maxWidth: 460 }}>
              {savedOk ? <Badge tone="success">配置已保存。</Badge> : null}
              {clearedOk ? <Badge tone="warning">配置已清除。</Badge> : null}
              <CreateFormError error={submitError} />
              <label style={{ display: 'grid', gap: 4 }}>
                <span>连接器（必填）</span>
                <select
                  value={values.connector}
                  onChange={(e) => {
                    setValues((v) => ({ ...v, connector: e.target.value }));
                    setFieldErrors((x) => ({ ...x, connector: '' }));
                  }}
                  aria-label="连接器"
                >
                  <option value="">请选择…</option>
                  {ERP_CONNECTORS.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </label>
              {fieldErrors.connector ? <span style={{ color: 'var(--aui-danger)' }}>{fieldErrors.connector}</span> : null}
              <label style={{ display: 'grid', gap: 4 }}>
                <span>认证方式（必填）</span>
                <select
                  value={values.authType}
                  onChange={(e) => {
                    setValues((v) => ({ ...v, authType: e.target.value }));
                    setFieldErrors((x) => ({ ...x, authType: '' }));
                  }}
                  aria-label="认证方式"
                >
                  <option value="">请选择…</option>
                  {ERP_AUTH_TYPES.map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </label>
              {fieldErrors.authType ? <span style={{ color: 'var(--aui-danger)' }}>{fieldErrors.authType}</span> : null}
              <label style={{ display: 'grid', gap: 4 }}>
                <span>同步方向（必填）</span>
                <select
                  value={values.direction}
                  onChange={(e) => {
                    setValues((v) => ({ ...v, direction: e.target.value }));
                    setFieldErrors((x) => ({ ...x, direction: '' }));
                  }}
                  aria-label="同步方向"
                >
                  <option value="">请选择…</option>
                  {ERP_DIRECTIONS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </label>
              {fieldErrors.direction ? <span style={{ color: 'var(--aui-danger)' }}>{fieldErrors.direction}</span> : null}
              <fieldset style={{ display: 'grid', gap: 4, border: 'none', padding: 0, margin: 0 }}>
                <legend>同步对象（必填，至少一项）</legend>
                {ERP_OBJECTS.map((o) => (
                  <label key={o} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={values.objects.includes(o)}
                      onChange={(e) => {
                        setValues((v) => ({
                          ...v,
                          objects: e.target.checked ? [...v.objects, o] : v.objects.filter((x) => x !== o),
                        }));
                        setFieldErrors((x) => ({ ...x, objects: '' }));
                      }}
                    />
                    {o}
                  </label>
                ))}
              </fieldset>
              {fieldErrors.objects ? <span style={{ color: 'var(--aui-danger)' }}>{fieldErrors.objects}</span> : null}
              <TextField
                label="凭据（提交后加密存储；留空 = 保留已有凭据）"
                type="password"
                value={values.credential}
                onChange={(e) => {
                  setValues((v) => ({ ...v, credential: e.target.value }));
                  setFieldErrors((x) => ({ ...x, credential: '' }));
                }}
                error={fieldErrors.credential}
                aria-invalid={fieldErrors.credential ? true : undefined}
                autoComplete="new-password"
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="primary" loading={submitting} onClick={handleSave}>
                  保存配置
                </Button>
                <Button variant="secondary" loading={submitting} onClick={handleClear}>
                  清除配置
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent>
            <span className="mrp-readonly-hint">当前账号没有{permissionLabel('manage-integration')}权限；请联系管理员为你的角色开通，配置写入口不显示。</span>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
