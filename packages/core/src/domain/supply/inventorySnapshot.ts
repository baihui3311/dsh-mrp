/**
 * 库存快照的录入校验与取数选择 —— doc 54 · O8a（PRD 5.5.1 实现缺口，发布阻塞级）。
 *
 * ## 口径来源（三处，逐条对上）
 *
 *  - **PRD 5.5.1**（`src/mrp/prd.src.md:405`）：「输入：手工录入或导入库存快照与采购在途」、
 *    「处理：按物料与组织汇总现存、在途与已分配；**快照落库后不可修改，重算只能引用快照**」，
 *    字段表 `快照号 / 物料编码 / 组织 / 即时库存 / 在途数量 / 已分配数量`
 *    规则分别是「系统生成、必须存在于物料档案、按组织隔离、**可为 0 不可为负**、否填、否填」；
 *    同节验收标准（`prd.src.md:433`）再钉一次「库存快照生成后不可编辑」。
 *  - **PRD 09**：快照表只追加（数据层 `inventory_snapshot_line` 的 appendOnly 触发器就是它的落地）。
 *  - **docs/91 未尽项 3**：当年因「记录类型在数据层、提到端口要动契约、人工写快照行会破坏按快照重放」
 *    三条理由把写端点推到 M4 随 A-7 导入一起做，并**故意留下**「`POST /api/v1/supply/inventory-snapshot-lines`
 *    无端点」的探针。本批按「导入是快照的正常生产者」这条原话来落：
 *    **只开「整份新快照」的创建口，不开往既有快照补行/改行/删行的口** —— 那条探针继续有效，不是被绕过。
 *
 * ## 为什么人工写快照行这次不再破坏重放
 *
 * 破坏重放的是「改写已被引用的快照」。本模块的写入对象永远是**新快照号**（`ids.next('SNAP')`），
 * 已被运算引用的那份一个字都不动；运算端则把「取到的那份」冻结复制进本轮快照号（见 `runMrp` 阶段一），
 * 于是 `run_task.snapshot_no` 指向的是**真有行的**一份 —— 「重算只能引用快照」第一次真正成立。
 *
 * 纯函数：不碰数据库、不读时钟，只做校验与选择。
 */
import { floorZero, q4 } from '../../shared/decimal';
import type { InventorySnapshotLine, InventorySnapshotSource } from '../../application/ports/repositories';

/** 单次录入 / 导入的行数上限（护栏，不是业务限制：超限要求分批，避免一张巨表把错误信息淹掉） */
export const INVENTORY_SNAPSHOT_MAX_LINES = 500;

/** 录入侧一行（`materialCode` 是业务侧口径，物料标识由本函数按档案换） */
export interface InventorySnapshotInputRow {
  readonly materialCode?: unknown;
  readonly onHand?: unknown;
  /** 否填 = 0 */
  readonly inTransit?: unknown;
  /** 否填 = 0 */
  readonly allocated?: unknown;
}

export interface InventorySnapshotIssue {
  /** Excel / 表单行号（1 起始）；文件级问题为 0 */
  readonly row: number;
  readonly field: string;
  readonly message: string;
}

export interface InventorySnapshotDraftRow {
  readonly materialId: string;
  readonly materialCode: string;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
}

export interface InventorySnapshotParseResult {
  readonly rows: InventorySnapshotDraftRow[];
  readonly issues: InventorySnapshotIssue[];
  /** 没有任何可用行的三种原因分开计（空表 / 全错 / 超限），界面与用例都要能分别说明 */
  readonly rejectedAsEmpty: boolean;
  readonly totals: { readonly onHand: number; readonly inTransit: number; readonly allocated: number };
}

/** 数值列：空 = 未填；非数字 / 负数 / Infinity 一律点名（不静默兜 0，那会把填错读成没库存） */
function readQty(value: unknown): { ok: boolean; empty: boolean; value: number } {
  if (value === null || value === undefined) return { ok: true, empty: true, value: 0 };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, empty: false, value: 0 };
    return { ok: true, empty: false, value: q4(value) };
  }
  const text = String(value).trim();
  if (text === '') return { ok: true, empty: true, value: 0 };
  const num = Number(text);
  if (!Number.isFinite(num)) return { ok: false, empty: false, value: 0 };
  return { ok: true, empty: false, value: q4(num) };
}

/**
 * 校验录入 / 导入的库存行。
 *
 * 三条不宽松的口径（都是「宽松一次就会造出两份数」的形状）：
 *  1. **物料必须存在于档案**（PRD 5.5.1 字段表）——未知编码逐行点名，不静默丢行；
 *  2. **同一颗料在一个快照里只能有一行**——快照行是物料级汇总，重复行会让取数图
 *     按后写的覆盖先写的（两份数同时存在且其中一份永远看不见）；
 *  3. **即时库存必填**（可为 0，但空着不行——空着与 0 是两件事：前者是「没数」）。
 */
export function parseInventorySnapshotRows(input: {
  readonly rows: readonly InventorySnapshotInputRow[];
  readonly materialIdByCode: ReadonlyMap<string, string>;
}): InventorySnapshotParseResult {
  const issues: InventorySnapshotIssue[] = [];
  const rows: InventorySnapshotDraftRow[] = [];
  const seen = new Map<string, number>();

  if (input.rows.length === 0) {
    return {
      rows: [],
      issues: [{ row: 0, field: 'rows', message: '库存快照至少要有一行；空表不生成快照（生成了就是一份没有数的快照）。' }],
      rejectedAsEmpty: true,
      totals: { onHand: 0, inTransit: 0, allocated: 0 },
    };
  }
  if (input.rows.length > INVENTORY_SNAPSHOT_MAX_LINES) {
    return {
      rows: [],
      issues: [
        {
          row: 0,
          field: 'rows',
          message:
            `一次最多录入 ${INVENTORY_SNAPSHOT_MAX_LINES} 行库存快照（收到 ${String(input.rows.length)} 行）；` +
            '请分批录入，否则行级错误会被淹没。',
        },
      ],
      rejectedAsEmpty: false,
      totals: { onHand: 0, inTransit: 0, allocated: 0 },
    };
  }

  input.rows.forEach((raw, index) => {
    const rowNo = index + 1;
    const code = String(raw.materialCode ?? '').trim();
    if (code === '') {
      issues.push({ row: rowNo, field: '物料编码', message: '物料编码必填，且必须存在于物料档案。' });
      return;
    }
    const materialId = input.materialIdByCode.get(code);
    if (materialId === undefined) {
      issues.push({
        row: rowNo,
        field: '物料编码',
        message: `物料编码「${code}」不在本组织物料档案里；先补档案再录库存，不按编码猜物料。`,
      });
      return;
    }
    const previousRow = seen.get(materialId);
    if (previousRow !== undefined) {
      issues.push({
        row: rowNo,
        field: '物料编码',
        message: `第 ${String(previousRow)} 行已经录过物料「${code}」；同一份快照一颗料只能一行（快照行是物料级汇总）。`,
      });
      return;
    }

    const onHand = readQty(raw.onHand);
    if (!onHand.ok) {
      issues.push({ row: rowNo, field: '即时库存', message: `即时库存必须是数字（收到「${String(raw.onHand)}」）。` });
      return;
    }
    if (onHand.empty) {
      issues.push({ row: rowNo, field: '即时库存', message: '即时库存必填：可为 0，但留空表示没有数，不能当 0 用。' });
      return;
    }
    const inTransit = readQty(raw.inTransit);
    const allocated = readQty(raw.allocated);
    if (!inTransit.ok) {
      issues.push({ row: rowNo, field: '在途数量', message: `在途数量必须是数字（收到「${String(raw.inTransit)}」）。` });
      return;
    }
    if (!allocated.ok) {
      issues.push({ row: rowNo, field: '已分配数量', message: `已分配数量必须是数字（收到「${String(raw.allocated)}」）。` });
      return;
    }
    const negatives: string[] = [];
    if (onHand.value < 0) negatives.push('即时库存');
    if (inTransit.value < 0) negatives.push('在途数量');
    if (allocated.value < 0) negatives.push('已分配数量');
    if (negatives.length > 0) {
      issues.push({
        row: rowNo,
        field: negatives.join(' / '),
        message: `${negatives.join(' / ')}不可为负（PRD 5.5.1：即时库存可为 0，不可为负）。`,
      });
      return;
    }

    seen.set(materialId, rowNo);
    rows.push({
      materialId,
      materialCode: code,
      onHand: floorZero(onHand.value),
      inTransit: floorZero(inTransit.value),
      allocated: floorZero(allocated.value),
    });
  });

  return {
    rows,
    issues,
    rejectedAsEmpty: false,
    totals: rows.reduce(
      (acc, row) => ({
        onHand: q4(acc.onHand + row.onHand),
        inTransit: q4(acc.inTransit + row.inTransit),
        allocated: q4(acc.allocated + row.allocated),
      }),
      { onHand: 0, inTransit: 0, allocated: 0 },
    ),
  };
}

/**
 * 取数选择：本组织最新一份「有库存行的快照」。
 *
 * **入参顺序即结论顺序**，而排序规则只有数据层那一份（真实快照优先 → 快照日倒序 → 同日按号倒序）；
 * 这里只做「取第一份 / 没有就 null」，不做任何排序补偿，也不在这里判示例标记 ——
 * 排序规则有两处就会漂（doc 59 · 必须修 #2 要求「SQL 真实优先」，领域层照顺序取即可）。
 */
export function selectInventorySourceSnapshot(
  candidates: readonly InventorySnapshotSource[],
): InventorySnapshotSource | null {
  const first = candidates[0];
  return first !== undefined && typeof first.snapshotNo === 'string' && first.snapshotNo !== '' ? first : null;
}

/**
 * 「这份快照会不会被下一轮真正用上」（doc 59 · 必须修 #2 修法 C）。
 * 用**同一条排序规则的候选清单**算，而不是另判一次「它是不是最新」——
 * 两套判据迟早给出两个答案，用户就会看到「录入了但没生效」的沉默行为。
 */
export function isNextInventorySource(
  candidates: readonly InventorySnapshotSource[],
  snapshotNo: string,
): boolean {
  return selectInventorySourceSnapshot(candidates)?.snapshotNo === snapshotNo;
}

/** 快照行落库记录（把草稿 + 系统字段合成端口记录；编号由调用方的 id 生成器给，本函数不读时钟不造号） */
export function toInventorySnapshotLines(input: {
  readonly snapshotNo: string;
  readonly orgId: string;
  readonly rows: readonly InventorySnapshotDraftRow[];
  readonly newLineId: (materialId: string) => string;
}): InventorySnapshotLine[] {
  return input.rows.map((row) => ({
    lineId: input.newLineId(row.materialId),
    snapshotNo: input.snapshotNo,
    orgId: input.orgId,
    materialId: row.materialId,
    onHand: row.onHand,
    inTransit: row.inTransit,
    allocated: row.allocated,
    // 录入 / 导入产生的行是用户数据，永远不是示例数据（与 0001 的 is_sample 口径一致）
    isSample: false,
  }));
}

/**
 * 「本轮吃的是示例库存」这句告警只写一份（运算阶段留痕与录入口回显都用它）：
 * 两处各写一句，迟早一处说「示例」、另一处说「演示数据」。
 */
export const INVENTORY_SAMPLE_SOURCE_WARNING =
  '库存来源快照整份都是示例数据：本轮即时库存 / 在途 / 已分配按示例值参与运算，结果整体视为示例结果。';

/** 服务端直发的边界句（界面与文档共用一份，避免屏侧另写一句「可编辑」） */
export const INVENTORY_SNAPSHOT_NOTES: readonly string[] = [
  '库存快照落库后不可修改：改库存的办法是再录入或再导入一份新快照，重算只引用快照。',
  '即时库存可为 0 但必填；在途与已分配可不填，不填按 0 计，三者都不可为负。',
  '物料编码必须已存在于本组织物料档案；同一份快照里一颗料只能一行。',
];
