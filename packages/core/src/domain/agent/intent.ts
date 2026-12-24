/**
 * 确定性意图路由 —— 无模型配置时可用；也是模型输出校验后的唯一执行入口。
 *
 * 只做纯文本判定，不读库、不读时钟、不发网络请求。
 * 五类确定性意图（R1 口径）：
 *  ① `shortage_impact`          本周/期间哪些料影响交期（齐套缺口 → 影响订单/交期）
 *  ② `material_shortage_reason` 某料为什么缺料（按物料查缺口/归因/库存/在途/需求/来源）
 *  ③ `rerun_changes`            重新运算并对比变化（审批后真实触发运算 + 前后对比摘要）
 *  ④ `export_shortage_list` / `export_results` 导出缺料清单或计划结果（xlsx/csv/json 真实产物）
 *  ⑤ `plan_submit` / `plan_confirm` / `plan_release` / `plan_change` 计划写操作（审批后复用既有生命周期）
 * 未匹配时返回 `unknown`，由编排层诚实回复支持范围，不编造。
 */
import type { AgentIntent } from './types';

export type AgentExportFormat = 'xlsx' | 'csv' | 'json';

export interface AgentIntentPlan {
  readonly intent: AgentIntent;
  readonly materialCode: string | null;
  readonly format: AgentExportFormat | null;
  readonly planId?: string | null;
  readonly date?: string | null;
}

const RERUN_PATTERN = /(重新运算|重新计算|重新跑|重算|再运算|再算一次|运算.{0,6}变化|再看.{0,4}变化)/;
const EXPORT_PATTERN = /(导出|下载|生成.{0,8}(缺料|缺件|缺口|齐套|清单|明细)|(缺料|缺件|缺口).{0,8}(清单|明细).{0,8}导出)/;
const WHY_PATTERN = /(为什么|为何|什么原因|原因|归因|怎么缺|为何缺|为何不足)/;
const SHORTAGE_PATTERN = /(缺料|缺件|缺口|齐套|影响.{0,6}(交期|订单|交付)|(交期|订单|交付).{0,6}影响|本周)/;

const CODE_PATTERN = /[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+/g;
const CODE_STOPWORDS = new Set(['csv', 'json', 'mrp', 'ai', 'ok', 'url', 'api']);

/** 从自然语言里抽取疑似物料编码（含 `-` 或 `_` 的 ASCII 片段，如 RM-LED-3030 / FG-HEADLAMP-L） */
export function extractMaterialCode(text: string): string | null {
  const matches = text.match(CODE_PATTERN) ?? [];
  for (const candidate of matches) {
    const trimmed = candidate.trim();
    if (trimmed.length < 3 || trimmed.length > 64) continue;
    if (CODE_STOPWORDS.has(trimmed.toLowerCase())) continue;
    return trimmed;
  }
  return null;
}

export function parseExportFormat(text: string): AgentExportFormat {
  if (/json/i.test(text)) return 'json';
  if (/csv/i.test(text)) return 'csv';
  return 'xlsx';
}

/** 从自然语言里抽取计划订单号（PL-001-… / PLN-…）；没有返回 null */
export function extractPlanId(text: string): string | null {
  const match = /\b(?:PLN|PL)-[A-Za-z0-9][A-Za-z0-9_-]*/i.exec(text);
  return match === null ? null : match[0];
}

/** 从自然语言里抽取 YYYY-MM-DD 日期（改期/变更用）；没有返回 null */
export function extractDateFromText(text: string): string | null {
  const match = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (match === null) return null;
  const date = match[1]!;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10) === date ? date : null;
}

export function classifyAgentIntent(content: string): AgentIntentPlan {
  const text = content.trim();
  if (text === '') return { intent: 'unknown', materialCode: null, format: null };
  const planId = extractPlanId(text);

  if (RERUN_PATTERN.test(text)) {
    return { intent: 'rerun_changes', materialCode: null, format: null };
  }
  /*
   * 写操作（计划生命周期）意图 —— 先于导出/缺料判断，避免「确认计划订单 PL-1」被当成缺料查询。
   * 改期/变更：改期/调整交期/变更计划 + 日期；其它计划动作按关键词归类（仍需 planId 或唯一可执行候选）。
   */
  if (/(改期|变更计划|调整交期|调整需求日|改交期|延期|提前交货|变更订单)/.test(text)) {
    return {
      intent: 'plan_change',
      materialCode: null,
      format: null,
      planId,
      date: extractDateFromText(text),
    };
  }
  if (/(确认|审批通过|批准).{0,6}(计划|订单|建议|采购单)/.test(text)) {
    return { intent: 'plan_confirm', materialCode: null, format: null, planId };
  }
  if (/(投放|下达|下推|请购建议|建议采购单|采购建议|生成.{0,6}(请购|建议))/.test(text)) {
    return { intent: 'plan_release', materialCode: null, format: null, planId };
  }
  if (/(提交审核|提交确认|提交计划|送审|提交待审核)/.test(text)) {
    return { intent: 'plan_submit', materialCode: null, format: null, planId };
  }
  if (EXPORT_PATTERN.test(text) && /(导出|下载|生成)/.test(text)) {
    if (/(缺料|缺件|缺口|齐套)/.test(text)) {
      return { intent: 'export_shortage_list', materialCode: null, format: parseExportFormat(text) };
    }
    if (/(结果|计划|清单|明细)/.test(text)) {
      return { intent: 'export_results', materialCode: null, format: parseExportFormat(text) };
    }
    return { intent: 'export_shortage_list', materialCode: null, format: parseExportFormat(text) };
  }
  if (WHY_PATTERN.test(text) && /(缺|不足|少|齐套|交期|订单)/.test(text)) {
    return { intent: 'material_shortage_reason', materialCode: extractMaterialCode(text), format: null };
  }
  if (SHORTAGE_PATTERN.test(text)) {
    return { intent: 'shortage_impact', materialCode: extractMaterialCode(text), format: null };
  }
  return { intent: 'unknown', materialCode: null, format: null };
}

/** 待用户澄清时提供的支持范围文案（业务语言，不出现内部码） */
export const AGENT_SUPPORTED_SCOPE_TEXT =
  '我目前可以帮你做这些事：① 查看本周/当前计划期缺料对交期与订单的影响；② 解释某个物料为什么缺料（请提供物料编码或名称）；③ 重新运算并对比变化（需要审批）；④ 导出缺料清单或计划结果 xlsx/csv/json（需要审批）；⑤ 计划订单提交审核/确认/投放/改期变更（需要审批）。请换一种问法，或使用快捷问题。';

export const AGENT_MATERIAL_CLARIFY_TEXT =
  '请告诉我具体是哪一种物料（物料编码或名称，例如 RM-LED-3030），我再帮你查它的齐套缺口、库存/在途与需求来源。';

export const AGENT_EMPTY_RUN_TEXT =
  '当前组织还没有已完成的运算结果，暂时无法分析缺料。请先在运算页面执行一次运算，或直接对我说「重新运算并查看变化」（需审批后执行）。';

/** 校验模型返回的意图计划对象：只接受白名单意图与合法格式，其余字段（含任何数字/答案）全部丢弃 */
export function normalizeAgentPlan(raw: unknown): AgentIntentPlan | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const intent = record.intent;
  if (typeof intent !== 'string') return null;
  if (
    ![
      'shortage_impact',
      'material_shortage_reason',
      'rerun_changes',
      'export_shortage_list',
      'export_results',
      'plan_submit',
      'plan_confirm',
      'plan_release',
      'plan_change',
      'unknown',
    ].includes(intent)
  ) {
    return null;
  }
  let materialCode: string | null = null;
  if (typeof record.materialCode === 'string') {
    const trimmed = record.materialCode.trim();
    if (trimmed !== '' && trimmed.length <= 64 && !/[\u0000-\u001f\u007f]/.test(trimmed)) materialCode = trimmed;
  }
  let format: AgentExportFormat | null = null;
  if (record.format === 'json') format = 'json';
  else if (record.format === 'csv') format = 'csv';
  else if (record.format === 'xlsx') format = 'xlsx';
  let planId: string | null = null;
  if (typeof record.planId === 'string') {
    const trimmed = record.planId.trim();
    if (/^(?:PLN|PL)-[A-Za-z0-9][A-Za-z0-9_-]*$/i.test(trimmed)) planId = trimmed;
  }
  return { intent: intent as AgentIntent, materialCode, format, planId };
}
