/**
 * 库存快照录入 / 导入的落库用例 —— doc 54 · O8a（PRD 5.5.1「手工录入或导入库存快照」）。
 *
 * 一次调用 = **一份新快照**：`snapshot_header` 一行 + `inventory_snapshot_line` N 行，同事务提交
 * （半套落库比不落更坏：只有头没有行就是改造前那个「有快照号但读到空图」的形状）。
 *
 * 三条硬口径：
 *  1. **只创建、不改写**：往既有快照号补行 / 改行 / 删行都没有通道
 *     （docs/91 未尽项 3 留的那条「`POST /api/v1/supply/inventory-snapshot-lines` 无端点」探针继续有效）；
 *  2. **空录入诚实拒**：0 行不生成快照（生成了就是一份没有数的快照，还会被运算选为最新来源）；
 *  3. **组织只从会话来**：请求体里的 `orgId` / `organizationId` 一律忽略（与全仓写侧同口径）。
 */
import { DomainError } from '../../domain/errors/codes';
import {
  INVENTORY_SAMPLE_SOURCE_WARNING,
  INVENTORY_SNAPSHOT_NOTES,
  isNextInventorySource,
  parseInventorySnapshotRows,
  toInventorySnapshotLines,
  type InventorySnapshotInputRow,
  type InventorySnapshotIssue,
} from '../../domain/supply/inventorySnapshot';
import type { InventorySnapshotLine, MaterialRepo, SnapshotRepo } from '../ports/repositories';
import { q4 } from '../../shared/decimal';

export interface InventorySnapshotCaptureDeps {
  readonly snapshotRepo: SnapshotRepo;
  readonly materialRepo: MaterialRepo;
  readonly ids: { next(prefix?: string): string };
  readonly clock: { now(): Date };
  readonly unitOfWork: { transaction<T>(fn: () => Promise<T>): Promise<T> };
  /** 与运算侧同一份哈希实现（`hasher.sha256Hex`），本模块不引 node:crypto */
  readonly hasher: { sha256Hex(value: string): string };
}

export interface InventorySnapshotCaptureInput {
  readonly orgId: string;
  readonly operator: string;
  readonly rows: readonly InventorySnapshotInputRow[];
  /** 快照日（YYYY-MM-DD）；由接入层按组织时区给，用例不自己读系统时钟造日期 */
  readonly snapshotDate?: string;
  /** 内部号（路由不该传；留着是给夹具与重放用） */
  readonly snapshotNo?: string;
  /**
   * **幂等键**（doc 59 · 裁决②，Excel 导入必带；手工录入可选）。
   *
   * 落库不建新表、不加列（0 新增迁移），因此键**折进快照号本身**：
   * `SNAP-` + `sha256(orgId + '\n' + key)` 前 32 位 ⇒ 同组织同键必得同一个号（可重复投递），
   * 不同组织同键得不同号（不给别人撞号的机会）。命中既有号时：
   *  - 内容哈希也相同 ⇒ **幂等返回那一份**（不再写第二份，也不报冲突）；
   *  - 内容不同 ⇒ **拒绝**（同一把键对应两份不同的库存，静默任一份都是假数；要重导请换键）。
   */
  readonly idempotencyKey?: string;
}

export interface InventorySnapshotCaptureResult {
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  readonly lineCount: number;
  readonly totals: { readonly onHand: number; readonly inTransit: number; readonly allocated: number };
  readonly lines: readonly InventorySnapshotLine[];
  readonly notes: readonly string[];
  readonly operator: string;
  /** 本次是否命中幂等键复用了既有快照（true = 一个字都没写） */
  readonly idempotent: boolean;
  /** 这份会不会被下一轮运算当作库存来源（与取数选择同一个判据，doc 59 · 必须修 #2 修法 C） */
  readonly willBeUsedByNextRun: boolean;
  /** 整份都是示例数据时的告警句（正常为空串） */
  readonly warning: string;
}

/** 幂等键的格式判据（不合规直接点名，不静默忽略 —— 忽略等于把「没生效」冒充成「已幂等」） */
export const IDEMPOTENCY_KEY_HEADER = 'x-idempotency-key';
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

export function normalizeIdempotencyKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_FAILED', `幂等键必须是文本（收到 ${typeof raw}）。`, {
      field: IDEMPOTENCY_KEY_HEADER,
    });
  }
  const key = raw.trim();
  if (key === '') {
    throw new DomainError('VALIDATION_FAILED', '幂等键不能是空串：要么不带头，要么给一个非空标识。', {
      field: IDEMPOTENCY_KEY_HEADER,
    });
  }
  if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `幂等键最长 ${String(IDEMPOTENCY_KEY_MAX_LENGTH)} 字符（收到 ${String(key.length)}）。`,
      { field: IDEMPOTENCY_KEY_HEADER },
    );
  }
  // 控制字符与空白折叠会让「看着一样」的两个键不等价（也防注入式拼接）
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new DomainError('VALIDATION_FAILED', '幂等键不能含控制字符。', { field: IDEMPOTENCY_KEY_HEADER });
  }
  return key;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 生成一份新快照。校验失败 → `VALIDATION_FAILED` 并带逐行问题清单（不落任何一行）。
 */
export async function captureInventorySnapshot(
  deps: InventorySnapshotCaptureDeps,
  input: InventorySnapshotCaptureInput,
): Promise<InventorySnapshotCaptureResult> {
  const snapshotDate = input.snapshotDate ?? deps.clock.now().toISOString().slice(0, 10);
  if (!DATE_PATTERN.test(snapshotDate)) {
    throw new DomainError('VALIDATION_FAILED', `快照日期格式必须是 YYYY-MM-DD（收到「${snapshotDate}」）。`, {
      snapshotDate,
    });
  }

  const materials = await deps.materialRepo.listByOrg(input.orgId);
  const materialIdByCode = new Map(materials.map((m) => [m.code, m.materialId]));
  const parsed = parseInventorySnapshotRows({ rows: input.rows, materialIdByCode });
  if (parsed.rows.length === 0 || parsed.issues.length > 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      parsed.issues[0]?.message ?? '库存快照录入未通过校验。',
      { issues: parsed.issues as readonly InventorySnapshotIssue[], validRows: parsed.rows.length },
    );
  }

  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  /**
   * 内容哈希先算（**不依赖快照号**）：幂等命中要在写库之前判完，
   * 否则一次重投会白吃掉一个 id 序列号，把「同输入可复现」的编号形状弄脏。
   */
  const contentHash = inventoryInputHash({
    snapshotDate,
    entries: parsed.rows,
    sha256Hex: (value) => deps.hasher.sha256Hex(value),
  });
  /**
   * 号来源三档（优先级从高到低，都是「系统生成」，客户端给不了号本身）：
   *  ① 显式 `snapshotNo`（只给夹具 / 重放这类内部调用方，HTTP 侧不收）；
   *  ② 幂等键 ⇒ `SNAP-` + sha256(组织 + 键) 前 32 位（同组织同键必同号、跨组织同键不同号）；
   *  ③ 随机号。
   */
  const snapshotNo =
    input.snapshotNo ??
    (idempotencyKey === undefined
      ? deps.ids.next('SNAP')
      : `SNAP-${deps.hasher.sha256Hex(`${input.orgId}\n${idempotencyKey}`).slice(0, 32)}`);
  const existing = await deps.snapshotRepo.findByNo(snapshotNo);
  if (existing !== null) {
    // 幂等命中：**同键同内容**才复用；跨组织或内容不同一律拒绝（不覆盖、也不谎报成功）
    if (idempotencyKey !== undefined && existing.organizationId === input.orgId && existing.inputHash === contentHash) {
      const reused = await deps.snapshotRepo.listInventoryLines(input.orgId, snapshotNo);
      const sources = await deps.snapshotRepo.listInventorySnapshotSources(input.orgId);
      return {
        snapshotNo,
        snapshotDate: existing.snapshotDate,
        lineCount: reused.length,
        totals: sumLines(reused),
        lines: reused,
        notes: INVENTORY_SNAPSHOT_NOTES,
        operator: input.operator,
        idempotent: true,
        willBeUsedByNextRun: isNextInventorySource(sources, snapshotNo),
        warning: warningForSource(sources, snapshotNo),
      };
    }
    throw new DomainError(
      'CONFLICT',
      idempotencyKey === undefined
        ? `快照号 ${snapshotNo} 已存在；库存快照不可覆盖（要改库存请生成新快照，旧快照留给历史运算引用）。`
        : `幂等键 ${idempotencyKey} 已经用于另一份内容不同的快照（${snapshotNo}）；同一把键不许对应两份库存，要重新导入请换新键。`,
      { snapshotNo, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) },
    );
  }

  const lines = toInventorySnapshotLines({
    snapshotNo,
    orgId: input.orgId,
    rows: parsed.rows,
    newLineId: () => deps.ids.next('ISL'),
  });
  const createdAt = deps.clock.now().toISOString();

  await deps.unitOfWork.transaction(async () => {
    await deps.snapshotRepo.append({
      snapshotNo,
      organizationId: input.orgId,
      snapshotDate,
      // 输入哈希：录入内容自身（按物料排序取稳定串），与运算侧同一用途——同输入可复现
      inputHash: contentHash,
      createdAt,
    });
    await deps.snapshotRepo.appendInventoryLines(lines);
  });

  const sources = await deps.snapshotRepo.listInventorySnapshotSources(input.orgId);
  return {
    snapshotNo,
    snapshotDate,
    lineCount: lines.length,
    totals: {
      onHand: q4(parsed.totals.onHand),
      inTransit: q4(parsed.totals.inTransit),
      allocated: q4(parsed.totals.allocated),
    },
    lines,
    notes: INVENTORY_SNAPSHOT_NOTES,
    operator: input.operator,
    idempotent: false,
    willBeUsedByNextRun: isNextInventorySource(sources, snapshotNo),
    warning: warningForSource(sources, snapshotNo),
  };
}

/** 行合计（幂等复用那一份时用，避免「响应自述」与库内值不一致） */
function sumLines(lines: readonly InventorySnapshotLine[]): {
  onHand: number;
  inTransit: number;
  allocated: number;
} {
  return lines.reduce(
    (acc, line) => ({
      onHand: q4(acc.onHand + line.onHand),
      inTransit: q4(acc.inTransit + line.inTransit),
      allocated: q4(acc.allocated + line.allocated),
    }),
    { onHand: 0, inTransit: 0, allocated: 0 },
  );
}

/** 这份会不会「吃示例库存」——按候选清单里的标记回，不在这里重排行序 */
function warningForSource(sources: readonly { snapshotNo: string; sampleOnly: boolean }[], snapshotNo: string): string {
  const hit = sources.find((source) => source.snapshotNo === snapshotNo);
  return hit !== undefined && hit.sampleOnly ? INVENTORY_SAMPLE_SOURCE_WARNING : '';
}

/**
 * 稳定串：物料排序 + 三个数量（不受录入行序影响，同一份内容哈希必同）。
 * 哈希算法由装配层注入的 `hasher` 给（与运算侧 `runMrp` 的输入哈希同一份实现），
 * 本文件**不 import node:crypto** —— core 桶被前端引用时不能带 node-only 模块。
 */
export function inventoryInputHash(input: {
  readonly snapshotDate: string;
  /** 只取这四个字段：既可用于落库前的草稿行，也可用于已生成的快照行（同一条实现，不分两份） */
  readonly entries: readonly {
    materialId: string;
    onHand: number;
    inTransit: number;
    allocated: number;
  }[];
  readonly sha256Hex: (value: string) => string;
}): string {
  const body = [...input.entries]
    .map((line) => `${line.materialId}:${line.onHand}/${line.inTransit}/${line.allocated}`)
    .sort()
    .join('|');
  return input.sha256Hex(`${input.snapshotDate}\n${body}`);
}
