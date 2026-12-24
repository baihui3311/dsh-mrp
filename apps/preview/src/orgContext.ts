/**
 * 组织上下文的**纯派生**（docs/91 · M2 · 决策 4「企业版多组织选择界面形态」，用户已裁决采纳）。
 *
 * 为什么要单独成文件：`App.tsx` 里的外壳是 React 组件，本机测试环境**没有 DOM**
 * （`vitest` 配置无 jsdom），组件级断言写不了。把「会话 + 可见组织清单 + 切换态」
 * 归一成 `OrgContextView` 的这一步是**纯函数**，可以脱离 DOM 直接单测
 * （见 `apps/preview/test/orgSwitchWiring.test.ts`）。
 *
 * 三条硬口径：
 *  ① **当前组织一律取会话**（`session.orgId`），不再有任何前端常量兜底成「默认组织」；
 *     会话还没到达时返回 `null`（外壳按「组织未知」渲染），**不伪造**一个组织身份。
 *  ② **选项来自服务端可见集合**（`GET /api/v1/orgs` 已按 `manage-orgs` / 授权 `org_ids` 过滤），
 *     界面不自算权限；**停用组织不进选项**（服务端 `orgs.ts:225` 对停用组织返回 409，
 *     摆出一个必然失败的选项是不诚实的）。
 *  ③ **单组织降级为只读展示**：启用组织 ≤1 时 `readOnly: true`，外壳只渲染徽标不渲染下拉
 *     （个人版固定 1 组织，docs/71 P-04 —— 「有一个选项的下拉」是假选择）。
 */
import type { OrgRow } from '@mrp/api-client';
import type { OrgContextView } from '@mrp/ui';

/** 组织显示名：`组织名（编码）`；名称为空时退化为编码，**不编造名称** */
export function orgLabelOf(org: OrgRow): string {
  const name = org.orgName?.trim();
  const code = org.orgCode?.trim();
  if (name && code) return `${name}（${code}）`;
  return name || code || org.organizationId;
}

export interface BuildOrgContextInput {
  /** 服务端会话（`GET /api/v1/session`）；未登录 / 不可达时为 `null` */
  readonly session: { readonly orgId: string | null } | null;
  /** 可见组织清单（`GET /api/v1/orgs`）；取不到时为空数组 */
  readonly orgs: readonly OrgRow[];
  /** 切换请求进行中 */
  readonly busy?: boolean;
  /** 上一次切换失败的服务端提示（诚实回显） */
  readonly error?: string | null;
  readonly onChange?: (orgId: string) => void;
}

export interface BuildOrgContextResult {
  /** 当前生效组织；会话未到达时为 `null`（调用方据此渲染「组织未知」，不得回落常量） */
  readonly orgId: string | null;
  readonly view: OrgContextView | null;
}

export function buildOrgContext(input: BuildOrgContextInput): BuildOrgContextResult {
  const orgId = input.session?.orgId ?? null;
  if (orgId === null || orgId === '') return { orgId: null, view: null };

  const current = input.orgs.find((o) => o.organizationId === orgId);
  // 选项 = **全部启用组织**（含当前项）。外壳的下拉要显示「当前选中了什么」，
  // 把当前项从选项里剔掉会让下拉看起来空一格；可切与否由下面的 `readOnly` 决定。
  const enabled = input.orgs.filter((o) => o.status === 'enabled');
  const options = enabled.map((o) => ({ orgId: o.organizationId, label: orgLabelOf(o) }));

  return {
    orgId,
    view: {
      orgId,
      orgName: current ? orgLabelOf(current) : orgId,
      options,
      /*
       * 可切判据：**启用组织 ≥ 2 且给了 onChange**。
       * 只有 1 个（个人版单组织，docs/71 P-04）→ `readOnly`，外壳降级为只读徽标，
       * 不渲染「一个选项的下拉」这种假选择。
       * 注意：这里**不看许可版本**——个人版即使被塞进多组织数据，闸门也在服务端
       * （`orgs.ts:212` 的可见范围判定 + 许可数量上限），界面不自算。
       */
      readOnly: enabled.length <= 1 || input.onChange === undefined,
      busy: input.busy === true,
      error: input.error ?? null,
      ...(input.onChange === undefined ? {} : { onChange: input.onChange }),
    },
  };
}