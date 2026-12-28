/**
 * doc 49 · P1-2（A-7 / 裁决 C-5）—— 可满足性视图的判定与组装验收。
 *
 * 三条层次：
 *  ① 纯函数手算（供应四项、已分配扣减、到货日累计、工作日顺延、占空归零、无供应空态）；
 *  ② **与 5.7.3 同源**：缺口必须等于 `computeShortage` 与已落库 `kitting_result` 的那个数，
 *     占空必须等于 EX-06 的那条判定（同一份 `overAllocated`）——两处各算一套是本批最大的风险；
 *  ③ 组装层（真夹具跑完一次运算后按计划行取数）：输入取的是计划行与供应批次，不是重新算一遍净需求。
 *
 * 反向探针都以「撤掉某一步就会得到的那个错数」为断言对象，所以任何一步被摘掉都会判红。
 */
import { describe, expect, it } from 'vitest';
import {
  AVAILABILITY_LABEL,
  AVAILABILITY_NOTES,
  computeAvailability,
  overAllocated,
  type AvailabilityInput,
} from '../src/domain/engine/availability';
import { computeShortage, supplyTotal } from '../src/domain/engine/kitting';
import { getPlanAvailability } from '../src/application/usecases/planAvailability';
import { runMrp } from '../src/application/usecases/runMrp';
import { classifyRunExceptions } from '../src/domain/plan/exceptionCodes';
import type { WorkingCalendar } from '../src/domain/engine/backwardSchedule';
import { createFixture } from './helpers/runFixture';

/** 周一至周五为工作日（无例外）——`defaultWorkingDays` 缺省即该口径 */
const PLAIN: WorkingCalendar = { exceptions: new Map() };

function input(over: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    demandQty: 0,
    supply: { onHand: 0, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 0 },
    allocated: 0,
    onHand: 0,
    inTransit: 0,
    arrivals: [],
    demandDate: '2027-01-05',
    today: '2026-12-21', // 周一
    calendar: PLAIN,
    ...over,
  };
}

describe('doc 49 · 可满足性判定（纯函数手算）', () => {
  it('措辞常量：对外叫「可满足性」，边界三句常驻', () => {
    expect(AVAILABILITY_LABEL).toBe('可满足性');
    expect(AVAILABILITY_NOTES.join('')).toContain('不含产能');
    expect(AVAILABILITY_NOTES.join('')).toContain('只读计算视图');
    expect(AVAILABILITY_NOTES.join('')).toContain('不再叠加物料提前期');
  });

  it('手算①：缺口为零仍不能全额承诺（已分配 10 + 到货日未知 10）', () => {
    const result = computeAvailability(
      input({
        demandQty: 100,
        // 40 + 30 + 20 + 10 = 100 ⇒ 与 5.7.3 同源的供给合计
        supply: { onHand: 40, purchaseInTransit: 30, productionWip: 20, internalConfirmedPlan: 10 },
        allocated: 10,
        onHand: 40,
        inTransit: 30,
        arrivals: [
          { batchNo: 'PO-1', supplyType: 'purchase-in-transit', qty: 30, expectedDate: '2026-12-28', sourceDocNo: 'PO-1' },
          { batchNo: 'WO-1', supplyType: 'production-wip', qty: 20, expectedDate: '2026-12-22', sourceDocNo: 'WO-1' },
          // 已确认计划批次允许没有到货日（PRD 5.7.4 只在在途 / 在制强制）
          { batchNo: 'PL-1', supplyType: 'internal-confirmed-plan', qty: 10, expectedDate: null, sourceDocNo: null },
        ],
      }),
    );
    // 缺口 = 100 − 100 = 0（齐套侧「不缺料」）
    expect(result.shortage).toBe(0);
    expect(result.supplyQty).toBe(supplyTotal({ onHand: 40, purchaseInTransit: 30, productionWip: 20, internalConfirmedPlan: 10 }));
    // 可承诺 = min(100, 100 − 10) = 90：**已分配 10 不能许给第二个人**（撤掉扣减就会得到 100）
    expect(result.promisedQty).toBe(90);
    expect(result.fullyAvailable).toBe(false);
    // 今日已有 = 40 − 10 = 30；按到货日累计 30 + 20（12-22）+ 30（12-28）= 80 < 90，
    // 差额只能靠「到货日未知」那 10 → **不编日期**
    expect(result.basis.availableToday).toBe(30);
    expect(result.basis.unknownDateQty).toBe(10);
    expect(result.basis.arrivals.map((item) => item.batchNo)).toEqual(['WO-1', 'PO-1']); // 升序
    expect(result.earliestDate).toBeNull();
    expect(result.basis.unmetReason).toContain('预计到货日未知');
    expect(result.basis.unmetReason).toContain('还差 10');
    expect(result.basis.unmetReason).toContain('合计 10');
  });

  it('手算②：全额可承诺但要先等在途到货，承诺日落周六按组织日历顺延、并计晚几个工作日', () => {
    const result = computeAvailability(
      input({
        demandQty: 50,
        supply: { onHand: 10, purchaseInTransit: 40, productionWip: 0, internalConfirmedPlan: 0 },
        allocated: 0,
        onHand: 10,
        inTransit: 40,
        arrivals: [
          { batchNo: 'PO-9', supplyType: 'purchase-in-transit', qty: 40, expectedDate: '2026-12-26', sourceDocNo: 'PO-9' },
        ],
        demandDate: '2026-12-24', // 周四
      }),
    );
    expect(result.shortage).toBe(0);
    expect(result.promisedQty).toBe(50);
    expect(result.fullyAvailable).toBe(true);
    // 原始补齐日 2026-12-26 是周六 → 顺延到 2026-12-28（周一）；撤掉顺延就会得到 12-26
    expect(result.rolledFrom).toBe('2026-12-26');
    expect(result.earliestDate).toBe('2026-12-28');
    // 需求日 12-24 → 12-28 之间工作日：12-25（五）、12-28（一）= 2 个
    expect(result.lateWorkingDays).toBe(2);
  });

  it('手算③：今日现存就够，承诺日是今天且不算晚（不顺延、不叠加提前期）', () => {
    const result = computeAvailability(
      input({
        demandQty: 25,
        supply: { onHand: 25, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 0 },
        allocated: 0,
        onHand: 25,
        inTransit: 0,
        demandDate: '2027-01-05',
        today: '2026-12-21',
      }),
    );
    expect(result.promisedQty).toBe(25);
    expect(result.earliestDate).toBe('2026-12-21');
    expect(result.rolledFrom).toBeNull();
    expect(result.lateWorkingDays).toBe(0);
    expect(result.basis.arrivals).toEqual([]);
  });

  it('日历例外参与承诺日：调休上班的周六不顺延，法定休的周一要顺延', () => {
    const base = {
      demandQty: 50,
      supply: { onHand: 10, purchaseInTransit: 40, productionWip: 0, internalConfirmedPlan: 0 },
      allocated: 0,
      onHand: 10,
      inTransit: 40,
      arrivals: [
        { batchNo: 'PO-X', supplyType: 'purchase-in-transit' as const, qty: 40, expectedDate: '2026-12-26', sourceDocNo: null },
      ],
      demandDate: '2026-12-24',
      today: '2026-12-21',
    };
    // 2026-12-26 是周六：默认口径要顺延，标了「调休上班」就不顺延（PRD 7.6 同一条例外优先）
    const plain = computeAvailability(input(base));
    expect(plain.earliestDate).toBe('2026-12-28');
    const makeUp = computeAvailability(
      input({ ...base, calendar: { exceptions: new Map([['2026-12-26', true]]) } }),
    );
    expect(makeUp.earliestDate).toBe('2026-12-26');
    expect(makeUp.rolledFrom).toBeNull();
    // 反过来：2026-12-28（周二）被标成法定休 ⇒ 今日已有也定不出承诺日，顺延到 12-29（周三）
    const holiday = computeAvailability(
      input({
        ...base,
        today: '2026-12-28',
        supply: { onHand: 50, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 0 },
        onHand: 50,
        inTransit: 0,
        arrivals: [],
        calendar: { exceptions: new Map([['2026-12-28', false]]) },
      }),
    );
    expect(holiday.earliestDate).toBe('2026-12-29');
    expect(holiday.rolledFrom).toBe('2026-12-28');
  });

  it('占空按 EX-06 同一条判定归零：已分配 40 > 现存 20 + 预计入库 10', () => {
    const occupied = overAllocated({ onHand: 20, inTransit: 10, allocated: 40 });
    expect(occupied).toEqual({ available: 30, over: 10 });
    const result = computeAvailability(
      input({
        demandQty: 20,
        supply: { onHand: 20, purchaseInTransit: 10, productionWip: 0, internalConfirmedPlan: 0 },
        allocated: 40,
        onHand: 20,
        inTransit: 10,
      }),
    );
    // 缺口侧仍是 10（供给 30 vs 需求 20 ⇒ 缺口 0），但**承诺侧归零**——两个问题不同
    expect(result.shortage).toBe(0);
    expect(result.promisedQty).toBe(0);
    expect(result.earliestDate).toBeNull();
    expect(result.basis.unmetReason).toContain('占空 10');
    expect(result.basis.unmetReason).toContain('已分配 40');
  });

  it('EX-06 与视图共用一份判定（措辞逐字不变，抽函数没改口径）', () => {
    const rows = classifyRunExceptions({
      plans: [
        {
          planId: 'PL-1',
          materialId: 'M-1',
          materialCode: 'M-1',
          planType: 'purchase',
          grossRequirement: 30,
          onHand: 20,
          inTransit: 10,
          allocated: 40,
          netRequirement: 30,
          suggestedQty: 30,
          demandDate: '2027-01-05',
          latestOrderDate: '2026-12-20',
          status: 'suggested',
        },
      ],
      snapshotDate: '2026-12-21',
    });
    const ex06 = rows.find((row) => row.key === 'allocationConflict');
    expect(ex06?.code).toBe('EX-06');
    // 两条字面量与抽函数前**逐字相同**（既有断言钉着，措辞不许被顺手改掉）
    expect(ex06?.basis).toBe('已分配 40 > 现存 20 + 预计入库 10 = 30');
    expect(ex06?.message).toBe('物料 M-1 已分配量超出可用供应 10，先解分配再确认。');
  });

  it('无供应诚实空态：不编数量也不编日期', () => {
    const result = computeAvailability(input({ demandQty: 60, demandDate: '2027-01-05' }));
    expect(result.supplyQty).toBe(0);
    expect(result.shortage).toBe(60);
    expect(result.promisedQty).toBe(0);
    expect(result.fullyAvailable).toBe(false);
    expect(result.earliestDate).toBeNull();
    expect(result.basis.unmetReason).toContain('合计为 0');
  });

  it('反向探针：缺口与 5.7.3 同源（同一函数、同一加数），改供给即改缺口', () => {
    const supply = { onHand: 5, purchaseInTransit: 5, productionWip: 5, internalConfirmedPlan: 5 };
    const result = computeAvailability(
      input({ demandQty: 30, supply, allocated: 0, onHand: 5, inTransit: 5, arrivals: [] }),
    );
    expect(result.shortage).toBe(computeShortage(30, supplyTotal(supply)));
    expect(result.shortage).toBe(10);
    expect(result.supplyQty).toBe(20);
    // 供给为零 ⇒ 缺口等于整行需求（若视图自己另算一套，这里就会漂）
    const starved = computeAvailability(input({ demandQty: 30 }));
    expect(starved.shortage).toBe(computeShortage(30, 0));
  });
});

describe('doc 49 · 可满足性组装（真夹具，跑完一轮运算后按计划行取数）', () => {
  it('按计划行取数：供给四项与阶段五同源、到货批次来自同物料供应批次', async () => {
    const fx = createFixture();
    const run = await runMrp(fx.deps, { orgId: 'ORG-1', operator: 'tester' });
    expect(run.stage).toBe('completed');

    // `RunMrpDeps` 是本用例取数依赖的超集（五个仓储 + 时钟 + 组织时区），直接传同一份
    const view = await getPlanAvailability(fx.deps, { orgId: 'ORG-1', planId: 'PL-1' });
    // 计划行本身（PL-1 = 车灯）：现存 20、无在途在制批次（RM-IC 才有 500 在途）
    expect(view.plan.materialId).toBe('FG-LAMP');
    expect(view.basedOnRun.runId).toBe(run.runId);
    expect(view.basedOnRun.stage).toBe('completed');
    expect(view.today).toBe('2026-03-02'); // 夹具固定时钟 + 上海时区
    expect(view.availability.supplyQty).toBe(20);
    expect(view.availability.promisedQty).toBe(20); // 建议量 130，可承诺只有现存 20
    expect(view.availability.fullyAvailable).toBe(false);
    // 今日已有的 20 就覆盖可承诺量 ⇒ 承诺日 = 今天（周一，无需顺延）
    expect(view.availability.earliestDate).toBe('2026-03-02');
    expect(view.availability.rolledFrom).toBeNull();

    // 采购件那条带在途批次：供给合计含 500 在途，到货日 2026-03-10
    const ic = fx.planOrders.find((row) => row.materialId === 'RM-IC')!;
    const icView = await getPlanAvailability(fx.deps, { orgId: 'ORG-1', planId: ic.planId });
    expect(icView.availability.supplyQty).toBe(ic.onHand + 500);
    expect(icView.availability.basis.arrivals.map((item) => item.expectedDate)).toEqual(['2026-03-10']);
    /**
     * **同源等值**：视图算出的缺口必须等于阶段五已落库的 `kitting_result` 缺口。
     * 这是「没有第二套判定」的唯一硬证据——两处一旦分叉，齐套页与承诺视图就会报两个数。
     */
    const stored = fx.kitting.find((row) => row.materialId === 'RM-IC')!;
    expect(icView.availability.shortage).toBe(stored.shortageQty);
    // 批29 · 供应时点：RM-IC 的 500 在途批次早于需求日 → 冲抵后建议量 84 ⇒ 齐套缺口 0
    expect(stored.shortageQty).toBe(0);
    // 「同源等值」不能钉在 0 == 0 上：换到缺口 > 0 的 FG 再钉一次（两处一旦分叉仍会红）
    const fg = fx.planOrders.find((row) => row.materialId === 'FG-LAMP')!;
    const fgView = await getPlanAvailability(fx.deps, { orgId: 'ORG-1', planId: fg.planId });
    const fgStored = fx.kitting.find((row) => row.materialId === 'FG-LAMP')!;
    expect(fgView.availability.shortage).toBe(fgStored.shortageQty);
    expect(fgStored.shortageQty).toBeGreaterThan(0);
  });

  it('跨组织与不存在的计划行同样 404（不泄露别组织有这一行）', async () => {
    const fx = createFixture();
    await runMrp(fx.deps, { orgId: 'ORG-1', operator: 'tester' });
    const deps = fx.deps;
    await expect(getPlanAvailability(deps, { orgId: 'ORG-1', planId: 'PL-NOPE' })).rejects.toThrow(/不存在/);
    await expect(getPlanAvailability(deps, { orgId: 'ORG-OTHER', planId: 'PL-1' })).rejects.toThrow(
      /不存在或不属于当前组织/,
    );
  });

  it('反向探针：计划行不存在时不静默给零（先撞 NOT_FOUND，再谈数字）', async () => {
    const fx = createFixture();
    await expect(getPlanAvailability(fx.deps, { orgId: 'ORG-1', planId: 'PL-1' })).rejects.toThrow(/PL-1 不存在/);
  });
});
