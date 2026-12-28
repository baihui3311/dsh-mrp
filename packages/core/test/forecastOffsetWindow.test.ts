/**
 * doc 33 · A-4（doc 36 §A-4）—— 预测**冲销窗口**（跨桶 / 向前向后）。
 *
 * 钉住：
 *  1. **默认 0/0 与改造前逐值等值**：不给 `window`（旧调用形态）与给 `{0,0}` 的结果
 *     **深比较全等**——含 `details` 的 `sequence` 与 `detailId`（顺序也是口径的一部分）；
 *  2. **反向探针**：同一份数据下 0/0 与 7/0 的结果必须**不同**。
 *     若窗口参数没被内核消费（例如接线漏了、或候选集写死同桶），这两组会一模一样 → 判红；
 *     也就是说第 1 条的等值断言不是「怎么跑都一样」的同义反复；
 *  3. **窗口按天、粒度仍是周桶**：判定用「预测周桶区间与订单周桶扩窗区间是否相交」，
 *     所以 3 天的向前窗口能够到上一周桶里落在窗口内的那几天，却够不到隔两周的桶；
 *  4. **超窗不冲销、剩余量保留为未冲销需求**（不兜底全冲）；跨桶冲销后毛需求总量下降
 *     ——这就是 G-1「假缺料」被治好的可观测证据；
 *  5. **近桶优先、同距离先较早的桶**；同桶内仍先 ERP 后 Excel（改造前口径不动）；
 *  6. 参数侧：两维进 `RUN_PARAMETER_FIELDS`（改窗口必升 `PV-` 版本）、非法值判违规。
 */
import { describe, expect, it } from 'vitest';
import { offsetDemand, NO_OFFSET_WINDOW } from '../src/domain/demand/offset';
import type { ForecastLine, SalesOrderLine } from '../src/domain/demand/types';
import {
  RUN_PARAMETER_FIELDS,
  changedRunParameterFields,
  nextParameterVersion,
  parseRunParameters,
  type RunParameters,
} from '../src/domain/plan/runParameters';

const NOW = '2026-12-20T00:00:00.000Z';

const order = (lineId: string, deliveryDate: string, qty: number): SalesOrderLine => ({
  lineId,
  orgId: 'ORG-1',
  orderNo: `SO-${lineId}`,
  lineNo: 1,
  materialId: 'M-1',
  qty,
  deliveryDate,
  customerId: 'C-1',
  status: 'approved',
  offsetQty: 0,
  remainingQty: qty,
  isSample: false,
});

const forecast = (lineId: string, batchId: string, weekBucketStart: string, qty: number): ForecastLine => ({
  lineId,
  batchId,
  orgId: 'ORG-1',
  materialId: 'M-1',
  weekBucketStart,
  qty,
  offsetQty: 0,
  remainingQty: qty,
  isSample: false,
});

const sources = (lines: ForecastLine[]) => new Map(lines.map((l) => [l.batchId, (l.batchId === 'B-ERP' ? 'erp' : 'excel') as 'erp' | 'excel']));

function run(orders: SalesOrderLine[], forecasts: ForecastLine[], window?: { backwardDays: number; forwardDays: number }) {
  return offsetDemand({
    runId: 'RUN-A4',
    orders,
    forecasts,
    forecastSourceByBatch: sources(forecasts),
    now: NOW,
    ...(window === undefined ? {} : { window }),
  });
}

describe('A-4 · 默认 0/0 = 与改造前逐值等值', () => {
  it('不给 window 与给 {0,0} 的结果深比较全等（含 details 顺序与 detailId）', () => {
    const build = () => [
      order('O-1', '2027-01-06', 40),
      order('O-2', '2027-01-07', 30),
    ];
    const fBuild = () => [
      forecast('F-1', 'B-ERP', '2027-01-04', 50),
      forecast('F-2', 'B-XLS', '2027-01-04', 20),
      // 上一周桶：0/0 时必须碰不到
      forecast('F-3', 'B-XLS', '2026-12-28', 100),
    ];
    const legacy = run(build(), fBuild());
    const explicitZero = run(build(), fBuild(), { backwardDays: 0, forwardDays: 0 });
    expect(explicitZero).toEqual(legacy);
    expect(NO_OFFSET_WINDOW).toEqual({ backwardDays: 0, forwardDays: 0 });

    // 同桶照常冲销（O-1 吃 F-1 的 40，O-2 吃 F-1 余 10 再吃 F-2 的 20）、跨桶碰不到：改造前口径一字未改
    expect(legacy.details.map((d) => d.forecastLineId)).toEqual(['F-1', 'F-1', 'F-2']);
    expect(legacy.details.map((d) => d.qty)).toEqual([40, 10, 20]);
    expect(legacy.forecasts.find((f) => f.lineId === 'F-3')?.remainingQty).toBe(100);
    // 毛需求 = 订单全额(40+30) + 预测剩余(0+0+100) = 170（批28 · P0-1：订单不因消耗预测而减少）
    expect(legacy.grossByMaterial.get('M-1')).toBeCloseTo(170, 6);
  });

  it('反向探针：同一份数据下开窗口必须改变结果（窗口没被消费时本条判红）', () => {
    const build = () => [order('O-1', '2027-01-06', 40)];
    const fBuild = () => [forecast('F-1', 'B-XLS', '2026-12-28', 60)];
    const closed = run(build(), fBuild());
    const opened = run(build(), fBuild(), { backwardDays: 7, forwardDays: 0 });
    expect(closed.details).toHaveLength(0);
    expect(opened.details).toHaveLength(1);
    expect(opened.details[0]?.forecastLineId).toBe('F-1');
    expect(opened.grossByMaterial.get('M-1')).toBeLessThan(closed.grossByMaterial.get('M-1')!);
  });
});

describe('A-4 · 窗口按天、粒度仍是周桶', () => {
  it('上一周桶：0/0 不冲、向前 7 天可冲、且剩余量按未冲销保留', () => {
    const closed = run([order('O-1', '2027-01-06', 40)], [forecast('F-1', 'B-XLS', '2026-12-28', 60)]);
    expect(closed.details).toHaveLength(0);
    expect(closed.orders[0]?.remainingQty).toBe(40);

    const opened = run([order('O-1', '2027-01-06', 40)], [forecast('F-1', 'B-XLS', '2026-12-28', 60)], {
      backwardDays: 7,
      forwardDays: 0,
    });
    expect(opened.details).toHaveLength(1);
    expect(opened.details[0]?.qty).toBe(40);
    // 超出的预测量保留为未冲销需求（不兜底、不整桶清零）
    expect(opened.forecasts[0]?.remainingQty).toBe(20);
    // 订单全额保留（批28 · P0-1）：消耗预测只登记 offsetQty，不减自身需求
    expect(opened.orders[0]?.remainingQty).toBe(40);
  });

  it('隔两周的桶：向前 7 天够不到、21 天才够到（超窗不冲销）', () => {
    const far = [forecast('F-FAR', 'B-XLS', '2026-12-21', 60)];
    expect(run([order('O-1', '2027-01-06', 40)], far, { backwardDays: 7, forwardDays: 0 }).details).toHaveLength(0);
    expect(run([order('O-1', '2027-01-06', 40)], far, { backwardDays: 21, forwardDays: 0 }).details).toHaveLength(1);
  });

  it('向后窗口同理：下一周桶只有开了 forward 才可冲', () => {
    const next = [forecast('F-NEXT', 'B-XLS', '2027-01-11', 60)];
    expect(run([order('O-1', '2027-01-06', 40)], next, { backwardDays: 0, forwardDays: 0 }).details).toHaveLength(0);
    expect(run([order('O-1', '2027-01-06', 40)], next, { backwardDays: 0, forwardDays: 7 }).details).toHaveLength(1);
  });

  it('两侧都够到时先吃较早的桶（同距离先向前），且同桶内仍先 ERP 后 Excel', () => {
    const result = run(
      [order('O-1', '2027-01-06', 40)],
      [
        forecast('F-NEXT', 'B-XLS', '2027-01-11', 50),
        forecast('F-PREV', 'B-XLS', '2026-12-28', 50),
        forecast('F-SAME-XLS', 'B-XLS', '2027-01-04', 5),
        forecast('F-SAME-ERP', 'B-ERP', '2027-01-04', 5),
      ],
      { backwardDays: 10, forwardDays: 10 },
    );
    // 本桶先（距离 0），本桶内 ERP 优先
    expect(result.details[0]?.forecastLineId).toBe('F-SAME-ERP');
    expect(result.details[1]?.forecastLineId).toBe('F-SAME-XLS');
    // 本桶只有 10 量，剩余 30 在等距的两侧里取较早的那个桶
    expect(result.details[2]?.forecastLineId).toBe('F-PREV');
    expect(result.details.map((d) => d.qty)).toEqual([5, 5, 30]);
  });

  it('未审核订单不参与冲销（改造前口径未放宽）', () => {
    const draft: SalesOrderLine = { ...order('O-1', '2027-01-06', 40), status: 'draft' };
    const result = run([draft], [forecast('F-1', 'B-XLS', '2026-12-28', 60)], { backwardDays: 30, forwardDays: 30 });
    expect(result.details).toHaveLength(0);
    expect(result.forecasts[0]?.remainingQty).toBe(60);
  });
});

describe('A-4 · 参数侧：进 PV- 版本判定与取值护栏', () => {
  const base: RunParameters = {
    orgId: 'ORG-1',
    horizonWeeks: 180,
    planLevel: 'mrp',
    lotSizingRule: 'all-configured',
    substituteStrategy: 'none',
    includeScrap: true,
    calendarId: 'CAL-STD',
    offsetBackwardDays: 0,
    offsetForwardDays: 0,
    periodLotBasis: 'off',
    parameterVersion: 'PV-20261220000000',
  };

  it('两维都在变更判定字段集合里（否则改了窗口不升版，重放判定第三元素失守）', () => {
    expect(RUN_PARAMETER_FIELDS).toContain('offsetBackwardDays');
    expect(RUN_PARAMETER_FIELDS).toContain('offsetForwardDays');
    const changes = changedRunParameterFields(base, { ...base, offsetBackwardDays: 7 });
    expect(changes.map((c) => c.field)).toEqual(['offsetBackwardDays']);
    expect(changes[0]?.label).toContain('冲销窗口');
    const version = nextParameterVersion(base.parameterVersion, changes, '2026-12-20T02:00:00.000Z');
    expect(version).not.toBe(base.parameterVersion);
    expect(version.startsWith('PV-')).toBe(true);
    // 只改窗口以外的字段时，窗口不出现在变更清单里（不制造版本噪声）
    expect(changedRunParameterFields(base, { ...base, horizonWeeks: 90 }).map((c) => c.field)).toEqual(['horizonWeeks']);
  });

  it('非法值判违规：负数、小数、超 366 天都被挡下且不静默兜底', () => {
    for (const bad of [-1, 1.5, 367]) {
      const parsed = parseRunParameters(
        { ...base, offsetForwardDays: bad },
        { calendarIds: ['CAL-STD'] },
      );
      expect(parsed.value, `收到 ${bad} 应判红`).toBeNull();
      expect(parsed.violations.some((v) => v.field === 'offsetForwardDays')).toBe(true);
    }
    const ok = parseRunParameters({ ...base, offsetBackwardDays: 14, offsetForwardDays: 0 }, { calendarIds: ['CAL-STD'] });
    expect(ok.value?.offsetBackwardDays).toBe(14);
  });

  it('缺省（老参数行 / 前端未传）读成 0，等价于关闭窗口', () => {
    const legacy = { ...base } as Record<string, unknown>;
    delete legacy.offsetBackwardDays;
    delete legacy.offsetForwardDays;
    const parsed = parseRunParameters(legacy, { calendarIds: ['CAL-STD'] });
    expect(parsed.violations).toEqual([]);
    expect(parsed.value?.offsetBackwardDays).toBe(0);
    expect(parsed.value?.offsetForwardDays).toBe(0);
  });
});
