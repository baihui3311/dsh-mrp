/**
 * 许可**数量上限**的执行件 —— docs/59。
 *
 * ## 要解决的问题
 *
 * `packages/core/src/application/guards/licensing.ts` 的 `withinLimits()` 此前**全仓零调用**，
 * 于是 PRD `shared/mod_admin.md` {{M}}.3「按许可校验版本、组织数与用户数上限；超限时给出明确提示
 * 并限制对应操作」与 PRD 2.6「尝试新增第二个组织时给出明确提示并拒绝」都无人执行
 * —— 任何版本的 admin 都能无限新建组织 / 账号。
 *
 * ## 与另外两个 403 的区别（为什么不复用既有码）
 *
 * | 码 | 维度 | 何时触发 | details 关键字段 |
 * | --- | --- | --- | --- |
 * | `403 FEATURE_NOT_ENTITLED` | **能不能用**（许可没这个功能位） | licenseGuard 按路由规则 | `feature` / `productLine` / `edition` |
 * | `403 LICENSE_READ_ONLY` | **许可是否到期**（只读降级） | licenseGuard / `assertWritable`，只拦写方法 | `status` / `reasonCode` |
 * | `403 FORBIDDEN` | **角色有没有这个权限位** | roleGuard / 路由内二次判定 | `role` / `requiredPermission` |
 * | **`403 LICENSE_LIMIT_EXCEEDED`（本文件新增）** | **能用，但额度用完**（数量上限） | 新增组织 / 新增账号的执行点 | `subject` / `label` / `limit` / `current` / `prospective` |
 *
 * 数量上限是**第四个独立维度**：同一份许可可能「有 multi-org 功能位但只允许 3 个组织」。
 * 复用 `FEATURE_NOT_ENTITLED` 会让用户以为「企业版功能没开」而去找厂商改版本；
 * 复用 `403 FORBIDDEN` 会让人误以为是角色权限问题去找管理员加权限；
 * 用 `409 CONFLICT` 则会与「编码已存在」的业务冲突混在一起。
 * 所以单独一个码，并把「上限是多少、现在有多少、这次想加到多少」全放进 `details`，
 * 界面可以原样渲染而不必再猜。
 *
 * ## 降级口径（PRD 1.3 / §5.1）
 *
 * 超限只拒绝**新增**动作，不动既有数据；文案里**不得**出现「数据将被锁定 / 删除」这类威胁性表述，
 * 并明确写「已有组织与数据不受影响，仍可查看、导出与备份」。
 */
import { withinLimits, type LimitSubject, type VerifyResult } from '@mrp/core';
import { HttpError } from '../http/router';

/** 新增的超限错误码（与既有 403 三兄弟并列，互不覆盖） */
export const LICENSE_LIMIT_CODE = 'LICENSE_LIMIT_EXCEEDED';

/** 本执行件覆盖的可校验维度（实例数在别处已实现，见 docs/59 对照表） */
export type EnforceableLimit = Extract<LimitSubject, 'orgCount' | 'userCount'>;

export interface LicenseLimitContext {
  readonly method: string;
  readonly path: string;
}

/**
 * 断言「加上这一次以后」仍在许可额度内。
 *
 * @param verify 当前内存许可态（与各装配的 `resolveVerify` 同一来源，不重读文件、不重验签）
 * @param subject 维度（组织数 / 用户数）
 * @param prospective 执行该动作之后的总数（例如「已有 1 个组织，再建 1 个」传 2）
 *
 * 判定完全交给 `withinLimits()`（**唯一判定实现**）：其余维度传当前已知值 0 参与判定不影响结论，
 * 因为 `0 > limit` 在任何非负上限下都不成立。
 */
export function assertLicenseLimit(
  verify: VerifyResult,
  subject: EnforceableLimit,
  prospective: number,
  where?: LicenseLimitContext,
): void {
  const result = withinLimits(verify, {
    orgCount: subject === 'orgCount' ? prospective : 0,
    userCount: subject === 'userCount' ? prospective : 0,
    instanceCount: 0,
  });
  if (result.ok) return;

  const limit =
    subject === 'orgCount' ? verify.limits.orgLimit : subject === 'userCount' ? verify.limits.userLimit : 0;
  const label = result.exceeded[0] ?? (subject === 'orgCount' ? '组织数' : '用户数');

  throw new HttpError(
    403,
    LICENSE_LIMIT_CODE,
    `${label}已达当前许可上限（${String(limit)} 个），本次新增被拒绝。` +
      `已有${label}与业务数据不受影响，仍可查看、导出与备份；需要更多额度请变更许可。`,
    {
      subject,
      label,
      limit,
      prospective,
      current: Math.max(0, prospective - 1),
      edition: verify.edition ?? null,
      licenseStatus: verify.status,
      reasonCode: verify.reasonCode,
      ...(where ? { method: where.method, path: where.path } : {}),
    },
  );
}
