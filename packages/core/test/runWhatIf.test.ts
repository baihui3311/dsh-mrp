/**
 * doc 48 · P1-1（A-6 / 裁决 C-3）—— what-if 试算的单元验收（内存假仓储，与重放共用夹具）。
 *
 * 钉四件事，每件都对应一条裁决而不是实现细节：
 *  1. **零落库**（C-3「试算不落快照」的完整版）：运算任务、快照、冲销明细与业务行回写、
 *     计划行 / 来源 / 追溯 / 问题 / 齐套、审计——试算前后**逐项等值**；
 *     并留一条**对照组**（同夹具跑一次真实运算必须涨），否则「没涨」可能只是假件坏了（空转的绿）。
 *  2. **输入冻结**：不带覆盖的试算与基线逐值相同 ⇒ 差异只可能来自参数，不会混进「这两天新到的库存」。
 *  3. **差异可手算**：冲销窗口放开 7 天 ⇒ 顶层 −50、子件层跟着 −50，两侧原值都要在行里。
 *  4. **拒绝的形状**：未定义字段 / 非法枚举 / 系统字段 / 没有基线 / 基线未完成 / 算法版本变了，
 *     都得当场拒并说清原因——拼错参数名如果被当成「这个参数没影响」，比不试更坏。
 *  5. **拦网自身的覆盖面**（doc 52 · O7a 必须修 #2）：写点扫描机检改成反向定义 + 禁别名 +
 *     `supplyRepo` 快照号读口对账 + `PlanRepo` 收集桶对账，每条都配合成源码探针。
 */
import { describe, expect, it } from 'vitest';
import { runMrp, ALGORITHM_VERSION } from '../src/application/usecases/runMrp';
import {
  PLAN_WRITE_BUCKETS,
  PLAN_WRITE_UNCOLLECTED,
  WHAT_IF_BLOCKED_WRITES,
  runWhatIf,
} from '../src/application/usecases/runWhatIf';
import { DomainError } from '../src/domain/errors/codes';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createFixture } from './helpers/runFixture';

const ORG_ID = 'ORG-1';

/** 建一条已完成的基线运算（试算必须有基线） */
async function withBaseline() {
  const fx = createFixture();
  const base = await runMrp(fx.deps, { orgId: ORG_ID, operator: 'tester' });
  return { fx, base };
}

function snapshotCounts(fx: Awaited<ReturnType<typeof withBaseline>>['fx']) {
  return {
    runs: fx.runs.size,
    snapshots: fx.snapshots.length,
    stageEvents: fx.stageEvents.length,
    planOrders: fx.planOrders.length,
    planSources: fx.planSources.length,
    planPaths: fx.planPaths.length,
    kitting: fx.kitting.length,
    issues: fx.issues.length,
    offsetDetails: fx.offsetDetails.length,
    audits: fx.audits.length,
    // 业务行的冲销量（`saveOffsetResult` 的回写目标）——「不写业务库计划态」看的就是这两列
    offsets: [...fx.orders.values(), ...fx.forecasts.values()].map((row) => row.offsetQty).join(','),
  };
}

describe('doc 48 · what-if 试算', () => {
  it('零落库：试算前后每个集合逐项等值，且写闸门确实拦下了写操作', async () => {
    const { fx } = await withBaseline();
    const before = snapshotCounts(fx);

    const result = await runWhatIf(fx.deps, {
      orgId: ORG_ID,
      operator: 'tester',
      parameterOverrides: { offsetForwardDays: 7 },
    });

    expect(snapshotCounts(fx)).toEqual(before);
    /**
     * 反空转对照：**同一条夹具跑真实运算必须涨**。
     * 没有这一条，「试算前后没涨」可能只是因为假件根本不记账。
     */
    const control = createFixture();
    const controlBefore = snapshotCounts(control);
    await runMrp(control.deps, { orgId: ORG_ID, operator: 'tester' });
    const controlAfter = snapshotCounts(control);
    expect(controlAfter.planOrders, '对照组应已写入计划行').toBeGreaterThan(controlBefore.planOrders);
    expect(controlAfter.runs).toBeGreaterThan(controlBefore.runs);
    expect(controlAfter.snapshots).toBeGreaterThan(controlBefore.snapshots);
    expect(controlAfter.audits).toBeGreaterThan(controlBefore.audits);

    // 正面证据：被拦下的写操作逐条点名（不是「我保证没写」的自我声明）
    expect(result.blockedWrites).toEqual(
      expect.arrayContaining([
        'RunRepo.create',
        'RunRepo.update',
        'RunRepo.appendStageEvent',
        'SnapshotRepo.append',
        'DemandRepo.appendOffsetDetails',
        'DemandRepo.saveOffsetResult',
        'PlanRepo.appendOrders',
        'PlanRepo.appendKitting',
        'AuditRepo.append',
      ]),
    );
    // 试算编号是 `WI-` 前缀，且库里查不到它（防「其实落了一条 run」）
    expect(result.whatIfId.startsWith('WI-')).toBe(true);
    expect(await fx.deps.runRepo.findById(result.whatIfId)).toBeNull();
  });

  it('输入冻结：不带覆盖的试算与基线逐值相同（差异只可能来自参数）', async () => {
    const { fx, base } = await withBaseline();
    const result = await runWhatIf(fx.deps, { orgId: ORG_ID, operator: 'tester', parameterOverrides: {} });
    expect(base.stage).toBe('completed');
    expect(result.comparison.identical, JSON.stringify(result.comparison.rows)).toBe(true);
    expect(result.comparison.rows).toEqual([]);
    expect(result.comparison.differs).toBe(false);
    expect(result.planOrders.length).toBe(result.baseRun.planRowCount);
    expect(result.baseRun.runId).toBe(base.runId);
    expect(result.baseRun.snapshotNo).toBe(base.snapshotNo);
  });

  it('差异可手算：关掉报废计入 → 只有采购件变，584 → 560 逐字对得上', async () => {
    const { fx } = await withBaseline();
    const result = await runWhatIf(fx.deps, {
      orgId: ORG_ID,
      operator: 'tester',
      parameterOverrides: { includeScrap: false },
    });
    /**
     * 手算依据（夹具固定值）：
     *  - SA-DRV 建议量 240 不变（顶层需求与库存都没动，报废只作用在展开的用量上）；
     *  - RM-IC：来自 SA-DRV 的贡献 240 × 用量 2 = 480，含报废时 ×(1+0.05) = **504**，
     *    加自身独立需求 80 ⇒ 584；关报废后 480 + 80 = **560**（−24，正好是那 5% 的损耗）。
     */
    const rows = Object.fromEntries(result.comparison.rows.map((row) => [row.materialId, row]));
    expect(Object.keys(rows)).toEqual(['RM-IC']);
    // 批29 · 供应时点：基线已被冻结在途批次 500 冲抵 ⇒ 584 → 84；关报废后 84 → 60（−24 损耗不变）
    expect(rows['RM-IC']!.suggestedQty).toEqual({ original: 84, replay: 60 });
    expect(rows['RM-IC']!.presence).toBe('both');
    expect(rows['RM-IC']!.materialCode).toBe('RM-IC');
    // 批29 · 供应时点：RM-IC 基线已被冻结在途批次 500 冲抵（584 → 84），关报废后 84 → 60
    expect(rows['RM-IC']!.netRequirement).toEqual({ base: 84, whatIf: 60 });
    // 未变化的物料不进差异表（否则「差异视图」等于把清单再抄一遍）
    expect(rows['FG-LAMP']).toBeUndefined();
    expect(result.comparison.identical).toBe(false);
    expect(result.overriddenParameters).toEqual([
      { field: 'includeScrap', label: expect.any(String), before: true, after: false },
    ]);
  });

  it('多层传导原样反映：冲销窗口放开 7 天 → 三层数量一起变（实测值钉住，不另写一套试算算法）', async () => {
    const { fx } = await withBaseline();
    const result = await runWhatIf(fx.deps, {
      orgId: ORG_ID,
      operator: 'tester',
      parameterOverrides: { offsetForwardDays: 7 },
    });
    // 冲销引擎自身的窗口口径在 `forecastOffsetWindow.test.ts` 有专项用例；
    // 本用例只验一件事：**试算走的是同一条内核路径**，所以那套结果被原样反映出来。
    const qty = Object.fromEntries(result.planOrders.map((row) => [row.materialId, row.suggestedQty]));
    // 批28 · P0-1 后订单不再被预测冲销：窗口放开只减少预测剩余，订单全额保留 ⇒ 三层实测值上移
    expect(qty).toEqual({ 'FG-LAMP': 80, 'SA-DRV': 190, 'RM-IC': 479 });
    const rows = Object.fromEntries(result.comparison.rows.map((row) => [row.materialId, row]));
    expect(Object.keys(rows).sort()).toEqual(['FG-LAMP', 'RM-IC', 'SA-DRV']);
    expect(rows['FG-LAMP']!.suggestedQty).toEqual({ original: 130, replay: 80 });
    // 需求日没变（订单仍是最早需求），差异体现在量上——两侧原值不该被省略
    expect(rows['FG-LAMP']!.demandDate).toBeNull();
    expect(result.comparison.suggestedQtyDiffs['FG-LAMP']).toEqual({ original: 130, replay: 80 });
    expect(result.comparison.baseParameterVersion).toBe('PV-1');
    // 试算不改参数版本口径：覆盖是临时的，`PV-` 一字未动（不冒充「已升版」）
    expect(result.comparison.whatIfParameterVersion).toBe('PV-1');
    // 试算参数的完整口径回传（界面要显示「这次到底按什么算的」）
    expect(result.effectiveParameters.find((item) => item.field === 'offsetForwardDays')?.value).toBe(7);
    // 固定说明随结果下发，屏侧不另写一份
    expect(result.comparison.notes.join('')).toContain('不入库');
    expect(result.comparison.notes.join('')).toContain('不可下推');
  });

  it('缺行按 presence 点名：基线有行、试算不再产生时缺侧给 null 而不是 0', async () => {
    const { fx } = await withBaseline();
    /**
     * 制造「一行消失」的形状：把采购件从物料档案里撤掉（主数据是**实时读**的，
     * 库存与供应才按基线快照冻结——这条差异表的口径差异要在 PRD 里说清）。
     */
    fx.materials.delete('RM-IC');
    const result = await runWhatIf(fx.deps, { orgId: ORG_ID, operator: 'tester', parameterOverrides: {} });
    const gone = result.comparison.rows.find((row) => row.materialId === 'RM-IC');
    expect(gone?.presence).toBe('base-only');
    // 批29 · 供应时点：基线 RM-IC 已被冻结在途批次冲抵 ⇒ 584 → 84
    expect(gone?.suggestedQty).toEqual({ original: 84, replay: null });
    expect(gone?.netRequirement).toEqual({ base: 84, whatIf: null });
    expect(gone?.planType).toEqual({ base: 'purchase', whatIf: null });
    // 行数两侧原样回传（界面要显示「基线 3 行 → 试算 2 行」，不是只报一个布尔）
    expect(result.comparison.planRowCount).toEqual({ original: 3, replay: 2 });
    // 消失的行不进试算结果集
    expect(result.planOrders.map((row) => row.materialId)).toEqual(['FG-LAMP', 'SA-DRV']);
  });

  it('拒绝的形状：未定义字段 / 非法枚举 / 系统字段 / 无基线 / 基线未完成 / 算法版本漂移', async () => {
    const { fx, base } = await withBaseline();

    /*
     * 这三条走 `as never`：TS 侧的覆盖类型本来就只允许那九项（编译期已挡），
     * 但**运行时守卫**要挡的是 HTTP 形状的请求体（手写 JSON / 别的客户端 / 前端拼对象），
     * 那一路没有类型可依赖——所以断言必须照样打在运行时判据上。
     */
    const typo = { lotSizingRules: 'min-order' } as never;
    await expect(runWhatIf(fx.deps, { orgId: ORG_ID, operator: 't', parameterOverrides: typo })).rejects.toThrow(
      /未定义字段/,
    );
    const wrongType = { horizonWeeks: '八周' } as never;
    await expect(runWhatIf(fx.deps, { orgId: ORG_ID, operator: 't', parameterOverrides: wrongType })).rejects.toThrow(
      /展望期/,
    );
    // 系统字段不接受覆盖（`orgId` 由会话决定，`parameterVersion` 是系统生成的）
    const systemField = { parameterVersion: 'PV-9' } as never;
    await expect(runWhatIf(fx.deps, { orgId: ORG_ID, operator: 't', parameterOverrides: systemField })).rejects.toThrow(
      /未定义字段/,
    );

    const empty = createFixture();
    await expect(
      runWhatIf(empty.deps, { orgId: ORG_ID, operator: 't', parameterOverrides: { horizonWeeks: 4 } }),
    ).rejects.toThrow(/还没有已完成的运算/);

    // 基线未完成：把基线阶段改成 running 再试
    const draft = createFixture();
    await runMrp(draft.deps, { orgId: ORG_ID, operator: 't' });
    const running = [...draft.runs.values()][0]!;
    running.stage = 'offset';
    await expect(
      runWhatIf(draft.deps, {
        orgId: ORG_ID,
        operator: 't',
        baseRunId: running.runId,
        parameterOverrides: { horizonWeeks: 4 },
      }),
    ).rejects.toThrow(/未完成的结果不能当试算基线/);

    // 算法版本漂移：差异里混着算法改动 → 直接拒（与重放同一条闸门）
    const drifted = createFixture();
    await runMrp(drifted.deps, { orgId: ORG_ID, operator: 't' });
    const stale = [...drifted.runs.values()][0]!;
    stale.algorithmVersion = '2020.1.1';
    const error = await runWhatIf(drifted.deps, {
      orgId: ORG_ID,
      operator: 't',
      baseRunId: stale.runId,
      parameterOverrides: { horizonWeeks: 4 },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).message).toContain(ALGORITHM_VERSION);
    expect(base.stage).toBe('completed');
  });

  it('基准不被污染：试算后「最近一轮已完成运算」仍是原来那一轮', async () => {
    const { fx, base } = await withBaseline();
    await runWhatIf(fx.deps, { orgId: ORG_ID, operator: 't', parameterOverrides: { horizonWeeks: 4 } });
    const runs = await fx.deps.runRepo.listByOrg(ORG_ID);
    expect(runs.map((run) => run.runId)).toEqual([base.runId]);
    const completed = runs.filter((run) => run.stage === 'completed');
    expect(completed.map((run) => run.runId)).toEqual([base.runId]);
    // 再跑一次真实运算：它的锁定基准必须是基线，而不是那次试算
    const next = await runMrp(fx.deps, { orgId: ORG_ID, operator: 't' });
    expect(next.stage).toBe('completed');
    expect((await fx.deps.runRepo.listByOrg(ORG_ID)).map((run) => run.runId).sort()).toEqual(
      [base.runId, next.runId].sort(),
    );
  });

  /* ══════════ 拦网自身的覆盖面（doc 52 · O7a 必须修 #2）══════════
   * 历史教训（与下面 `stripComments` 那句「注释也算命中」同族）：
   * **静态扫描型机检的覆盖面完全取决于它的正则假设，而假设不会自己喊出来。**
   * 改造前的两条假设都能被无声绕过：
   *  ① 扫描正则要求字面 `deps.` 前缀 —— 有人为了可读性写 `const plan = deps.planRepo`
   *     再 `plan.appendOrders(...)`，一条也抓不到；而清单里那项在端口上仍然存在，
   *     「清单方法必须仍是端口方法」也不会红 ⇒ **等集断言照样绿**，该写点却没进闸门
   *     ⇒ 试算偷偷落库。
   *  ② 写判定用**正向**动词表 —— 表外新动词（`clearPhaseCache` / `resetRun`）
   *     既不进 found、也不要求进清单，同样静默放行。
   * 现在：写判定**反向定义**（端口方法名不在读前缀 `list|get|find|count|has|query` 里的一律算写；
   * 读方法名集合比写方法名集合稳定得多）+ 扫描**认别名** + **显式禁别名** +
   * 快照号读口与收集桶逐项对账。每条都配合成源码探针，证明它真会红。
   */
  const READ_PREFIX = /^(list|get|find|count|has|query)/;
  /** 一份**刻意放宽**的正向写表（含 purge/write/complete/reset/clear/erase）：
   *  只用来说明「反向定义 ⊇ 任何正向表」，不作为判定依据 */
  const WIDE_WRITE_PREFIX =
    /^(append|save|create|update|void|mark|set|delete|insert|upsert|remove|disable|purge|write|complete|reset|clear|erase)/;

  function stripComments(src: string): string {
    // 去注释后扫，免得注释里提到的方法名把清单撑大（历史教训：注释也算命中）
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  }
  const read = (rel: string) => stripComments(readFileSync(resolve(import.meta.dirname, rel), 'utf8'));
  const RUN_MRP = read('../src/application/usecases/runMrp.ts');
  const RUN_WHATIF = read('../src/application/usecases/runWhatIf.ts');
  /**
   * doc 60 · 裁决③：扫描面必须含 **runMrp 组合使用的用例模块**。
   * 只扫 `runMrp.ts` 会被"把写点挪进 helper 文件"绕过（留存裁剪正是这种形状：
   * `pruneSnapshotRetention` 里调 `snapshotRepo.archiveSnapshot`）。
   * 与其在清单上手抄一条祈祷别漏，不如把组合进内核路径的模块一起扫。
   */
  const SNAPSHOT_RETENTION = read('../src/application/usecases/snapshotRetention.ts');
  const KERNEL_SCAN = `${RUN_MRP}\n${SNAPSHOT_RETENTION}`;
  const PORTS = readFileSync(resolve(import.meta.dirname, '../src/application/ports/repositories.ts'), 'utf8');
  const PORT_METHODS = new Set([...PORTS.matchAll(/^\s{2}([a-zA-Z]+)\(/gm)].map((m) => m[1]!));

  /** `const plan = deps.planRepo` → `plan` → `PlanRepo`（别名也要进扫描，不然等于没修） */
  function aliasMap(code: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*deps\.(\w+Repo)\b/g)) {
      const repo = m[2]!;
      out.set(m[1]!, `${repo.charAt(0).toUpperCase()}${repo.slice(1)}`);
    }
    return out;
  }
  /** 起别名 / 解构仓储 = 会让扫描正则弄哑的两种写法，显式禁掉（探针见下） */
  function findRepoAliases(code: string): string[] {
    const hits = [...code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*deps\.\w+Repo\b/g)].map(
      (m) => `别名 ${m[1]} = deps.…Repo`,
    );
    hits.push(
      ...[...code.matchAll(/\b(?:const|let|var)\s*\{[^{}]*\}\s*=\s*deps\b/g)].map((m) => `解构 ${m[0].slice(0, 60)}`),
    );
    return hits;
  }
  /** 扫「仓储.方法(」调用（含别名解析），按**反向定义**分成写 / 读两组 `Repo.method`。
   *  `portMethods` 可注入合成端口（探针要模拟「端口新加了写方法」这件事） */
  function scanRepoCalls(
    code: string,
    portMethods: ReadonlySet<string> = PORT_METHODS,
  ): { writes: Set<string>; reads: Set<string> } {
    const aliases = aliasMap(code);
    const writes = new Set<string>();
    const reads = new Set<string>();
    for (const m of code.matchAll(/\b([A-Za-z]\w*Repo)\.(\w+)\(/g)) {
      const name = m[1]!;
      const method = m[2]!;
      if (!portMethods.has(method)) continue; // 不是端口方法（局部变量的 `Map.set` 之类）
      const label = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
      (READ_PREFIX.test(method) ? reads : writes).add(`${label}.${method}`);
    }
    for (const [alias, label] of aliases) {
      for (const m of code.matchAll(new RegExp(`\\b${alias}\\.(\\w+)\\(`, 'g'))) {
        const method = m[1]!;
        if (!portMethods.has(method)) continue;
        (READ_PREFIX.test(method) ? reads : writes).add(`${label}.${method}`);
      }
    }
    return { writes, reads };
  }
  /** 端口接口里**带 `snapshotNo` 入参**的方法名（这类读口必须按基线快照号重定向） */
  function snapshotNoReadMethods(ifaceSrc: string): string[] {
    return [...ifaceSrc.matchAll(/^\s{2}([a-zA-Z]\w*)\(([^)]*snapshotNo[^)]*)\)/gm)].map((m) => m[1]!);
  }
  /** 用例源码里 `supplyRepo` 代理块重写了哪些方法 */
  function proxiedSupplyReads(useCaseSrc: string): string[] {
    const start = useCaseSrc.indexOf('supplyRepo: {');
    expect(start, 'runWhatIf 里找不到 supplyRepo 代理块').toBeGreaterThan(-1);
    const block = useCaseSrc.slice(start, start + 1200);
    return [...block.matchAll(/^\s{6}([a-zA-Z]\w*):\s*\(/gm)].map((m) => m[1]!);
  }
  /** 对账：返回「带快照号却没被重写」的读口 */
  function unproxiedSnapshotReads(methods: string[], useCaseSrc: string): string[] {
    const proxied = new Set(proxiedSupplyReads(useCaseSrc));
    return methods.filter((name) => !proxied.has(name));
  }
  /** 取 `export interface X { … }` 整块（按大括号配平） */
  function interfaceBlock(src: string, name: string): string {
    const head = `export interface ${name} {`;
    const start = src.indexOf(head);
    expect(start, `端口里找不到 ${name}`).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = start + head.length - 1; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`${name} 接口块没闭合`);
  }

  it('机检 A：写点反向判定与闸门清单等集（撤掉判定 / 起别名 / 漏宽动词都必须红）', () => {
    const { writes, reads } = scanRepoCalls(KERNEL_SCAN);
    // ① 现状扫描
    expect(findRepoAliases(RUN_MRP), 'runMrp 不许给仓储起别名或解构（会让扫描正则弄哑）').toEqual([]);
    expect(findRepoAliases(SNAPSHOT_RETENTION), '留存用例也不许给仓储起别名（同一把扫描尺）').toEqual([]);
    // helper 模块里的写点确实被扫到了（否则扩扫描面这句话是空的）
    expect([...writes]).toContain('SnapshotRepo.archiveSnapshot');
    expect([...writes].sort(), '试算写闸门漏登记写点（该写点会让试算偷偷落库）').toEqual(
      [...WHAT_IF_BLOCKED_WRITES].sort(),
    );
    // ② 反向定义没把读方法误判成写（否则等集断言只是「清单跟着一起长」）
    for (const key of reads) expect(key.split('.')[1]!, `${key} 不该算写`).toMatch(READ_PREFIX);
    // ③ 反向定义 ⊇ 任何正向表：宽前缀命中的方法不可能落在读集合里
    for (const key of reads) expect(WIDE_WRITE_PREFIX.test(key.split('.')[1]!), `${key} 是写却读侧放行`).toBe(false);
    // ④ 清单不许谎报：里面的方法必须仍是端口方法
    for (const item of WHAT_IF_BLOCKED_WRITES) {
      const [, method] = item.split('.');
      expect(PORT_METHODS.has(method!), `${item} 已不是端口方法`).toBe(true);
    }
    // ⑤ 探针（别名形状）：起别名 ⇒ 既被禁令抓到，又仍被扫描抓到；且抓到的写不在清单里 ⇒ ①的等集必红
    const aliased = [
      'const plan = deps.planRepo;',
      'await plan.appendOrders(rows);',
      'await plan.listOrders(runId);',
      'const supply = deps.supplyRepo;',
      'await supply.saveSupplyBatch(row);',
    ].join('\n');
    expect(findRepoAliases(aliased)).toEqual(['别名 plan = deps.…Repo', '别名 supply = deps.…Repo']);
    const aliasedScan = scanRepoCalls(aliased);
    expect([...aliasedScan.writes].sort()).toEqual(['PlanRepo.appendOrders', 'SupplyRepo.saveSupplyBatch']);
    expect(aliasedScan.reads.has('PlanRepo.listOrders')).toBe(true);
    // 旧扫描（字面 `deps.` 前缀）在这种源码上**一条都抓不到** —— 这正是必须换判定的理由
    expect([...aliased.matchAll(/\bdeps\.(\w+Repo)\.(\w+)\(/g)]).toHaveLength(0);
    expect([...WHAT_IF_BLOCKED_WRITES]).not.toContain('SupplyRepo.saveSupplyBatch');

    // ⑥ 探针（端口新增写方法形状）：正向表容易漏的动词，反向定义天然覆盖。
    //    合成端口方法集 = 模拟「内核给某仓储加了 clearPhaseCache / resetProgress 两个写口」，
    //    而清单没跟上 ⇒ ①的等集断言当场失配（读方法名集合远比写方法名集合稳定，这就是反向定义的价值）
    const grownPorts = new Set([...PORT_METHODS, 'clearPhaseCache', 'resetProgress']);
    const newVerbWrites = scanRepoCalls(
      'await deps.snapshotRepo.clearPhaseCache();\nawait deps.runRepo.resetProgress();',
      grownPorts,
    ).writes;
    expect([...newVerbWrites].sort()).toEqual(['RunRepo.resetProgress', 'SnapshotRepo.clearPhaseCache']);
    expect([...WHAT_IF_BLOCKED_WRITES]).not.toContain('SnapshotRepo.clearPhaseCache');
    // 反向定义的判定依据是「不是读动词」，与动词表长度无关
    expect(READ_PREFIX.test('clearPhaseCache')).toBe(false);
    // ⑦ 撤掉写点（内核删了一个写调用）⇒ 清单里的冗余项必须被判出来
    const removed = RUN_MRP.replace('deps.planRepo.appendPaths(', 'deps.planRepo.listOrders(');
    expect(removed).not.toEqual(RUN_MRP);
    expect([...scanRepoCalls(removed).writes]).not.toContain('PlanRepo.appendPaths');

    // ⑧ 读侧非空转：真扫到了读方法（否则「写集合恰好等于清单」可能只是扫描整体失明）
    expect(reads.size).toBeGreaterThan(10);
    expect([...reads]).toContain('ParamsRepo.get');
  });

  it('机检 B：supplyRepo 带快照号的读口必须全经基线快照号代理（新增读口漏接即红）', () => {
    const methods = snapshotNoReadMethods(interfaceBlock(PORTS, 'SupplyRepo'));
    expect(methods.sort(), 'SupplyRepo 当前带快照号的读口').toEqual(['listInventory', 'listSupplyBatches']);
    expect(unproxiedSnapshotReads(methods, RUN_WHATIF), '有快照号读口没按基线快照号重定向').toEqual([]);
    // 代理确实换成 `base.snapshotNo`（而不是原样转发本轮新快照号）
    for (const name of methods) {
      expect(RUN_WHATIF, `${name} 的代理没换成基线快照号`).toMatch(
        new RegExp(`${name}:\\s*\\(orgId,\\s*_snapshotNo\\)\\s*=>\\s*deps\\.supplyRepo\\.${name}\\(orgId,\\s*base\\.snapshotNo\\)`),
      );
    }
    // 探针：端口加第三个按快照号读的读口而用例没接 ⇒ 对账函数必须报出来（不是只测「现在都对」）
    const grown = `${interfaceBlock(PORTS, 'SupplyRepo').slice(0, -1)}
  listInTransitBySnapshot(orgId: string, snapshotNo: string): Promise<unknown[]>;
}`;
    const grownMethods = snapshotNoReadMethods(grown);
    expect(grownMethods).toContain('listInTransitBySnapshot');
    expect(unproxiedSnapshotReads(grownMethods, RUN_WHATIF)).toEqual(['listInTransitBySnapshot']);
  });

  it('机检 C：PlanRepo 清单 == 收集桶 ∪ 显式不收集，且不再展开 Proxy（漏收即红）', async () => {
    const planMethods = WHAT_IF_BLOCKED_WRITES.filter((item) => item.startsWith('PlanRepo.')).map(
      (item) => item.slice('PlanRepo.'.length),
    );
    expect([...planMethods].sort(), 'PlanRepo 写点必须逐项登记为「收集」或「不收集」').toEqual(
      [...Object.keys(PLAN_WRITE_BUCKETS), ...PLAN_WRITE_UNCOLLECTED].sort(),
    );
    // 不收集的那几项必须真的在清单里（防「登记了个不存在的东西」把断言撑成恒真）
    for (const name of PLAN_WRITE_UNCOLLECTED) expect(planMethods).toContain(name);
    // 收集桶的目标必须真是 `collected` 的字段（否则收了个没人读的地方）
    for (const bucket of Object.values(PLAN_WRITE_BUCKETS)) {
      expect(RUN_WHATIF, `collected 里没有 ${bucket}`).toMatch(new RegExp(`${bucket}:`));
    }
    // 单一结合点：不许再出现「先展开 Proxy 再手工覆盖方法」（doc 52 · 建议 #6）
    expect(RUN_WHATIF).not.toMatch(/\.\.\.\s*gateWrites\(/);
    expect(RUN_WHATIF).toContain("gateWrites(deps.planRepo, 'PlanRepo'");
    expect(RUN_WHATIF).toContain('const bucket = PLAN_WRITE_BUCKETS[method];');
    // 探针：新增一个 append 却忘了登记收集桶 ⇒ 上面的等集断言必红
    const grownPlanWrites = [...planMethods, 'appendPlaceholders'];
    expect(grownPlanWrites).not.toEqual([...Object.keys(PLAN_WRITE_BUCKETS), ...PLAN_WRITE_UNCOLLECTED].sort());

    /**
     * 运行侧兜底（收不到 = 差异表少行而不判红，正是建议 #6 说的失效形状）：
     * 同参数试算收集到的行数必须与真实运算落库的行数逐项相等。
     */
    const { fx } = await withBaseline();
    const result = await runWhatIf(fx.deps, { orgId: ORG_ID, operator: 'tester', parameterOverrides: {} });
    expect({
      planOrders: result.planOrders.length,
      sources: result.sources.length,
      issues: result.issues.length,
      kitting: result.kitting.length,
    }).toEqual({
      planOrders: fx.planOrders.length,
      sources: fx.planSources.length,
      issues: fx.issues.length,
      kitting: fx.kitting.length,
    });
    // 反空转：夹具里这几类确实有行（否则上面的等值只是「都等于 0」）
    expect(fx.planOrders.length).toBeGreaterThan(0);
    expect(fx.planSources.length).toBeGreaterThan(0);
    expect(fx.kitting.length).toBeGreaterThan(0);
  });
});
