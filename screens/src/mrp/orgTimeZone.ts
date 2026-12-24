/**
 * 屏级「当前组织时区」接线（docs/97 · M3 · 决策 18；PRD 7.7）。
 *
 * 为什么在 screens 侧取会话：当前组织时区在服务端 `GET /api/v1/session`
 * 返回的 `timeZone`（organization.timezone）里；`apps/preview/src/App.tsx` 是美工
 * item 25 的并发领地且已挂 `@mrp/ui-shell`，不能改它来透传 prop。因此本模块：
 *  - 每张屏挂载时读一次会话（组织切换会按 `App.tsx` 的 `key={orgId}` 重挂屏 → 重新读到新时区）；
 *  - 若调用方显式传 `timeZone`（测试 / 未来上下文注入），优先用显式值；
 *  - 只做展示换算，**不改 UTC 存储口径**；非法/取不到时交给 `@mrp/ui` 的既有回退口径，
 *    不在屏里写死固定时区。
 */
import { useEffect, useState } from 'react';
import { createApiClient, createAuthApi, type SessionInfo } from '@mrp/api-client';
import { orgDate, orgDateTime } from '@mrp/ui';

const client = createApiClient();
const authApi = createAuthApi(client);

/** 当前组织时区（会话 `timeZone`）；未取到 / 失败返回 undefined（不伪造） */
export function useOrgTimeZone(): string | undefined {
  const [timeZone, setTimeZone] = useState<string | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    authApi
      .session()
      .then((session) => {
        const tz = (session as SessionInfo).timeZone;
        if (alive) setTimeZone(typeof tz === 'string' && tz.trim() !== '' ? tz.trim() : undefined);
      })
      .catch(() => {
        if (alive) setTimeZone(undefined);
      });
    return () => {
      alive = false;
    };
  }, []);
  return timeZone;
}

/** 时间戳（UTC 存储）→ 当前组织时区展示；未取到时交给 `@mrp/ui` 既有回退 */
export function formatOrgDateTime(
  value: string | Date | number | null | undefined,
  timeZone: string | undefined,
): string {
  return orgDateTime(value, timeZone);
}

/**
 * 业务日期展示：
 *  - 纯日期 `YYYY-MM-DD`（需求日 / 到货日 / 交付日，落库即业务日期）**原样展示**，
 *    不做 UTC→时区二次换算（否则负偏移时区会少一天）；
 *  - 完整时间戳仍按组织时区换算取日期。
 */
export function formatOrgBusinessDate(
  value: string | Date | number | null | undefined,
  timeZone: string | undefined,
): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  return orgDate(value, timeZone);
}
