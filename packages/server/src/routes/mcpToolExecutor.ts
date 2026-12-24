/**
 * MCP 六工具执行器 —— 从 `mcp.ts` 抽出，供 MCP 统一入口与 Agent 运行时**共用同一份实现**（item 46）。
 *
 * 为什么抽出来：Agent 的只读工具调用（query_materials / query_plans / query_kitting /
 * explain_attribution）与写操作审批后的 `trigger_run` / `export_results` 必须复用既有
 * MCP 能力实现，不能另写一套查询 / 导出 / 运算逻辑（否则数字口径迟早分叉）。
 * 行为与原 `mcp.ts` 内 `executeTool` 一字不改：入参校验、组织范围校验、`runMrp` 契约、
 * 错误码映射全部沿用。
 */
import * as XLSX from 'xlsx';
import {
  MRP_MCP_TOOLS,
  assertWritable,
  calculateRequirementExplanation,
  runMrp,
  type McpToolDef,
  type RunMrpDeps,
  type VerifyResult,
} from '@mrp/core';
import { HttpError, type RequestContext } from '../http/router';
import { toCsv } from './exportBackup';

/** Agent 运行时与 MCP 路由共用所需的最小依赖（`McpRoutesDeps` 在其上扩展） */
export interface McpToolExecutorDeps {
  readonly runDeps: RunMrpDeps;
  readonly clock: { now(): Date };
}

export interface ExecuteOutcome {
  readonly data: unknown;
  readonly rowCount: number;
}

export type RequireRunInOrg = (
  ctx: Pick<RequestContext, 'orgId'>,
  runId: string,
) => Promise<{ runId: string; snapshotDate: string; orgId: string }>;

export async function requireRunInOrgForTool(
  deps: McpToolExecutorDeps,
  ctx: Pick<RequestContext, 'orgId'>,
  runId: string,
): Promise<{ runId: string; snapshotDate: string; orgId: string }> {
  const run = await deps.runDeps.runRepo.findById(runId);
  if (run === null || run.orgId !== ctx.orgId) {
    throw new HttpError(404, 'NOT_FOUND', `运算 ${runId} 不存在（或不属于当前组织）。`, { runId });
  }
  return run;
}

export async function executeMcpTool(input: {
  readonly ctx: Pick<RequestContext, 'orgId' | 'operator'>;
  readonly tool: McpToolDef;
  readonly params: Record<string, unknown>;
  readonly verify: VerifyResult;
  readonly deps: McpToolExecutorDeps;
  readonly requireRunInOrg?: RequireRunInOrg;
}): Promise<ExecuteOutcome> {
  const { ctx, tool, params, verify, deps } = input;
  const requireRunInOrg =
    input.requireRunInOrg ?? ((innerCtx, runId) => requireRunInOrgForTool(deps, innerCtx, runId));
  const materialRepo = deps.runDeps.materialRepo;
  const planRepo = deps.runDeps.planRepo;

  if (tool.name === 'query_materials') {
    const materialCode = params.materialCode;
    const keyword = params.keyword;
    if (materialCode !== undefined && typeof materialCode !== 'string') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'materialCode 必须是字符串。', { tool: tool.name, field: 'materialCode' });
    }
    if (keyword !== undefined && typeof keyword !== 'string') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'keyword 必须是字符串。', { tool: tool.name, field: 'keyword' });
    }
    const all = await materialRepo.listByOrg(ctx.orgId);
    const q = keyword === undefined ? '' : keyword.trim().toLowerCase();
    const rows = all
      .filter((material) => (materialCode === undefined ? true : material.code === materialCode.trim()))
      .filter((material) =>
        q === '' ? true : material.code.toLowerCase().includes(q) || material.name.toLowerCase().includes(q),
      )
      .map((material) => ({
        materialId: material.materialId,
        code: material.code,
        name: material.name,
        materialType: material.materialType,
        acquisition: material.acquisition,
        baseUnit: material.baseUnit,
        purchaseLeadTimeDays: material.purchaseLeadTimeDays,
        manufacturingLeadTimeDays: material.manufacturingLeadTimeDays,
        safetyStock: material.safetyStock,
        minOrderQty: material.minOrderQty,
        packMultiple: material.packMultiple,
        fixedLot: material.fixedLot,
        defaultSupplierId: material.defaultSupplierId,
        status: material.status,
      }));
    return { data: rows, rowCount: rows.length };
  }

  if (tool.name === 'query_plans') {
    const runId = String(params.runId ?? '');
    await requireRunInOrg(ctx, runId);
    const rows = await planRepo.listOrders(runId);
    return { data: rows, rowCount: rows.length };
  }

  if (tool.name === 'query_kitting') {
    const runId = String(params.runId ?? '');
    await requireRunInOrg(ctx, runId);
    const [rows, materials] = await Promise.all([
      planRepo.listKitting(runId),
      materialRepo.listByOrg(ctx.orgId),
    ]);
    const byId = new Map(materials.map((material) => [material.materialId, material] as const));
    const data = rows.map((row) => {
      const material = byId.get(row.materialId);
      return {
        ...row,
        materialCode: material?.code ?? row.materialId,
        materialName: material?.name ?? row.materialId,
      };
    });
    return { data, rowCount: data.length };
  }

  if (tool.name === 'explain_attribution') {
    const runId = String(params.runId ?? '');
    const run = await requireRunInOrg(ctx, runId);
    const materialIdFilter = params.materialId;
    if (materialIdFilter !== undefined && typeof materialIdFilter !== 'string') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'materialId 必须是字符串。', { tool: tool.name, field: 'materialId' });
    }
    const [plans, materials, offsetDetails] = await Promise.all([
      planRepo.listOrders(runId),
      materialRepo.listByOrg(ctx.orgId),
      deps.runDeps.demandRepo.listOffsetDetails(ctx.orgId),
    ]);
    const offsetDetailCount = offsetDetails.filter((detail) => detail.runId === runId).length;
    const byId = new Map(materials.map((material) => [material.materialId, material] as const));
    const selected = materialIdFilter === undefined ? plans : plans.filter((plan) => plan.materialId === materialIdFilter);
    const rows: Record<string, unknown>[] = [];
    for (const plan of selected) {
      const material = byId.get(plan.materialId);
      const sources = await planRepo.listSources(plan.planId);
      // 与 AI 建议证据链共用 `calculateRequirementExplanation` 唯一一份计算实现（docs/96）
      const explanation = calculateRequirementExplanation({ plan, material, sources, offsetDetailCount });
      rows.push({
        runId: run.runId,
        snapshotDate: run.snapshotDate,
        planId: plan.planId,
        materialId: plan.materialId,
        materialCode: plan.materialCode,
        materialName: plan.materialName,
        planType: plan.planType,
        demandDate: plan.demandDate,
        latestOrderDate: plan.latestOrderDate,
        leadTimeDays: explanation.leadTimeDays,
        grossRequirement: plan.grossRequirement,
        onHand: plan.onHand,
        inTransit: plan.inTransit,
        allocated: plan.allocated,
        netRequirement: plan.netRequirement,
        safetyStock: plan.safetyStock,
        suggestedQty: plan.suggestedQty,
        roundingBasis: plan.roundingBasis,
        independentDemand: explanation.independentDemand,
        upstreamContribution: explanation.upstreamContribution,
        beforeRounding: explanation.beforeRounding,
        sourceDocNo: explanation.sourceDocNo,
        steps: explanation.steps,
        calculationProcess: explanation.calculationProcess,
        conclusion: explanation.conclusion,
      });
    }
    return { data: rows, rowCount: rows.length };
  }

  if (tool.name === 'trigger_run') {
    // 复用 POST /api/v1/runs 的用例与契约：会话组织 / 操作人 / 组织已存运算参数，不猜默认值
    assertWritable(verify);
    const task = await runMrpForMcp(deps, ctx);
    return { data: task, rowCount: 1 };
  }

  if (tool.name === 'export_results') {
    const runId = String(params.runId ?? '');
    await requireRunInOrg(ctx, runId);
    const formatRaw = params.format;
    const format = formatRaw === undefined ? 'csv' : String(formatRaw);
    if (format !== 'csv' && format !== 'json' && format !== 'xlsx') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'format 只支持 csv、json 或 xlsx。', {
        tool: tool.name,
        field: 'format',
        allowed: ['csv', 'json', 'xlsx'],
      });
    }
    const rows = await planRepo.listOrders(runId);
    const stamp = deps.clock.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const fileName = `${runId}-plan-results-${stamp}.${format}`;
    if (format === 'xlsx') {
      const columns =
        rows.length > 0
          ? Object.keys(rows[0] as unknown as Record<string, unknown>)
          : [
              'planId',
              'materialCode',
              'materialName',
              'planType',
              'demandDate',
              'latestOrderDate',
              'suggestedQty',
              'status',
            ];
      const aoa: unknown[][] = [
        columns,
        ...rows.map((row) => columns.map((column) => (row as unknown as Record<string, unknown>)[column] ?? '')),
      ];
      const sheet = XLSX.utils.aoa_to_sheet(aoa);
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, '计划结果');
      const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      return {
        data: {
          runId,
          organizationId: ctx.orgId,
          format,
          fileName,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          rowCount: rows.length,
          contentBase64: buffer.toString('base64'),
          sizeBytes: buffer.length,
        },
        rowCount: rows.length,
      };
    }
    const content =
      format === 'csv'
        ? toCsv(rows as unknown as readonly Record<string, unknown>[])
        : `${JSON.stringify(rows, null, 2)}\n`;
    return {
      data: {
        runId,
        organizationId: ctx.orgId,
        format,
        fileName,
        contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
        rowCount: rows.length,
        content,
      },
      rowCount: rows.length,
    };
  }

  throw new HttpError(400, 'UNKNOWN_TOOL', `未注册的 MCP 工具 ${tool.name}。`, {
    available: MRP_MCP_TOOLS.map((item) => item.name),
  });
}

export async function runMrpForMcp(deps: McpToolExecutorDeps, ctx: Pick<RequestContext, 'orgId' | 'operator'>) {
  return runMrp(deps.runDeps, { orgId: ctx.orgId, operator: ctx.operator });
}
