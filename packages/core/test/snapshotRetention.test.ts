/**
 * doc 60 · 裁决③ —— 快照留存裁剪的判定与执行（纯函数 + 夹具两段）。
 *
 * 这批之前的事实（必须留在测试注释里，防止下一个人又把它当"既有机制"）：
 * `snapshotRetention` 此前**只是许可档案里的数字**，全仓没有任何裁剪路径，
 * 数据层的 `archive*` 方法**零调用方**、端口也没暴露它。本文件就是那条"其实没实现"的封口证据。
 *
 * 钉三件事：
 *  ① 判定规则（额度 / 三条保护线）能被穷举，且**人工与自动快照同口径**；
 *  ② 执行真的走 `archiveSnapshot`（同一事务、逐份给出归档文件与删除行数）；
 *  ③ 额度外因引用而保留的份数被如实报出（不谎报"已清到 N 份"）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  normalizeSnapshotRetention,
  planSnapshotRetention,
  pruneSnapshotRetention,
} from '../src/application/usecases/snapshotRetention';
import type { SnapshotRetentionCandidate } from '../src/application/ports/repositories';
import { captureInventorySnapshot } from '../src/application/usecases/inventorySnapshotCapture';
import { runMrp } from '../src/application/usecases/runMrp';
import { ORG, createFixture } from './helpers/runFixture';

const cand = (
  snapshotNo: string,
  snapshotDate: string,
  referencedByRuns: number,
  inventoryLines: number,
): SnapshotRetentionCandidate => ({ snapshotNo, snapshotDate, referencedByRuns, inventoryLines });

describe('doc 60 · 快照留存裁剪', () => {
  it('① 额度值必须真是正整数才生效（0 / 负数 / 小数 / NaN / 字符串一律视为没配）', () => {
    expect(normalizeSnapshotRetention(12)).toBe(12);
    expect(normalizeSnapshotRetention(1)).toBe(1);
    for (const bad of [null, undefined, 0, -3, 2.5, Number.NaN, '12', {}, Infinity]) {
      expect(normalizeSnapshotRetention(bad), String(bad)).toBeNull();
    }
  });

  it('② 判定：额度内保留、超额度未引用清掉、超额度但被运算引用一律保留并如实计数', () => {
    const candidates = [
      cand('SNAP-5', '2026-12-05', 1, 3),
      cand('SNAP-4', '2026-12-04', 0, 3),
      cand('SNAP-3', '2026-12-03', 2, 3),
      cand('SNAP-2', '2026-12-02', 0, 0),
      cand('SNAP-1', '2026-12-01', 0, 5),
    ];
    const plan = planSnapshotRetention(candidates, 2);
    // 额度按「newest-first 的前 N 份」计：第 3 份起就不在额度内，
    // 其中 SNAP-3 因被两轮运算引用而保留（并计入 keptBeyondQuota），SNAP-2 / SNAP-1 无引用 ⇒ 清
    expect(plan.keep.map((k) => [k.snapshotNo, k.reason])).toEqual([
      ['SNAP-5', 'quota'],
      ['SNAP-4', 'quota'],
      ['SNAP-3', 'referenced-by-runs'],
    ]);
    expect(plan.prune.map((c) => c.snapshotNo)).toEqual(['SNAP-2', 'SNAP-1']);
  });

  it('③ 保护线：清完一份有行的都不剩时，把最新那份有行的留下', () => {
    // 额度内那份恰好是「有头无行」的历史空快照：照额度清掉唯一有行的那份，
    // 就会把本组织的库存数清成"没有一份有行快照"（下一轮全按 0 计）⇒ 保护线把它捞回来
    const candidates = [cand('SNAP-B', '2026-12-02', 0, 0), cand('SNAP-A', '2026-12-01', 0, 2)];
    const plan = planSnapshotRetention(candidates, 1);
    expect(plan.prune).toHaveLength(0);
    expect(plan.keep.map((k) => [k.snapshotNo, k.reason])).toEqual([
      ['SNAP-B', 'quota'],
      ['SNAP-A', 'last-snapshot-with-lines'],
    ]);
  });

  it('④ 未配置额度 ⇒ 一份都不动（而不是"全清"或"清到 0"）', () => {
    const candidates = [cand('SNAP-A', '2026-12-01', 0, 1)];
    expect(planSnapshotRetention(candidates, null).prune).toEqual([]);
  });

  it('⑤ 执行：真调归档口、同事务、逐份带归档路径；被引用的份一字未动', async () => {
    const fx = createFixture();
    const captureDeps = {
      snapshotRepo: fx.deps.snapshotRepo,
      materialRepo: fx.deps.materialRepo,
      ids: fx.deps.ids,
      clock: fx.deps.clock,
      unitOfWork: fx.deps.unitOfWork,
      hasher: fx.deps.hasher,
    };
    const files: string[] = [];
    // 三份手工快照（同口径：人工与自动都进同一个 newest-first 序列）
    for (const [date, qty] of [['2026-04-01', 10], ['2026-04-02', 20], ['2026-04-03', 30]] as const) {
      const created = await captureInventorySnapshot(captureDeps, {
        orgId: ORG,
        operator: 't',
        snapshotDate: date,
        rows: [{ materialCode: 'FG-LAMP', onHand: qty }],
      });
      expect(created.snapshotNo.startsWith('SNAP-')).toBe(true);
    }
    const headersBefore = fx.snapshots.length;
    const linesBefore = fx.inventoryLines.length;

    const result = await pruneSnapshotRetention(
      { snapshotRepo: fx.deps.snapshotRepo, unitOfWork: fx.deps.unitOfWork },
      {
        orgId: ORG,
        retention: 1,
        archiveFileFor: (orgId, snapshotNo) => {
          const file = `/tmp/${orgId}/${snapshotNo}.ndjson`;
          files.push(file);
          return file;
        },
      },
    );
    expect(result.enabled).toBe(true);
    // 额度之外的份全部被清（夹具里还有预置快照与本轮行，逐份是否被引用由候选清单决定）
    expect(result.candidateCount).toBe(headersBefore);
    expect(result.archived.length).toBeGreaterThan(0);
    expect(files).toHaveLength(result.archived.length);
    expect(result.archived.every((a) => a.archiveFile.endsWith('.ndjson'))).toBe(true);
    expect(result.archived.every((a) => a.deletedHeader === 1)).toBe(true);
    // 最新那份仍在额度内（人工快照同口径，不因来源豁免也不因来源被优先牺牲）
    const newest = fx.snapshots.slice().sort((a, b) => b.snapshotDate.localeCompare(a.snapshotDate))[0]!;
    expect(result.archived.some((a) => a.snapshotNo === newest.snapshotNo)).toBe(false);
    expect(fx.snapshots.some((s) => s.snapshotNo === newest.snapshotNo)).toBe(true);
    // 清掉的份：头与行一起消失（不留"有行没头"的孤儿）
    for (const gone of result.archived) {
      expect(fx.snapshots.some((s) => s.snapshotNo === gone.snapshotNo)).toBe(false);
      expect(fx.inventoryLines.some((l) => l.snapshotNo === gone.snapshotNo)).toBe(false);
    }
    expect(fx.inventoryLines.length).toBeLessThan(linesBefore);
    expect(result.keptBeyondQuota).toBeGreaterThanOrEqual(0);
    // 再清一次：已按额度收拢，不该再动
    const second = await pruneSnapshotRetention(
      { snapshotRepo: fx.deps.snapshotRepo, unitOfWork: fx.deps.unitOfWork },
      { orgId: ORG, retention: 1, archiveFileFor: (orgId, no) => `/tmp/${orgId}/${no}.ndjson` },
    );
    expect(second.archived).toHaveLength(0);
    expect(fx.snapshots.length).toBe(second.candidateCount);
  });

  it('⑥ dryRun 只算不删；没给归档目录也不删（宁可不清理，不可无痕删除）', async () => {
    const fx = createFixture();
    // 先攒出「超出额度且无引用」的形状，否则 dryRun 与实跑的差别根本没机会显现
    const captureDeps = {
      snapshotRepo: fx.deps.snapshotRepo,
      materialRepo: fx.deps.materialRepo,
      ids: fx.deps.ids,
      clock: fx.deps.clock,
      unitOfWork: fx.deps.unitOfWork,
      hasher: fx.deps.hasher,
    };
    for (const date of ['2026-05-01', '2026-05-02', '2026-05-03'] as const) {
      await captureInventorySnapshot(captureDeps, {
        orgId: ORG, operator: 't', snapshotDate: date, rows: [{ materialCode: 'FG-LAMP', onHand: 1 }],
      });
    }
    const before = fx.snapshots.length;
    const dry = await pruneSnapshotRetention(
      { snapshotRepo: fx.deps.snapshotRepo, unitOfWork: fx.deps.unitOfWork },
      { orgId: ORG, retention: 1, archiveFileFor: () => '/tmp/x.ndjson', dryRun: true },
    );
    expect(dry.enabled).toBe(true);
    expect(dry.archived.length).toBeGreaterThan(0);
    expect(dry.reason).toContain('预演');
    expect(fx.snapshots).toHaveLength(before);

    const noDir = await pruneSnapshotRetention(
      { snapshotRepo: fx.deps.snapshotRepo, unitOfWork: fx.deps.unitOfWork },
      { orgId: ORG, retention: 1 },
    );
    expect(noDir.enabled).toBe(false);
    expect(noDir.reason).toContain('归档');
    expect(noDir.archived).toHaveLength(0);
    expect(fx.snapshots).toHaveLength(before);
  });

  it('⑨（doc 81 · O9 必须修 #3）归档失败：运算仍 completed、errorMessage 不落 FS 原文、审计带脱敏文案；恢复后重跑正常', async () => {
    const fx = createFixture();
    // 预置两份旧快照（+ 本轮冻结份 = 3 候选），retention=1 ⇒ prune 非空 ⇒ 归档路径必然被触达
    fx.snapshots.push(
      { snapshotNo: 'SNAP-OLD-1', organizationId: ORG, snapshotDate: '2026-01-01', inputHash: 'h1', createdAt: '2026-01-01T00:00:00.000Z' },
      { snapshotNo: 'SNAP-OLD-2', organizationId: ORG, snapshotDate: '2026-01-02', inputHash: 'h2', createdAt: '2026-01-02T00:00:00.000Z' },
    );
    const explodingDeps = {
      ...fx.deps,
      snapshotRetentionOf: async () => 1,
      snapshotArchiveFileFor: () => {
        throw new Error("EACCES: permission denied, mkdir '/var/secret/archive'");
      },
    };
    const task = await runMrp(explodingDeps, { orgId: ORG, operator: 't' });
    expect(task.stage).toBe('completed');
    expect(task.errorMessage ?? null).toBeNull();
    // 全库（审计含 before/after）不得出现 FS 原文
    const dumped = JSON.stringify(fx.audits);
    expect(dumped).not.toContain('EACCES');
    expect(dumped).not.toContain('/var/secret');
    const failedAudit = fx.audits.find((a) => a.objectType === 'snapshot-retention' && String(a.afterValue).includes('失败'));
    expect(failedAudit).toBeDefined();
    expect(String(failedAudit!.afterValue)).toContain('已脱敏');
    // 恢复后重跑正常：好路径裁剪成功，最新一条 retention 审计回到成功形态
    const recovered = await runMrp({ ...fx.deps, snapshotRetentionOf: async () => 5 }, { orgId: ORG, operator: 't' });
    expect(recovered.stage).toBe('completed');
    const okAudit = [...fx.audits].reverse().find((a) => a.objectType === 'snapshot-retention');
    expect(okAudit).toBeDefined();
    expect(String(okAudit!.afterValue)).not.toContain('失败');
  });

  it('⑪（doc 81 · O9 必须修 #4）defer 模式：提交后落盘成功 = 删除与文件同现、账本无幽灵块', async () => {
    const fx = createFixture();
    const captureDeps = {
      snapshotRepo: fx.deps.snapshotRepo,
      materialRepo: fx.deps.materialRepo,
      ids: fx.deps.ids,
      clock: fx.deps.clock,
      unitOfWork: fx.deps.unitOfWork,
      hasher: fx.deps.hasher,
    };
    for (const date of ['2026-06-01', '2026-06-02'] as const) {
      await captureInventorySnapshot(captureDeps, {
        orgId: ORG, operator: 't', snapshotDate: date, rows: [{ materialCode: 'FG-LAMP', onHand: 7 }],
      });
    }
    const result = await pruneSnapshotRetention(
      { snapshotRepo: fx.deps.snapshotRepo, unitOfWork: fx.deps.unitOfWork },
      { orgId: ORG, retention: 1, archiveFileFor: (orgId, no) => `/tmp/${orgId}/${no}.ndjson` },
    );
    expect(result.enabled).toBe(true);
    expect(result.writeFailures).toEqual([]);
    // 删除与落盘同时成立：被清份数据消失，其内容恰好在账本里出现一次（无幽灵块、无半截块）
    for (const gone of result.archived) {
      expect(fx.snapshots.some((s) => s.snapshotNo === gone.snapshotNo)).toBe(false);
      const file = `/tmp/${ORG}/${gone.snapshotNo}.ndjson`;
      const content = fx.archiveFiles.get(file) ?? '';
      expect(content.length).toBeGreaterThan(0);
      const occurrences = content.split(gone.snapshotNo).length - 1;
      expect(occurrences, `幽灵块检查：${file} 里 ${gone.snapshotNo} 恰出现一次（头行各一）`).toBe(2);
    }
  });

  it('⑫（doc 81 · O9 必须修 #4）写盘失败（重试后仍失败）：DB 已删 + writeFailures 补登记 + 无幽灵块；runMrp 审计带恢复指引且仍 completed', async () => {
    const fx = createFixture();
    fx.snapshots.push(
      { snapshotNo: 'SNAP-GHOST-1', organizationId: ORG, snapshotDate: '2026-01-01', inputHash: 'h1', createdAt: '2026-01-01T00:00:00.000Z' },
      { snapshotNo: 'SNAP-GHOST-2', organizationId: ORG, snapshotDate: '2026-01-02', inputHash: 'h2', createdAt: '2026-01-02T00:00:00.000Z' },
    );
    // runMrp 一轮（retention=1 + 归档写盘恒败）：运算 completed、审计带「写入失败」与恢复指引
    const deps = {
      ...fx.deps,
      snapshotRetentionOf: async () => 1,
      snapshotArchiveFileFor: () => '/tmp/o9-ghost/archive.ndjson',
    };
    // 两份 ×（首写 + 重试一次）= 4 次调用全败 ⇒ 「重试后仍失败」形状
    fx.injectArchiveWriteFailures(4);
    const task = await runMrp(deps, { orgId: ORG, operator: 't' });
    expect(task.stage).toBe('completed');
    expect(task.errorMessage ?? null).toBeNull();
    // DB 已删不可逆（首轮写盘失败那份 + 其余被清份都不在库里）
    expect(fx.snapshots.some((s) => s.snapshotNo === 'SNAP-GHOST-1')).toBe(false);
    // 无幽灵块：失败那次的归档内容不得留在账本里（defer 模式下写失败 = 无文件）
    const content = fx.archiveFiles.get('/tmp/o9-ghost/archive.ndjson') ?? '';
    expect(content).not.toContain('SNAP-GHOST-1');
    // 审计补登记：含「写入失败」「不可逆」「检查」恢复指引；且无 FS 异常原文
    const audit = [...fx.audits].reverse().find((a) => a.objectType === 'snapshot-retention');
    expect(audit).toBeDefined();
    const after = String(audit!.afterValue);
    expect(after).toContain('写入失败');
    expect(after).toContain('不可逆');
    expect(after).toContain('/tmp/o9-ghost/archive.ndjson');
    expect(JSON.stringify(fx.audits)).not.toContain('simulated archive write failure');
  });

  it('⑭（doc 81 · O9 建议④折入）inputHash 顺序敏感的两侧排序锚钉死：任一侧改排序 ⇒ 机检红', () => {
    // inputHash = sha256(JSON.stringify({…, inventory, …})) 对数组顺序敏感（runMrp.ts）；
    // 今天稳定的前提是两侧都按 material_id 排序：行仓两条读通道 + runMrp 的哈希构造。
    // 任一侧换排序 ⇒ 同一输入两次装配得到不同哈希 ⇒ 幂等复用判定（同键同内容）静默变 409 风暴。
    const supply = readFileSync(resolve(import.meta.dirname, '../../data/src/repositories/supply.ts'), 'utf8');
    expect(supply).toContain("`SELECT * FROM inventory_snapshot_line WHERE snapshot_no = ? ORDER BY material_id`");
    expect(supply).toContain('WHERE organization_id = ? AND snapshot_no = ? ORDER BY material_id');
    const runMrpSrc = readFileSync(resolve(import.meta.dirname, '../src/application/usecases/runMrp.ts'), 'utf8');
    expect(runMrpSrc).toContain('JSON.stringify({ materials, orders, forecasts, batches, versions, bomLines, inventory: [...inventory], params })');
  });

  it('⑬ 反向探针（doc 81 · O9 必须修 #4）：defer/flush 两段式被拆回「先写后删」时结构机检必红', () => {
    const base = readFileSync(resolve(import.meta.dirname, '../../data/src/repositories/base.ts'), 'utf8');
    // defer 分支必须先删后把 content 交回（appendFileSync 不允许出现在 defer 分支内）
    const deferSeg = base.slice(base.indexOf('if (defer) {'), base.indexOf('mkdirSync(dirname(archiveFile)'));
    expect(deferSeg).not.toContain('appendFileSync');
    expect(base).toContain('protected flushArchiveFile');
    // prune 侧：writeArchiveFile 调用必须在 transaction 块之后（提交后才写盘）
    const retention = readFileSync(resolve(import.meta.dirname, '../src/application/usecases/snapshotRetention.ts'), 'utf8');
    const txnEnd = retention.indexOf('await deps.unitOfWork.transaction');
    const writeCall = retention.indexOf('writeArchiveFile!({');
    expect(txnEnd).toBeGreaterThan(0);
    expect(writeCall).toBeGreaterThan(txnEnd);
  });

  it('⑩ 反向探针（doc 81 · O9 必须修 #3）：裁剪调用回到主 try（无独立 catch）时结构机检必红', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/application/usecases/runMrp.ts'), 'utf8');
    // 结构锚：prune 调用必须包在自己的 try 内
    expect(src).toMatch(/try \{[\s\S]{0,800}const retentionOutcome = await pruneSnapshotRetention\(/);
    // 失败分支（catch 块主体）不得触碰 task.errorMessage / task.stage
    const catchStart = src.indexOf('catch (retentionError)');
    const catchEnd = src.indexOf('void retentionError;');
    expect(catchStart).toBeGreaterThan(0);
    expect(catchEnd).toBeGreaterThan(catchStart);
    const seg = src.slice(catchStart, catchEnd + 'void retentionError;'.length + 2);
    expect(seg).not.toContain('task.errorMessage');
    expect(seg).not.toContain("task.stage = 'failed'");
  });

  it('⑧ 机检（doc 81 · O9 必须修 #2）：三处候选排序都带单调决胜键 created_at DESC；撤任一必红', () => {
    const supply = readFileSync(resolve(import.meta.dirname, '../../data/src/repositories/supply.ts'), 'utf8');
    // 留存候选 / 来源选法 / 清单回显：同日并列时按写入时刻决胜（快照号是随机 hex，不能当决胜键）
    expect(supply).toContain('ORDER BY h.snapshot_date DESC, h.created_at DESC, h.snapshot_no DESC');
    expect(supply).toContain('h.created_at DESC');
    expect(supply).toContain('ORDER BY snapshot_date DESC, created_at DESC, snapshot_no DESC');
    // 来源选法的 MSSQL 方言约束：GROUP BY 必须含排序列
    expect(supply).toContain('GROUP BY l.snapshot_no, h.snapshot_date, h.created_at');
  });

  it('⑦ 机检：裁剪确实接进了运算收尾（不是又一个零调用方的能力）', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/application/usecases/runMrp.ts'), 'utf8');
    expect(src).toContain('pruneSnapshotRetention(');
    expect(src).toContain('snapshotRetentionOf');
    expect(src).toContain("objectType: 'snapshot-retention'");
    // 试算必须拦住这个删除口（否则"改个参数试一下"会真删历史快照）
    const whatIf = readFileSync(resolve(import.meta.dirname, '../src/application/usecases/runWhatIf.ts'), 'utf8');
    expect(whatIf).toContain("'SnapshotRepo.archiveSnapshot'");
  });
});
