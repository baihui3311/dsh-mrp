/**
 * item 9 · 第 2 / 3 项：组织级周工作模式与调休上班例外 **经真实 runMrp 落库验证**。
 *
 * 真实 SQLite 临时库 + `createAdapters` + `runMrp`（不启停 5089 / 不碰 .dev-data）：
 *  ① 配置周六为工作日（default_working_days = 1111110）→ runMrp 产出的计划行把该周六算作工作日；
 *     需求日 2026-12-14 / 提前期 2：六天工作制 → 2026-12-11；缺省周一至周五 → 2026-12-10；
 *  ② 独立数据集 ORG-MAKEUP 的调休上班例外（2026-12-12 周六 is_working_day=true）经库读入后同样生效：
 *     例外活动时 runMrp → 2026-12-11；停用例外后再跑 → 2026-12-10。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  createBusinessRepositories,
  MAKEUP_MATERIALS,
  MAKEUP_ORG_ID,
  runMigrations,
  seedMakeupWorkdaySample,
  SqliteConnection,
  type BusinessRepositories,
} from '@mrp/data';
import { runMrp, type RunMrpDeps } from '@mrp/core';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FIXED_NOW = '2026-12-01T00:00:00.000Z';
const STAMP = FIXED_NOW;

function open(): { connection: SqliteConnection; repos: BusinessRepositories } {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-item9-run-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return { connection, repos: createBusinessRepositories(connection) };
}

function depsOf(connection: SqliteConnection, repos: BusinessRepositories): RunMrpDeps {
  const adapted = createAdapters(repos, connection);
  return {
    ...adapted,
    aiSuggestionRepo: undefined,
    clock: { now: () => new Date(FIXED_NOW) },
    ids: createIdGenerator(),
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
  };
}

/** 建一个最小可运算组织：采购件 + 已审核订单（需求日 2026-12-14）+ 提前期 2 个工作日 */
function seedOrderOrg(
  repos: BusinessRepositories,
  options: { orgId: string; calendarId: string; workingDays?: readonly boolean[] },
): void {
  const { orgId, calendarId, workingDays } = options;
  repos.organization.save({
    organizationId: orgId,
    orgCode: orgId,
    orgName: `组织 ${orgId}`,
    parentOrganizationId: null,
    timezone: 'Asia/Shanghai',
    defaultCalendarId: calendarId,
    erpOrgCode: null,
    status: 'enabled',
    createdAt: STAMP,
    updatedAt: STAMP,
  });
  repos.workCalendar.save({
    calendarId,
    orgId,
    code: calendarId,
    name: `日历 ${calendarId}`,
    isSample: false,
    ...(workingDays === undefined ? {} : { defaultWorkingDays: workingDays }),
  });
  repos.supplier.save({
    supplierId: `SUP-${orgId}`,
    orgId,
    code: `SUP-${orgId}`,
    name: '测试供应商',
    status: 'active',
    isSample: false,
  });
  repos.customer.save({
    customerId: `CUST-${orgId}`,
    orgId,
    code: `CUST-${orgId}`,
    name: '测试客户',
    priority: 1,
    isSample: false,
  });
  const materialId = `MAT-${orgId}`;
  repos.material.save({
    materialId,
    orgId,
    code: materialId,
    name: '测试采购件',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '件',
    purchaseLeadTimeDays: 2,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: `SUP-${orgId}`,
    isSample: false,
    status: 'enabled',
  });
  repos.salesOrderLine.save({
    lineId: `SOL-${orgId}`,
    orgId,
    orderNo: `SO-${orgId}`,
    lineNo: 1,
    materialId,
    qty: 100,
    deliveryDate: '2026-12-14',
    customerId: `CUST-${orgId}`,
    status: 'approved',
    offsetQty: 0,
    remainingQty: 100,
    isSample: false,
  });
  repos.runParameters.save({
    parameterId: `PRM-${orgId}-PV-1`,
    organizationId: orgId,
    parameterVersion: 'PV-1',
    horizon: 8,
    planLevels: 1,
    lotSizingRule: 'lot-for-lot',
    substituteStrategy: 'none',
    includeScrap: true,
    calendarId,
    createdAt: STAMP,
  });
}

describe('item 9 · defaultWorkingDays 经 runMrp 真正送入倒排（真实 SQLite）', () => {
  it('六天工作制（周六上班）→ 最晚下单日 2026-12-11；缺省周一至周五 → 2026-12-10', async () => {
    const { connection, repos } = open();
    try {
      seedOrderOrg(repos, {
        orgId: 'ORG-W5',
        calendarId: 'CAL-W5',
      });
      seedOrderOrg(repos, {
        orgId: 'ORG-W6',
        calendarId: 'CAL-W6',
        workingDays: [true, true, true, true, true, true, false],
      });
      // 库内列：W5 未配置 → 默认 1111100；W6 → 1111110
      expect(
        connection.get<{ default_working_days: string }>(
          `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-W5'`,
        )!.default_working_days,
      ).toBe('1111100');
      expect(
        connection.get<{ default_working_days: string }>(
          `SELECT default_working_days FROM work_calendar WHERE calendar_id = 'CAL-W6'`,
        )!.default_working_days,
      ).toBe('1111110');

      const deps = depsOf(connection, repos);
      const runW5 = await runMrp(deps, { orgId: 'ORG-W5', operator: 'tester' });
      const runW6 = await runMrp(deps, { orgId: 'ORG-W6', operator: 'tester' });
      expect(runW5.stage).toBe('completed');
      expect(runW6.stage).toBe('completed');

      const orderW5 = repos.planOrder.listByRun(runW5.runId).find((o) => o.materialId === 'MAT-ORG-W5')!;
      const orderW6 = repos.planOrder.listByRun(runW6.runId).find((o) => o.materialId === 'MAT-ORG-W6')!;
      expect(orderW5.demandDate).toBe('2026-12-14');
      expect(orderW6.demandDate).toBe('2026-12-14');
      expect(orderW5.latestOrderDate).toBe('2026-12-10');
      expect(orderW6.latestOrderDate).toBe('2026-12-11');
      // 配置周六为工作日 → 倒排经过 2026-12-12 周六，最晚下单日比缺省少退 1 个工作日
      expect(orderW6.latestOrderDate).not.toBe(orderW5.latestOrderDate);
      expect(Date.parse(`${orderW6.latestOrderDate}T00:00:00Z`) - Date.parse(`${orderW5.latestOrderDate}T00:00:00Z`)).toBe(
        24 * 60 * 60 * 1000,
      );
    } finally {
      connection.close();
    }
  });

  it('调休上班例外：活动时 runMrp → 2026-12-11；停用例外后 → 2026-12-10', async () => {
    const { connection, repos } = open();
    try {
      seedMakeupWorkdaySample(connection);
      const materialId = MAKEUP_MATERIALS[0]!.materialId;
      const deps = depsOf(connection, repos);

      const first = await runMrp(deps, { orgId: MAKEUP_ORG_ID, operator: 'tester' });
      const withException = repos.planOrder.listByRun(first.runId).find((o) => o.materialId === materialId)!;
      expect(withException.demandDate).toBe('2026-12-14');
      expect(withException.latestOrderDate).toBe('2026-12-11');

      // 停用调休上班例外（软删）后重跑：回到缺省周一至周五的倒排基准
      connection.run(`UPDATE calendar_exception SET voided = 1 WHERE exception_id = 'CE-MAKEUP-20261212'`);
      const second = await runMrp(deps, { orgId: MAKEUP_ORG_ID, operator: 'tester' });
      const withoutException = repos.planOrder.listByRun(second.runId).find((o) => o.materialId === materialId)!;
      expect(withoutException.demandDate).toBe('2026-12-14');
      expect(withoutException.latestOrderDate).toBe('2026-12-10');
      expect(second.runId).not.toBe(first.runId);
    } finally {
      connection.close();
    }
  });
});
