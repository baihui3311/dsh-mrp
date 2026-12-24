/**
 * MRP-22 · 审计与备份（`04` §MRP-22-audit，PRD 5.10.2 / 8.4.21）。
 *
 * 读真实接口 `GET /api/v1/audit` 与 `GET /api/v1/backups`（P-05 已实现）。
 * 审计日志**只读**；备份文件含校验值。
 */
import { Card, CardContent, CardHeader, DataState, DataTable, PageHeader, useResource, type DataColumn, type DataRow } from '@mrp/ui';
import { createApiClient } from '@mrp/api-client';
import { formatOrgDateTime, useOrgTimeZone } from './orgTimeZone';

const client = createApiClient();

const AUDIT_OBJECT_TYPE_LABEL: Readonly<Record<string, string>> = {
  'auth-login': '登录',
  'auth-logout': '退出登录',
  'auth-setup': '首次初始化',
  sample_dataset: '示例数据',
  org: '组织',
  user: '用户',
  material: '物料档案',
  bom_version: 'BOM 版本',
  bom_line: 'BOM 行',
  supplier: '供应商',
  customer: '客户',
  work_calendar: '工作日历',
  calendar_exception: '日历例外',
  forecast_batch: '预测批次',
  forecast_line: '预测行',
  sales_order_line: '销售订单行',
  supply_batch: '供应批次',
  inventory_snapshot: '库存快照',
  run_task: '运算任务',
  plan_order: '计划订单',
  ai_suggestion: 'AI 建议',
  mcp_log: 'MCP 调用日志',
  license: '许可',
  export: '导出',
  backup: '备份',
};

const AUDIT_FIELD_LABEL: Readonly<Record<string, string>> = {
  account: '账号',
  remember: '记住登录',
  orgId: '组织',
  ok: '结果',
  tokenInvalidated: '会话失效',
  role: '角色',
  permissions: '权限',
  setupVersion: '引导版本',
  count: '数量',
};

function auditValueText(key: string, value: unknown): string {
  if (value === true) return '是';
  if (value === false) return '否';
  if (value === null || value === undefined || value === '') return '—';
  if (key === 'orgId') return '当前组织';
  if (value === 'system:sample-seed') return '系统自动';
  if (typeof value === 'object') return '已记录';
  const text = String(value);
  if (/[A-Za-z]{2,}_[A-Za-z0-9_]+/.test(text)) return '已记录';
  return text;
}

export function auditObjectTypeLabel(raw: string): string {
  return AUDIT_OBJECT_TYPE_LABEL[raw] ?? '其他记录';
}

export function auditAfterValueText(objectType: string, raw: string | null): string {
  if (raw === null || raw === undefined || raw.trim() === '') return '—';
  if (objectType === 'sample_dataset' || raw.includes('is_sample')) return '示例数据已载入';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed as Record<string, unknown>);
      if (entries.length === 0) return '—';
      return entries
        .map(([key, value]) => `${AUDIT_FIELD_LABEL[key] ?? '记录'}：${auditValueText(key, value)}`)
        .join('；');
    }
  } catch {
    /* 非 JSON 的说明性文本按业务文本展示 */
  }
  if (/[A-Za-z]{2,}_[A-Za-z0-9_]+/.test(raw)) return '已记录';
  return raw;
}

function auditOperatorLabel(operator: string): string {
  return operator.startsWith('system:') ? '系统自动' : operator;
}

const AUDIT_COLUMNS: DataColumn[] = [
  { key: 'operator', label: '操作人', type: 'title' },
  { key: 'objectType', label: '对象类型', type: 'text' },
  { key: 'objectId', label: '对象编号', type: 'text' },
  { key: 'afterValue', label: '变更后值', type: 'text' },
  { key: 'operatedAt', label: '操作时间', type: 'text' },
];
const BACKUP_COLUMNS: DataColumn[] = [
  { key: 'fileName', label: '备份文件', type: 'title' },
  { key: 'sizeBytes', label: '大小（字节）', type: 'number' },
  { key: 'sha256', label: '校验值', type: 'text' },
  { key: 'modifiedAt', label: '生成时间', type: 'text' },
];

interface AuditRow {
  auditId: string;
  operator: string;
  objectType: string;
  objectId: string;
  afterValue: string | null;
  operatedAt: string;
}
interface BackupRow {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  modifiedAt: string;
}

export interface MRP22AuditProps {
  readonly timeZone?: string;
}

export function MRP22Audit({ timeZone }: MRP22AuditProps = {}) {
  const audit = useResource<{ items: AuditRow[]; total: number }>(
    () => client.request('/api/v1/audit?page=1&pageSize=50'),
    [],
  );
  const backups = useResource<{ items: BackupRow[]; total: number }>(() => client.request('/api/v1/backups'), []);
  const sessionTimeZone = useOrgTimeZone();
  const tz = timeZone ?? sessionTimeZone;

  return (
    <div className="mrp-page">
      <PageHeader title="审计与备份" subtitle="审计日志只读；备份文件含校验值。" />
      <Card>
        <CardHeader title="审计日志" />
        <CardContent>
          <DataState state={audit} hasData={(d) => d.items.length > 0} emptyTitle="暂无审计记录" emptyText="当前没有审计记录。">
            {(data) => (
              <DataTable editable={false}
                title="审计日志"
                columns={AUDIT_COLUMNS}
                rows={data.items.map((a): DataRow => ({
                  id: a.auditId,
                  operator: auditOperatorLabel(a.operator),
                  objectType: auditObjectTypeLabel(a.objectType),
                  objectId: a.objectId,
                  afterValue: auditAfterValueText(a.objectType, a.afterValue),
                  operatedAt: formatOrgDateTime(a.operatedAt, tz),
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      <Card>
        <CardHeader title="备份文件" description="备份只含业务库，不含许可库。" />
        <CardContent>
          <DataState state={backups} hasData={(d) => d.items.length > 0} emptyTitle="暂无备份" emptyText="当前没有备份文件。">
            {(data) => (
              <DataTable editable={false}
                title="备份文件"
                columns={BACKUP_COLUMNS}
                rows={data.items.map((b): DataRow => ({
                  id: b.fileName,
                  fileName: b.fileName,
                  sizeBytes: b.sizeBytes,
                  sha256: `${b.sha256.slice(0, 16)}…`,
                  modifiedAt: formatOrgDateTime(b.modifiedAt, tz),
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}
