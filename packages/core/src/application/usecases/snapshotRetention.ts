/**
 * 快照留存裁剪 —— doc 60 · 用户第十一轮裁决③（PRD 5.5.1 / 8.4.9，许可限额 `snapshotRetention`）。
 *
 * ## 这批之前的事实（必须先说清，别把没实现的东西当既有）
 * `snapshotRetention` 此前**只是许可档案里的一个数字**：命中点全在 `ports/licensing.ts`、
 * `domain/licensing/personalKeyVerifier.ts` 与测试夹具的 `limits` 里，**没有任何按额度裁剪快照的代码路径**；
 * 数据层有归档能力（`SnapshotHeaderRepository.archiveSnapshot`、`InventorySnapshotRepository.archiveSnapshot`
 * 都走 `BaseRepository.archive`）但**零调用方**，端口面也没暴露它。
 * 报告 54 §9④ 与报告 57 §8⑥ 当时写成「受既有 `snapshotRetention` 影响」是**不实措辞**，本批订正（见 doc 60 §1）。
 *
 * ## 三条硬保护线（为什么不能"到额度就删"）
 *  1. **被任何运算任务引用的快照永不清理**：`run_task.snapshot_no` 指着的份一旦删掉，
 *     「按快照重放」与 O7b 的逐单占用登记回查当场失效 —— 那是 PRD 09 的立身之本；
 *     代价如实登记：引用中的份**计入额度之外**，实际留存可能大于 N（结果里给 `keptBeyondQuota`，不谎报"已清到 N 份"）。
 *  2. **至少留一份有库存行的快照**：全清完会让下一轮即时库存按 0 计，把用户唯一的库存数抹掉。
 *  3. **没有归档目录就不清**：删数据必须留下可查的 NDJSON 归档，装配层没给路径时选择不动手（宁可不清理，不可无痕删除）。
 *
 * 人工录入 / 导入的快照与运算自动冻结的快照**同口径**（同一个 newest-first 序列，不按来源豁免）——
 * 例外只有上面三条保护线。
 */
import type { SnapshotArchiveResult, SnapshotRepo, SnapshotRetentionCandidate, UnitOfWork } from '../ports/repositories';

/** 保留判定原因（结果里逐份给出，界面与审计都能说清"为什么这份还在"） */
export type SnapshotRetentionKeepReason = 'quota' | 'referenced-by-runs' | 'last-snapshot-with-lines';

export interface SnapshotRetentionDeps {
  readonly snapshotRepo: SnapshotRepo;
  readonly unitOfWork: UnitOfWork;
}

export interface SnapshotRetentionInput {
  readonly orgId: string;
  /** 许可额度：保留最近 N 份；`null` / 非正整数 ⇒ 本轮不清理 */
  readonly retention: number | null | undefined;
  /** 归档文件落点；不给 ⇒ 不清理（见头注保护线 3） */
  readonly archiveFileFor?: (orgId: string, snapshotNo: string) => string;
  /** 只算不删（预演） */
  readonly dryRun?: boolean;
}

export interface SnapshotRetentionArchived {
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  readonly archiveFile: string;
  readonly deletedHeader: number;
  readonly deletedLines: number;
}

/** doc 81 · O9 必须修 #4：事务提交后归档文件写盘失败（数据已删不可逆，必须如实报 + 人工恢复指引） */
export interface SnapshotRetentionWriteFailure {
  readonly snapshotNo: string;
  readonly archiveFile: string;
}

export interface SnapshotRetentionResult {
  readonly enabled: boolean;
  /** 为什么清 / 为什么没清（装配层与运维都要能一句话读懂） */
  readonly reason: string;
  readonly retention: number | null;
  readonly archived: readonly SnapshotRetentionArchived[];
  readonly kept: readonly { snapshotNo: string; reason: SnapshotRetentionKeepReason }[];
  /** 额度之外因引用而保留的份数（实际留存 = min(额度) + 这个数，必须如实报） */
  readonly keptBeyondQuota: number;
  readonly candidateCount: number;
  /** doc 81 · O9 必须修 #4：提交后写盘失败清单（空 = 全部落盘成功或未启用 defer） */
  readonly writeFailures: readonly SnapshotRetentionWriteFailure[];
}

/** 额度值必须真是正整数才生效：0 / 负数 / 小数 / NaN / 字符串一律视为「没配」而不清理 */
export function normalizeSnapshotRetention(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return null;
  return raw;
}

/**
 * 纯判定部分（不碰库）：把 newest-first 的候选切成「清哪些 / 留哪些 / 为什么」。
 * 单独导出是为了让规则能被穷举测试（含「引用中的份超出额度」「只剩一份有行」这些边角形状）。
 */
export function planSnapshotRetention(
  candidates: readonly SnapshotRetentionCandidate[],
  retention: number | null,
): { prune: SnapshotRetentionCandidate[]; keep: { snapshotNo: string; reason: SnapshotRetentionKeepReason }[] } {
  const keep: { snapshotNo: string; reason: SnapshotRetentionKeepReason }[] = [];
  const prune: SnapshotRetentionCandidate[] = [];
  if (retention === null) {
    for (const candidate of candidates) keep.push({ snapshotNo: candidate.snapshotNo, reason: 'quota' });
    return { prune, keep };
  }
  candidates.forEach((candidate, index) => {
    if (index < retention) {
      keep.push({ snapshotNo: candidate.snapshotNo, reason: 'quota' });
      return;
    }
    // 保护线 1：引用中的快照一律不删，即便已超出额度
    if (candidate.referencedByRuns > 0) {
      keep.push({ snapshotNo: candidate.snapshotNo, reason: 'referenced-by-runs' });
      return;
    }
    prune.push(candidate);
  });
  // 保护线 2：清完一份有行的都不剩时，把最新的那份有行快照留下
  const keptWithLines = keep.filter(
    (entry) => (candidates.find((c) => c.snapshotNo === entry.snapshotNo)?.inventoryLines ?? 0) > 0,
  ).length;
  if (keptWithLines === 0) {
    const rescuable = prune.find((candidate) => candidate.inventoryLines > 0) ?? prune[0];
    if (rescuable !== undefined) {
      prune.splice(prune.indexOf(rescuable), 1);
      keep.push({ snapshotNo: rescuable.snapshotNo, reason: 'last-snapshot-with-lines' });
    }
  }
  return { prune, keep };
}

export async function pruneSnapshotRetention(
  deps: SnapshotRetentionDeps,
  input: SnapshotRetentionInput,
): Promise<SnapshotRetentionResult> {
  const retention = normalizeSnapshotRetention(input.retention);
  const candidates = await deps.snapshotRepo.listSnapshotsForRetention(input.orgId);
  const empty = (enabled: boolean, reason: string): SnapshotRetentionResult => ({
    enabled,
    reason,
    retention,
    archived: [],
    kept: [],
    keptBeyondQuota: 0,
    candidateCount: candidates.length,
    writeFailures: [],
  });
  if (retention === null) {
    return empty(false, '许可未给出有效的快照留存额度（需为正整数份数），本轮不做任何清理。');
  }
  if (input.archiveFileFor === undefined) {
    return empty(false, '装配层未配置归档目录：留存裁剪需要先落 NDJSON 归档再删除，没有归档位置就不动手。');
  }

  const { prune, keep } = planSnapshotRetention(candidates, retention);
  const keptBeyondQuota = keep.filter((entry) => entry.reason !== 'quota').length;
  if (prune.length === 0) {
    return {
      enabled: true,
      reason: `额度 ${String(retention)} 份之内无需清理（候选 ${String(candidates.length)} 份）。`,
      retention,
      archived: [],
      kept: keep,
      keptBeyondQuota,
      candidateCount: candidates.length,
      writeFailures: [],
    };
  }
  if (input.dryRun === true) {
    return {
      enabled: true,
      reason: `预演：将清理 ${String(prune.length)} 份未被引用的旧快照（额度 ${String(retention)} 份）。`,
      retention,
      archived: prune.map((candidate) => ({
        snapshotNo: candidate.snapshotNo,
        snapshotDate: candidate.snapshotDate,
        archiveFile: input.archiveFileFor?.(input.orgId, candidate.snapshotNo) ?? '',
        deletedHeader: 0,
        deletedLines: candidate.inventoryLines,
      })),
      kept: keep,
      keptBeyondQuota,
      candidateCount: candidates.length,
      writeFailures: [],
    };
  }

  const archived: SnapshotRetentionArchived[] = [];
  /*
   * doc 81 · O9 必须修 #4：**幽灵块治理**。defer 模式（端口提供 writeArchiveFile 时启用）：
   * 事务内只做「内存收集 + 许可内删除」⇒ 提交失败 = 无文件也无删除（归档与库账实一致）；
   * 提交成功后数据已删不可逆，此刻才把 NDJSON 段落盘（实现内重试一次），
   * 写盘失败逐份补进 `writeFailures` 由调用方（runMrp）落审计与人工恢复指引。
   * 端口未提供写通道（旧假件）⇒ 退回旧形状（先落盘再删）：宁可旧顺序，不可删了数据没有写通道。
   */
  const deferSupported = typeof deps.snapshotRepo.writeArchiveFile === 'function';
  const pendingWrites: { snapshotNo: string; archiveFile: string; content: string }[] = [];
  await deps.unitOfWork.transaction(async () => {
    for (const candidate of prune) {
      const archiveFile = input.archiveFileFor?.(input.orgId, candidate.snapshotNo) ?? '';
      const result: SnapshotArchiveResult = await deps.snapshotRepo.archiveSnapshot({
        orgId: input.orgId,
        snapshotNo: candidate.snapshotNo,
        archiveFile,
        ...(deferSupported ? { deferFileWrite: true } : {}),
      });
      archived.push({
        snapshotNo: candidate.snapshotNo,
        snapshotDate: candidate.snapshotDate,
        archiveFile,
        deletedHeader: result.deletedHeader,
        deletedLines: result.deletedLines,
      });
      if (result.content !== undefined && result.content !== '') {
        pendingWrites.push({ snapshotNo: candidate.snapshotNo, archiveFile, content: result.content });
      }
    }
  });
  const writeFailures: SnapshotRetentionWriteFailure[] = [];
  for (const write of pendingWrites) {
    try {
      await deps.snapshotRepo.writeArchiveFile!({ archiveFile: write.archiveFile, content: write.content });
    } catch {
      try {
        await deps.snapshotRepo.writeArchiveFile!({ archiveFile: write.archiveFile, content: write.content });
      } catch {
        // 两次都失败：数据已删不可逆 —— 如实补登记（文件路径是调用方配置的归档位置，可作恢复指引）
        writeFailures.push({ snapshotNo: write.snapshotNo, archiveFile: write.archiveFile });
      }
    }
  }
  return {
    enabled: true,
    writeFailures,
    reason: `按额度 ${String(retention)} 份清理 ${String(archived.length)} 份未引用的旧快照（候选 ${String(candidates.length)} 份）。`,
    retention,
    archived,
    kept: keep,
    keptBeyondQuota,
    candidateCount: candidates.length,
  };
}
