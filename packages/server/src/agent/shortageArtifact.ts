/**
 * 缺料清单数据产物 —— 从真实齐套/计划/物料/来源数据生成（不造数）。
 *
 * 复用 `calculateRequirementExplanation`（与 MCP explain_attribution / AI 建议证据链同一份实现）
 * 取得来源单据；只读取当前组织数据，不写任何业务表。
 */
import * as XLSX from 'xlsx';
import { calculateRequirementExplanation, type RunMrpDeps } from '@mrp/core';
import { toCsv } from '../routes/exportBackup';

export const SHORTAGE_XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const SHORTAGE_LIST_COLUMNS: readonly (keyof ShortageListRow)[] = [
  'materialCode',
  'materialName',
  'demandQty',
  'supplyQty',
  'shortageQty',
  'shortageDemandDate',
  'affectedParentCode',
  'affectedParentName',
  'planId',
  'demandDate',
  'latestOrderDate',
  'suggestedQty',
  'sourceDocNo',
];

export interface ShortageListRow {
  readonly materialCode: string;
  readonly materialName: string;
  readonly demandQty: number;
  readonly supplyQty: number;
  readonly shortageQty: number;
  readonly shortageDemandDate: string | null;
  readonly affectedParentCode: string | null;
  readonly affectedParentName: string | null;
  readonly planId: string | null;
  readonly demandDate: string | null;
  readonly latestOrderDate: string | null;
  readonly suggestedQty: number | null;
  readonly sourceDocNo: string | null;
}

export async function buildShortageListRows(
  runDeps: RunMrpDeps,
  orgId: string,
  runId: string,
): Promise<ShortageListRow[]> {
  const [kitting, plans, materials, offsetDetails] = await Promise.all([
    runDeps.planRepo.listKitting(runId),
    runDeps.planRepo.listOrders(runId),
    runDeps.materialRepo.listByOrg(orgId),
    runDeps.demandRepo.listOffsetDetails(orgId),
  ]);
  const materialById = new Map(materials.map((material) => [material.materialId, material] as const));
  const planByMaterial = new Map<string, (typeof plans)[number]>();
  for (const plan of plans) {
    if (plan.voided === true) continue;
    if (!planByMaterial.has(plan.materialId)) planByMaterial.set(plan.materialId, plan);
  }
  const offsetDetailCount = offsetDetails.filter((detail) => detail.runId === runId).length;

  const rows: ShortageListRow[] = [];
  for (const row of kitting) {
    if (!(row.shortageQty > 0)) continue;
    const material = materialById.get(row.materialId);
    const plan = planByMaterial.get(row.materialId) ?? null;
    const parent = row.affectedParentMaterialId ? materialById.get(row.affectedParentMaterialId) : undefined;
    let sourceDocNo: string | null = null;
    if (plan) {
      const sources = await runDeps.planRepo.listSources(plan.planId);
      sourceDocNo = calculateRequirementExplanation({ plan, material, sources, offsetDetailCount }).sourceDocNo;
    }
    rows.push({
      materialCode: material?.code ?? row.materialId,
      materialName: material?.name ?? row.materialId,
      demandQty: row.demandQty,
      supplyQty: row.supplyQty,
      shortageQty: row.shortageQty,
      shortageDemandDate: row.shortageDemandDate,
      affectedParentCode: parent?.code ?? row.affectedParentMaterialId,
      affectedParentName: parent?.name ?? null,
      planId: plan?.planId ?? null,
      demandDate: plan?.demandDate ?? null,
      latestOrderDate: plan?.latestOrderDate ?? null,
      suggestedQty: plan?.suggestedQty ?? null,
      sourceDocNo,
    });
  }
  rows.sort(
    (a, b) =>
      (a.shortageDemandDate ?? '9999-12-31').localeCompare(b.shortageDemandDate ?? '9999-12-31') ||
      a.materialCode.localeCompare(b.materialCode),
  );
  return rows;
}

export interface ShortageArtifact {
  readonly runId: string;
  readonly format: 'xlsx' | 'csv' | 'json';
  readonly fileName: string;
  readonly contentType: string;
  readonly rowCount: number;
  /** 文本产物（csv/json）内容；xlsx 走 contentBase64 */
  readonly content?: string;
  /** xlsx 真实工作簿 base64（可下载/可解析；不伪造文件） */
  readonly contentBase64?: string;
  readonly sizeBytes?: number;
  readonly generatedAt: string;
}

function shortageCsv(rows: readonly ShortageListRow[]): string {
  const header = SHORTAGE_LIST_COLUMNS.join(',');
  if (rows.length === 0) return `${header}\n`;
  return toCsv(rows as unknown as readonly Record<string, unknown>[]);
}

export function buildShortageArtifact(input: {
  readonly runId: string;
  readonly format: 'xlsx' | 'csv' | 'json';
  readonly rows: readonly ShortageListRow[];
  readonly nowIso: string;
}): ShortageArtifact {
  const { runId, format, rows, nowIso } = input;
  const stamp = nowIso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const fileName = `${runId}-shortage-list-${stamp}.${format}`;
  if (format === 'xlsx') {
    // 真实 xlsx 工作簿：表头为列 key（materialCode/shortageQty…），空数据仅表头（诚实空表）
    const aoa: unknown[][] = [
      [...SHORTAGE_LIST_COLUMNS],
      ...rows.map((row) => SHORTAGE_LIST_COLUMNS.map((key) => row[key] ?? '')),
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, '缺料清单');
    const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return {
      runId,
      format,
      fileName,
      contentType: SHORTAGE_XLSX_CONTENT_TYPE,
      rowCount: rows.length,
      contentBase64: buffer.toString('base64'),
      sizeBytes: buffer.length,
      generatedAt: nowIso,
    };
  }
  const content =
    format === 'csv'
      ? shortageCsv(rows)
      : `${JSON.stringify(rows)}\n`;
  return {
    runId,
    format,
    fileName,
    contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
    rowCount: rows.length,
    content,
    generatedAt: nowIso,
  };
}
