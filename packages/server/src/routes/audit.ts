/**
 * 写端点审计落点（PRD 09「全量记录操作人、组织、对象、变更前后值与时间」；
 * docs/97 · M3 · A-11 / B-5）。
 *
 * 口径：
 *  - 每个**写端点**（POST / PUT / PATCH / DELETE，含应用侧路由）都必须有审计落点；
 *    只读端点（GET，导出/备份端点按决策 13 ② 另记「取数」审计）不得写审计；
 *  - 业务写与审计写**同一事务**：审计写失败 → 业务写回滚，不留半截状态
 *    （与 `planLifecycle` 的「审计写失败→状态回滚」测试同口径）；
 *  - `beforeValue` / `afterValue` 统一是 JSON 文本（或既有字符串口径）；缺省为 `null`，不编造；
 *  - **敏感值不入审计**：凭据 / 口令 / 令牌明文与摘要 / 许可 key 一律不写进 before/after
 *    （调用方只传脱敏字段）。
 */
import type { AuditRepo, IdGenerator, UnitOfWork } from '@mrp/core';
import type { RequestContext } from '../http/router';

/** 审计写入所需的最小依赖（应用层 `adapted` 组合根直接可用） */
export interface AuditTrail {
  readonly auditRepo: AuditRepo;
  readonly unitOfWork: Pick<UnitOfWork, 'transaction'>;
  readonly ids: IdGenerator;
  readonly clock: { now(): Date };
}

export function createAuditTrail(
  source: { readonly auditRepo: AuditRepo; readonly unitOfWork: Pick<UnitOfWork, 'transaction'> },
  ids: IdGenerator,
  clock: { now(): Date } = { now: () => new Date() },
): AuditTrail {
  return { auditRepo: source.auditRepo, unitOfWork: source.unitOfWork, ids, clock };
}

/** 从（可能被测试桩截断的）deps 里组装审计依赖；缺任一关键件返回 null（仅测试桩会缺） */
export function auditTrailOf(source: {
  readonly auditRepo?: AuditRepo;
  readonly unitOfWork?: Pick<UnitOfWork, 'transaction'>;
  readonly ids?: IdGenerator;
  readonly clock?: { now(): Date };
}): AuditTrail | null {
  if (!source.auditRepo || !source.unitOfWork || !source.ids || !source.clock) return null;
  return {
    auditRepo: source.auditRepo,
    unitOfWork: source.unitOfWork,
    ids: source.ids,
    clock: source.clock,
  };
}

export interface AuditEntryInput {
  readonly orgId: string;
  readonly operator: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly beforeValue?: unknown;
  readonly afterValue?: unknown;
  readonly occurredAt?: string;
}

/** 值序列化：字符串原样（兼容既有「运算参数」/「示例数据」文本口径），其它 JSON 化，空值 null */
export function auditText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

/** 追加一条审计（不自行开事务；要保证与业务写同事务请用 `writeAudited`） */
export async function appendAudit(trail: AuditTrail, input: AuditEntryInput): Promise<void> {
  await trail.auditRepo.append({
    auditId: trail.ids.next('AUD'),
    orgId: input.orgId,
    operator: input.operator,
    objectType: input.objectType,
    objectId: input.objectId,
    beforeValue: auditText(input.beforeValue),
    afterValue: auditText(input.afterValue),
    occurredAt: input.occurredAt ?? trail.clock.now().toISOString(),
  });
}

export interface AuditedWriteMeta<T> {
  readonly objectType: string;
  readonly objectId: string | ((result: T) => string);
  /** 惰性求值：可在 action 内捕获 existing（action 返回后读取） */
  readonly beforeValue?: () => unknown;
  /** 缺省 = 动作返回值（新增/修改后的完整对象） */
  readonly afterValue?: (result: T) => unknown;
}

/**
 * 同一事务内「执行业务写 → 追加审计」。
 * 审计写失败时抛错，外层事务回滚业务写（PRD 09 一致性 / A-5 同口径）。
 */
export async function writeAudited<T>(
  trail: AuditTrail,
  ctx: Pick<RequestContext, 'orgId' | 'operator'>,
  meta: AuditedWriteMeta<T>,
  action: () => Promise<T>,
): Promise<T> {
  return trail.unitOfWork.transaction(async () => {
    const result = await action();
    const objectId = typeof meta.objectId === 'function' ? meta.objectId(result) : meta.objectId;
    await appendAudit(trail, {
      orgId: ctx.orgId,
      operator: ctx.operator,
      objectType: meta.objectType,
      objectId,
      beforeValue: meta.beforeValue === undefined ? null : meta.beforeValue(),
      afterValue: meta.afterValue === undefined ? result : meta.afterValue(result),
    });
    return result;
  });
}

/**
 * 可选审计依赖版（应用侧共享路由的测试桩不传 audit 时保持旧行为，生产装配必传）。
 * 生产路由模块一律调用本函数；`apps/<app>/server/main.ts` 的装配由机检钉住必须传 `audit`。
 */
export async function writeAuditedIfEnabled<T>(
  trail: AuditTrail | null | undefined,
  ctx: Pick<RequestContext, 'orgId' | 'operator'>,
  meta: AuditedWriteMeta<T>,
  action: () => Promise<T>,
): Promise<T> {
  if (!trail) return action();
  return writeAudited(trail, ctx, meta, action);
}
