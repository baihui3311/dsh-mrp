/**
 * docs/98 · item 28 追加（docs/97 §8.3 转交项收口）：AUTH-02 与 MRP-23 展示时区接线测试。
 *
 * 口径（PRD 7.7）：UTC 存储不变，展示层按装配层传入的会话 `timeZone` 换算；
 * 缺省 / 非法时区回退 `@mrp/ui` 的 `DEFAULT_ORG_TIME_ZONE`（不伪造），屏内不再写死 `'Asia/Shanghai'`。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DataTable } from '@mrp/ui';
import type { LicenseEventRow } from '@mrp/api-client';
import {
  AUTH02LicenseStatus,
  buildLicenseEventRows,
} from '@mrp/screens/auth/AUTH02LicenseStatus';
import { MRP23License, MRP23LicenseDetails } from '@mrp/screens/mrp/MRP23License';
import { stripComments } from './aiTestKit';

const AUTH02_SRC = readFileSync(resolve(import.meta.dirname, '../src/auth/AUTH02LicenseStatus.tsx'), 'utf8');
const MRP23_SRC = readFileSync(resolve(import.meta.dirname, '../src/mrp/MRP23License.tsx'), 'utf8');

const EVENT: LicenseEventRow = {
  eventId: 'EV-1',
  orgId: 'ORG-HZ',
  eventType: 'activate',
  fromStatus: 'not-activated',
  toStatus: 'active',
  reasonCode: 'ACTIVATED',
  reasonMessage: '激活成功',
  occurredAt: '2026-12-16T02:00:00.000Z',
} as unknown as LicenseEventRow;

const LICENSE_DATA = {
  status: 'active',
  edition: 'enterprise',
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
  expiresAt: '2026-12-16T02:00:00.000Z',
  renewDueAt: '2026-12-15T02:00:00.000Z',
  graceEndsAt: null,
  transferRemaining: 2,
  limits: { orgLimit: 10, userLimit: 50, snapshotRetention: 30, instanceLimit: 1 },
};

describe('docs/98 追加 · AUTH-02 / MRP-23 展示时区接会话（PRD 7.7）', () => {
  it('AUTH-02 buildLicenseEventRows：America/New_York 显示 2026-12-15 21:00，缺省回退 Asia/Shanghai 10:00', () => {
    const ny = buildLicenseEventRows([EVENT], 'America/New_York');
    expect(ny[0]?.occurredAt).toBe('2026-12-15 21:00');
    const fallback = buildLicenseEventRows([EVENT], undefined);
    expect(fallback[0]?.occurredAt).toBe('2026-12-16 10:00');
    const invalid = buildLicenseEventRows([EVENT], 'Not/A_TimeZone');
    expect(invalid[0]?.occurredAt).toBe('2026-12-16 10:00');
  });

  it('MRP-23 MRP23LicenseDetails：America/New_York 下到期/续期时间按纽约时区渲染，缺省回退默认时区', () => {
    const nyHtml = renderToStaticMarkup(
      createElement(MRP23LicenseDetails, { data: LICENSE_DATA, timeZone: 'America/New_York' }),
    );
    expect(nyHtml).toContain('2026-12-15 21:00');
    expect(nyHtml).toContain('2026-12-14 21:00');
    expect(nyHtml).not.toContain('2026-12-16 10:00');

    const defaultHtml = renderToStaticMarkup(createElement(MRP23LicenseDetails, { data: LICENSE_DATA }));
    expect(defaultHtml).toContain('2026-12-16 10:00');
    expect(defaultHtml).toContain('2026-12-15 10:00');
  });

  it('两屏源码不再写死 Asia/Shanghai，且经 resolveOrgTimeZone(timeZone) 取时区；容器 SSR 正常挂载', () => {
    for (const [name, src] of [['AUTH02LicenseStatus.tsx', AUTH02_SRC], ['MRP23License.tsx', MRP23_SRC]] as const) {
      const code = stripComments(src);
      expect(code.includes("'Asia/Shanghai'"), `${name} 不应再写死展示时区`).toBe(false);
      expect(code).toContain('resolveOrgTimeZone(timeZone)');
    }
    const authHtml = renderToStaticMarkup(
      createElement(AUTH02LicenseStatus, {
        licenseApi: { getStatus: async () => ({}), listEvents: async () => [] } as never,
        timeZone: 'America/New_York',
      }),
    );
    expect(authHtml).toContain('aria-busy="true"');
    expect(DataTable).toBeTypeOf('function');
    expect(renderToStaticMarkup(createElement(MRP23License, { timeZone: 'America/New_York' }))).toContain('许可与版本');
  });
});
