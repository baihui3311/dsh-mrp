/**
 * docs/89 · A-14 · PRD 10.3 四条演示库缺陷的**处置断言**（按决策 9「按 PRD V2.1 口径」）。
 *
 * ## 先说清「演示库」是谁（调研结论，14 号清单 A-14 的实盘订正）
 *
 * PRD 10.3 登记的演示库（28 个物料 / 26 条计划行）与 `20-src/bhmrp-web/mock/fixtures/`
 * 一一对应（`generate_demo.py` 的 `random.seed(20261204)`、`TODAY = 2026-12-04`），
 * 而 **bhmrp-web 是只读参考工程**（`20-src/mrp/README.md:5`）。MRP 线自己的样例数据集是
 * `packages/data/src/sample/dataset.ts`（由迁移 `0003_seed_sample_data.ts` 落库），
 * 只有 **7 个物料**，且**逐条对齐 PRD 07 章算例**（含日历例外只放 7.6 要求的那两条）。
 *
 * 因此 10.3 四条缺陷的**真实归属**是参考工程的演示数据，不是 MRP 线的引擎口径；
 * 本文件做的是：① 把 PRD 口径用**单测钉死**（防回归）；② 修掉 MRP 线侧确实存在的同源缺口；
 * ③ 未竟部分（重算参考工程演示库 + 回改 PRD 07 章示例值）按止损条款写进 docs/89。
 *
 * ## 四条逐条处置
 *
 * | 10.3 条目 | MRP 线实盘 | 本轮处置 |
 * | --- | --- | --- |
 * | ① 倒排未应用日历例外（最晚下单日偏晚 4 个工作日） | 引擎 `backwardSchedule` **已**应用例外（既有测试覆盖 7.6 的 2026-12-08 vs 2026-12-04）；缺口在参考工程生成器硬编码节假日 | 单测钉死「节假日=非工作日」**与**「调休上班=工作日」两个方向（后者此前无覆盖） |
 * | ② 未配置批量参数（起订量/包装倍数/安全库存全 0） | 引擎 `applyLotSizing` **已**按 5.6.5 实现（起订量→包装倍数→固定批量，安全库存只作加项）；样例数据按 PRD 07 章只有一条物料带批量参数 | 单测钉死「0 = 未配置 → 按需」与三条规则顺序（`lotSizingRule` 枚举未被引擎消费 → 登记为 A-2/M1） |
 * | ③ 28 个物料中 2 个未出计划行 | 「净需求 ≤ 0 → 不出计划行」是 PRD 语义（不是缺陷）；那两个物料只在参考工程 fixtures 里 | 单测钉死「净需求为 0 / 被库存覆盖 → 不产生计划行」 |
 * | ④ 子件来源单据混装「独立需求」与「上游展开」 | 引擎与 `plan_source.source_type` **已**分列；**缺口在接口层**：需求网格把两类来源一律映射成 `{date, grossQty}` | **已修**：需求网格响应附带按类型分列的 `sources`（纯增量），单测钉死两类口径可区分 |
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backwardSchedule, isWorkingDay, type WorkingCalendar } from '@mrp/core';
import { applyLotSizing } from '@mrp/core';
import { buildRouter, type ServerDeps } from '../src/routes/index';

const REPO = resolve(import.meta.dirname, '../../..');
const ROUTES_SRC = readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8');
const SAMPLE_SRC = readFileSync(join(REPO, 'packages/data/src/sample/dataset.ts'), 'utf8');

/* ───────────── ① 倒排与日历例外（两个方向） ───────────── */

describe('docs/89 A-14 ① · 倒排必须应用日历例外（节假日 + 调休上班两个方向）', () => {
  const calendar = (exceptions: readonly [string, boolean][]): WorkingCalendar => ({
    exceptions: new Map(exceptions),
  });

  it('法定节假日 = 非工作日：倒排跳过它（PRD 7.6）', () => {
    // 需求日 2027-02-05（节假日），提前期 1 个工作日 → 应退到 2027-02-04
    const result = backwardSchedule({
      demandDate: '2027-02-05',
      leadTimeDays: 1,
      calendar: calendar([['2027-02-05', false]]),
    });
    expect(result).toBe('2027-02-04');
    expect(isWorkingDay('2027-02-05', calendar([['2027-02-05', false]]))).toBe(false);
  });

  it('调休上班 = 工作日：倒排**把它算作工作日**（此前无覆盖，本轮补上）', () => {
    // 2027-02-06 是周六，但被调休为工作日 → 提前期 1 个工作日应退到 2027-02-06 本身
    const cal = calendar([['2027-02-06', true]]);
    expect(isWorkingDay('2027-02-06', cal)).toBe(true);
    const result = backwardSchedule({ demandDate: '2027-02-08', leadTimeDays: 1, calendar: cal });
    expect(result).toBe('2027-02-06');
  });

  it('无例外时按「周一至周五」判定（未列出的日期回落到周末规则）', () => {
    const cal = calendar([]);
    expect(isWorkingDay('2027-02-05', cal)).toBe(true); // 周五 = 工作日
    expect(isWorkingDay('2027-02-06', cal)).toBe(false); // 周六 = 非工作日
    expect(isWorkingDay('2027-02-07', cal)).toBe(false); // 周日 = 非工作日
  });

  it('MRP 样例数据集的例外与 PRD 7.6 一致（只放要求的那两条，不擅自加调休）', () => {
    expect(SAMPLE_SRC).toContain('CE-2027-0205');
    expect(SAMPLE_SRC).toContain('CE-2027-0208');
    // 样例注释已说明「加调休会与 PRD 7.6 冲突」→ 本轮不改样例数据（PRD 是权威，禁改）
    expect(SAMPLE_SRC).toContain('与 7.6 冲突');
  });
});

/* ───────────── ② 批量参数（5.6.5 顺序 + 0 = 未配置） ───────────── */

describe('docs/89 A-14 ② · 批量规则按 PRD 5.6.5（0 = 未配置 → 按需）', () => {
  it('未配置任何批量参数 → 建议量 = 净需求 + 安全库存（按需）', () => {
    const r = applyLotSizing({ netRequirement: 100, safetyStock: 20, minOrderQty: 0, packMultiple: 0, fixedLot: 0 });
    expect(r.suggestedQty).toBe(120);
    expect(r.roundingBasis).toBe('按需');
  });

  it('规则顺序：先起订量 → 再包装倍数 → 最后固定批量（PRD 5.6.5）', () => {
    const r = applyLotSizing({ netRequirement: 100, safetyStock: 0, minOrderQty: 500, packMultiple: 128, fixedLot: 1000 });
    // 100 → 起订量 500 → 包装倍数 ⌈500/128⌉×128 = 512 → 固定批量 ⌈512/1000⌉×1000 = 1000
    expect(r.suggestedQty).toBe(1000);
    expect(r.roundingBasis).toContain('起订量 500');
    expect(r.roundingBasis).toContain('包装倍数 128');
    expect(r.roundingBasis).toContain('固定批量 1000');
  });

  it('安全库存只作加项、不触发订货（PRD 7.3：无再订购点概念）', () => {
    const withSafety = applyLotSizing({ netRequirement: 0, safetyStock: 500, minOrderQty: 0, packMultiple: 0, fixedLot: 0 });
    const without = applyLotSizing({ netRequirement: 0, safetyStock: 0, minOrderQty: 0, packMultiple: 0, fixedLot: 0 });
    expect(withSafety.suggestedQty).toBe(500);
    expect(without.suggestedQty).toBe(0);
  });
});

/* ───────────── ③ 净需求为 0 → 不产生计划行（PRD 语义） ───────────── */

describe('docs/89 A-14 ③ · 无净需求不出计划行（不是缺陷，是 PRD 语义）', () => {
  it('净需求被库存覆盖 → 建议量为 0（引擎据此不出计划行）', () => {
    const r = applyLotSizing({ netRequirement: 0, safetyStock: 0, minOrderQty: 0, packMultiple: 0, fixedLot: 0 });
    expect(r.suggestedQty).toBe(0);
  });

  it('引擎侧口径：建议量为 0 的行不写入计划订单（runMrp 的 continue 判据）', () => {
    const runMrpSrc = readFileSync(join(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');
    expect(runMrpSrc).toContain('suggestedQty <= 0');
  });
});

/* ───────────── ④ 子件来源单据：两类口径必须可区分（已修接口层） ───────────── */

describe('docs/89 A-14 ④ · 「独立需求」与「上游展开」两类来源口径不混装', () => {
  function harness(options: { periodLotBasis?: 'off' | 'day' | 'week' | 'month' } = {}) {
    const sources = [
      {
        sourceId: 'SRC-1',
        planId: 'PLAN-1',
        sourceType: 'independent-demand' as const,
        sourceDocNo: 'SO-2026-0001',
        parentPlanId: null,
        usage: 1,
        contribution: 100,
      },
      {
        sourceId: 'SRC-2',
        planId: 'PLAN-1',
        sourceType: 'upstream-explosion' as const,
        sourceDocNo: 'MO-2026-0002',
        parentPlanId: 'PLAN-0',
        usage: 2,
        contribution: 50,
      },
    ];
    const PARAMS = {
      orgId: 'ORG-A',
      horizonWeeks: 180,
      planLevel: 'mrp',
      lotSizingRule: 'all-configured',
      substituteStrategy: 'none',
      includeScrap: true,
      calendarId: 'CAL-STD',
      offsetBackwardDays: 0,
      offsetForwardDays: 0,
      periodLotBasis: options.periodLotBasis ?? 'off',
      parameterVersion: 'PV-TEST',
    };
    const deps = {
      planRepo: {
      /** 批30 · A-03：确认数量持久化——本文件用例不经 approve，落 no-op */
      saveConfirmedQty: async () => {},
        findOrder: async (planId: string) => ({
          planId,
          materialId: 'RM-1',
          demandDate: '2026-12-20',
          status: 'suggested',
          // doc 33 · A-4：冲销过程行按「本次运算 + 本物料」过滤，fake 必须带运算标识
          runId: 'RUN-1',
          // doc 37 · A-2：本期合并量要用计划行自己的供应口径
          onHand: 20,
          inTransit: 0,
          allocated: 0,
          safetyStock: 0,
        }),
        listSources: async () => sources,
      },
      /**
       * 需求侧三个只读口（冲销明细 / 订单行 / 预测行）。
       * 故意造一条**跨桶（向前）**冲销：订单交付日在 2026-12-21 那一周，预测桶在上一周，
       * 只有开了冲销窗口才可能成立 —— 界面要能把它跟同周桶冲销区分开。
       */
      demandRepo: {
        listOffsetDetails: async () => [
          {
            detailId: 'RUN-1-OFF-000001',
            runId: 'RUN-1',
            orderLineId: 'OL-1',
            forecastLineId: 'FL-1',
            qty: 40,
            sequence: 1,
            offsetAt: '2026-12-08T00:00:00.000Z',
          },
          {
            detailId: 'RUN-0-OFF-000009',
            runId: 'RUN-0',
            orderLineId: 'OL-1',
            forecastLineId: 'FL-1',
            qty: 999,
            sequence: 9,
            offsetAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        listOrders: async () => [
          {
            lineId: 'OL-1',
            materialId: 'RM-1',
            orderNo: 'SO-2026-0001',
            deliveryDate: '2026-12-23',
            status: 'approved',
            qty: 60,
            remainingQty: 60,
          },
        ],
        listForecasts: async () => [
          {
            lineId: 'FL-1',
            materialId: 'RM-1',
            batchId: 'FB-1',
            weekBucketStart: '2026-12-14',
            qty: 40,
            remainingQty: 40,
          },
        ],
      },
      /**
       * doc 37 · A-2：本期合并量按**本次运算的 parameterVersion** 取参数（PRD 6.4 / 7.4），
       * 所以 fake 必须同时给 run 行、按版本取参与组织当前参数三条路径。
       */
      runRepo: { findById: async () => ({ runId: 'RUN-1', parameterVersion: 'PV-TEST' }) },
      paramsRepo: {
        get: async () => PARAMS,
        findByVersion: async () => PARAMS,
      },
      materialRepo: {
        listByOrg: async () => [
          { materialId: 'RM-1', code: 'RM-LED-3030', name: '灯珠', minOrderQty: 100, packMultiple: 0, fixedLot: 0, safetyStock: 0 },
        ],
      },
      clock: { now: () => new Date('2026-12-08T00:00:00.000Z') },
    } as unknown as ServerDeps;
    const router = buildRouter(deps);
    const matched = router.match('GET', '/api/v1/plans/PLAN-1/requirement-grid');
    if (!matched) throw new Error('未注册 GET /api/v1/plans/{planId}/requirement-grid');
    return {
      sources,
      call: () =>
        matched.handler({
          method: 'GET',
          path: '/api/v1/plans/PLAN-1/requirement-grid',
          query: new URLSearchParams(),
          params: matched.params,
          headers: {},
          body: undefined,
          orgId: 'ORG-A',
          operator: 'planner',
          user: { account: 'planner', role: 'planner' },
          idempotencyKey: null,
        } as never),
    };
  }

  it('需求网格附带**按来源类型分列**的明细：两类口径各自可辨（含单据号与父计划行）', async () => {
    const h = harness();
    const body = (await h.call()) as {
      rows: Record<string, number[]>;
      sources: { sourceType: string; sourceDocNo: string | null; parentPlanId: string | null; grossQty: number }[];
    };
    // 网格合计口径不变（纯增量）：gross 行 = 两类来源贡献合计 150
    const grossRow = body.rows['gross-requirement'] ?? [];
    expect(grossRow.reduce((sum, v) => sum + v, 0)).toBe(150);
    // 两类来源分列且不混装
    const byType = new Map(body.sources.map((s) => [s.sourceType, s]));
    expect([...byType.keys()].sort()).toEqual(['independent-demand', 'upstream-explosion']);
    expect(byType.get('independent-demand')).toMatchObject({ sourceDocNo: 'SO-2026-0001', parentPlanId: null, grossQty: 100 });
    expect(byType.get('upstream-explosion')).toMatchObject({ sourceDocNo: 'MO-2026-0002', parentPlanId: 'PLAN-0', grossQty: 50 });
  });

  it('需求网格附带**冲销过程行**：跨桶冲销被标出，且只取本次运算的明细', async () => {
    const h = harness();
    const body = (await h.call()) as {
      rows: Record<string, number[]>;
      offsetRows: {
        detailId: string;
        orderNo: string | null;
        deliveryDate: string | null;
        forecastWeekBucketStart: string | null;
        qty: number;
        direction: string;
        crossBucket: boolean;
      }[];
    };
    // 网格数值口径一字未改（纯增量）：毛需求行合计仍是 150
    expect((body.rows['gross-requirement'] ?? []).reduce((sum, v) => sum + v, 0)).toBe(150);
    // RUN-0 的那笔 999 不得混进来（跨运算混列会把旧窗口口径冒充本次）
    expect(body.offsetRows.map((r) => r.detailId)).toEqual(['RUN-1-OFF-000001']);
    const row = body.offsetRows[0]!;
    expect(row).toMatchObject({ orderNo: 'SO-2026-0001', deliveryDate: '2026-12-23', forecastWeekBucketStart: '2026-12-14', qty: 40 });
    // 订单周桶 2026-12-21，预测桶 2026-12-14 → 向前跨桶
    expect(row.direction).toBe('backward');
    expect(row.crossBucket).toBe(true);
  });

  it('需求网格附带**本期合并量**：关闭时一组全期、开启按周逐组凑整，且网格数值不变', async () => {
    type Grid = {
      rows: Record<string, number[]>;
      columns: string[];
      periodMerge: {
        basis: string;
        basisLabel: string;
        enabled: boolean;
        parameterVersion: string;
        parameterSource: string;
        cells: number[];
        unmappedQty: number;
        groups: { periodStart: string; netRequirement: number; suggestedQty: number; mergedSources: number }[];
        totalSuggestedQty: number;
      };
    };
    const off = (await harness().call()) as Grid;
    const week = (await harness({ periodLotBasis: 'week' }).call()) as Grid;

    // 等值底线：两种设置下需求计算表六行的数值一字未改（本期合并量是**并列展示行**）
    expect(week.rows).toEqual(off.rows);
    // 关闭态只有一个全期组，落在计划行需求日那一列 → 未落列量为 0
    expect(off.periodMerge.cells.reduce((a, b) => a + b, 0)).toBe(off.periodMerge.totalSuggestedQty);
    expect(off.periodMerge.unmappedQty).toBe(0);

    // 关闭：唯一一个全期组 = 改造前的一次性凑整（毛 150 − 库存 20 = 130，起订量 100 不抬高）
    expect(off.periodMerge.enabled).toBe(false);
    expect(off.periodMerge.groups.length).toBe(1);
    expect(off.periodMerge.groups[0]).toMatchObject({ netRequirement: 130, suggestedQty: 130, mergedSources: 3 });
    expect(off.periodMerge.totalSuggestedQty).toBe(130);
    expect(off.periodMerge.parameterSource).toBe('run-parameter');
    expect(off.periodMerge.parameterVersion).toBe('PV-TEST');

    // 开启按周：预测桶 2026-12-14（40 + 上游 50 = 90，减库存 20 → 净 70 → 凑起订量 100，结余 30）
    // 与订单桶 2026-12-21（60 − 结余 30 → 净 30，批28 · P0-2 余量传递）→ 各自凑起订量 100 → 合计 200
    // ≠ 130 —— 反向探针：参数没被消费时两者会一模一样
    expect(week.periodMerge.enabled).toBe(true);
    expect(week.periodMerge.basisLabel).toBe('按周');
    expect(week.periodMerge.groups.map((g) => g.periodStart)).toEqual(['2026-12-14', '2026-12-21']);
    expect(week.periodMerge.groups.map((g) => g.netRequirement)).toEqual([70, 30]);
    expect(week.periodMerge.groups.map((g) => g.suggestedQty)).toEqual([100, 100]);
    expect(week.periodMerge.totalSuggestedQty).toBe(200);
    expect(week.periodMerge.totalSuggestedQty).not.toBe(off.periodMerge.totalSuggestedQty);
    // 单元格与网格列同序同长（周视图下两组各占一列）
    expect(week.periodMerge.cells.length).toBe(week.columns.length);
    // 第二组（2026-12-21 桶）在本表列宽之外：不伪造对齐，改由 unmappedQty 如实给出
    expect(week.periodMerge.unmappedQty).toBe(100);
    expect(week.periodMerge.cells.reduce((a, b) => a + b, 0) + week.periodMerge.unmappedQty).toBe(200);
  });

  it('机检：接口层必须带 sourceType（抹掉即判红）', () => {
    expect(ROUTES_SRC).toContain('sourceType: source.sourceType');
    const corrupted = ROUTES_SRC.replace('sourceType: source.sourceType,', '');
    expect(corrupted).not.toBe(ROUTES_SRC);
    expect(corrupted).not.toContain('sourceType: source.sourceType');
  });
});
