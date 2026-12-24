/**
 * MRP-19 / MRP-21 新增表单的共享基建（docs/72）。
 *
 * 字段口径来自 PRD（只读，严禁臆造）：
 *  - 组织（shared/mod_org.md §{{M}}.1）：组织编码（必填、唯一、创建后不可改、2–32 位字母数字_-
 *    ——与服务端 `ORG_CODE_PATTERN` 同一正则）、组织名称（必填）、上级组织（可选、不成环）、
 *    时区（必填、IANA 标识）、默认日历（必填）；状态新建即启用（服务端固定，不进表单）。
 *  - 用户（shared/mod_admin.md §{{M}}.1）：账号（必填、全局唯一）、显示名称（必填）、
 *    角色（必填枚举）、授权组织（必填，个人版固定当前可见组织）、密码（处理行「按策略校验」，
 *    服务端策略为最少 8 位）；状态新建即启用。
 *
 * 错误渲染：提交被服务端拒（403 四码 / 400 / 409）一律经 **`CreateFormError` → `LicenseErrorState`**
 * 这一漏斗呈现（四码专属结构化文案 + 其它错误通用 fallback），**严禁在屏内自写一套错误文案**，
 * 也**严禁退化成「暂无数据」空态或通用「提交失败」提示**（docs/67 的红线）。
 */
import type { ApiError } from '@mrp/api-client';
import { LicenseErrorState } from '@mrp/ui';

/** 与服务端 `ORG_CODE_PATTERN`（orgs.ts）同一正则：2–32 位字母数字、下划线或连字符 */
export const ORG_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;

/** 与服务端 `validatePassword`（core/roles.ts）同一策略：最少 8 位 */
export const PASSWORD_MIN_LENGTH = 8;

export interface NewOrgValues {
  readonly orgCode: string;
  readonly orgName: string;
  readonly timezone: string;
  readonly defaultCalendarId: string;
  readonly parentOrganizationId: string;
}

export interface NewUserValues {
  readonly account: string;
  readonly displayName: string;
  readonly password: string;
  readonly role: string;
}

/** 新增组织的前端校验（与服务端同口径；返回字段→错误文案，空对象 = 可提交） */
export function validateOrgForm(values: NewOrgValues): Record<string, string> {
  const errors: Record<string, string> = {};
  const orgCode = values.orgCode.trim();
  if (orgCode === '') errors.orgCode = '组织编码必填。';
  else if (!ORG_CODE_PATTERN.test(orgCode)) errors.orgCode = '组织编码格式不正确（2–32 位字母数字、下划线或连字符）。';
  if (values.orgName.trim() === '') errors.orgName = '组织名称必填。';
  if (values.timezone.trim() === '') errors.timezone = '时区必填（例如 Asia/Shanghai）。';
  if (values.defaultCalendarId.trim() === '') errors.defaultCalendarId = '默认日历必填。';
  return errors;
}

/** 新增用户的前端校验（必填缺失 / 密码策略 → 错误文案，空对象 = 可提交） */
export function validateUserForm(values: NewUserValues): Record<string, string> {
  const errors: Record<string, string> = {};
  if (values.account.trim() === '') errors.account = '账号必填。';
  if (values.displayName.trim() === '') errors.displayName = '显示名称必填。';
  if (values.password.length < PASSWORD_MIN_LENGTH) {
    errors.password = `密码至少需要 ${PASSWORD_MIN_LENGTH} 个字符`;
  }
  if (values.role === '') errors.role = '角色必填。';
  return errors;
}

/**
 * 表单提交错误的**唯一**渲染漏斗：四码（额度/功能位/只读/权限）走 `LicenseErrorState`
 * 的专属结构化文案，其余错误走其通用 fallback；无错误时不渲染。
 */
export function CreateFormError({ error }: { error: ApiError | null }) {
  if (!error) return null;
  return <LicenseErrorState error={error} />;
}
