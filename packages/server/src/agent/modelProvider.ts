/**
 * Agent 模型 Provider —— OpenAI 兼容 `/chat/completions` 配置解析与调用（item 46）。
 *
 * 配置来源（优先级：环境变量 > `.secrets.local` 的 `agent` 段）：
 *  - 环境变量：`MRP_AGENT_PROVIDER` / `MRP_AGENT_MODEL_BASE_URL` /
 *    `MRP_AGENT_MODEL_API_KEY` / `MRP_AGENT_MODEL` / `MRP_AGENT_MODEL_TIMEOUT_MS` /
 *    `MRP_AGENT_SECRETS_FILE`；
 *  - `.secrets.local`（默认位于 `20-src/mrp/.secrets.local`，`*.local` 已 gitignore）：
 *    `{ "agent": { "provider": "...", "baseUrl": "...", "apiKey": "...", "model": "..." } }`。
 *
 * 安全口径：
 *  - **密钥 / 令牌绝不写日志、不入库、不进审计、不进响应 / 事件 / 错误消息**；
 *  - 配置不完整（缺 baseUrl / apiKey / model）视为未配置 → 不发任何模型请求，走确定性意图兜底；
 *  - 配置存在但模型请求失败（超时 / 401 / 500 / 非 JSON / 非法计划）→ 抛 `AgentModelError`，
 *    由编排层发诚实 `error` 事件（不伪造回答、不回显模型内容）。
 *
 * 模型只做**意图理解**（输出白名单意图 + 物料定位 + 导出格式），不负责生成数字或回答正文；
 * 任何模型返回的多余字段（包括它自己编造的数字）都会被 `normalizeAgentPlan` 丢弃。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAgentPlan, type AgentIntentPlan } from '@mrp/core';

export interface AgentModelConfig {
  readonly provider: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
}

export type AgentModelErrorKind = 'http' | 'timeout' | 'network' | 'invalid' | 'aborted';

export class AgentModelError extends Error {
  override readonly name = 'AgentModelError';
  constructor(
    readonly kind: AgentModelErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export const DEFAULT_AGENT_MODEL_TIMEOUT_MS = 15_000;

export function defaultAgentSecretsPath(): string {
  // packages/server/src/agent/modelProvider.ts → 20-src/mrp/.secrets.local
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.secrets.local');
}

function positiveIntOr(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

interface SecretsFileAgent {
  readonly provider?: unknown;
  readonly baseUrl?: unknown;
  readonly apiKey?: unknown;
  readonly model?: unknown;
  readonly timeoutMs?: unknown;
}

/** 只读取 `.secrets.local` 的 `agent` 段；文件不存在 / 非 JSON 一律按「未配置」处理（不抛、不打印内容） */
function readAgentSectionFromFile(
  filePath: string,
  readFile: (path: string) => string | null,
): SecretsFileAgent | null {
  let text: string | null;
  try {
    if (!existsSync(filePath)) return null;
    text = readFile(filePath);
  } catch {
    return null;
  }
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const agent = (parsed as { agent?: unknown }).agent;
    if (agent === null || typeof agent !== 'object' || Array.isArray(agent)) return null;
    return agent as SecretsFileAgent;
  } catch {
    return null;
  }
}

export interface ResolveAgentConfigOptions {
  readonly secretsFilePath?: string;
  readonly readFile?: (path: string) => string | null;
}

/**
 * 解析模型配置。返回 null = 未配置（确定性意图兜底，不发模型请求）。
 * 环境变量逐字段覆盖文件配置；最终必须 baseUrl + apiKey + model 齐全才算「配置存在」。
 */
export function resolveAgentProviderConfig(
  env: Record<string, string | undefined> = process.env,
  options: ResolveAgentConfigOptions = {},
): AgentModelConfig | null {
  const explicitPath = options.secretsFilePath ?? env.MRP_AGENT_SECRETS_FILE;
  // 测试环境（NODE_ENV=test / VITEST）不隐式读取仓库根的真实 `.secrets.local`：
  // 测试必须显式给临时 secretsFilePath / 环境变量 / 注入配置，避免误读真实密钥或调用真实网关。
  const isTestEnv = env.NODE_ENV === 'test' || env.VITEST === 'true' || env.VITEST === '1';
  const filePath = explicitPath ?? (isTestEnv ? null : defaultAgentSecretsPath());
  const section =
    filePath === null
      ? {}
      : readAgentSectionFromFile(filePath, options.readFile ?? ((path: string) => readFileSync(path, 'utf8'))) ?? {};

  const baseUrl = nonEmpty(env.MRP_AGENT_MODEL_BASE_URL) ?? nonEmpty(section.baseUrl);
  const apiKey = nonEmpty(env.MRP_AGENT_MODEL_API_KEY) ?? nonEmpty(section.apiKey);
  const model = nonEmpty(env.MRP_AGENT_MODEL) ?? nonEmpty(section.model);
  const provider =
    nonEmpty(env.MRP_AGENT_PROVIDER) ?? nonEmpty(section.provider) ?? 'openai-compatible';
  if (baseUrl === null || apiKey === null || model === null) return null;

  const timeoutMs = positiveIntOr(
    env.MRP_AGENT_MODEL_TIMEOUT_MS ??
      (typeof section.timeoutMs === 'number' || typeof section.timeoutMs === 'string'
        ? String(section.timeoutMs)
        : undefined),
    DEFAULT_AGENT_MODEL_TIMEOUT_MS,
  );

  return { provider, baseUrl, apiKey, model, timeoutMs };
}

const SYSTEM_PROMPT = [
  '你是 BHMRP 计划助手的意图路由器。只做意图理解，不回答问题、不输出任何数字或业务结论。',
  '只输出一个严格 JSON 对象，不要 Markdown 代码块，不要额外文字。',
  'JSON 形状：{"intent":"...","materialCode":"..."|null,"format":"csv"|"json"|null}',
  'intent 只能是以下之一：',
  '- shortage_impact：询问本周/近期缺料对交期或订单的影响',
  '- material_shortage_reason：询问某个物料为什么缺料；materialCode 填用户提到的物料编码或名称',
  '- rerun_changes：要求重新运算并查看变化',
  '- export_shortage_list：要求导出缺料清单；format 为 csv 或 json',
  '- unknown：不属于以上任何一类',
  '数字、缺口数量、计划结论全部由确定性工具产出，你绝对不能编造或输出它们。',
].join('\n');

function composeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/g, '');
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
}

/** 调 OpenAI 兼容网关，仅取意图计划；失败抛 AgentModelError（消息不含密钥 / 上游正文） */
export async function requestAgentIntentPlan(
  config: AgentModelConfig,
  input: { readonly content: string; readonly signal?: AbortSignal },
): Promise<AgentIntentPlan> {
  if (input.signal?.aborted) throw new AgentModelError('aborted', '请求已取消。');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.timeoutMs);
  const onOuterAbort = () => controller.abort();
  input.signal?.addEventListener('abort', onOuterAbort, { once: true });

  let response: Response;
  try {
    response = await fetch(composeEndpoint(config.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: input.content },
        ],
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) throw new AgentModelError('timeout', '模型服务响应超时。');
    if (input.signal?.aborted) throw new AgentModelError('aborted', '请求已取消。');
    const name = (error as { name?: string } | null)?.name ?? '';
    if (name === 'AbortError') throw new AgentModelError('timeout', '模型服务响应超时。');
    throw new AgentModelError('network', '模型服务暂时不可用。');
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onOuterAbort);
  }

  if (!response.ok) {
    // 只报状态码，不回显上游响应体（可能含敏感信息）与请求头 / API Key
    throw new AgentModelError('http', `模型服务返回错误（HTTP ${String(response.status)}）。`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AgentModelError('invalid', '模型服务返回了无法解析的内容。');
  }
  const content = (payload as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message
    ?.content;
  if (typeof content !== 'string') {
    throw new AgentModelError('invalid', '模型服务未返回有效内容。');
  }
  let parsed: unknown;
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new AgentModelError('invalid', '模型服务返回了无法解析的内容。');
  }
  const plan = normalizeAgentPlan(parsed);
  if (plan === null) {
    throw new AgentModelError('invalid', '模型服务返回了无法识别的意图。');
  }
  return plan;
}
