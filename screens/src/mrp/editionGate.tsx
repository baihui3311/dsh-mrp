/**
 * MRP 线的**版本门禁**共用声明（docs/58）—— 顶栏导航与页面内门禁共用同一份清单。
 *
 * ## 口径来源（用户 2026-12-08 拍板，本轮按方案 B 落地）
 *
 * - **版本门禁 = 入口照常列出 + 置灰不可点 + 标「企业版」**，不隐式消失；
 * - **角色无权限 = 不渲染 + 页内说明**（两类语义不得混用，见 `MRP04Plans.tsx:479`）；
 * - 服务端**保持现状**：`GET /api/v1/integration/*` 仍返回 P2 未建表的诚实空态，
 *   `licenseGuard` 的「读操作永不因功能位被拦」不变量未动
 *   （由 `packages/server/test/b07b08b09.test.ts:70` 钉住），`MRP_LICENSE_RULES` 一字未改。
 *
 * ## 归属依据（PRD 只读核对，未修改 `20-src/prd/`）
 *
 * | 入口 | PRD 出处 | 结论 |
 * | --- | --- | --- |
 * | MRP-17 ERP 适配器 | 1.4 矩阵「ERP 适配器与开放接口：个人版**不提供** / 个人版无该入口」；5.9 章节标题即「集成（**企业版**）」；5.9.1 | 企业版专属 → 置灰 |
 * | MRP-18 开放接口与 Webhook | 同上（1.4 矩阵同一行）；5.9.2 | 企业版专属 → 置灰 |
 * | MRP-16 MCP 调用日志 | 1.4 矩阵「MCP 服务：**个人版支持 / 企业版支持**」 | **两版都有 → 不 gate** |
 * | MRP-15 AI 建议 | 1.4 矩阵**没有 AI 建议这一行**；5.8.1 在两线共用模块 `shared/mod_ai_mcp.md` 里，未写「仅企业版」 | **PRD 未定义 → 本轮不动**（见 docs/58 未定义清单） |
 *
 * ## 为什么个人版还要「不发请求」
 *
 * 这两张屏的数据表属 P2 尚未建，接口返回的是诚实空态。个人版既然入口已置灰，
 * 再发一次请求只是无谓的 401/空态往返，并且会占掉 `docs/53` 的匿名桶额度、
 * 在审计与限流日志里留下噪声。所以门禁分支**不挂载数据组件**（唯一发请求的地方在数据组件内）。
 *
 * ## 待办（不是已完成）
 *
 * **P2 建表后**：必须在 handler 内按滚动线
 * `20-src/rolling/packages/rolling-server/src/integration/deps.ts` 的 `assertFeature` 口径
 * **读写都拦**（读也拦），并把这两条 GET 纳入服务端功能位判定；
 * 届时还要一并重新界定 PRD D-AUTH-01「数据可查看」的适用范围。
 * 本轮只是界面层的版本门禁，**不构成服务端授权边界**。
 */
import { PageHeader, editionDisplayName } from '@mrp/ui';
import { EDITION_TAG_ENTERPRISE as CORE_EDITION_TAG_ENTERPRISE, featureLabel } from '@mrp/ui';

export interface EnterpriseOnlyEntry {
  /** 屏编号（与 `04` 屏清单、导航 key 一致） */
  readonly key: string;
  /** 入口标题（导航与页内共用同一措辞） */
  readonly label: string;
  /** 前端路由 */
  readonly route: string;
  /** 被门禁的数据接口（个人版不再请求它） */
  readonly apiPath: string;
  /**
   * docs/79（I-1 后半）：已建表能力的**配置读写接口**（企业版屏真实读写用）。
   * 仅 MRP-17 已建表；MRP-18 仍为空态桩故无此字段。
   */
  readonly configApiPath?: string;
  /** 许可功能位（与 `core` 的 `Feature` 一致） */
  readonly feature: 'erp-adapter' | 'open-api';
  /** PRD 出处（页内说明与机检都引用它） */
  readonly prd: string;
}

/** 企业版专属入口的**唯一**清单（导航与页面共用，避免两套口径分叉） */
export const MRP_ENTERPRISE_ONLY_ENTRIES: readonly EnterpriseOnlyEntry[] = [
  {
    key: 'mrp-17',
    label: 'ERP 适配器',
    route: '/integration/erp',
    apiPath: '/api/v1/integration/erp',
    configApiPath: '/api/v1/integration/erp/config',
    feature: 'erp-adapter',
    // PRD 原文为「个人版不提供」，此处随显示层统一呈现为「标准版」
    prd: 'PRD 1.4 能力矩阵「ERP 适配器与开放接口：标准版不提供」+ 5.9 章标题（企业版）',
  },
  {
    key: 'mrp-18',
    label: '开放接口与 Webhook',
    route: '/integration/api',
    apiPath: '/api/v1/integration/api',
    feature: 'open-api',
    prd: 'PRD 1.4 能力矩阵同一行 + 5.9.2 开放接口与 Webhook（企业版章节）',
  },
];

/**
 * 版本标签文案：**与滚动线共用同一份常量**（docs/89 · C-5，跨线统一口径）——
 * 此前 MRP 线写死 `'企业版'`、滚动线在渲染里各写一个字面量；现在两线都取
 * `@mrp/ui` 的 `EDITION_TAG_ENTERPRISE`（本处保留导出以兼容既有导入路径）。
 * **docs/90 · O2 订正**：此前误写为 `@mrp/core`；常量实际落位在
 * `packages/ui/src/components/navEdition.ts`（界面层文案，故在 `packages/ui` 而非 `packages/core`）。
 */
export const EDITION_TAG_ENTERPRISE = CORE_EDITION_TAG_ENTERPRISE;

/**
 * 该接口在当前许可版本下是否属于企业版专属（= 个人版要门禁）。
 * 许可版本未知（null / undefined，例如许可态还没取到）时**按企业版处理**：
 * 门禁的代价是把可用功能误关，而放行的代价只是看到一次诚实空态，
 * 误关更伤，所以缺信息时不 gate（服务端仍是最终边界）。
 */
export function isEnterpriseOnlyApi(apiPath: string, edition: string | null | undefined): boolean {
  if (edition === null || edition === undefined) return false;
  if (edition === 'enterprise') return false;
  return MRP_ENTERPRISE_ONLY_ENTRIES.some((e) => e.apiPath === apiPath);
}

/**
 * 导航用：该路由在个人版是否置灰。
 * `edition` 为 null / undefined（许可快照还没取到）时**不置灰** —— 与 `isEnterpriseOnlyApi` 同一口径，
 * 不把「取不到」当成「个人版」而误关入口（docs/60）。
 */
export function isEnterpriseOnlyRoute(
  route: string,
  edition: 'personal' | 'enterprise' | null | undefined,
): boolean {
  if (edition === null || edition === undefined) return false;
  if (edition === 'enterprise') return false;
  return MRP_ENTERPRISE_ONLY_ENTRIES.some((e) => e.route === route);
}

/**
 * 页内说明文案（**不得出现威胁性措辞，也不得编造价格或购买流程**）：
 * 只陈述「属企业版能力」「当前版本不含该功能位」「在哪里能看到自己的许可范围」。
 */
export function enterpriseGateHint(entry: EnterpriseOnlyEntry): string {
  return (
    `${entry.label}属${EDITION_TAG_ENTERPRISE}能力。` +
    `当前许可是${editionDisplayName('personal')}，未包含「${featureLabel(entry.feature)}」，因此本入口不可用，页面也不会读取相关数据。` +
    '可在「许可与版本」页查看当前许可包含的能力；如需使用，请联系管理员变更许可。'
  );
}

export interface EditionGateViewProps {
  readonly gateKey: string;
  readonly feature: string;
  readonly title: string;
  readonly subtitle: string;
  readonly label: string;
  readonly hint: string;
  /** 版本标签文案；缺省「企业版」（标准版流程在企业版下不适用时传「标准版」） */
  readonly tag?: string;
  /** 该流程适用的版本（如 `personal`），仅作结构化标记，不影响样式 */
  readonly appliesTo?: string;
}

/**
 * 页面内的版本门禁视图：**复用顶栏门禁的同一套视觉与措辞**
 * （`is-locked` 置灰态 + `mrp-topbar__sub-tag` 版本标签 + `mrp-readonly-hint` 说明），
 * 不新造第二套门禁组件。MRP-17 / MRP-18 / AUTH-01 / AUTH-03 / AUTH-04 共用同一结构。
 */
export function EditionGateView(props: EditionGateViewProps) {
  return (
    <div className="mrp-page">
      <PageHeader title={props.title} subtitle={props.subtitle} />
      <div
        className="mrp-edition-gate"
        role="note"
        aria-disabled="true"
        data-gated={props.gateKey}
        data-feature={props.feature}
        data-applies-to={props.appliesTo}
      >
        <span className="mrp-topbar__sub is-locked">
          {props.label}
          <em className="mrp-topbar__sub-tag">{props.tag ?? EDITION_TAG_ENTERPRISE}</em>
        </span>
        <p className="mrp-readonly-hint">{props.hint}</p>
      </div>
    </div>
  );
}

export function EnterpriseGateNotice(props: { readonly entry: EnterpriseOnlyEntry }) {
  const { entry } = props;
  return (
    <EditionGateView
      gateKey={entry.key}
      feature={entry.feature}
      title={entry.label}
      subtitle="当前版本暂不可用；可在「许可与版本」页查看当前许可范围。"
      label={entry.label}
      hint={enterpriseGateHint(entry)}
    />
  );
}

/** AUTH-04 `/license/import` 直访门禁：企业版 license 文件导入按 `edition === 'personal'` 拦截（不发明功能位） */
export const AUTH04_LICENSE_IMPORT_GATE: EditionGateViewProps = {
  gateKey: 'auth-04',
  feature: 'enterprise-license',
  title: '许可文件导入与校验',
  label: '许可文件导入与校验',
  subtitle: '企业版能力。当前版本不可用，上传与校验入口不显示。',
  hint:
    `许可文件导入与校验属${EDITION_TAG_ENTERPRISE}能力（离线许可文件的验签与加载）。` +
    `当前许可是${editionDisplayName('personal')}，使用激活 key 激活与续期，不包含许可文件导入，因此本入口不可用，上传区不显示。` +
    '可在「许可与版本」页查看当前许可范围；如需使用，请联系管理员变更许可。',
};

/** AUTH-01 `/activate`：属标准版许可流程（PRD D 表），企业版直访时给适用说明且不渲染可提交死表单 */
export const AUTH01_ACTIVATE_SCOPE_NOTICE: EditionGateViewProps = {
  gateKey: 'auth-01',
  feature: 'personal-key',
  appliesTo: 'personal',
  tag: editionDisplayName('personal'),
  title: 'key 激活与续期',
  label: 'key 激活与续期',
  subtitle: '本页属标准版许可流程，当前企业版许可不适用。',
  hint:
    `key 激活与续期属${editionDisplayName('personal')}许可流程（激活 key 在线激活与周期续期）。` +
    `当前许可是${editionDisplayName('enterprise')}，使用离线许可文件导入与本地校验，不适用激活 key 流程，因此本页表单不显示。` +
    '可在「许可状态」查看当前企业版许可，或前往「许可文件导入与校验」加载许可文件。',
};

/** AUTH-03 `/license/transfer`：属标准版许可流程的换机额度管理（PRD D 表），企业版直访时给适用说明 */
export const AUTH03_TRANSFER_SCOPE_NOTICE: EditionGateViewProps = {
  gateKey: 'auth-03',
  feature: 'personal-key',
  appliesTo: 'personal',
  tag: editionDisplayName('personal'),
  title: '换机申请',
  label: '换机申请',
  subtitle: '本页属标准版许可流程，当前企业版许可不适用。',
  hint:
    `换机申请属${editionDisplayName('personal')}许可流程（激活 key 的机器变更与换机额度管理）。` +
    `当前许可是${editionDisplayName('enterprise')}，离线许可文件不使用激活 key 换机流程，因此本页表单不显示。` +
    '可在「许可状态」查看当前企业版许可，或前往「许可文件导入与校验」加载许可文件。',
};

/** MRP-04 计划生命周期闭环的功能位名与页内说明（docs/94 / docs/95） */
export const PLAN_EXECUTION_FEATURE = 'plan-execution' as const;
export const PLAN_EXECUTION_GATE_LABEL = '计划执行闭环';
/**
 * 页内说明（doc 42 · O4b 起按「处置 ≠ 执行」改写）。
 *
 * ⚠️ 措辞硬约束（`planExecutionGate.test.ts` 有 UX S0 机检）：
 * 不出现「个人版」（统一说「当前许可」）、不出现「功能位」术语、不裸出 `plan-execution` 键名、
 * 不假定当前许可一定是标准版（未签入 ≠ 标准版）。
 */
export const PLAN_EXECUTION_GATE_HINT =
  `计划确认 / 下达 / 下推闭环属${EDITION_TAG_ENTERPRISE}能力（${featureLabel(PLAN_EXECUTION_FEATURE)}）。` +
  '当前许可未包含该能力，这几类动作按钮已置灰且不会发起请求；' +
  '驳回与作废只是把不该继续的建议撤出流程，不产生下达后果，因此不受该限制，仍可正常操作；' +
  '计划列表与详情仍可正常查看。' +
  '可在「许可与版本」页查看当前许可包含的能力；如需使用，请联系管理员变更许可。';

/**
 * **处置类**计划动作（doc 42 · O4b · 用户裁决「处置 ≠ 执行」）：
 * 驳回（待审核 → 建议）与作废（建议 / 待审核 → 已作废）只把一条错误建议**撤出流程**，
 * 不生成下游单据、不投放、不回写 ERP，因此**不受 `plan-execution` 能力档位门禁**
 * （仍受 PRD 6.3 权限位与 6.1 进入边约束——拆的是档位，不是鉴权）。
 *
 * ⚠️ 唯一判定在 `@mrp/core` 的 `domain/plan/planOrderStatus.ts`（状态机表的 `executionGated` 字段），
 * 服务端 `apps/personal/server/licenseRules.ts` 也从它派生。本包按既有口径**不引 `@mrp/core`**
 * （同 `MRP21Users.tsx` / `keyFormat.ts` 之外的字面量清单先例），所以这里是**镜像清单**，
 * 一致性由 `screens/test/planExecutionGate.test.ts` 直接机检 core 源码钉住：
 * 改 core 的归属而不改这里 → 判红（分叉的表现是「按钮能点但接口 403」或反之）。
 */
export const PLAN_DISPOSITION_ACTIONS = ['reject', 'void'] as const;
export type PlanDispositionAction = (typeof PLAN_DISPOSITION_ACTIONS)[number];

/** 该动作属处置类（不受能力档位门禁） */
export function isPlanDispositionAction(action: string): boolean {
  return (PLAN_DISPOSITION_ACTIONS as readonly string[]).includes(action);
}

/**
 * 处置类动作**可接受的权限位**（doc 45 · O4c · 案 A）：计划员位为主、审批人位任一即可。
 *
 * 与 `@mrp/core` 的 `allowedPermissions()` 同源同义（唯一声明在状态机表的
 * `permission` + `alsoAcceptedPermissions`）。服务端会把集合直发在处置项的 `permissions` 上，
 * 本常量只用于**旧响应缺 `permissions` 字段时的回落**与屏侧文案，避免界面再抄一份判定。
 * ⚠️ 一致性由 `screens/test/dispositionPermission.test.ts` 机检 core 源码钉住。
 */
export const PLAN_DISPOSITION_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  reject: ['trigger-run', 'confirm-plan'],
  void: ['trigger-run', 'confirm-plan'],
};

/**
 * 该动作需要哪些权限位（任一即可）。空数组 = 不设权限位门槛。
 * 优先用服务端直发的 `issued`，缺省才回落到屏侧镜像。
 */
export function planActionPermissions(
  action: string,
  issued?: readonly string[] | null,
  primary?: string | null,
): readonly string[] {
  if (issued !== undefined && issued !== null && issued.length > 0) return issued;
  const mirror = PLAN_DISPOSITION_PERMISSIONS[action];
  if (mirror !== undefined) return mirror;
  return primary === null || primary === undefined ? [] : [primary];
}

/**
 * 某个计划动作在当前许可下是否被能力档位置灰。
 * **零版本（edition）分支**：只看许可的 `features` 是否含 `plan-execution`，
 * 许可未取到（`null` / `undefined`）时**不误关**（同 `isEnterpriseOnlyApi` 口径，服务端仍是最终边界）。
 */
/** 屏侧镜像：受 `plan-execution` 门禁的**执行类**动作（与 core 的 `executionGated` 对账） */
export const PLAN_EXECUTION_GATED_ACTION_MIRROR = ['submit', 'approve', 'release', 'change', 'force-close'] as const;

/**
 * 某个计划动作在当前许可下是否被能力档位置灰。
 *
 * **零版本（edition）分支**：只看许可的 `features` 是否含 `plan-execution`。
 * ⚠️ 两个名单都不认识的动作一律**按受门禁处理**（fail-closed）：
 * 拼错动作名或新增动作忘了登记归属时，宁可少给一个按钮，也不能让标准版多点一下就能用。
 */
export function planActionGated(
  action: string,
  hasPlanExecution: boolean | null | undefined,
): boolean {
  if (isPlanDispositionAction(action)) return false;
  if (!(PLAN_EXECUTION_GATED_ACTION_MIRROR as readonly string[]).includes(action)) return true;
  return hasPlanExecution === false;
}
