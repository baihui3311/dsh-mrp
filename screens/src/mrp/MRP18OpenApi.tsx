/**
 * MRP-18 · 开放接口与 Webhook（`04` §MRP-18-open-api，PRD 5.9.2 —— **企业版章节**）。
 *
 * 与 MRP-17 同一套处理（docs/58 方案 B）：
 * 1. **版本门禁（界面层）**：个人版许可下入口**置灰 + 标「企业版」+ 页内说明**，
 *    并且**不挂载数据组件 ⇒ 不发请求**（清单来自 `editionGate.tsx`，与顶栏导航同一份）。
 * 2. **企业版数据视图（行为一字未改）**：仍读 `GET /api/v1/integration/api`；
 *    接口调用方与 Webhook 订阅表属 P2 **本轮不补表**，界面渲染**诚实空态**，
 *    **严禁用假数据冒充、严禁「演示数据」这类撒谎文案**。
 *
 * **待办（不是已完成）**：P2 建表后必须在 handler 内按滚动线
 * `rolling/packages/rolling-server/src/integration/deps.ts` 的 `assertFeature` 口径**读写都拦**；
 * 本轮只是界面层门禁，不构成服务端授权边界。
 */
import { Card, CardContent, CardHeader, DataState, EmptyState, PageHeader, useResource } from '@mrp/ui';
import { createApiClient } from '@mrp/api-client';
import {
  EnterpriseGateNotice,
  MRP_ENTERPRISE_ONLY_ENTRIES,
  isEnterpriseOnlyApi,
} from './editionGate';

const client = createApiClient();

interface NotImplData {
  items: unknown[];
  total: number;
  notImplementedReason?: string;
}

/** 本屏的门禁条目（清单唯一来源是 `editionGate.tsx`） */
export const MRP18_ENTRY = MRP_ENTERPRISE_ONLY_ENTRIES.find((e) => e.key === 'mrp-18')!;

/** 唯一发请求的地方（企业版数据视图才会走到） */
export async function loadOpenApiData(
  api: { request: (path: string) => Promise<NotImplData> } = client,
): Promise<NotImplData> {
  return api.request(MRP18_ENTRY.apiPath);
}

export interface MRP18OpenApiProps {
  readonly edition?: string | null;
  readonly api?: { request: (path: string) => Promise<NotImplData> };
}

/** 分发器：不调用 hook，门禁分支根本不挂载数据组件 */
export function MRP18OpenApi(props: MRP18OpenApiProps = {}) {
  const { edition = null, api } = props;
  if (isEnterpriseOnlyApi(MRP18_ENTRY.apiPath, edition)) return <EnterpriseGateNotice entry={MRP18_ENTRY} />;
  return <MRP18OpenApiData api={api} />;
}

function MRP18OpenApiData(props: { readonly api?: { request: (path: string) => Promise<NotImplData> } }) {
  const res = useResource<NotImplData>(() => loadOpenApiData(props.api as never), []);
  return (
    <div className="mrp-page">
      <PageHeader title="开放接口与 Webhook" subtitle="按调用方权限与组织范围裁剪返回；Webhook 按事件推送并支持重试。" />
      <Card>
        <CardHeader title="接口调用方与 Webhook 订阅" />
        <CardContent>
          <DataState state={res} hasData={(d) => d.items.length > 0} emptyTitle="暂无接口调用方与 Webhook 订阅" emptyText="当前版本尚未提供接口调用方与 Webhook 订阅数据。">
            {() => <EmptyState title="暂无接口调用方与 Webhook 订阅" text="当前版本尚未提供接口调用方与 Webhook 订阅数据。" />}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}
