/**
 * doc 54 · O8a —— 库存快照录入的领域校验、取数选择与用例层守卫（夹具 + 源码机检）。
 *
 * 真 HTTP 那一层在 `apps/personal/test/inventorySnapshotHttp.test.ts`；
 * 本文件只管只有纯函数与用例才证得到的四件事：
 *  1. 校验规则逐条对上 PRD 5.5.1 字段表（未知编码 / 负数 / 空即时库存 / 同料重复行 / 超限）；
 *  2. 取数选择只认「有库存行的快照」，且不做第二份排序；
 *  3. 用例层的「同号即拒」——快照号是取数那一次的身份，**覆盖式写入不可能发生**
 *     （路由侧压根不接受客户端给号，所以这条只能在用例层证）；
 *  4. 端口镜像与数据层记录、与真库列集**逐字段对账**（docs/91 未尽项 3 说的就是「提到端口要动契约」，
 *     镜像不钉住就会漂成端口一套、库里一套）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DomainError } from '../src/domain/errors/codes';
import {
  INVENTORY_SNAPSHOT_MAX_LINES,
  isNextInventorySource,
  parseInventorySnapshotRows,
  selectInventorySourceSnapshot,
  toInventorySnapshotLines,
} from '../src/domain/supply/inventorySnapshot';
import {
  captureInventorySnapshot,
  inventoryInputHash,
} from '../src/application/usecases/inventorySnapshotCapture';
import { runMrp } from '../src/application/usecases/runMrp';
import { FIRST_SNAPSHOT_NO, ORG, createFixture } from './helpers/runFixture';

const REPO = resolve(import.meta.dirname, '../../..');
const CODES = new Map([
  ['FG-LAMP', 'FG-LAMP'],
  ['RM-IC', 'RM-IC'],
]);

describe('doc 54 · O8a 库存快照录入校验', () => {
  it('① PRD 5.5.1 字段表逐条对上：必填 / 可为 0 / 不可为负 / 编码必须在档案 / 同料一行', () => {
    const ok = parseInventorySnapshotRows({
      rows: [
        { materialCode: 'FG-LAMP', onHand: 0, inTransit: '', allocated: undefined },
        { materialCode: 'RM-IC', onHand: 12.3456, inTransit: 7, allocated: 2 },
      ],
      materialIdByCode: CODES,
    });
    // 即时库存可为 0（且 0 行仍保留——它表达的是「有档案、库里就是没有」）
    expect(ok.rows.map((r) => [r.materialCode, r.onHand, r.inTransit, r.allocated])).toEqual([
      ['FG-LAMP', 0, 0, 0],
      ['RM-IC', 12.3456, 7, 2],
    ]);
    expect(ok.totals).toEqual({ onHand: 12.3456, inTransit: 7, allocated: 2 });
    expect(ok.issues).toEqual([]);

    const bad = parseInventorySnapshotRows({
      rows: [
        { materialCode: 'NOPE', onHand: 1 },
        { materialCode: 'FG-LAMP', onHand: -1 },
        { materialCode: 'FG-LAMP' },
        { materialCode: 'RM-IC', onHand: 'x' },
        { materialCode: 'RM-IC', inTransit: -3, onHand: 1 },
        { materialCode: 'FG-LAMP', onHand: 5 },
        { materialCode: 'FG-LAMP', onHand: 8 },
        { onHand: 1 },
      ],
      materialIdByCode: CODES,
    });
    const needles = bad.issues.map((issue) => issue.message).join('｜');
    expect(needles).toContain('不在本组织物料档案');
    expect(needles).toContain('不可为负');
    expect(needles).toContain('即时库存必填');
    expect(needles).toContain('同一份快照一颗料只能一行');
    expect(needles).toContain('必须是数字');
    expect(needles).toContain('物料编码必填');
    // 只留下那一颗干净的料（坏行点名、好行不连坐）
    expect(bad.rows.map((r) => r.materialCode)).toEqual(['FG-LAMP']);
    // 行号必须是用户看得见的行号（1 起始），不是内部下标
    expect(bad.issues.map((issue) => issue.row)).toEqual([1, 2, 3, 4, 5, 7, 8]);
  });

  it('② 空表与超限都整批拒（不生成半份快照）', () => {
    const empty = parseInventorySnapshotRows({ rows: [], materialIdByCode: CODES });
    expect(empty.rejectedAsEmpty).toBe(true);
    expect(empty.rows).toEqual([]);
    expect(empty.issues[0]!.message).toContain('至少要有一行');

    const many = Array.from({ length: INVENTORY_SNAPSHOT_MAX_LINES + 1 }, (_unused, i) => ({
      materialCode: `M-${String(i)}`,
      onHand: 1,
    }));
    const over = parseInventorySnapshotRows({ rows: many, materialIdByCode: CODES });
    expect(over.rows).toEqual([]);
    expect(over.issues[0]!.message).toContain(String(INVENTORY_SNAPSHOT_MAX_LINES));
    // 反空转：刚好在上限内不拒（否则上面那条「拒超限」可能只是恒真）
    const atLimit = parseInventorySnapshotRows({
      rows: many.slice(0, INVENTORY_SNAPSHOT_MAX_LINES).map((row) => ({ ...row, materialCode: 'FG-LAMP' })),
      materialIdByCode: CODES,
    });
    expect(atLimit.issues[0]!.message).not.toContain('一次最多录入');
  });

  it('③ 取数选择只认「有库存行的快照」，且不自己重排序', () => {
    expect(selectInventorySourceSnapshot([])).toBe(null);
    // 空号不是一份来源（宁缺勿假）
    expect(selectInventorySourceSnapshot([{ snapshotNo: '', sampleOnly: false }])).toBe(null);
    // 入参顺序即结论顺序（排序规则只有数据层那一份，这里不许再排一次）
    expect(selectInventorySourceSnapshot([{ snapshotNo: 'SNAP-B', sampleOnly: true }, { snapshotNo: 'SNAP-A', sampleOnly: false }])).toEqual(
      { snapshotNo: 'SNAP-B', sampleOnly: true },
    );
    // 「会不会被下一轮用上」与选择函数同源（另写一份判据就会漂成两个答案）
    const candidates = [{ snapshotNo: 'SNAP-B', sampleOnly: true }, { snapshotNo: 'SNAP-A', sampleOnly: false }];
    expect(isNextInventorySource(candidates, 'SNAP-B')).toBe(true);
    expect(isNextInventorySource(candidates, 'SNAP-A')).toBe(false);
    expect(isNextInventorySource([], 'SNAP-A')).toBe(false);
  });

  it('④ 行编号确定性 + is_sample=false + 快照号原样带上', () => {
    const parsed = parseInventorySnapshotRows({
      rows: [{ materialCode: 'RM-IC', onHand: 3, allocated: 1 }],
      materialIdByCode: CODES,
    });
    const lines = toInventorySnapshotLines({
      snapshotNo: 'SNAP-X',
      orgId: ORG,
      rows: parsed.rows,
      newLineId: (materialId) => `ISL-${materialId}`,
    });
    expect(lines).toEqual([
      {
        lineId: 'ISL-RM-IC',
        snapshotNo: 'SNAP-X',
        orgId: ORG,
        materialId: 'RM-IC',
        onHand: 3,
        inTransit: 0,
        allocated: 1,
        isSample: false,
      },
    ]);
  });

  it('⑤ 用例层：空录入 400 且不落一头一行；同快照号二次落库判冲突（覆盖不可能发生）', async () => {
    const fx = createFixture();
    const deps = {
      snapshotRepo: fx.deps.snapshotRepo,
      materialRepo: fx.deps.materialRepo,
      ids: fx.deps.ids,
      clock: fx.deps.clock,
      unitOfWork: fx.deps.unitOfWork,
      hasher: fx.deps.hasher,
    };
    const headersBefore = fx.snapshots.length;
    const linesBefore = fx.inventoryLines.length;

    await expect(
      captureInventorySnapshot(deps, { orgId: ORG, operator: 't', rows: [] }),
    ).rejects.toBeInstanceOf(DomainError);
    expect(fx.snapshots).toHaveLength(headersBefore);
    expect(fx.inventoryLines).toHaveLength(linesBefore);

    const first = await captureInventorySnapshot(deps, {
      orgId: ORG,
      operator: 't',
      snapshotDate: '2026-03-01',
      rows: [{ materialCode: 'FG-LAMP', onHand: 40, allocated: 10 }],
    });
    expect(first.lineCount).toBe(1);
    expect(fx.snapshots).toHaveLength(headersBefore + 1);
    expect(fx.inventoryLines).toHaveLength(linesBefore + 1);
    expect(first.snapshotNo.startsWith('SNAP-')).toBe(true);
    expect(first.notes[0]).toContain('不可修改');

    // 显式复用同一个快照号 ⇒ 冲突拒绝（PRD 5.5.1「每次取数生成」的另一面：不许覆盖既有快照）
    const err = await captureInventorySnapshot(deps, {
      orgId: ORG,
      operator: 't',
      snapshotNo: first.snapshotNo,
      snapshotDate: '2026-03-02',
      rows: [{ materialCode: 'FG-LAMP', onHand: 1 }],
    }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('CONFLICT');
    // 冲突那次一个字都没写
    expect(fx.snapshots).toHaveLength(headersBefore + 1);
    expect(fx.inventoryLines).toHaveLength(linesBefore + 1);

    // 日期格式同样点名
    await expect(
      captureInventorySnapshot(deps, {
        orgId: ORG,
        operator: 't',
        snapshotDate: '20260301',
        rows: [{ materialCode: 'FG-LAMP', onHand: 1 }],
      }),
    ).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('⑥ 哈希稳定：同一份内容换个录入行序也是同一个哈希（与输入冻结同一用途）', () => {
    const base = [
      { lineId: 'A', snapshotNo: 'S', orgId: ORG, materialId: 'RM-IC', onHand: 1, inTransit: 0, allocated: 0, isSample: false },
      { lineId: 'B', snapshotNo: 'S', orgId: ORG, materialId: 'FG-LAMP', onHand: 2, inTransit: 0, allocated: 0, isSample: false },
    ] as const;
    const sha = (value: string) => value.length.toString(16);
    expect(inventoryInputHash({ snapshotDate: '2026-03-01', entries: [...base].reverse(), sha256Hex: sha })).toBe(
      inventoryInputHash({ snapshotDate: '2026-03-01', entries: base, sha256Hex: sha }),
    );
    // 反空转：改一个数就必须变
    expect(
      inventoryInputHash({
        snapshotDate: '2026-03-01',
        entries: [{ ...base[0]!, onHand: 99 }, base[1]!],
        sha256Hex: sha,
      }),
    ).not.toBe(inventoryInputHash({ snapshotDate: '2026-03-01', entries: base, sha256Hex: sha }));
  });

  it('⑦ 端到端（夹具侧）：录入一份新库存 → 下一轮运算读它并把行冻进本轮快照', async () => {
    const fx = createFixture();
    const deps = {
      snapshotRepo: fx.deps.snapshotRepo,
      materialRepo: fx.deps.materialRepo,
      ids: fx.deps.ids,
      clock: fx.deps.clock,
      unitOfWork: fx.deps.unitOfWork,
      hasher: fx.deps.hasher,
    };
    // 第一轮（未录入）：选法挑中夹具预置那份 SNAP-1，本轮号 == 来源号 ⇒ 不需要再复制一份
    const first = await runMrp(fx.deps, { orgId: ORG, operator: 't' });
    expect(first.snapshotNo).toBe(FIRST_SNAPSHOT_NO);

    // 录入一份更新的库存（同组织）
    const captured = await captureInventorySnapshot(deps, {
      orgId: ORG,
      operator: 't',
      snapshotDate: '2026-04-01',
      rows: [{ materialCode: 'FG-LAMP', onHand: 1, inTransit: 0, allocated: 0 }],
    });
    // 选法按快照日倒序取最新一份有行的 ⇒ 新录入这份（2026-04-01）应被下一轮挑中
    expect(selectInventorySourceSnapshot(await fx.deps.snapshotRepo.listInventorySnapshotSources(ORG))?.snapshotNo).toBe(
      captured.snapshotNo,
    );
    const second = await runMrp(fx.deps, { orgId: ORG, operator: 't' });
    expect(second.snapshotNo).not.toBe(captured.snapshotNo);
    // 本轮快照有自己的行，内容 = 录入的那一份（不是夹具预置的 SNAP-1）
    const frozen = await fx.deps.snapshotRepo.listInventoryLines(ORG, second.snapshotNo);
    expect(frozen).toHaveLength(1);
    expect(frozen[0]).toMatchObject({ materialId: 'FG-LAMP', onHand: 1 });
    // 来源那一份一字未动
    expect(await fx.deps.snapshotRepo.listInventoryLines(ORG, captured.snapshotNo)).toHaveLength(1);
  });

  it('⑧ 机检：端口镜像 / 数据层记录 / 真库列集三方逐字段对上（docs/91 那条「动契约」的债不能变成漂移）', () => {
    const ports = readFileSync(resolve(REPO, 'packages/core/src/application/ports/repositories.ts'), 'utf8');
    const data = readFileSync(resolve(REPO, 'packages/data/src/repositories/supply.ts'), 'utf8');
    const migration = readFileSync(resolve(REPO, 'packages/data/src/migrations/0001_init_core.ts'), 'utf8');

    const block = (source: string, marker: string): string => {
      const start = source.indexOf(marker);
      expect(start, `找不到 ${marker}`).toBeGreaterThan(-1);
      const open = source.indexOf('{', start);
      let depth = 0;
      for (let i = open; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
          depth -= 1;
          if (depth === 0) return source.slice(open, i + 1);
        }
      }
      throw new Error(`${marker} 没闭合`);
    };
    const members = (body: string): string[] =>
      [...body.matchAll(/^\s{2}(?:readonly\s+)?([A-Za-z]\w*)\??\s*:/gm)].map((m) => m[1]!).sort();

    const portFields = members(block(ports, 'export interface InventorySnapshotLine'));
    const dataFields = members(block(data, 'export interface InventorySnapshotLineRecord'));
    // 两侧字段集必须同名（orgId ↔ organizationId 是唯一一处刻意差异，映射在装配层一处做）
    expect(portFields.filter((f) => f !== 'orgId')).toEqual(
      dataFields.filter((f) => f !== 'organizationId').map((f) => (f === 'organizationId' ? 'orgId' : f)),
    );
    expect(portFields).toEqual(['allocated', 'inTransit', 'isSample', 'lineId', 'materialId', 'onHand', 'orgId', 'snapshotNo']);

    // 真库列集（迁移 0001）必须覆盖端口全部字段，否则端口说有、库里没
    const tableBody = block(migration, 'export const inventorySnapshotLine');
    const columns = [...tableBody.matchAll(/column\('([a-z_]+)'/g)].map((m) => m[1]!);
    for (const column of ['line_id', 'snapshot_no', 'organization_id', 'material_id', 'on_hand', 'in_transit', 'allocated', 'is_sample']) {
      expect(columns, `迁移里缺列 ${column}`).toContain(column);
    }
    expect(tableBody).toContain('appendOnly: true');

    // 反空转：解析器读不出字段就等于整条对账空转
    const sampleSource = [
      'export interface X {',
      '  a: number;',
      '  readonly b?: string;',
      '}',
    ].join('\n');
    expect(members(block(sampleSource, 'export interface X'))).toEqual(['a', 'b']);
  });

  it('⑨ 机检：只追加语义在三处同时钉住（端口注释、路由无改删口、试算闸门含本写点）', () => {
    const routes = readFileSync(resolve(REPO, 'packages/server/src/routes/businessWrites.ts'), 'utf8');
    const code = routes.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    // 只有创建口 + 两条只读口
    expect(code).toContain("router.post('/api/v1/supply/inventory-snapshots'");
    expect(code).toContain("router.get('/api/v1/supply/inventory-snapshots/{snapshotNo}/lines'");
    expect(code).toContain("router.get('/api/v1/supply/inventory-snapshots'");
    for (const method of ['router.put', 'router.patch']) {
      expect(code.includes(`${method}('/api/v1/supply/inventory-snapshot`), `${method} 不该出现在快照路由上`).toBe(false);
    }
    expect(code).not.toMatch(/router\.add\('(PUT|PATCH|DELETE)',\s*'\/api\/v1\/supply\/inventory-snapshot/);
    // 行级写端点仍然不存在（docs/91 未尽项 3 那条探针的原意保持有效）
    expect(code).not.toContain("'/api/v1/supply/inventory-snapshot-lines'");
    // 试算必须拦住本轮快照行写入（否则「零落库」承诺破）
    const whatIf = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/runWhatIf.ts'), 'utf8');
    expect(whatIf).toContain("'SnapshotRepo.appendInventoryLines'");
  });

  it('⑩ 必须修 #2：示例快照日期更新也不盖过真实快照；只有示例时照用但标记示例', async () => {
    const fx = createFixture();
    const head = (snapshotNo: string, snapshotDate: string) => ({
      snapshotNo,
      organizationId: ORG,
      snapshotDate,
      inputHash: `hash-${snapshotNo}`,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    // 真实那份日期更旧（2026-01-05），示例那份更新（2026-06-01）——改造前会被示例盖过
    fx.snapshots.push(head('SNAP-REAL-OLD', '2026-01-05'));
    fx.inventoryLines.push({
      lineId: 'ISL-REAL-1', snapshotNo: 'SNAP-REAL-OLD', orgId: ORG, materialId: 'FG-LAMP',
      onHand: 7, inTransit: 0, allocated: 1, isSample: false,
    });
    fx.snapshots.push(head('SNAP-SAMPLE-NEW', '2026-06-01'));
    fx.inventoryLines.push({
      lineId: 'ISL-SAMP-1', snapshotNo: 'SNAP-SAMPLE-NEW', orgId: ORG, materialId: 'FG-LAMP',
      onHand: 999, inTransit: 0, allocated: 0, isSample: true,
    });

    const sources = await fx.deps.snapshotRepo.listInventorySnapshotSources(ORG);
    expect(sources.map((s) => s.snapshotNo)).toEqual(['SNAP-REAL-OLD', 'SNAP-SAMPLE-NEW']);
    expect(selectInventorySourceSnapshot(sources)).toEqual({ snapshotNo: 'SNAP-REAL-OLD', sampleOnly: false });
    // 「会不会被下一轮用上」与选择同源：更旧但真实的那份才是答案
    expect(isNextInventorySource(sources, 'SNAP-REAL-OLD')).toBe(true);
    expect(isNextInventorySource(sources, 'SNAP-SAMPLE-NEW')).toBe(false);

    // 真吃一遍：本轮读的是真实那份的数（7），不是示例那份（999）
    const run = await runMrp(fx.deps, { orgId: ORG, operator: 't' });
    // 夹具的物料 / 订单 / 预测都不带示例标记 ⇒ 选中真实快照时本轮**不应**被判成示例输入
    // （改造前这里也是 false，但那是"没判这一项"；真正的证据是下一条：只有示例快照时必须翻成 true）
    expect(run.inputContainsSampleData).toBe(false);
    const frozen = await fx.deps.snapshotRepo.listInventoryLines(ORG, run.snapshotNo);
    expect(frozen).toHaveLength(1);
    expect(Number(frozen[0]!.onHand)).toBe(7);
    // 冻结行继承来源标记（真实 ⇒ false），否则示例库存会被副本洗白成真实数据
    expect(frozen[0]!.isSample).toBe(false);

    // 只剩示例那份时：照用，但 sampleOnly=true + 告警句非空（不能让"吃示例库存"静默发生）
    fx.inventoryLines.length = 0;
    fx.snapshots.length = 0;
    fx.snapshots.push(head('SNAP-SAMPLE-ONLY', '2026-06-01'));
    fx.inventoryLines.push({
      lineId: 'ISL-SAMP-2', snapshotNo: 'SNAP-SAMPLE-ONLY', orgId: ORG, materialId: 'FG-LAMP',
      onHand: 42, inTransit: 0, allocated: 0, isSample: true,
    });
    const only = await fx.deps.snapshotRepo.listInventorySnapshotSources(ORG);
    expect(only).toEqual([{ snapshotNo: 'SNAP-SAMPLE-ONLY', sampleOnly: true }]);
    const sampleRun = await runMrp(fx.deps, { orgId: ORG, operator: 't' });
    // 同一套夹具、唯一变量是「库存来源是否示例」⇒ 这个 true 只能是新增的那一项判据给的
    expect(sampleRun.inputContainsSampleData).toBe(true);
    const sampleFrozen = await fx.deps.snapshotRepo.listInventoryLines(ORG, sampleRun.snapshotNo);
    expect(sampleFrozen[0]!.isSample).toBe(true);
  });

  it('⑪ 裁决②：幂等键折进快照号——同键同内容复用一份，同键不同内容拒绝', async () => {
    const fx = createFixture();
    const deps = {
      snapshotRepo: fx.deps.snapshotRepo,
      materialRepo: fx.deps.materialRepo,
      ids: fx.deps.ids,
      clock: fx.deps.clock,
      unitOfWork: fx.deps.unitOfWork,
      hasher: fx.deps.hasher,
    };
    const rows = [{ materialCode: 'FG-LAMP', onHand: 30, allocated: 4 }];
    const first = await captureInventorySnapshot(deps, {
      orgId: ORG, operator: 't', snapshotDate: '2026-03-01', rows, idempotencyKey: 'file-A.xlsx',
    });
    expect(first.idempotent).toBe(false);
    expect(first.snapshotNo).toMatch(/^SNAP-[0-9a-f]{32}$/);
    const headersAfterFirst = fx.snapshots.length;
    const linesAfterFirst = fx.inventoryLines.length;

    // 同键同内容重投 ⇒ 复用同一份（不产第二份，也不报冲突）
    const again = await captureInventorySnapshot(deps, {
      orgId: ORG, operator: 't', snapshotDate: '2026-03-01', rows, idempotencyKey: 'file-A.xlsx',
    });
    expect(again.idempotent).toBe(true);
    expect(again.snapshotNo).toBe(first.snapshotNo);
    expect(again.lineCount).toBe(first.lineCount);
    expect(again.totals).toEqual(first.totals);
    expect(fx.snapshots).toHaveLength(headersAfterFirst);
    expect(fx.inventoryLines).toHaveLength(linesAfterFirst);

    // 同键不同内容 ⇒ 拒绝并点名（静默挑一份就是假数）
    const clash = await captureInventorySnapshot(deps, {
      orgId: ORG, operator: 't', snapshotDate: '2026-03-01',
      rows: [{ materialCode: 'FG-LAMP', onHand: 31 }], idempotencyKey: 'file-A.xlsx',
    }).catch((error: unknown) => error);
    expect(clash).toBeInstanceOf(DomainError);
    expect((clash as DomainError).code).toBe('CONFLICT');
    expect((clash as DomainError).message).toContain('幂等键');
    expect(fx.inventoryLines).toHaveLength(linesAfterFirst);

    // 换键 ⇒ 新份（幂等不是去重开关，同内容换键就是新一次取数）
    const other = await captureInventorySnapshot(deps, {
      orgId: ORG, operator: 't', snapshotDate: '2026-03-01', rows, idempotencyKey: 'file-B.xlsx',
    });
    expect(other.snapshotNo).not.toBe(first.snapshotNo);
    expect(other.idempotent).toBe(false);

    // 无键：每次都是新份（录入口的既有语义不变）
    const noKey1 = await captureInventorySnapshot(deps, { orgId: ORG, operator: 't', snapshotDate: '2026-03-02', rows });
    const noKey2 = await captureInventorySnapshot(deps, { orgId: ORG, operator: 't', snapshotDate: '2026-03-02', rows });
    expect(noKey2.snapshotNo).not.toBe(noKey1.snapshotNo);

    // 键的形状问题当场点名（静默忽略 = 把"没生效"冒充成"已幂等"）
    for (const bad of ['', '   ', 'x'.repeat(129), 'a\nb']) {
      await expect(
        captureInventorySnapshot(deps, { orgId: ORG, operator: 't', snapshotDate: '2026-03-03', rows, idempotencyKey: bad }),
      ).rejects.toBeInstanceOf(DomainError);
    }
    // 非字符串同样拒（不是悄悄转成 'undefined'）
    await expect(
      captureInventorySnapshot(deps, {
        orgId: ORG, operator: 't', snapshotDate: '2026-03-03', rows, idempotencyKey: 12 as unknown as string,
      }),
    ).rejects.toThrow(/幂等键/);
  });

  it('⑫ 机检：真实优先只写在数据层那一份 SQL 里（撤掉排序键必红），且三处实现同名', () => {
    const data = readFileSync(resolve(REPO, 'packages/data/src/repositories/supply.ts'), 'utf8');
    const sql = data.slice(data.indexOf('snapshotSourcesWithLines'), data.indexOf('countBySnapshot'));
    expect(sql.length, '读不到 snapshotSourcesWithLines 的实现').toBeGreaterThan(60);
    // 排序第一键必须是「含真实行」的聚合，且真实档在前（DESC）
    expect(sql).toContain('SUM(CASE WHEN l.is_sample = 0 THEN 1 ELSE 0 END) DESC');
    expect(sql).toContain('h.snapshot_date DESC');
    expect(sql).toContain('l.snapshot_no DESC');
    expect(sql).toContain('sampleOnly: Number(row.real_lines) === 0');
    // 反空转：日期优先写在真实优先之前就会红（这里断的是「同一条 SQL 里真实优先排第一」）
    expect(sql.indexOf('SUM(CASE WHEN l.is_sample = 0 THEN 1 ELSE 0 END) DESC')).toBeLessThan(
      sql.indexOf('h.snapshot_date DESC'),
    );

    // 端口 / 装配 / 夹具三处必须同名同形（漏改一处就是"测试绿而真库没走这条路"）
    const ports = readFileSync(resolve(REPO, 'packages/core/src/application/ports/repositories.ts'), 'utf8');
    const adapters = readFileSync(resolve(REPO, 'apps/personal/server/adapters.ts'), 'utf8');
    const fixture = readFileSync(resolve(REPO, 'packages/core/test/helpers/runFixture.ts'), 'utf8');
    for (const [name, source] of [
      ['ports', ports],
      ['adapters', adapters],
      ['fixture', fixture],
    ] as const) {
      expect(source, `${name} 没跟上端口改名`).toContain('listInventorySnapshotSources');
      expect(source, `${name} 仍留着旧方法名`).not.toContain('listSnapshotNosWithInventory');
    }
    // 旧名字在全仓只剩历史注记（真代码里 0 处）
    const runMrp = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');
    expect(runMrp).toContain('listInventorySnapshotSources(input.orgId)');
    expect(runMrp).toContain('inventorySourceIsSample');
    expect(runMrp).toContain('isSample: inventorySourceIsSample');
  });
});
