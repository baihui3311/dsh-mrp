/**
 * 守卫 —— `05` §5.1「统一调用点（3 处）」。
 *
 * 领域层与业务代码的写法约束：
 *  - 业务代码**只允许**写 `if (!(await requireFeature('erp-adapter'))) return ...`；
 *  - **禁止**写 `if (edition === 'enterprise') ...`；
 *  - 「个人版不提供某功能」不写在业务代码里，而由 `entitlements[].features` 缺该 feature 自然导致 false。
 *
 * 这样四条 SKU 的差异不需要改任何业务代码。
 */
import type { Feature, ProductLine, VerifyResult } from '../../domain/licensing/ports';
import { readOnlyMessage } from '../../domain/licensing/stateMachine';
import { DomainError } from '../../domain/errors/codes';

/** 所需功能位是否齐备 */
export function hasFeature(verify: VerifyResult, line: ProductLine, feature: Feature): boolean {
  const entitlement = verify.entitlements.find((e) => e.line === line);
  if (!entitlement || !entitlement.enabled) return false;
  return entitlement.features.includes(feature);
}

/** 应用层用例入口守卫 */
export function requireFeature(verify: VerifyResult, line: ProductLine, feature: Feature): boolean {
  return hasFeature(verify, line, feature);
}

/**
 * 三个数量上限的**唯一**口径表。
 *
 * `withinLimits()` 与新增的 `limitViolation()` 都读这张表，
 * 避免「判定写在两处、标签文案写在第三处」的漂移。
 * docs/59：PRD `shared/mod_admin.md` {{M}}.3 要求「按许可校验版本、**组织数与用户数上限**；
 * 超限时给出明确提示并限制对应操作」，此前本文件零调用（上限形同虚设）。
 */
export const LIMIT_LABELS = {
  orgCount: '组织数',
  userCount: '用户数',
  instanceCount: '实例数',
} as const;

export type LimitSubject = keyof typeof LIMIT_LABELS;

/** 取该维度在当前许可里的上限（数值来自许可本身，不由代码臆造） */
export function limitValue(verify: VerifyResult, subject: LimitSubject): number {
  return verify.limits[
    subject === 'orgCount' ? 'orgLimit' : subject === 'userCount' ? 'userLimit' : 'instanceLimit'
  ];
}

/**
 * 单个维度的超限判定（**唯一判定实现**）。
 * 语义与 `withinLimits()` 一致：`current > limit` 才算超限（等于上限仍可用）。
 */
export function limitViolation(
  verify: VerifyResult,
  subject: LimitSubject,
  current: number,
): { readonly subject: LimitSubject; readonly label: string; readonly limit: number; readonly current: number } | null {
  const limit = limitValue(verify, subject);
  if (current <= limit) return null;
  return { subject, label: LIMIT_LABELS[subject], limit, current };
}

/** 组织 / 用户 / 实例数是否超限（三维度一次判定，判定逻辑与 `limitViolation` 同一份） */
export function withinLimits(
  verify: VerifyResult,
  counts: { readonly orgCount: number; readonly userCount: number; readonly instanceCount: number },
): { readonly ok: boolean; readonly exceeded: readonly string[] } {
  const exceeded: string[] = [];
  for (const subject of Object.keys(LIMIT_LABELS) as LimitSubject[]) {
    if (limitViolation(verify, subject, counts[subject])) exceeded.push(LIMIT_LABELS[subject]);
  }
  return { ok: exceeded.length === 0, exceeded };
}

/**
 * 应用层写操作守卫，与接入层中间件形成双保险
 * （**不信任前端，也不信任接入层**）。
 */
export function assertWritable(verify: VerifyResult): void {
  if (verify.readOnly) {
    throw new DomainError('LICENSE_READ_ONLY', readOnlyMessage(verify.reasonMessage), {
      status: verify.status,
      reasonCode: verify.reasonCode,
    });
  }
}
