/**
 * doc 49 · P1-2（A-7 / 裁决 C-5）—— 可满足性面板的屏侧验收。
 *
 * 无 DOM 环境（与仓内既有屏测试同手法）：SSR 静态渲染 + 源码机检 + 反向探针。钉四件事：
 *  ① 有数时把「可承诺量 / 最早可满足日 / 齐套缺口 / 供给合计 / 今日已有 / 推算日历」逐条渲染，
 *     数字**全部来自服务端**（屏侧不许出现算式）；
 *  ② 三种「没有结论」的状态（取数中 / 失败 / 旧客户端没接入）都**不渲染数字**，
 *     算不出承诺日时把服务端的原因原样念出来；
 *  ③ 能力边界措辞常驻：仅物料承诺、不含产能；顺延与晚于需求日都要显式说；
 *  ④ 禁用缩写不出现在标记里（与 `wordingGuard.test.ts` 的全仓扫描互为备份）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PlanAvailability } from '@mrp/api-client';
import { AvailabilityPanel } from '@mrp/screens/mrp/availabilityPanel';

const PANEL_SRC = readFileSync(resolve(import.meta.dirname, '../src/mrp/availabilityPanel.tsx'), 'utf8');
const SCREEN_SRC = readFileSync(resolve(import.meta.dirname, '../src/mrp/MRP04Plans.tsx'), 'utf8');

function sample(over: Partial<PlanAvailability> = {}): PlanAvailability {
  return {
    plan: {
      planId: 'PL-1',
      materialId: 'RM-CAP-0805',
      materialCode: 'RM-CAP-0805',
      materialName: '贴片电容 0805',
      planType: 'purchase',
      demandQty: 322500,
      demandDate: '2027-02-09',
      status: 'suggested',
    },
    basedOnRun: { runId: 'RUN-1', snapshotNo: 'SNAP-1', stage: 'completed', parameterVersion: 'PV-1' },
    today: '2026-12-16',
    calendarId: 'CAL-STD',
    availability: {
      supplyQty: 110000,
      shortage: 212500,
      promisedQty: 106000,
      fullyAvailable: false,
      earliestDate: '2027-01-20',
      rolledFrom: null,
      lateWorkingDays: 0,
      basis: {
        availableToday: 86000,
        unknownDateQty: 0,
        arrivals: [
          {
            batchNo: 'PO-CGDD000033-1',
            supplyType: 'purchase-in-transit',
            qty: 20000,
            expectedDate: '2027-01-20',
            sourceDocNo: 'CGDD000033',
          },
        ],
        unmetReason: null,
      },
      notes: ['仅物料承诺，不含产能。', '只读计算视图。'],
    },
    scopeNote: '可满足性只回答物料能给多少，不含产能承诺。',
    ...over,
  };
}

function render(props: Parameters<typeof AvailabilityPanel>[0]): string {
  return renderToStaticMarkup(createElement(AvailabilityPanel, props));
}

import type { PlanAllocationSources } from '@mrp/api-client';

function allocationFixture(over: Partial<PlanAllocationSources> = {}): PlanAllocationSources {
  return {
    plan: { planId: 'PL-1', materialId: 'RM-RES-0603', materialCode: 'RM-RES-0603', runId: 'RUN-1' },
    candidateCount: 1,
    allocation: {
      allocated: 500,
      rows: [
        {
          docType: 'sales-order',
          docNo: 'XSDD000001',
          lineNo: '1',
          needDate: '2026-11-30',
          demandQty: 3000,
          remainingQty: 700,
          occupiedQty: 500,
          basis: '按需求日 2026-11-30 排序摊入：本单剩余 700，已分配余 500 ⇒ 本行占 500',
        },
      ],
      recordedQty: 500,
      unrecordedQty: 0,
      balanced: true,
      noDocumentEvidence: false,
      notes: ['已分配量按「需求日最早优先、同日按单号与行号」的顺序摊到需求单据上，是按规则摊分的结果。'],
    },
    ...over,
  } as PlanAllocationSources;
}

describe('doc 49 · 可满足性面板（屏侧）', () => {
  it('① 有数：六个口径逐条渲染，批次与依据串原样透出', () => {
    const html = render({ data: sample(), loading: false, error: null });
    expect(html).toContain('可满足性（仅物料承诺，不含产能）');
    expect(html).toContain('106000 / 需求 322500');
    expect(html).toContain('2027-01-20');
    expect(html).toContain('212500'); // 齐套缺口（服务端算的）
    expect(html).toContain('110000'); // 供给合计
    expect(html).toContain('86000'); // 今日已有
    expect(html).toContain('CAL-STD｜今天 2026-12-16');
    expect(html).toContain('PO-CGDD000033-1（20000，到货 2027-01-20）');
    expect(html).toContain('可满足性只回答物料能给多少');
    expect(html).toContain('仅物料承诺，不含产能。');
    expect(html).toContain('aria-label="可满足性"');
    // 没有顺延 / 没有延迟 ⇒ 那两句不许冒出来
    expect(html).not.toContain('顺延');
    expect(html).not.toContain('接单前先与客户确认交期');
  });

  it('② 算不出承诺日：显式说「无法推算」并把服务端原因原样念出（不补日期）', () => {
    const data = sample();
    data.availability.earliestDate = null;
    data.availability.basis.unknownDateQty = 20000;
    data.availability.basis.arrivals = []; // 那笔到货日已置空 ⇒ 不参与日期推算
    data.availability.basis.unmetReason = '还差 20000 只能靠「预计到货日未知」的供给补齐，不推算日期。';
    const html = render({ data, loading: false, error: null });
    expect(html).toContain('无法推算（见下方原因）');
    expect(html).toContain('role="alert"');
    expect(html).toContain('还差 20000 只能靠「预计到货日未知」');
    expect(html).toContain('另有 20000 的供给没有预计到货日');
    expect(html).not.toContain('2027-01-20');
  });

  it('③ 顺延与延迟都要显式说（承诺日晚于需求日时提醒先对交期）', () => {
    const data = sample();
    data.availability.earliestDate = '2027-03-01';
    data.availability.rolledFrom = '2027-02-27';
    data.availability.lateWorkingDays = 3;
    const html = render({ data, loading: false, error: null });
    expect(html).toContain('补齐日 2027-02-27 落在非工作日，已按组织工作日历顺延到 2027-03-01');
    expect(html).toContain('晚于需求日 3 个工作日——接单前先与客户确认交期');
  });

  it('④ 三种「没有结论」状态都不渲染数字', () => {
    const loading = render({ data: null, loading: true, error: null });
    expect(loading).toContain('正在按当前供应与已确认计划推算可满足性');
    expect(loading).not.toContain('供给合计');
    const failed = render({ data: null, loading: false, error: '网关超时' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('可满足性取数失败：网关超时');
    expect(failed).not.toContain('供给合计');
    const missing = render({ data: null, loading: false, error: null, unavailable: true });
    expect(missing).toContain('当前客户端未提供可满足性取数口');
    expect(missing).not.toContain('供给合计');
  });

  it('⑤ 所属运算未完成时显式告警（不让人拿半截结果去承诺）', () => {
    const data = sample();
    data.basedOnRun = { ...data.basedOnRun, stage: 'explode' };
    const html = render({ data, loading: false, error: null });
    expect(html).toContain('当前阶段是「explode」');
    expect(html).toContain('承诺前请等运算跑完');
  });

  it('反向探针：边界句来自数据而不是屏上硬编码（把 notes 清空就消失）', () => {
    const data = sample();
    data.availability.notes = [];
    const html = render({ data, loading: false, error: null });
    expect(html).not.toContain('仅物料承诺，不含产能。');
    // 但 scopeNote 仍在（它是另一条来源，两者不互相顶替）
    expect(html).toContain('不含产能承诺');
  });

  it('已分配拆来源一节：摊分明细 + 合计恒等式 + 无证据时如实说明', () => {
    const html = render({ data: sample(), loading: false, error: null, allocation: allocationFixture() });
    // doc 53 · O7b：来源没给 ⇒ 按「无真实登记」显示，标题与说明句都必须带上这层意思
    expect(html).toContain('已分配拆来源（规则摊分，无真实登记）');
    expect(html).toContain('已分配 500：按规则摊到 1 张需求单据共 500，未记录到单据粒度 0');
    expect(html).toContain('销售订单 XSDD000001 第 1 行：占 500（需求日 2026-11-30）');
    expect(html).toContain('按需求日 2026-11-30 排序摊入');
    expect(html).toContain('不是逐单登记的占用事实');
    expect(html).toContain('这一轮没有占用登记记录');
    // 恒等式成立时不该冒出不一致告警
    expect(html).not.toContain('本节数字不可用于决定');

    /**
     * 登记版（0025 之后新跑的运算）必须与摊分版**明显不同形**：
     * 两者可信度不同，套同一句标题就是把当场摊分冒充成登记结果。
     */
    const registered = render({
      data: sample(),
      loading: false,
      error: null,
      allocation: allocationFixture({
        registeredCount: 1,
        allocation: {
          ...allocationFixture().allocation,
          origin: 'registered',
          ruleId: 'need-date-then-doc-line',
          registeredAt: '2026-12-16T02:00:00.000Z',
        },
      }),
    });
    expect(registered).toContain('已分配拆来源（这一轮运算登记）');
    expect(registered).toContain('按这一轮登记落到 1 张需求单据共 500');
    expect(registered).toContain('这一轮运算在分配生效时登记');
    expect(registered).toContain('不等于上游系统逐单登记的占用事实');
    // 登记版不得同时冒出「无真实登记」那句话
    expect(registered).not.toContain('这一轮没有占用登记记录');

    // 对不上时必须显式报不可用（不挑一个数显示）
    const unbalanced = render({
      data: sample(),
      loading: false,
      error: null,
      allocation: allocationFixture({
        allocation: { ...allocationFixture().allocation, recordedQty: 400, unrecordedQty: 0, balanced: false },
      }),
    });
    expect(unbalanced).toContain('拆分的合计与已分配量对不上');

    // 反超形状（登记合计 > 已分配量）：单独一句，说清是两侧口径不一致而不是算错
    const over = render({
      data: sample(),
      loading: false,
      error: null,
      allocation: allocationFixture({
        registeredCount: 1,
        allocation: {
          ...allocationFixture().allocation,
          origin: 'registered',
          recordedQty: 900,
          unrecordedQty: 0,
          balanced: false,
          overRegistered: true,
        },
      }),
    });
    expect(over).toContain('已超过这颗料的已分配量');
    expect(over).toContain('两侧口径不一致');

    // 没有单据证据：整笔留在未记录里，并说明是系统没记
    const blind = render({
      data: sample(),
      loading: false,
      error: null,
      allocation: allocationFixture({
        allocation: {
          ...allocationFixture().allocation,
          rows: [],
          recordedQty: 0,
          unrecordedQty: 4000,
          allocated: 4000,
          noDocumentEvidence: true,
          origin: 'none',
        },
      }),
    });
    expect(blind).toContain('已分配拆来源（无单据证据）');
    expect(blind).toContain('计划来源没有带出单据号');
    expect(blind).toContain('未记录到单据粒度 4000');
    expect(blind).toContain('本节不猜单据、也不凑数');

    // 取数失败也要显式，不许静默少一节
    const failed = render({ data: sample(), loading: false, error: null, allocationError: '超时' });
    expect(failed).toContain('已分配来源取数失败：超时');
    // 不传 allocation 一节就不渲染（旧客户端兼容）
    expect(render({ data: sample(), loading: false, error: null })).not.toContain('已分配拆来源');
  });

  it('措辞机检：面板与屏源都不出现被禁缩写；屏侧不复算', () => {
    const FORBIDDEN = ['A', 'T', 'P'].join('');
    const pattern = new RegExp(`\\b${FORBIDDEN}\\b`);
    expect(pattern.test(render({ data: sample(), loading: false, error: null }))).toBe(false);
    expect(pattern.test(PANEL_SRC)).toBe(false);
    // 屏侧没有算式，也没有引判定函数（数字与日期一律服务端下发）
    expect(SCREEN_SRC).not.toMatch(/promisedQty\s*[-+*/]\s/);
    expect(SCREEN_SRC).not.toMatch(/computeAvailability|computeShortage|rollForward\(/);
    expect(SCREEN_SRC).toContain('<AvailabilityPanel');
    // 面板不自己发请求（只读展示，取数在屏组件里）
    expect(PANEL_SRC).not.toMatch(/fetch\(|client\.request|useResource/);
  });
});
