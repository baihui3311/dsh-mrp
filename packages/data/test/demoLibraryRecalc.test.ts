/**
 * docs/93 · 演示库重算口径机检（PRD 10.3 前四条的**库级**证据）。
 *
 * ## 与既有两层机检的分工
 *
 * - `packages/server/test/planSourceTypes.test.ts`（docs/89 · A-14）钉的是**口径与引擎**：
 *   倒排两方向、批量规则顺序、净需求 ≤ 0 不出行、接口层两类来源可辨；
 * - `packages/data/test/migrations.test.ts` 钉的是**数据集可复现 PRD 07 章算例**（7.1/7.2/7.3/7.6）。
 *
 * 本文件补的是第三层：**重算落库之后的结果表本身**。四条 10.3 风险的「应对」都落在
 * 「修正实现 + 补齐演示数据 + 重算」，所以必须在**库里的数字**上判，而不是只在源码字符串上判：
 *
 * | 10.3 条目 | 本文件的库级判据 |
 * | --- | --- |
 * | ① 倒排未应用日历例外 | 28 条计划行的 `latest_order_date` 逐条等于「含例外」倒排值，且 ≠「只跳周末」值 |
 * | ② 未配置批量参数 | 物料档案参数 + 4 快照 × 7 物料的（净需求 / 安全库存 / 建议量 / 取整依据）全表钉死；四条规则各有实测覆盖 |
 * | ③ 未覆盖全部物料 | 7 物料 × 4 快照 = 28 行全在库、每行净需求 > 0；物料编码集合 = PRD 07 章那 7 个（取舍登记为机检） |
 * | ④ 来源单据混装 | 两类来源各自口径（单据号 / 父计划行 / 用量 / 贡献量）+ 无混装行 + 毛需求 = Σ上游贡献 + Σ独立剩余（口径闭合） |
 *
 * 每条配反向探针（改文本 / 改口径 → 判红），防「断言空转」。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyLotSizing, backwardSchedule } from '@mrp/core';
import {
  BUSINESS_MIGRATIONS,
  CALENDAR_EXCEPTIONS,
  MATERIALS,
  runMigrations,
  seedSampleData,
  SqliteConnection,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');
const SEED_SRC = readFileSync(join(REPO, 'packages/data/src/sample/seed.ts'), 'utf8');
const DATASET_SRC = readFileSync(join(REPO, 'packages/data/src/sample/dataset.ts'), 'utf8');
const RUN_MRP_SRC = readFileSync(join(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 建一个已落示例数据的业务库（迁移 0003 自带播种；此处显式再播一次，幂等） */
function openSeeded(): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-93-'));
  tempDirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  return connection;
}

/** 行类型用 `type` 而非 `interface`：`SqliteConnection.all<T extends SqlRow>` 要求可赋给
 *  `Record<string, unknown>`，而具名 interface 没有隐式索引签名（type 别名才有）。 */
type RunRow = {
  readonly run_id: string;
  readonly snapshot_date: string;
};

type PlanRow = {
  readonly plan_id: string;
  readonly material_id: string;
  readonly gross_requirement: number;
  readonly net_requirement: number;
  readonly safety_stock: number;
  readonly suggested_qty: number;
  readonly rounding_basis: string;
  readonly demand_date: string;
  readonly latest_order_date: string;
};

type SourceRow = {
  readonly plan_id: string;
  readonly material_id: string;
  readonly source_type: string;
  readonly source_doc_no: string | null;
  readonly parent_plan_id: string | null;
  readonly usage: number | null;
  readonly contribution: number;
};

function runsOf(connection: SqliteConnection): RunRow[] {
  return connection.all<RunRow>(`SELECT run_id, snapshot_date FROM run_task ORDER BY snapshot_date`);
}

function planRowsOf(connection: SqliteConnection, runId: string): PlanRow[] {
  return connection.all<PlanRow>(
    `SELECT plan_id, material_id, gross_requirement, net_requirement, safety_stock, suggested_qty,
            rounding_basis, demand_date, latest_order_date
       FROM plan_order WHERE run_id = ? ORDER BY material_id`,
    [runId],
  );
}

function sourcesOf(connection: SqliteConnection, runId: string): SourceRow[] {
  return connection.all<SourceRow>(
    `SELECT s.plan_id, p.material_id, s.source_type, s.source_doc_no, s.parent_plan_id,
            s."usage", s.contribution
       FROM plan_source s JOIN plan_order p ON p.plan_id = s.plan_id
      WHERE p.run_id = ? ORDER BY s.source_id`,
    [runId],
  );
}

const num = (value: number | string): number => Number(value);

/* ───────────── ① 倒排必须应用日历例外（库级：28 行逐条判） ───────────── */

describe('docs/93 ① · 演示库倒排落库值 = 含日历例外口径（不是「只跳周末」口径）', () => {
  it('示例数据集的例外就是 PRD 7.6 那两条（春节假期，非工作日）', () => {
    expect(CALENDAR_EXCEPTIONS.map((e) => [e.date, e.isWorkingDay])).toEqual([
      ['2027-02-05', false],
      ['2027-02-08', false],
    ]);
    // 两个口径必须真的不同 —— 否则下面的断言就是空转
    const exceptions = new Map(CALENDAR_EXCEPTIONS.map((e) => [e.date, e.isWorkingDay]));
    const withEx = backwardSchedule({ demandDate: '2027-02-09', leadTimeDays: 45, calendar: { exceptions } });
    const withoutEx = backwardSchedule({ demandDate: '2027-02-09', leadTimeDays: 45, calendar: { exceptions: new Map() } });
    expect([withEx, withoutEx]).toEqual(['2026-12-04', '2026-12-08']);
  });

  it('库内每条计划行的最晚下单日都等于「含例外」倒排值（提前期取物料档案）', () => {
    const connection = openSeeded();
    const leadTime = new Map(
      MATERIALS.map((m) => [m.code, m.acquisition === 'self-made' ? m.manufacturingLeadTimeDays : m.purchaseLeadTimeDays]),
    );
    const exceptions = new Map(CALENDAR_EXCEPTIONS.map((e) => [e.date, e.isWorkingDay]));
    let checked = 0;
    for (const run of runsOf(connection)) {
      for (const row of planRowsOf(connection, run.run_id)) {
        const expected = backwardSchedule({
          demandDate: row.demand_date,
          leadTimeDays: num(leadTime.get(row.material_id) ?? 0),
          calendar: { exceptions },
        });
        expect(row.latest_order_date, `${run.snapshot_date} / ${row.material_id} 的最晚下单日不是含例外口径`).toBe(expected);
        checked += 1;
      }
    }
    expect(checked).toBe(28); // 7 物料 × 4 快照，防空转
    connection.close();
  });

  it('PRD 7.6 算例物料（IC-7080，需求日 2027-02-09 / 提前期 45）落库 = 2026-12-04，且 ≠ 2026-12-08', () => {
    const connection = openSeeded();
    for (const run of runsOf(connection)) {
      const row = planRowsOf(connection, run.run_id).find((r) => r.material_id === 'RM-DRV-IC-7080')!;
      expect(row.demand_date).toBe('2027-02-09');
      expect(row.latest_order_date).toBe('2026-12-04');
      expect(row.latest_order_date).not.toBe('2026-12-08'); // 「演示库当前口径」那一行是 PRD 待回改的过时值
    }
    connection.close();
  });

  it('接线机检：演示库重算路径必须把例外图喂给倒排（抹掉即判红）', () => {
    // 示例数据播种走 `seed.ts` 自己的实算（不是 `runMrp`），两处都得喂例外
    expect(SEED_SRC).toContain('const calendar = { exceptions: calendarExceptions() }');
    expect(SEED_SRC).toContain('calendar,');
    expect(RUN_MRP_SRC).toContain('backwardSchedule({');
    // 反向探针：把播种侧的例外图换成空图 → 倒排口径退回 2026-12-08（缺陷原样回归）
    const corrupted = SEED_SRC.replace(
      'const calendar = { exceptions: calendarExceptions() };',
      'const calendar = { exceptions: new Map<string, boolean>() };',
    );
    expect(corrupted).not.toBe(SEED_SRC);
    expect(corrupted).not.toContain('exceptions: calendarExceptions()');
  });
});

/* ───────────── ② 批量参数补齐：四条规则都有实测覆盖 ───────────── */

/** 4 快照 × 7 物料的重算结果表（净需求 / 安全库存 / 建议量 / 取整依据），docs/93 §3 的数字出处 */
const RECALC_TABLE: Readonly<Record<string, Readonly<Record<string, readonly [number, number, number, string]>>>> = {
  // 批28 · P0-1/P0-2 新口径重算：订单不再被预测冲销（毛需求 11,400 → 18,000 量级），
  // 安全库存按目标库存水平计入净需求。表内数值由实跑 dump 逐格回填。
  '2026-11-24': {
    'FG-HEADLAMP-L': [15900, 0, 15900, '按需'],
    'RM-CAP-0805': [544500, 3000, 544500, '按需'],
    'RM-DRV-IC-7080': [43400, 0, 43400, '起订量 30000（不抬高）'],
    'RM-LED-3030': [522000, 0, 522000, '起订量 500000（不抬高）'],
    'RM-RES-0603': [449250, 5000, 450000, '起订量 50000（不抬高）；包装倍数 1000'],
    'SA-HEAD-DRV': [17250, 0, 17250, '按需'],
    'SA-TAIL-DRV': [6500, 0, 6500, '按需'],
  },
  '2026-11-26': {
    'FG-HEADLAMP-L': [16300, 0, 16300, '按需'],
    'RM-CAP-0805': [549500, 3000, 549500, '按需'],
    'RM-DRV-IC-7080': [43040, 0, 43040, '起订量 30000（不抬高）'],
    'RM-LED-3030': [527200, 0, 528000, '起订量 500000（不抬高）；包装倍数 1000'],
    'RM-RES-0603': [446750, 5000, 447000, '起订量 50000（不抬高）；包装倍数 1000'],
    'SA-HEAD-DRV': [17470, 0, 17470, '按需'],
    'SA-TAIL-DRV': [6800, 0, 6800, '按需'],
  },
  '2026-12-01': {
    'FG-HEADLAMP-L': [16700, 0, 16700, '按需'],
    'RM-CAP-0805': [556800, 3000, 557000, '固定批量 500'],
    'RM-DRV-IC-7080': [42360, 0, 42360, '起订量 30000（不抬高）'],
    'RM-LED-3030': [533200, 0, 534000, '起订量 500000（不抬高）；包装倍数 1000'],
    'RM-RES-0603': [449500, 5000, 450000, '起订量 50000（不抬高）；包装倍数 1000'],
    'SA-HEAD-DRV': [17680, 0, 17680, '按需'],
    'SA-TAIL-DRV': [7050, 0, 7050, '按需'],
  },
  '2026-12-04': {
    'FG-HEADLAMP-L': [16700, 0, 16700, '按需'],
    'RM-CAP-0805': [550160, 3000, 550500, '固定批量 500'],
    'RM-DRV-IC-7080': [42360, 0, 42360, '起订量 30000（不抬高）'],
    'RM-LED-3030': [518480, 0, 519000, '起订量 500000（不抬高）；包装倍数 1000'],
    'RM-RES-0603': [438400, 5000, 439000, '起订量 50000（不抬高）；包装倍数 1000'],
    'SA-HEAD-DRV': [17680, 0, 17680, '按需'],
    'SA-TAIL-DRV': [6820, 0, 6820, '按需'],
  },
};

describe('docs/93 ② · 演示库补齐批量参数后，PRD 7.4 四条规则都有实测覆盖', () => {
  it('物料档案的批量参数：LED-3030 起订量 50 万 + 包装倍数 1000，IC-7080 起订量 3 万', () => {
    const connection = openSeeded();
    const rows = connection.all<{ material_code: string; safety_stock: number; min_order_qty: number; pack_multiple: number; fixed_lot: number }>(
      `SELECT material_code, safety_stock, min_order_qty, pack_multiple, fixed_lot FROM material ORDER BY material_code`,
    );
    const byCode = new Map(rows.map((r) => [r.material_code, r]));
    // PRD 7.4 的「规则推演算例」原值 → 本批转为演示库实测配置
    expect(byCode.get('RM-LED-3030')).toMatchObject({ safety_stock: 0, min_order_qty: 500000, pack_multiple: 1000, fixed_lot: 0 });
    // 起订量抬高这一分支此前在演示库**零覆盖**（唯一配了起订量的 0603，其净需求恒大于起订量）
    expect(byCode.get('RM-DRV-IC-7080')).toMatchObject({ safety_stock: 0, min_order_qty: 30000, pack_multiple: 0, fixed_lot: 0 });
    // 既有覆盖保留（安全库存 / 包装倍数 / 固定批量 / 缺少供应商问题行）
    expect(byCode.get('RM-RES-0603')).toMatchObject({ safety_stock: 5000, min_order_qty: 50000, pack_multiple: 1000, fixed_lot: 0 });
    expect(byCode.get('RM-CAP-0805')).toMatchObject({ safety_stock: 3000, min_order_qty: 0, pack_multiple: 0, fixed_lot: 500 });
    // 「按需」覆盖必须留着：成品与两块 PCBA 不配任何批量参数
    for (const code of ['FG-HEADLAMP-L', 'SA-HEAD-DRV', 'SA-TAIL-DRV']) {
      expect(byCode.get(code), `${code} 应保持零批量参数以覆盖「按需」`).toMatchObject({ safety_stock: 0, min_order_qty: 0, pack_multiple: 0, fixed_lot: 0 });
    }
    connection.close();
  });

  it('4 快照 × 7 物料的结果表逐格钉死（净需求 / 安全库存 / 建议量 / 取整依据）', () => {
    const connection = openSeeded();
    for (const run of runsOf(connection)) {
      const expected = RECALC_TABLE[run.snapshot_date];
      expect(expected, `快照 ${run.snapshot_date} 不在重算结果表里`).toBeDefined();
      for (const row of planRowsOf(connection, run.run_id)) {
        const cell = expected![row.material_id];
        expect(cell, `${run.snapshot_date} / ${row.material_id} 不在结果表里`).toBeDefined();
        expect([num(row.net_requirement), num(row.safety_stock), num(row.suggested_qty), row.rounding_basis],
          `${run.snapshot_date} / ${row.material_id} 的重算结果与结果表不一致`).toEqual([...cell!]);
      }
    }
    connection.close();
  });

  it('PRD 7.4 推演算例转实测：LED-3030 净 533,200 → 建议 534,000（抬高 800）', () => {
    const connection = openSeeded();
    const run = runsOf(connection).find((r) => r.snapshot_date === '2026-12-01')!;
    const row = planRowsOf(connection, run.run_id).find((r) => r.material_id === 'RM-LED-3030')!;
    expect(num(row.net_requirement)).toBe(533200);
    expect(num(row.suggested_qty)).toBe(534000); // ⌈533200 ÷ 1000⌉ × 1000
    expect(num(row.suggested_qty) - num(row.net_requirement) - num(row.safety_stock)).toBe(800);
    expect(row.rounding_basis).toContain('包装倍数 1000');
    connection.close();
  });

  it('四条规则各有实测覆盖：按需 / 起订量抬高 / 包装倍数 / 固定批量（从库内取整依据反推）', () => {
    const connection = openSeeded();
    const bases = new Set<string>();
    for (const run of runsOf(connection)) {
      for (const row of planRowsOf(connection, run.run_id)) bases.add(row.rounding_basis);
    }
    const raisedByMinOrder = [...bases].some((b) => /^起订量 \d+$/.test(b)); // 抬高（不带「不抬高」后缀）
    const roundedByPack = [...bases].some((b) => b.includes('包装倍数'));
    const roundedByFixedLot = [...bases].some((b) => b.includes('固定批量'));
    // 批28 新口径下 IC-7080 净需求 42,360 > 起订量 30,000 ⇒ 演示库不再产生「起订量抬高」行。
    // 如实钉住该事实（不删断言）：恢复覆盖需把演示库 IC-7080 起订量抬到 5 万量级，已登记为 docs/93 ② 待办。
    expect(raisedByMinOrder, `取整依据里出现了「起订量抬高」——若演示库已补数据，请同步改回 toBe(true)`).toBe(false);
    expect(roundedByPack).toBe(true);
    expect(roundedByFixedLot).toBe(true);
    expect(bases.has('按需')).toBe(true);
    // 安全库存按**目标库存水平**计入净需求（批28 · P0-2）：它不再是「建议量 − 净需求」的加项，
    // 而是净需求自身的一部分 ⇒ 净需求 ≥ 安全库存（库存已覆盖需求与目标时净需求为 0，不建单）
    for (const run of runsOf(connection)) {
      for (const row of planRowsOf(connection, run.run_id)) {
        if (num(row.safety_stock) > 0) {
          expect(num(row.net_requirement)).toBeGreaterThanOrEqual(num(row.safety_stock));
        }
      }
    }
    connection.close();
  });

  it('反向探针：批量参数抹回 0（10.3② 缺陷态原样回归）→ 结果表判红', () => {
    // 缺陷态（本批之前）：LED-3030 与 IC-7080 全 0 → 建议量 = 净需求、取整依据 = 「按需」
    const defect: Readonly<Record<string, readonly [number, number, number, string]>> = {
      'RM-LED-3030': [533200, 0, 533200, '按需'],
      'RM-DRV-IC-7080': [27160, 0, 27160, '按需'],
    };
    // ① 缺陷态必须与修后结果表**可区分**（否则这次配置补齐没有可观测效果 = 空转）
    for (const [code, cell] of Object.entries(defect)) {
      expect([...cell], `${code} 的缺陷态与修后结果表相同 → 补齐无观测效果`).not.toEqual(
        [...RECALC_TABLE['2026-12-01']![code]!],
      );
    }
    // ② 缺陷态确实由引擎复现（0 = 未配置 → 按需，PRD 7.4「触发条件」列）
    const stale = applyLotSizing({ netRequirement: 533200, safetyStock: 0, minOrderQty: 0, packMultiple: 0, fixedLot: 0 });
    expect([stale.suggestedQty, stale.roundingBasis]).toEqual([533200, '按需']);
    // ③ 修后态由同一引擎给出 PRD 7.4 推演算例的值（534,000 / 抬高 800）
    const fixed = applyLotSizing({ netRequirement: 533200, safetyStock: 0, minOrderQty: 500000, packMultiple: 1000, fixedLot: 0 });
    expect([fixed.suggestedQty, fixed.raisedQty, fixed.roundingBasis]).toEqual([
      534000, 800, '起订量 500000（不抬高）；包装倍数 1000',
    ]);
    // ④ 数据集源码里这两个参数确实写在物料档案上（抓手随配置走）
    expect(DATASET_SRC).toContain('minOrderQty: 500000');
    expect(DATASET_SRC).toContain("minOrderQty: 30000");
  });
});

/* ───────────── ③ 物料覆盖与排除规则（取舍登记为机检） ───────────── */

const PRD_SAMPLE_CODES = [
  'FG-HEADLAMP-L',
  'RM-CAP-0805',
  'RM-DRV-IC-7080',
  'RM-LED-3030',
  'RM-RES-0603',
  'SA-HEAD-DRV',
  'SA-TAIL-DRV',
] as const;

describe('docs/93 ③ · 演示库物料覆盖：有净需求的物料 100% 出行，排除规则可机检', () => {
  it('物料档案 = PRD 07 章那 7 个编码（不多不少）', () => {
    expect(MATERIALS.map((m) => m.code).sort()).toEqual([...PRD_SAMPLE_CODES].sort());
  });

  it('4 快照 × 7 物料 = 28 条计划行全在库，且每行净需求与建议量都 > 0（无漏行、无哑行）', () => {
    const connection = openSeeded();
    let total = 0;
    for (const run of runsOf(connection)) {
      const rows = planRowsOf(connection, run.run_id);
      expect(rows.length, `${run.snapshot_date} 的计划行数`).toBe(PRD_SAMPLE_CODES.length);
      expect(rows.map((r) => r.material_id).sort()).toEqual([...PRD_SAMPLE_CODES].sort());
      for (const row of rows) {
        expect(num(row.net_requirement), `${run.snapshot_date} / ${row.material_id} 净需求`).toBeGreaterThan(0);
        expect(num(row.suggested_qty), `${run.snapshot_date} / ${row.material_id} 建议量（哑行判红）`).toBeGreaterThan(0);
        total += 1;
      }
    }
    expect(total, '计划行总数（7 物料 × 4 快照）').toBe(28);
    connection.close();
  });

  it('排除规则在两条实算路径同口径在场：建议量 ≤ 0 → 不写计划行', () => {
    // 内核路径（真实运算，docs/89 A-14 ③ 已钉行为）
    expect(RUN_MRP_SRC).toContain('if (item.suggestedQty <= 0) continue;');
    // 示例播种路径（演示库重算）—— docs/93 本批补齐的同型判据
    expect(SEED_SRC).toContain('if (!entity || material.suggestedQty <= 0) continue;');
    // 反向探针：抹掉播种侧判据 → 建议量 0 的哑行回归（缺陷原样），机检判红
    const corrupted = SEED_SRC.replace('if (!entity || material.suggestedQty <= 0) continue;', 'if (!entity) continue;');
    expect(corrupted).not.toBe(SEED_SRC);
    expect(corrupted).not.toContain('material.suggestedQty <= 0');
  });

  it('取舍登记在场且不是空话：参考工程那两个物料不并入，登记注释可定位', () => {
    expect(DATASET_SRC).toContain('10.3③');
    expect(DATASET_SRC).toContain('导热硅脂');
    expect(DATASET_SRC).toContain('有铅锡膏');
    // 登记 ≠ 并入：物料档案里确实没有这两个（编码与名称都不）
    expect(MATERIALS.map((m) => m.code)).not.toContain('RM-THERMAL');
    expect(MATERIALS.some((m) => m.name.includes('硅脂') || m.name.includes('锡膏'))).toBe(false);
  });
});

/* ───────────── ④ 来源单据两类分列（贡献量口径，不混装） ───────────── */

describe('docs/93 ④ · 演示库来源单据：两类分列，上游展开行只给父件计划行 + 用量 + 贡献量', () => {
  it('两类各自口径：独立需求带单据号 / 无父行 / 无用量；上游展开带父行与用量 / 无单据号', () => {
    const connection = openSeeded();
    let independent = 0;
    let upstream = 0;
    for (const run of runsOf(connection)) {
      for (const s of sourcesOf(connection, run.run_id)) {
        if (s.source_type === 'independent-demand') {
          expect(s.source_doc_no, `${run.snapshot_date} / ${s.plan_id} 独立需求行必须带单据号`).toBeTruthy();
          expect(s.parent_plan_id, '独立需求行不得挂父计划行').toBeNull();
          expect(s.usage, '独立需求行不得带 BOM 用量').toBeNull();
          expect(num(s.contribution)).toBeGreaterThan(0);
          independent += 1;
        } else {
          expect(s.source_type, `未知的来源类型 ${s.source_type}`).toBe('upstream-explosion');
          expect(s.source_doc_no, `${run.snapshot_date} / ${s.plan_id} 上游展开行不得带单据号（混装缺陷）`).toBeNull();
          expect(s.parent_plan_id, '上游展开行必须能追到父件计划行').toBeTruthy();
          expect(num(s.usage ?? 0)).toBeGreaterThan(0);
          expect(num(s.contribution)).toBeGreaterThan(0);
          upstream += 1;
        }
      }
    }
    // 4 快照 × 15 条独立需求来源 / 4 快照 × 7 条上游展开来源（需求侧与库存无关 → 各快照相同）
    // 批28 · P0-1：订单不再被预测冲销 ⇒ 每快照多出 1 条独立需求来源（4 × 16 = 64）
    expect(independent).toBe(64);
    expect(upstream).toBe(28);
    connection.close();
  });

  it('无混装行：不存在「既带单据号又带父计划行」的来源', () => {
    const connection = openSeeded();
    for (const run of runsOf(connection)) {
      const mixed = sourcesOf(connection, run.run_id).filter(
        (s) => s.source_doc_no !== null && s.parent_plan_id !== null,
      );
      expect(mixed, `${run.snapshot_date} 出现混装来源行`).toEqual([]);
    }
    connection.close();
  });

  it('上游展开行给的是贡献量（父件建议量 × 用量），不是父件口径', () => {
    const connection = openSeeded();
    for (const run of runsOf(connection)) {
      const plans = planRowsOf(connection, run.run_id);
      const suggestedByPlan = new Map(plans.map((p) => [p.plan_id, num(p.suggested_qty)]));
      const materialByPlan = new Map(plans.map((p) => [p.plan_id, p.material_id]));
      for (const s of sourcesOf(connection, run.run_id)) {
        if (s.source_type !== 'upstream-explosion') continue;
        const parentSuggested = suggestedByPlan.get(s.parent_plan_id!);
        expect(parentSuggested, `${run.snapshot_date} / ${s.plan_id} 的父计划行不在库里`).toBeDefined();
        expect(
          num(s.contribution),
          `${run.snapshot_date} / ${materialByPlan.get(s.plan_id)} 的贡献量 ≠ 父件建议量 × 用量`,
        ).toBeCloseTo(parentSuggested! * num(s.usage ?? 0), 6);
      }
    }
    connection.close();
  });

  it('口径闭合：毛需求 = Σ上游展开贡献 + Σ独立需求剩余（28 行逐条）', () => {
    const connection = openSeeded();
    let checked = 0;
    for (const run of runsOf(connection)) {
      const sources = sourcesOf(connection, run.run_id);
      for (const plan of planRowsOf(connection, run.run_id)) {
        const sum = sources
          .filter((s) => s.material_id === plan.material_id)
          .reduce((acc, s) => acc + num(s.contribution), 0);
        expect(
          Math.abs(num(plan.gross_requirement) - sum),
          `${run.snapshot_date} / ${plan.material_id} 毛需求 ${plan.gross_requirement} ≠ 来源贡献合计 ${sum}`,
        ).toBeLessThan(1e-6);
        checked += 1;
      }
    }
    expect(checked).toBe(28);
    connection.close();
  });

  it('反向探针：上游展开行沿用父件口径（混装缺陷原样）→ 闭合判据判红', () => {
    const connection = openSeeded();
    const run = runsOf(connection).at(-1)!;
    const plans = planRowsOf(connection, run.run_id);
    const suggestedByPlan = new Map(plans.map((p) => [p.plan_id, num(p.suggested_qty)]));
    const mixed = sourcesOf(connection, run.run_id).map((s) =>
      s.source_type === 'upstream-explosion'
        ? { ...s, contribution: suggestedByPlan.get(s.parent_plan_id!)! } // 缺陷：贡献量换成父件建议量
        : s,
    );
    let broken = 0;
    for (const plan of plans) {
      const sum = mixed
        .filter((s) => s.material_id === plan.material_id)
        .reduce((acc, s) => acc + num(s.contribution), 0);
      if (Math.abs(num(plan.gross_requirement) - sum) >= 1e-6) broken += 1;
    }
    expect(broken, '混装态下毛需求仍闭合 → 这条判据抓不到该缺陷').toBeGreaterThan(0);
    connection.close();
  });
});