/**
 * MRP-04 · 计划结果（五页签）
 *
 * 路由：`/runs/:runId/plans`（四层计划清单，支持 URL 深链）；页签 `?tab=plans|grid|kitting|batches|issues`
 * 契约对象：计划订单（8.4.13）、计划来源（8.4.14）、展开路径（8.4.15）、齐套结果（8.4.16）、问题（8.4.17）、供应批次（本轮补表）
 * 依赖组件：data-table、pagination、segmented-control、badge、card、dialog、checkbox、select、text-field、empty-state、stat-card、trend-chart、compact-breakdown、kevinui-detail-drawer
 *
 * 关键交互：
 *  ① 四层页签原地切换        ② 列表最多 6 个数据列，其余进详情抽屉
 *  ③ 风险码中文标签          ④ 采购层显示建议供应商，未维护时空值标记
 *  ⑤ 需求计算表六条计算行，按日/周/月展开，预测按七天均摊
 *  ⑥ 齐套缺口逐层向上汇总到成品，不做二次估算
 *  ⑦ 供应批次追溯页签本轮可运行：批次数量之和必须等于该行预计入库
 *  ⑧ 问题诊断只展示，不提供审批或忽略操作
 *  ⑨ 人工确认仅审批人可提交，非审批人按钮禁用并提示
 *
 * 注意：`bhmrp-screens/05-plan-list` 的「草拟 / 已确认 / 阻断」三态已改为 PRD 5.7.1 的五态；
 *       `07-mrp-grid-gantt` 的甘特与「建议下单行」属滚动线，MRP 线删除；
 *       `09-issues` 的问题码与级别双冲突已按 PRD 5.7.5 改正（级别＝高/中/低）。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  DataTable,
  DetailDrawer,
  PageHeader,
  Pagination,
  SegmentedControl,
  Select,
  TabbedSections,
  TextField,
  useLocale,
  permissionLabel,
  businessErrorMessage,
  useResource,
  type DataColumn,
  type DataRow,
  type TabbedSection,
} from '@mrp/ui';
import { EmptyState } from '@mrp/ui';
import {
  SUPPLY_TYPE_LABEL,
  riskLabel,
  ApiError,
  createApiClient,
  createViewExportApi,
  VIEW_EXPORT_PATH,
  type ViewExportApi,
  type ViewExportLocale,
  type GridBucket,
  type KittingResult,
  type PlanIssue,
  type PlanOrder,
  type ExceptionCodeDefinition,
  type ExceptionCodeId,
  type ExceptionDisposition,
  type RunExceptions,
  exceptionDispositionTargets,
  type PlanContributions,
  type PlanTabKey,
  type PlanType,
  type RequirementGrid,
  type RequirementRowKey,
  type SupplyBatchTrace,
  type PlanAvailability,
  type PlanAllocationSources,
} from '@mrp/api-client';
import type { Paged, PlanActionResult, PlanLifecycleAction, PlansApi } from '@mrp/api-client';
import { CreateFormError } from './createForms';
import { AvailabilityPanel } from './availabilityPanel';
import { PlanSourceBreakdown } from './PlanSourceBreakdown';
import { ViewExportBar } from './excelImportUi';
import {
  PERM_EXPORT,
  downloadBase64File,
  mapViewExportError,
  validateExportPeriod,
} from './excelImportModel';
import {
  EDITION_TAG_ENTERPRISE,
  PLAN_EXECUTION_FEATURE,
  PLAN_EXECUTION_GATE_HINT,
  PLAN_EXECUTION_GATE_LABEL,
  planActionGated,
  planActionPermissions,
} from './editionGate';

const defaultViewExportApi = createViewExportApi(createApiClient());

export const PLAN_TYPE_LABEL: Readonly<Record<PlanType, string>> = {
  mps: '主生产计划',
  'self-made': '自制件',
  purchase: '采购',
  subcontract: '委外',
};

export const PLAN_STATUS_LABEL: Readonly<Record<PlanOrder['status'], string>> = {
  suggested: '建议',
  'pending-review': '待审核',
  confirmed: '已确认',
  released: '已投放',
  closed: '已关闭',
};

export const ISSUE_SEVERITY_LABEL: Readonly<Record<PlanIssue['severity'], string>> = {
  high: '高',
  medium: '中',
  low: '低',
};

/** 冲销方向中文标签（doc 33 · A-4；PRD 7.1 口径：同桶 / 向前 / 向后） */
export const OFFSET_DIRECTION_LABEL: Readonly<Record<string, string>> = {
  'same-bucket': '同周桶',
  backward: '向前冲销',
  forward: '向后冲销',
  unknown: '来源不明',
};

export const REQUIREMENT_ROW_LABEL: Readonly<Record<RequirementRowKey, string>> = {
  'gross-requirement': '毛需求',
  'minus-on-hand': '减库存',
  'minus-in-transit': '减在途',
  'plus-expected-receipt': '加预计入库',
  'plus-allocated': '加已分配',
  'net-requirement': '净需求',
};

const REQUIREMENT_ROW_ORDER: readonly RequirementRowKey[] = [
  'gross-requirement',
  'minus-on-hand',
  'minus-in-transit',
  'plus-expected-receipt',
  'plus-allocated',
  'net-requirement',
];

/* ② 列表最多 6 个数据列，其余进详情抽屉 */
const PLAN_COLUMNS: DataColumn[] = [
  { key: 'materialCode', label: '物料编码', type: 'title' },
  { key: 'materialName', label: '物料名称', type: 'text' },
  { key: 'netRequirement', label: '净需求', type: 'number' },
  { key: 'suggestedQty', label: '建议数量', type: 'number' },
  { key: 'latestOrderDate', label: '最晚下单日', type: 'text' },
  { key: 'status', label: '状态', type: 'tag' },
];

const KITTING_COLUMNS: DataColumn[] = [
  { key: 'materialId', label: '物料编码', type: 'title' },
  { key: 'demandQty', label: '需求数量', type: 'number' },
  { key: 'supplyQty', label: '供应数量', type: 'number' },
  { key: 'shortageQty', label: '齐套缺口', type: 'number' },
  { key: 'shortageDemandDate', label: '缺口需求日', type: 'text' },
  { key: 'affectedParentMaterialId', label: '影响父件', type: 'text' },
];

const ISSUE_COLUMNS: DataColumn[] = [
  { key: 'issueCode', label: '问题类型', type: 'title' },
  { key: 'severity', label: '级别', type: 'tag' },
  { key: 'materialId', label: '物料编码', type: 'text' },
  { key: 'demandQty', label: '需求', type: 'number' },
  { key: 'path', label: '路径', type: 'text' },
  { key: 'message', label: '消息', type: 'text' },
];

/**
 * 例外工作台列（PRD 5.7.6）——**六个数据列**，屏规格「列表最多 6 个数据列」不破。
 * 行级其余信息（触发条件 / 建议动作 / 落点屏）是**码级**属性，
 * 由筛选条上方的码表说明区承载（读接口下发的 `codeTable`），不占列也不另开抽屉。
 */
export const EXCEPTION_COLUMNS: DataColumn[] = [
  { key: 'code', label: '例外码', type: 'title' },
  { key: 'severity', label: '级别', type: 'tag' },
  { key: 'materialCode', label: '物料编码', type: 'text' },
  { key: 'planLabel', label: '关联计划', type: 'text' },
  { key: 'qty', label: '数量', type: 'number' },
  { key: 'basis', label: '处置依据', type: 'text' },
];

const BATCH_COLUMNS: DataColumn[] = [
  { key: 'batchNo', label: '供应批次号', type: 'title' },
  { key: 'supplyType', label: '供应类型', type: 'tag' },
  { key: 'qty', label: '批次数量', type: 'number' },
  { key: 'expectedDate', label: '预计到货日', type: 'text' },
  { key: 'sourceDocNo', label: '来源单号', type: 'text' },
];

export interface MRP04PlansProps {
  readonly runId: string;
  readonly plansApi: PlansApi;
  /** ⑨ 人工确认仅审批人可提交 */
  readonly isApprover: boolean;
  /**
   * 服务端会话返回的有效权限位（`SessionInfo.permissions`，唯一来源是 `@mrp/core`
   * 的角色矩阵 ∪ 单独授权）。界面**不自己从角色推权限**，避免前后端两套口径。
   * 缺省（未传 / 会话未就绪）按「无权限」处理：动作按钮不渲染。
   */
  readonly permissions?: readonly string[];
  /**
   * 当前许可是否含 `plan-execution` 功能位（装配层用 `hasFeature(verify, 'mrp', 'plan-execution')` 派生，docs/95）：
   *  - `true`：已授权 → 按角色权限位正常渲染动作；
   *  - `false`：许可已取到但不含该功能位 → **执行类动作**置灰 + 「企业版」标签 + 页内 `role="note"`，点击不发请求；**处置类（驳回 / 作废）不受影响**（doc 42 · O4b「处置 ≠ 执行」，逐动作判定见 `editionGate.planActionGated`）；
   *  - `undefined`（缺省）：许可快照尚未取到 → **不门禁**（与 `editionGate` 缺信息放行诚实空态同口径）。
   */
  readonly hasPlanExecution?: boolean;
  /** URL 深链 `?tab=` */
  readonly tab?: PlanTabKey;
  readonly onTabChange?: (tab: PlanTabKey) => void;
  /** item 10 · A-8：按视图 / 期间导出 API（测试可注入；缺省走真实 client） */
  readonly viewExportApi?: Pick<ViewExportApi, 'exportView'>;
  /** item 10：界面当前 locale（缺省读 LocaleProvider / zh-CN） */
  readonly locale?: ViewExportLocale;
}

function PlanActionButton(props: {
  readonly label: string;
  readonly variant: 'primary' | 'secondary';
  readonly gated: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  const { label, variant, gated, disabled = false, onClick } = props;
  const isDisabled = disabled || gated;
  return (
    <span
      className={gated ? 'mrp-plan-action is-locked' : 'mrp-plan-action'}
      data-feature={gated ? PLAN_EXECUTION_FEATURE : undefined}
    >
      <Button
        variant={variant}
        size="sm"
        disabled={isDisabled}
        aria-disabled={isDisabled ? true : undefined}
        onClick={gated ? undefined : onClick}
      >
        {label}
      </Button>
      {gated ? <em className="mrp-topbar__sub-tag">{EDITION_TAG_ENTERPRISE}</em> : null}
    </span>
  );
}

export interface PlanLifecycleActionsProps {
  readonly detailPlan: PlanOrder;
  readonly isApprover: boolean;
  readonly permissions?: readonly string[];
  readonly hasPlanExecution?: boolean;
  readonly busyAction: string | null;
  readonly actionReason: string;
  readonly changeQty: string;
  readonly forceCloseReason: string;
  readonly onActionReasonChange: (value: string) => void;
  readonly onChangeQtyChange: (value: string) => void;
  readonly onForceCloseReasonChange: (value: string) => void;
  readonly onSubmit: (planId: string) => void;
  readonly onConfirm: (planId: string) => void;
  readonly onReject: (planId: string) => void;
  readonly onVoid: (planId: string) => void;
  readonly onRelease: (planId: string) => void;
  readonly onChange: (planId: string) => void;
  readonly onForceClose: (planId: string) => void;
  /** 锁定 / 解锁（doc 41 · A-5；权限位 `trigger-run`，**不属 `plan-execution` 门禁范围**） */
  readonly onLock: (planId: string, locked: boolean) => void;
}

/**
 * MRP-04 详情动作条（无 hook 纯展示组件，便于静态渲染与元素树级断言）。
 *
 * 两类门禁严格分离（PRD 6.3 + docs/58 + docs/95）：
 *  - **角色无权限**（`canSubmit` / `canApproveEntry` / `canForceClose` 为假）→ **不渲染按钮 + 角色说明**；
 *  - **版本缺功能位**（`hasPlanExecution === false`）→ 有角色权限的动作**置灰不可点 + 标「企业版」**，
 *    且 `onClick` 不挂回调（配合 `MRP04Plans` 内的 early return 双保险，绝不发起写请求）。
 */
export function PlanLifecycleActions(props: PlanLifecycleActionsProps) {
  const {
    detailPlan,
    isApprover,
    permissions,
    hasPlanExecution,
    busyAction,
    actionReason,
    changeQty,
    forceCloseReason,
    onActionReasonChange,
    onChangeQtyChange,
    onForceCloseReasonChange,
    onSubmit,
    onConfirm,
    onReject,
    onVoid,
    onRelease,
    onChange,
    onForceClose,
    onLock,
  } = props;
  /**
   * doc 42 · O4b（用户裁决「处置 ≠ 执行」）：动作条的档位判定**逐动作**走共用的
   * `planActionGated()`，屏内不另列动作名单。驳回 / 作废属**处置类**（把不该继续的建议撤出
   * 流程，零投放、零下游单据、零回写）→ **不受 `plan-execution` 档位门禁**；
   * 提交确认 / 审批通过 / 投放 / 变更 / 强制关闭五条执行动作照旧。
   * 唯一归属表在 `@mrp/core` 状态机（`executionGated`），服务端 `licenseRules` 同源；
   * 两条处置动作**仍受 PRD 6.3 权限位与 6.1 进入边约束**——拆的是档位，不是鉴权。
   */
  const dispositionGated =
    planActionGated('reject', hasPlanExecution) || planActionGated('void', hasPlanExecution);
  /** 强制关闭（PRD 6.1 已投放 → 已关闭）权限位；无权限则整个入口不渲染 */
  const canForceClose = (permissions ?? []).includes('force-close-plan');
  /**
   * 提交确认（建议 → 待审核）权限位 `trigger-run`（计划员，PRD 6.3）。
   * 与「人工确认」是**两段**：6.1 里进入「已确认」的唯一一条边是「待审核 → 审批通过」。
   */
  const canSubmit = (permissions ?? []).includes('trigger-run');
  /**
   * **审批类**动作（人工确认 / 投放 / 变更）的权限位 `confirm-plan`（PRD 6.3 归审批人）。
   * 两个来源都指向同一位：装配层传入的 `isApprover`（预览线传的是
   * `permissions.includes('confirm-plan')`）与服务端会话权限位 `permissions`。
   * **界面不做安全边界**：服务端 roleGuard 对未登记权限位的写路由一律 403。
   */
  const canApproveEntry = isApprover || (permissions ?? []).includes('confirm-plan');
  /**
   * **处置类**动作（驳回 / 作废）按 doc 45 · O4c（案 A）**任一即可**：
   * 计划员的运算链路位（`trigger-run`）或审批人的确认计划位（`confirm-plan`）。
   * 名单取自服务端直发的处置项 `permissions`，缺省才回落屏侧镜像 `planActionPermissions()`
   * ——判定只有一份，屏侧不写第三条规则。
   * 只读 / 接口调用方两者皆无 ⇒ 仍然看不到入口（角色层没变，变的是计划员被补上了）。
   */
  const grantedBits = permissions ?? [];
  const canDisposeEntry = planActionPermissions('reject').some((bit) => grantedBits.includes(bit));
  /** 角色说明要把**两个**可接受的位都念出来（只说一个等于让错的人白跑一趟） */
  const dispositionPermissionLabel = () =>
    planActionPermissions('reject')
      .map((bit) => permissionLabel(bit))
      .join('或');
  /**
   * 锁定 / 解锁（doc 41 · A-5）权限位 `trigger-run`（计划员，与「提交确认」同位）。
   * 刻意**不看 `planExecutionGated`**：锁定不产生执行后果，标准版同样可用（裁决 C-1）。
   */
  const canLock = (permissions ?? []).includes('trigger-run');

  return (
    <div className="mrp-plan-actions" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
      {detailPlan.status === 'suggested' ? (
        canSubmit ? (
          <PlanActionButton
            label="提交确认"
            variant="primary"
            gated={planActionGated('submit', hasPlanExecution)}
            disabled={busyAction !== null}
            onClick={() => onSubmit(detailPlan.planId)}
          />
        ) : (
          <span className="mrp-readonly-hint">
            当前账号没有{permissionLabel('trigger-run')}权限；请联系管理员为你的角色开通，该入口不显示。
          </span>
        )
      ) : null}

      {detailPlan.status === 'pending-review' ? (
        canApproveEntry ? (
          <PlanActionButton
            label="人工确认"
            variant="primary"
            gated={planActionGated('approve', hasPlanExecution)}
            disabled={busyAction !== null}
            onClick={() => onConfirm(detailPlan.planId)}
          />
        ) : (
          <span className="mrp-readonly-hint">
            当前账号没有{permissionLabel('confirm-plan')}权限；请联系管理员为你的角色开通，该入口不显示。
          </span>
        )
      ) : null}

      {/*
       * 驳回 / 作废（doc 45 · O4c）：门禁与「人工确认」**分开**——案 A 把处置权交给计划员，
       * 审批人凭原有一条仍在，两者任一即可见；只读与接口调用方两个位都没有，仍然不渲染。
       */}
      {detailPlan.status === 'pending-review' && canDisposeEntry ? (
        <>
            <TextField
              label="驳回原因"
              size="sm"
              style={{ width: 200 }}
              value={actionReason}
              placeholder="必填，用于操作记录"
              disabled={dispositionGated}
              onChange={(event) => onActionReasonChange(event.target.value)}
            />
            <PlanActionButton
              label="驳回"
              variant="secondary"
              gated={dispositionGated}
              disabled={busyAction !== null || actionReason.trim() === ''}
              onClick={() => onReject(detailPlan.planId)}
            />
            <PlanActionButton
              label="作废"
              variant="secondary"
              gated={dispositionGated}
              disabled={busyAction !== null || actionReason.trim() === ''}
              onClick={() => onVoid(detailPlan.planId)}
            />
          </>
      ) : null}
      {detailPlan.status === 'pending-review' && !canDisposeEntry ? (
        <span className="mrp-readonly-hint">
          当前账号没有{dispositionPermissionLabel()}权限；请联系管理员为你的角色开通，该入口不显示。
        </span>
      ) : null}

      {/* 建议态也能作废（PRD 6.4：仅建议与待审核可作废，不可恢复） */}
      {detailPlan.status === 'suggested' && canDisposeEntry ? (
        <>
          <TextField
            label="作废原因"
            size="sm"
            style={{ width: 200 }}
            value={actionReason}
            placeholder="必填，用于操作记录"
            disabled={dispositionGated}
            onChange={(event) => onActionReasonChange(event.target.value)}
          />
          <PlanActionButton
            label="作废"
            variant="secondary"
            gated={dispositionGated}
            disabled={busyAction !== null || actionReason.trim() === ''}
            onClick={() => onVoid(detailPlan.planId)}
          />
        </>
      ) : null}

      {/* 投放（已确认 → 已投放，PRD 6.1）+ 下推与 ERP 出向（PRD 6.2 / 3.6） */}
      {detailPlan.status === 'confirmed' && canApproveEntry ? (
        <>
          <PlanActionButton
            label="投放"
            variant="primary"
            gated={planActionGated('release', hasPlanExecution)}
            disabled={busyAction !== null}
            onClick={() => onRelease(detailPlan.planId)}
          />
          <TextField
            label="变更原因"
            size="sm"
            style={{ width: 180 }}
            value={actionReason}
            placeholder="必填，用于操作记录"
            disabled={planActionGated('change', hasPlanExecution)}
            onChange={(event) => onActionReasonChange(event.target.value)}
          />
          <TextField
            label="变更后建议量"
            size="sm"
            style={{ width: 140 }}
            type="number"
            value={changeQty}
            placeholder={String(detailPlan.suggestedQty)}
            disabled={planActionGated('change', hasPlanExecution)}
            onChange={(event) => onChangeQtyChange(event.target.value)}
          />
          <PlanActionButton
            label="变更"
            variant="secondary"
            gated={planActionGated('change', hasPlanExecution)}
            disabled={
              busyAction !== null ||
              actionReason.trim() === '' ||
              changeQty.trim() === '' ||
              Number(changeQty) === detailPlan.suggestedQty
            }
            onClick={() => onChange(detailPlan.planId)}
          />
        </>
      ) : null}
      {detailPlan.status === 'confirmed' && !canApproveEntry ? (
        <span className="mrp-readonly-hint">
          当前账号没有{permissionLabel('confirm-plan')}权限；请联系管理员为你的角色开通，该入口不显示。
        </span>
      ) : null}

      {/* 强制关闭（PRD 6.1 已投放 → 已关闭，权限位 `force-close-plan`） */}
      {detailPlan.status === 'released' && canForceClose ? (
        <>
          <TextField
            label="强制关闭原因"
            size="sm"
            style={{ width: 220 }}
            value={forceCloseReason}
            placeholder="必填，用于操作记录"
            disabled={planActionGated('force-close', hasPlanExecution)}
            onChange={(event) => onForceCloseReasonChange(event.target.value)}
          />
          <PlanActionButton
            label="强制关闭"
            variant="secondary"
            gated={planActionGated('force-close', hasPlanExecution)}
            disabled={busyAction !== null || forceCloseReason.trim() === ''}
            onClick={() => onForceClose(detailPlan.planId)}
          />
        </>
      ) : null}
      {detailPlan.status === 'released' && !canForceClose ? (
        <span className="mrp-readonly-hint">
          当前账号没有{permissionLabel('force-close-plan')}权限；请联系管理员为你的角色开通，该入口不显示。
        </span>
      ) : null}

      {/*
       * doc 41 · A-5 建议锁定 / 解锁。三条与上面七个动作**不同**的口径：
       *  ① 权限位 `trigger-run`（计划员），不是 `confirm-plan`——锁定不是审批动作；
       *  ② **不套 `plan-execution` 功能位门禁**（`gated={false}` 是有意写法，不是漏挂）：
       *     锁定只改一个布尔、不触发任何执行后果，按裁决 C-1「两版都可锁定」；
       *  ③ 不改状态也不递增版本，所以按钮文案随当前锁定态切换，且**终态行也可解锁**
       *     （已投放 / 已关闭的行留着锁定标记没有业务意义，要能清掉）。
       * 无权限时同样「不渲染 + 角色说明」，与两类门禁的既定分法一致。
       */}
      {canLock ? (
        <PlanActionButton
          label={detailPlan.locked === true ? '解除锁定' : '锁定建议'}
          variant="secondary"
          gated={false}
          disabled={busyAction !== null}
          onClick={() => onLock(detailPlan.planId, detailPlan.locked !== true)}
        />
      ) : (
        <span className="mrp-readonly-hint">
          当前账号没有{permissionLabel('trigger-run')}权限；「锁定建议」入口不显示。
        </span>
      )}
      {/*
       * doc 44 · O5 必须修 #2：这条行当不了锁定基准时，**点之前就要说出来**，
       * 而不是等用户点完拿到一个 200 + 界面「已锁定」。作废行照样可锁（标记要能留痕、也能解掉），
       * 所以要的是说明而不是禁用按钮——与「不给一个点了必被拒的按钮」同一条纪律。
       */}
      {canLock && lockIneffectiveReason(detailPlan) !== null ? (
        <span className="mrp-readonly-hint" role="note">
          {lockIneffectiveReason(detailPlan)}，重算不再读取它作为锁定基准；
          {detailPlan.locked === true ? '当前显示的「已锁定」不会约束下一轮运算' : '即使锁定，也不会约束下一轮运算'}，
          如需保护建议值，请对最近一轮的当前版计划行操作。
        </span>
      ) : null}
    </div>
  );
}

/**
 * 该行上的锁定标记**会不会真的约束重算**（doc 44 · O5 必须修 #2）。
 *
 * 服务端读取侧只认「最近一轮已完成运算的当前版活行」（`@mrp/core` 的 `collectLockedLines`），
 * 所以对已作废 / 已被取代的行点锁定，拿到的只是一个不会生效的「已锁定」字样。
 * 屏侧此前对 `voided` / `supersededBy` **零命中**（评审实盘指出），等于界面对用户撒谎。
 * 这里给条件提示，措辞与 `:lock` 返回的 `warnings` 同一件事，不另立口径。
 *
 * ⚠️ 屏集合不引 `@mrp/core`（同 `MRP21Users.tsx` 的既有口径），故这是一份**镜像**：
 * 三条条件由 `screens/test/lockEffectiveness.test.ts` 直接机检 core 源码对账，
 * 改了领域判定而不改这里 → 判红。「不属于最近一轮那一种」屏侧判不了（手里没有运算清单），
 * 由服务端 `warnings` 覆盖，界面只在拿到响应后如实显示。
 */
function lockIneffectiveReason(plan: Pick<PlanOrder, 'voided' | 'supersededBy'>): string | null {
  if (plan.voided === true) return '该行已作废';
  if (plan.supersededBy !== undefined && plan.supersededBy !== null) return `该行已被计划行 ${plan.supersededBy} 取代`;
  return null;
}

/* ───────────── doc 40 · A-3：例外工作台（PRD 5.7.6） ───────────── */

/**
 * 批量动作 → **既有的单行处置接口**（PRD 6.1 / 6.3 的七条动作里取五条）。
 *
 * 这里刻意只做「动作名 → 已有 API 调用」的映射：
 *  - 不新增端点、不新增动作、不新增权限位（测试有机检反向探针，多一个键或换一个端点就判红）；
 *  - 每条仍走服务端状态机 `assertPlanOrderTransition` 与 `guardRules` 权限位，
 *    批量与单行**同一条链**，所以留痕、驳回原因、版本递增口径完全一致；
 *  - 档位闸**逐动作**判定（doc 42 · O4b「处置 ≠ 执行」）：`submit` / `approve` / `force-close`
 *    仍要 `plan-execution`，`reject` / `void` 两条处置动作标准版也能批量执行。
 *
 * 「变更」与「投放」不进批量：前者要逐行填新建议量、后者可带下推拆分，
 * 批量执行等于替用户编数量，宁可在计划行详情里单行做。
 */
export const EXCEPTION_BATCH_ACTIONS: Readonly<
  Record<string, (api: PlansApi, planId: string, reason: string) => Promise<unknown>>
> = {
  submit: (api, planId) => api.submitPlan(planId),
  approve: (api, planId) => api.confirmPlan(planId),
  reject: (api, planId, reason) => api.rejectPlan(planId, reason),
  void: (api, planId, reason) => api.voidPlan(planId, reason),
  'force-close': (api, planId, reason) => api.forceClosePlan(planId, reason),
};

export interface ExceptionBatchAction {
  readonly disposition: ExceptionDisposition;
  /** 所选行里当前状态可执行该动作的**计划行数**（0 时按钮不可点，原因在下方说明里） */
  readonly eligibleCount: number;
}

export interface ExceptionWorkbenchActionsProps {
  readonly selectedCount: number;
  readonly actions: readonly ExceptionBatchAction[];
  readonly permissions?: readonly string[];
  readonly hasPlanExecution?: boolean;
  readonly busyAction: string | null;
  readonly reason: string;
  readonly skipped: readonly string[];
  /**
   * 可解除锁定的 EX-09 冲突行数（doc 41 · A-5）。
   * 锁定 / 解锁不是 6.1 的状态迁移动作，故不在 `actions` 里，单独一条按钮；
   * 权限位 `trigger-run`、**不受 `plan-execution` 门禁**（两版都可锁定）。
   */
  readonly unlockCount: number;
  readonly canLock: boolean;
  readonly onReasonChange: (value: string) => void;
  readonly onRun: (action: string) => void;
  readonly onUnlock: () => void;
}

/**
 * 例外工作台的批量动作条（无 hook 纯展示组件，便于静态渲染与元素树断言）。
 *
 * 两类门禁与计划行详情**严格同一口径**（docs/58 / docs/95）：
 *  - **角色无权限** → 该按钮**不渲染**，并给一条角色说明（不是 disabled 骗人）；
 *  - **版本缺 `plan-execution`** → 有权限的动作**置灰标「企业版」且不发请求**。
 * 原因框只在所选动作里存在「必填原因」的动作时出现（驳回 / 作废 / 强制关闭，取自状态机表）。
 */
export function ExceptionWorkbenchActions(props: ExceptionWorkbenchActionsProps) {
  const {
    selectedCount,
    actions,
    permissions,
    hasPlanExecution,
    busyAction,
    reason,
    skipped,
    unlockCount,
    canLock,
    onReasonChange,
    onRun,
    onUnlock,
  } = props;
  const granted = permissions ?? [];
  /**
   * 权限位门槛与计划行详情**同一份口径**（doc 45 · O4c）：处置两条是「计划员位或审批人位」**任一即可**，
   * 名单优先取服务端直发的 `disposition.permissions`，缺省才回落屏侧镜像。
   * 只核主位会让审批人那一侧凭空看不到批量按钮（表现是「接口能通但界面没入口」）。
   */
  const acceptedFor = (item: ExceptionBatchAction) =>
    planActionPermissions(item.disposition.action, item.disposition.permissions, item.disposition.permission);
  const canSee = (item: ExceptionBatchAction) => {
    const accepted = acceptedFor(item);
    return accepted.length === 0 || accepted.some((bit) => granted.includes(bit));
  };
  const visible = actions.filter(canSee);
  const hidden = actions.filter((item) => !canSee(item));
  const needsReason = visible.some((item) => item.disposition.requiresReason === true && item.eligibleCount > 0);
  /**
   * 原因框的档位判定（doc 42 · O4b）：只有当**所有**需要原因的动作都被门禁时才置灰——
   * 标准版下批量「驳回 / 作废」仍要填原因（裁决「处置 ≠ 执行」）。
   */
  const reasonFieldsGated = visible
    .filter((item) => item.disposition.requiresReason === true)
    .every((item) => planActionGated(item.disposition.action, hasPlanExecution));

  return (
    <div className="mrp-exception-actions" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
      <span className="mrp-readonly-hint">
        已选 {String(selectedCount)} 行
        {selectedCount === 0 ? '（勾选左侧复选框可批量处置）' : ''}
      </span>
      {needsReason ? (
        <TextField
          label="处置原因"
          size="sm"
          style={{ width: 240 }}
          value={reason}
          placeholder="必填，写入操作记录（6.4）"
          disabled={reasonFieldsGated}
          onChange={(event) => onReasonChange(event.target.value)}
        />
      ) : null}
      {visible.map((item) => (
        <PlanActionButton
          key={item.disposition.action}
          label={`${item.disposition.label}（${String(item.eligibleCount)}）`}
          variant={item.disposition.action === 'approve' ? 'primary' : 'secondary'}
          gated={planActionGated(item.disposition.action, hasPlanExecution)}
          disabled={
            busyAction !== null ||
            item.eligibleCount === 0 ||
            (item.disposition.requiresReason === true && reason.trim() === '')
          }
          onClick={() => onRun(item.disposition.action)}
        />
      ))}
      {hidden.map((item) => (
        <span key={item.disposition.action} className="mrp-readonly-hint">
          当前账号没有
          {acceptedFor(item)
            .map((bit) => permissionLabel(bit))
            .join('或')}
          权限；「{item.disposition.label}」入口不显示。
        </span>
      ))}
      {canLock && unlockCount > 0 ? (
        /* 锁定是属性编辑而非状态迁移：这里**刻意不套功能位门禁**（gated={false}），标准版同样可点 */
        <PlanActionButton
          label={`解除锁定（${String(unlockCount)}）`}
          variant="secondary"
          gated={false}
          disabled={busyAction !== null}
          onClick={onUnlock}
        />
      ) : null}
      {skipped.length > 0 ? (
        <span className="mrp-readonly-hint" role="note">
          不可处置：{skipped.join('；')}
        </span>
      ) : null}
    </div>
  );
}

export function MRP04Plans({
  runId,
  plansApi,
  isApprover,
  permissions,
  hasPlanExecution,
  tab,
  onTabChange,
  viewExportApi,
  locale: localeOverride,
}: MRP04PlansProps) {
  const localeCtx = useLocale();
  const activeLocale: ViewExportLocale = localeOverride ?? localeCtx.locale;
  const [planType, setPlanType] = useState<PlanType>('mps');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [bucket, setBucket] = useState<GridBucket>('week');
  const [detailPlan, setDetailPlan] = useState<PlanOrder | null>(null);
  const [traceMaterialId, setTraceMaterialId] = useState<string>('');
  const [actionError, setActionError] = useState<ApiError | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [forceCloseReason, setForceCloseReason] = useState('');
  /* docs/91 · M2：驳回 / 作废 / 变更共用的原因框，与变更的建议量 */
  const [actionReason, setActionReason] = useState('');
  const [changeQty, setChangeQty] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');
  const [exportGranularity, setExportGranularity] = useState<GridBucket>('week');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<ApiError | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportFieldErrors, setExportFieldErrors] = useState<Record<string, string>>({});

  const planExecutionGated = hasPlanExecution === false;

  const plans = useResource<Paged<PlanOrder>>(
    () => plansApi.listPlans(runId, 'plans', page, pageSize),
    [runId, page, pageSize, plansApi],
  );
  const kitting = useResource<readonly KittingResult[]>(() => plansApi.listKitting(runId), [runId, plansApi]);
  const issues = useResource<readonly PlanIssue[]>(() => plansApi.listIssues(runId), [runId, plansApi]);

  /**
   * doc 40 · A-3：例外工作台取数（PRD 5.7.6，纯读）。
   * 接口未挂（旧部署 / 测试夹具）时保持 `null` 并给诚实空态，不伪造例外行。
   */
  const [exceptionCode, setExceptionCode] = useState<'all' | ExceptionCodeId>('all');
  const [exceptionSeverity, setExceptionSeverity] = useState<'all' | PlanIssue['severity']>('all');
  const [exceptionSelected, setExceptionSelected] = useState<readonly string[]>([]);
  const [exceptionReason, setExceptionReason] = useState('');
  const exceptions = useResource<RunExceptions | null>(
    () => (typeof plansApi.listExceptions === 'function' ? plansApi.listExceptions(runId) : Promise.resolve(null)),
    [runId, plansApi],
  );
  const grid = useResource<RequirementGrid | null>(
    () => (detailPlan ? plansApi.getRequirementGrid(detailPlan.planId, bucket) : Promise.resolve(null)),
    [detailPlan, bucket, plansApi],
  );
  /**
   * item 9 · 第 4 项：计划来源明细（多路径拆回）。仅只读取数；旧夹具 / 接口不可用时保持 null，
   * 屏侧回退需求网格 `sources[]` 并按两类分列，不新建接口字段、不改运算数值。
   */
  const contributions = useResource<PlanContributions | null>(
    () =>
      detailPlan && typeof plansApi.getContributions === 'function'
        ? plansApi.getContributions(detailPlan.planId)
        : Promise.resolve(null),
    [detailPlan, plansApi],
  );
  const trace = useResource<SupplyBatchTrace | null>(
    () =>
      traceMaterialId ? plansApi.getSupplyBatchTrace(runId, traceMaterialId) : Promise.resolve(null),
    [runId, traceMaterialId, plansApi],
  );

  /**
   * doc 49 · P1-2（A-7 / 裁决 C-5）：选中计划行的**可满足性视图**（PRD 5.7.3 追加段）。
   *
   * 只读、纯取数：数字全部由服务端算（缺口与 5.7.3 同一份函数），界面**不复算、不推日期**；
   * 对外措辞固定「可满足性」，屏侧不得出现 ATP 字样（全仓机检 `wordingGuard.test.ts`）。
   * 旧客户端没有该取数口时按 null 处理（与 `contributions` 同口径），不新建第二份判定。
   */
  const availability = useResource<PlanAvailability | null>(
    () =>
      detailPlan && typeof plansApi.getAvailability === 'function'
        ? plansApi.getAvailability(detailPlan.planId)
        : Promise.resolve(null),
    [detailPlan, plansApi],
  );

  /**
   * doc 50 · A-8：已分配拆来源单据（同一次打开详情一并取数，只读）。
   * 它与可满足性读的是同一个计划行 `allocated`，所以两节必须同时出现、数字互相对得上。
   */
  const allocation = useResource<PlanAllocationSources | null>(
    () =>
      detailPlan && typeof plansApi.getAllocationSources === 'function'
        ? plansApi.getAllocationSources(detailPlan.planId)
        : Promise.resolve(null),
    [detailPlan, plansApi],
  );

  /**
   * 生命周期动作的统一执行口（docs/91 · M2 · A-4）。
   *
   * **进入边判定不在这里**：哪条动作能从哪个状态出发、要不要原因、数量超不超建议量，
   * 全由服务端状态机（`@mrp/core` 的 `assertPlanOrderTransition`）判定并把错误回传，
   * 界面只负责把消息如实显示出来 —— 前端隐藏按钮**不是**安全边界（服务端 roleGuard 是最终防线）。
   *
   * 成功时把服务端 `warnings` 一并显示：缺件（未注入下推 / 出向仓储）、
   * 主生产计划无下推关系、部分确认都是**显式告警**，不得静默当成「全部做完了」。
   */
  async function runAction(action: PlanLifecycleAction, run: () => Promise<PlanActionResult>) {
    // docs/95：档位不含该能力时**不发起任何写请求**（按钮置灰之外的第二道前端拦截）。
    // doc 42 · O4b：判定逐动作取 `planActionGated()`，标准版下驳回 / 作废照常发请求。
    if (planActionGated(action, hasPlanExecution)) return;
    setActionError(null);
    setActionMessage(null);
    setBusyAction(action);
    try {
      const result = await run();
      const warnings = result.warnings ?? [];
      setActionMessage(warnings.length > 0 ? `${result.actionLabel}已完成，但：${warnings.join(' ')}` : null);
      setActionReason('');
      setChangeQty('');
      plans.reload();
    } catch (error) {
      if (error instanceof ApiError) {
        setActionError(error);
      } else {
        setActionMessage(businessErrorMessage(error, '操作未完成，请稍后重试；若持续失败请联系管理员。'));
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSubmit(planId: string) {
    await runAction('submit', () => plansApi.submitPlan(planId));
  }

  async function handleConfirm(planId: string) {
    await runAction('approve', () => plansApi.confirmPlan(planId));
  }

  async function handleReject(planId: string) {
    await runAction('reject', () => plansApi.rejectPlan(planId, actionReason.trim()));
  }

  async function handleVoid(planId: string) {
    await runAction('void', () => plansApi.voidPlan(planId, actionReason.trim()));
  }

  async function handleRelease(planId: string) {
    await runAction('release', () => plansApi.releasePlan(planId));
  }

  /**
   * 变更（PRD 6.4：生成新版本，保留旧版本）。
   * 本轮只放**建议量**一个可改字段：PRD 6.4 没有枚举可改字段，
   * 而建议量是计划处置里唯一有业务意义的数量口径；完整字段编辑器列为未尽事项（docs/91）。
   * 服务端会拒绝改标识 / 归属 / 版本 / 生命周期留痕。
   */
  async function handleChange(planId: string) {
    await runAction('change', () =>
      plansApi.changePlan(planId, actionReason.trim(), { suggestedQty: Number(changeQty) }),
    );
  }

  async function handleForceClose(planId: string) {
    if (planActionGated('force-close', hasPlanExecution)) return;
    setActionError(null);
    setActionMessage(null);
    setBusyAction('force-close');
    try {
      await plansApi.forceClosePlan(planId, forceCloseReason.trim());
      setForceCloseReason('');
      plans.reload();
    } catch (error) {
      if (error instanceof ApiError) {
        setActionError(error);
      } else {
        setActionMessage(businessErrorMessage(error, '操作未完成，请稍后重试；若持续失败请联系管理员。'));
      }
    } finally {
      setBusyAction(null);
    }
  }

  /**
   * 锁定 / 解锁一条计划行（doc 41 · A-5）。
   *
   * 与 `runAction` 分开写，因为**门禁不同**：`runAction` 在缺 `plan-execution` 时直接不发消息，
   * 而锁定按裁决 C-1 两版都可用（它不改状态、不触发执行后果），所以这里只判「许可是否只读」——
   * 只读态由服务端 `licenseGuard` 拦（`LICENSE_READ_ONLY`），屏侧把服务端消息如实显示。
   */
  async function handleLock(planId: string, locked: boolean) {
    setActionError(null);
    setActionMessage(null);
    setBusyAction(locked ? 'lock' : 'unlock');
    try {
      const result = locked
        ? await plansApi.lockPlan(planId, actionReason.trim())
        : await plansApi.unlockPlan(planId, actionReason.trim());
      const warnings = result.warnings ?? [];
      setActionMessage(
        warnings.length > 0
          ? `${locked ? '锁定' : '解锁'}已完成，但：${warnings.join(' ')}`
          : `${result.locked ? '该行已锁定：后续重算保留本行的建议量与日期。' : '该行已解锁：后续重算按本轮结果覆盖。'}`,
      );
      setActionReason('');
      plans.reload();
      exceptions.reload();
    } catch (error) {
      if (error instanceof ApiError) {
        setActionError(error);
      } else {
        setActionMessage(businessErrorMessage(error, '操作未完成，请稍后重试；若持续失败请联系管理员。'));
      }
    } finally {
      setBusyAction(null);
    }
  }

  /**
   * 批量解除锁定（EX-09 行的处置入口）：仍逐行调用既有的 `:unlock` 端点，
   * 与单行同一条链（审计、组织范围、受影响行数判定都在服务端）。
   */
  async function handleBatchUnlock() {
    if (!plansApi.unlockPlan) return;
    const targets = exceptionSelectedRows.filter(
      (row) => row.key === 'lockedConflict' && row.planId !== null && row.locked === true,
    );
    if (targets.length === 0) {
      setActionMessage('所选行里没有「已锁定的 EX-09 冲突行」，未执行任何变更。');
      return;
    }
    setBusyAction('unlock');
    setActionError(null);
    let succeeded = 0;
    const failures: string[] = [];
    for (const row of targets) {
      try {
        await plansApi.unlockPlan(row.planId!, exceptionReason.trim());
        succeeded += 1;
      } catch (error) {
        failures.push(`${row.materialCode}：${businessErrorMessage(error, '该行解锁未完成')}`);
      }
    }
    setActionMessage(
      succeeded === 0 && failures.length === 0
        ? '「解除锁定」未执行任何行'
        : `「解除锁定」已执行 ${String(succeeded)} 条${failures.length > 0 ? `，失败 ${String(failures.length)} 条（${failures[0]}${failures.length > 1 ? ' 等' : ''}）` : ''}`,
    );
    setExceptionSelected([]);
    setExceptionReason('');
    setBusyAction(null);
    plans.reload();
    exceptions.reload();
  }

  /**
   * item 10 · A-8：按当前页签 slug / runId / 期间闭区间 / grid 粒度 / 当前界面 locale 导出 xlsx。
   * 前端先校验期间（真实日期 + from ≤ to，错误不发请求）；服务端字段错误落字段红字；
   * 403（无 export 权限 / 许可只读等）走 CreateFormError 漏斗；下载经 base64→Blob。
   */
  async function handleViewExport(view: PlanTabKey) {
    setExportError(null);
    setExportNotice(null);
    setExportFieldErrors({});
    const periodErrors = validateExportPeriod({ from: exportFrom, to: exportTo });
    if (Object.keys(periodErrors).length > 0) {
      setExportFieldErrors(periodErrors);
      return;
    }
    setExporting(true);
    try {
      const api = viewExportApi ?? defaultViewExportApi;
      const result = await api.exportView({
        view,
        runId,
        from: exportFrom.trim() === '' ? null : exportFrom.trim(),
        to: exportTo.trim() === '' ? null : exportTo.trim(),
        granularity: view === 'grid' ? exportGranularity : null,
        locale: activeLocale,
        format: 'xlsx',
      });
      const downloaded = downloadBase64File(result);
      setExportNotice(
        downloaded
          ? `已导出 ${result.rowCount} 行：${result.fileName}`
          : `已生成导出文件 ${result.fileName}（${result.rowCount} 行）`,
      );
    } catch (error) {
      const outcome = mapViewExportError(error, VIEW_EXPORT_PATH);
      setExportFieldErrors(outcome.fieldErrors);
      if (outcome.error) setExportError(outcome.error);
    } finally {
      setExporting(false);
    }
  }

  /**
   * 例外工作台的派生视图（无第二个判定实现：行的 `dispositions` 已由服务端
   * 与 6.1 状态机求交，这里只做筛选、计数与跳过说明）。
   */
  const exceptionRows = exceptions.data?.rows ?? [];
  const exceptionVisible = exceptionRows.filter(
    (row) =>
      (exceptionCode === 'all' || row.code === exceptionCode) &&
      (exceptionSeverity === 'all' || row.severity === exceptionSeverity),
  );
  /** 表格行标识：码 + 计划行 + 序号（判定输出本身没有主键，序号在确定性排序下稳定） */
  const exceptionVisibleRows = exceptionVisible.map((row, index) => ({
    row,
    id: `${row.code}|${row.planId ?? row.materialId}|${String(index)}`,
  }));
  const exceptionSelectedRows = exceptionVisibleRows.filter((item) => exceptionSelected.includes(item.id)).map((item) => item.row);
  /*
   * 动作清单与可执行数：候选动作取自行上的 `dispositions`（服务端已与状态机求交），
   * 可执行数与**执行时同一个函数**算（去重到计划行粒度），跳过原因如实收集，
   * 免得界面显示「3 条可作废」而实际只做得动 2 条。
   */
  const exceptionActionStats = (() => {
    const actions = new Map<string, ExceptionBatchAction>();
    const skips: string[] = [];
    for (const row of exceptionSelectedRows) {
      for (const disposition of row.dispositions) {
        if (!actions.has(disposition.action)) actions.set(disposition.action, { disposition, eligibleCount: 0 });
      }
    }
    for (const action of [...actions.keys()]) {
      const result = exceptionDispositionTargets(exceptionSelectedRows, action);
      const disposition = actions.get(action)!.disposition;
      actions.set(action, { disposition, eligibleCount: result.targets.length });
      for (const skip of result.skipped) if (!skips.includes(skip.reason)) skips.push(skip.reason);
    }
    return { actions: [...actions.values()], skips };
  })();
  const exceptionActionList = exceptionActionStats.actions;
  const exceptionSkipped = exceptionActionStats.skips;
  /** 可解除锁定的行数：只算 EX-09 且库里确实标了锁定的行（不让按钮虚指） */
  const exceptionUnlockCount = new Set(
    exceptionSelectedRows
      .filter((row) => row.key === 'lockedConflict' && row.planId !== null && row.locked === true)
      .map((row) => row.planId),
  ).size;

  /**
   * 批量处置：逐行调用**既有的单行端点**（同一状态机、同一权限位、同一审计口径），
   * 逐行如实汇总「成功 / 失败 / 跳过」，不出现「点了 3 条只做了 2 条却没人知道」。
   */
  async function handleBatchException(action: string) {
    // 与计划行详情同一口径逐动作判定（doc 42 · O4b）：被门禁的执行动作连请求都不发
    if (planActionGated(action, hasPlanExecution)) return;
    const invoke = EXCEPTION_BATCH_ACTIONS[action];
    const label = exceptionActionList.find((item) => item.disposition.action === action)?.disposition.label ?? action;
    if (invoke === undefined) {
      setActionMessage(`动作 ${action} 不在既有处置动作之内，未执行任何变更。`);
      return;
    }
    const { targets, skipped } = exceptionDispositionTargets(exceptionSelectedRows, action);
    setBusyAction(action);
    setActionError(null);
    let succeeded = 0;
    const failures: string[] = [];
    for (const target of targets) {
      try {
        await invoke(plansApi, target.planId, exceptionReason.trim());
        succeeded += 1;
      } catch (error) {
        failures.push(`${target.materialCode}：${businessErrorMessage(error, '该行的处置未完成')}`);
      }
    }
    const skipText = skipped.length > 0 ? `；跳过 ${skipped.map((item) => item.reason).join('；')}` : '';
    const failText =
      failures.length > 0
        ? `，失败 ${String(failures.length)} 条（${failures[0]}${failures.length > 1 ? ' 等' : ''}）`
        : '';
    setActionMessage(
      succeeded === 0 && failures.length === 0
        ? `「${label}」未执行任何行${skipText}`
        : `「${label}」已执行 ${String(succeeded)} 条${failText}${skipText}`,
    );
    setExceptionSelected([]);
    setExceptionReason('');
    setBusyAction(null);
    plans.reload();
    exceptions.reload();
  }

  const canExport = (permissions ?? []).includes(PERM_EXPORT);
  const exportBar = (view: PlanTabKey) => (
    <ViewExportBar
      view={view}
      runId={runId}
      locale={activeLocale}
      from={exportFrom}
      to={exportTo}
      granularity={exportGranularity}
      fieldErrors={exportFieldErrors}
      error={exportError}
      notice={exportNotice}
      exporting={exporting}
      canExport={canExport}
      onFromChange={setExportFrom}
      onToChange={setExportTo}
      onGranularityChange={setExportGranularity}
      onExport={() => {
        void handleViewExport(view);
      }}
    />
  );

  const planRows = (plans.data?.items ?? []).filter((plan) => plan.planType === planType);
  const planMaterialLabel = (materialId: string): string => {
    const hit = (plans.data?.items ?? []).find((plan) => plan.materialId === materialId);
    return hit ? `${hit.materialCode} · ${hit.materialName}` : '—';
  };
  const issuePathLabel = (path: string | null): string => {
    if (!path) return '—';
    const hit = (plans.data?.items ?? []).find((plan) => plan.planId === path);
    if (hit) return `${PLAN_TYPE_LABEL[hit.planType]} · ${hit.materialCode}`;
    return path.startsWith('PL-') ? '关联计划订单' : path;
  };

  const tabs: TabbedSection<PlanTabKey>[] = [
    {
      key: 'plans',
      label: '计划清单',
      render: () => (
        <Card>
          <CardHeader
            title="计划清单"
            description="按主生产计划、自制件、采购、委外四层查看计划订单；选中一行可查看详情与需求计算。"
            action={
              <SegmentedControl<PlanType>
                options={[
                  { value: 'mps', label: PLAN_TYPE_LABEL.mps },
                  { value: 'self-made', label: PLAN_TYPE_LABEL['self-made'] },
                  { value: 'purchase', label: PLAN_TYPE_LABEL.purchase },
                  { value: 'subcontract', label: PLAN_TYPE_LABEL.subcontract },
                ]}
                value={planType}
                onChange={setPlanType}
                aria-label="计划层级"
              />
            }
          />
          <CardContent>
            {exportBar('plans')}
            <DataState
              state={plans}
              hasData={(data) => data.items.length > 0}
              emptyTitle="暂无计划订单"
              emptyText="当前运算没有计划订单；可切换计划层级或重新运算。"
            >
              {(data) => (
                <div style={{ display: 'grid', gap: 10 }}>
                  <DataTable editable={false}
                    title="计划清单"
                    columns={PLAN_COLUMNS}
                    rows={planRows.map(
                      (plan): DataRow => ({
                        id: plan.planId,
                        materialCode: plan.materialCode,
                        materialName: plan.materialName,
                        netRequirement: plan.netRequirement,
                        suggestedQty: plan.suggestedQty,
                        latestOrderDate: plan.latestOrderDate,
                        // 锁定标记并入既有状态列显示（屏规格：列表最多 6 个数据列，
                        // 为布尔加第 7 列不值当；详情抽屉另有独立条目）
                        status:
                          plan.locked === true
                            ? `${PLAN_STATUS_LABEL[plan.status]} · 已锁定`
                            : PLAN_STATUS_LABEL[plan.status],
                      }),
                    )}
                    onSelectionChange={(ids) => {
                      const hit = planRows.find((plan) => plan.planId === ids[0]);
                      if (hit) setDetailPlan(hit);
                    }}
                  />
                  <Pagination
                    page={data.page}
                    pageSize={data.pageSize}
                    total={data.total}
                    onPageChange={setPage}
                    onPageSizeChange={setPageSize}
                  />
                </div>
              )}
            </DataState>
          </CardContent>
        </Card>
      ),
    },
    {
      key: 'grid',
      label: '需求计算表',
      render: () => (
        <Card>
          <CardHeader
            title="需求计算表"
            description="展示毛需求到净需求的六项计算；预测按周桶下发时在日视图均摊展示。"
            action={
              <SegmentedControl<GridBucket>
                options={[
                  { value: 'day', label: '日' },
                  { value: 'week', label: '周' },
                  { value: 'month', label: '月' },
                ]}
                value={bucket}
                onChange={setBucket}
                aria-label="粒度"
              />
            }
          />
          <CardContent>
            {exportBar('grid')}
            {detailPlan === null ? (
              <EmptyState
                title="未选择计划行"
                text="请先在「计划清单」页签选中一行，再查看其需求计算表。"
              />
            ) : (
              <DataState
                state={grid}
                emptyTitle="暂无需求计算表"
                emptyText="该计划行没有需求计算数据。"
              >
                {(data) =>
                  data ? (
                    <div style={{ display: 'grid', gap: 12 }}>
                      <DataTable editable={false}
                        title="需求计算表"
                        columns={[
                          { key: 'row', label: '计算行', type: 'title' },
                          ...data.columns.map((col): DataColumn => ({ key: col, label: col, type: 'number' })),
                        ]}
                        rows={[
                          ...REQUIREMENT_ROW_ORDER.map((rowKey): DataRow => {
                            const values = data.rows[rowKey] ?? [];
                            const row: DataRow = { id: rowKey, row: REQUIREMENT_ROW_LABEL[rowKey] };
                            data.columns.forEach((col, index) => {
                              row[col] = values[index] ?? 0;
                            });
                            return row;
                          }),
                          /*
                           * doc 37 · A-2：本期合并量（PRD 5.7.2「使合并过程可见」）。
                           * 关闭期间批量时后端仍返回一个全期组，界面把该行标注为「关闭」而不是藏起来
                           * ——用户得能看出「这一列没有合并，是因为没开」。
                           */
                          ...(data.periodMerge
                            ? [
                                {
                                  id: 'period-merge',
                                  row: `本期合并量（${data.periodMerge.basisLabel}${data.periodMerge.enabled ? '' : ' · 未启用'}${
                                    (data.periodMerge.unmappedQty ?? 0) > 0
                                      ? ` · 另有 ${String(data.periodMerge.unmappedQty)} 在本表列宽外`
                                      : ''
                                  })`,
                                  ...Object.fromEntries(
                                    data.periodMerge.cells.map((value, index) => [
                                      data.columns[index] as string,
                                      value,
                                    ]),
                                  ),
                                } as DataRow,
                              ]
                            : []),
                        ]}
                      />
                      {/*
                        * doc 33 · A-4：冲销过程行（PRD 5.7.2）。
                        * 没有冲销发生时不渲染（不摆一张空表冒充「看过」）；
                        * 有跨桶行时明确标出「靠冲销窗口成立」，让假缺料的成因在屏上可读。
                        */}
                      {(data.offsetRows?.length ?? 0) > 0 ? (
                        <DataTable editable={false}
                          title="冲销过程"
                          columns={[
                            { key: 'orderNo', label: '销售订单', type: 'title' },
                            { key: 'deliveryDate', label: '交付日', type: 'text' },
                            { key: 'bucket', label: '预测周桶', type: 'text' },
                            { key: 'qty', label: '冲销量', type: 'number' },
                            { key: 'direction', label: '方向', type: 'text' },
                          ]}
                          rows={data.offsetRows!.map((row): DataRow => ({
                            id: row.detailId,
                            orderNo: row.orderNo ?? row.orderLineId,
                            deliveryDate: row.deliveryDate ?? '—',
                            bucket: row.forecastWeekBucketStart ?? '—',
                            qty: row.qty,
                            direction: OFFSET_DIRECTION_LABEL[row.direction] + (row.crossBucket ? '（跨桶）' : ''),
                          }))}
                        />
                      ) : null}
                      {/* item 9 · 第 4 项：独立需求 / 上游展开两类来源分列展示（纯展示增量，不改数值） */}
                      <PlanSourceBreakdown
                        gridSources={data.sources ?? []}
                        contributions={contributions.data}
                        demandDate={detailPlan?.demandDate ?? null}
                        sourceUnavailable={contributions.error !== null || contributions.unavailable}
                      />
                    </div>
                  ) : (
                    <EmptyState title="暂无数据" text="当前计划行没有需求计算表。" />
                  )
                }
              </DataState>
            )}
          </CardContent>
        </Card>
      ),
    },
    {
      key: 'kitting',
      label: '齐套与缺口',
      render: () => (
        <Card>
          <CardHeader
            title="齐套与缺口"
            description="缺口逐层向上汇总到成品；数值只来自本次运算快照，不做二次估算。"
          />
          <CardContent>
            {exportBar('kitting')}
            <DataState
              state={kitting}
              hasData={(data) => data.length > 0}
              emptyTitle="暂无齐套结果"
              emptyText="当前运算没有齐套结果。"
            >
              {(data) => (
                <DataTable editable={false}
                  title="齐套与缺口"
                  columns={KITTING_COLUMNS}
                  rows={data.map(
                    (row): DataRow => ({
                      id: row.kittingId,
                      materialId: planMaterialLabel(row.materialId),
                      demandQty: row.demandQty,
                      supplyQty: row.supplyQty,
                      shortageQty: row.shortageQty,
                      shortageDemandDate: row.shortageDemandDate ?? '—',
                      affectedParentMaterialId: row.affectedParentMaterialId ? planMaterialLabel(row.affectedParentMaterialId) : '—',
                    }),
                  )}
                />
              )}
            </DataState>
          </CardContent>
        </Card>
      ),
    },
    {
      key: 'batches',
      label: '供应批次追溯',
      render: () => (
        <Card>
          <CardHeader
            title="供应批次追溯"
            description="批次数量合计应与该行预计入库一致。"
            action={
              <Select
                aria-label="追溯物料"
                placeholder="选择物料"
                value={traceMaterialId || null}
                options={(plans.data?.items ?? []).map((plan) => ({
                  value: plan.materialId,
                  label: `${plan.materialCode} · ${plan.materialName}`,
                }))}
                onChange={(value) => setTraceMaterialId(value)}
              />
            }
          />
          <CardContent>
            {exportBar('batches')}
            {traceMaterialId === '' ? (
              <EmptyState title="未选择物料" text="请选择要追溯的物料。" />
            ) : (
              <DataState
                state={trace}
                emptyTitle="暂无供应批次"
                emptyText="该物料没有供应批次记录。"
              >
                {(data) => {
                  if (!data) return <EmptyState title="暂无数据" text="该物料没有供应批次。" />;
                  const sum = data.batches.reduce((acc, batch) => acc + batch.qty, 0);
                  const matched = sum === data.inTransit;
                  return (
                    <div style={{ display: 'grid', gap: 10 }}>
                      {/* ⑦ 批次数量之和必须等于该行预计入库 */}
                      <Badge tone={matched ? 'success' : 'danger'}>
                        {matched
                          ? `批次合计 ${sum} = 预计入库 ${data.inTransit}`
                          : `批次合计 ${sum} ≠ 预计入库 ${data.inTransit}`}
                      </Badge>
                      <DataTable editable={false}
                        title="供应批次"
                        columns={BATCH_COLUMNS}
                        rows={data.batches.map(
                          (batch): DataRow => ({
                            id: batch.batchId,
                            batchNo: batch.batchNo,
                            supplyType: SUPPLY_TYPE_LABEL[batch.supplyType],
                            qty: batch.qty,
                            expectedDate: batch.expectedDate ?? '—',
                            sourceDocNo: batch.sourceDocNo ?? '—',
                          }),
                        )}
                      />
                    </div>
                  );
                }}
              </DataState>
            )}
          </CardContent>
        </Card>
      ),
    },
    {
      key: 'issues',
      label: '问题诊断',
      render: () => (
        <Card>
          <CardHeader title="问题诊断" description="问题诊断仅供查看，不提供审批或忽略操作。" />
          <CardContent>
            {exportBar('issues')}
            <DataState
              state={issues}
              hasData={(data) => data.length > 0}
              emptyTitle="暂无问题"
              emptyText="当前运算没有问题记录。"
            >
              {(data) => (
                <DataTable editable={false}
                  title="问题诊断"
                  columns={ISSUE_COLUMNS}
                  rows={data.map(
                    (issue): DataRow => ({
                      id: issue.issueId,
                      issueCode: issue.issueCode,
                      severity: ISSUE_SEVERITY_LABEL[issue.severity],
                      materialId: planMaterialLabel(issue.materialId),
                      demandQty: issue.demandQty,
                      path: issuePathLabel(issue.path),
                      message: issue.message,
                    }),
                  )}
                />
              )}
            </DataState>
          </CardContent>
        </Card>
      ),
    },
    {
      /*
       * doc 40 · A-3：例外工作台（PRD 5.7.6）。与「问题诊断」页签的分工：
       * 问题诊断回答「这一轮算出了什么毛病」（5.7.5，只展示、不处置），
       * 本页回答「今天按码先处置哪一批」——按码筛选 + 批量处置，动作全部复用 6.1 既有动作。
       */
      key: 'exceptions',
      label: '例外工作台',
      render: () => {
        const codeTable = exceptions.data?.codeTable ?? [];
        const selectedDefinition =
          exceptionCode === 'all' ? null : codeTable.find((item: ExceptionCodeDefinition) => item.code === exceptionCode) ?? null;
        const reserved = exceptions.data?.reservedCodes ?? [];
        return (
          <Card>
            <CardHeader
              title="例外工作台"
              description="按例外码筛选这次运算的待处置行，勾选后可批量执行既有处置动作（提交确认 / 确认 / 驳回 / 作废 / 强制关闭）。"
              action={
                <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                  <Select
                    label="例外码"
                    options={[
                      { value: 'all', label: `全部（${String(exceptionRows.length)}）` },
                      ...codeTable.map((item: ExceptionCodeDefinition) => ({
                        value: item.code,
                        label: `${item.code} ${item.label}（${String(exceptions.data?.counts[item.code] ?? 0)}）`,
                      })),
                    ]}
                    value={exceptionCode}
                    onChange={(value) => {
                      setExceptionCode(value as 'all' | ExceptionCodeId);
                      // 换筛选就清空勾选：不然「已选 3 行」会把看不见也算进去（静默处置是最坏结果）
                      setExceptionSelected([]);
                    }}
                  />
                  <SegmentedControl<'all' | PlanIssue['severity']>
                    options={[
                      { value: 'all', label: '全部级别' },
                      { value: 'high', label: ISSUE_SEVERITY_LABEL.high },
                      { value: 'medium', label: ISSUE_SEVERITY_LABEL.medium },
                      { value: 'low', label: ISSUE_SEVERITY_LABEL.low },
                    ]}
                    value={exceptionSeverity}
                    onChange={(value) => {
                      setExceptionSeverity(value);
                      setExceptionSelected([]);
                    }}
                    aria-label="例外级别"
                  />
                </div>
              }
            />
            <CardContent>
            {exportBar('exceptions')}
            {exceptions.data === null ? (
                <EmptyState
                  title="例外数据暂不可用"
                  text="当前部署没有提供运算例外的查询能力，例外工作台无数据可读；「问题诊断」页签不受影响。"
                />
              ) : (
                <DataState
                  state={exceptions}
                  hasData={(data) => (data?.rows.length ?? 0) > 0}
                  emptyTitle="这次运算没有命中例外码"
                  emptyText="当前快照的九条例外码均未命中；如需看运算本身的问题，切回「问题诊断」页签。"
                >
                  {(data) =>
                    data === null ? null : (
                      <div style={{ display: 'grid', gap: 10 }}>
                      <p className="mrp-readonly-hint" role="note">
                        {selectedDefinition === null
                          ? `例外码共 ${String(codeTable.length)} 条；${reserved.length > 0 ? `其中 ${reserved.join(' / ')} 是预留码，等对应能力上线才会出现。` : ''}`
                          : `${selectedDefinition.code} ${selectedDefinition.label}｜触发条件：${selectedDefinition.trigger}｜建议动作：${selectedDefinition.action}｜落点屏：${selectedDefinition.screen}`}
                        {data.previousRun === null
                          ? ' 没有可对比的上一次运算，「提前 / 延后」这两条例外暂时给不出结果。'
                          : ` 「提前 / 延后」与上一次运算 ${data.previousRun.runId}（${data.previousRun.snapshotDate}）比对得出。`}
                      </p>
                      {data.notes.length > 0 ? (
                        <p className="mrp-readonly-hint" role="note">
                          {data.notes.join(' ')}
                        </p>
                      ) : null}
                      <DataTable editable={false}
                        title="例外队列"
                        columns={EXCEPTION_COLUMNS}
                        rows={exceptionVisible.map(
                          (row, index): DataRow => ({
                            id: `${row.code}|${row.planId ?? row.materialId}|${String(index)}`,
                            code: `${row.code} ${row.label}`,
                            severity: ISSUE_SEVERITY_LABEL[row.severity],
                            materialCode: row.materialCode,
                            planLabel:
                              row.planId === null
                                ? '无关联计划'
                                : row.locked === true
                                  ? `${row.planId} · 已锁定`
                                  : row.planId,
                            qty: row.qty ?? '—',
                            basis: row.basis,
                          }),
                        )}
                        onSelectionChange={(ids) => setExceptionSelected(ids)}
                      />
                      <ExceptionWorkbenchActions
                        selectedCount={exceptionSelected.length}
                        actions={exceptionActionList}
                        permissions={permissions}
                        hasPlanExecution={hasPlanExecution}
                        busyAction={busyAction}
                        reason={exceptionReason}
                        skipped={exceptionSkipped}
                        unlockCount={exceptionUnlockCount}
                        canLock={(permissions ?? []).includes('trigger-run')}
                        onReasonChange={setExceptionReason}
                        onRun={(action) => void handleBatchException(action)}
                        onUnlock={() => void handleBatchUnlock()}
                      />
                    </div>
                  )}
                </DataState>
              )}
            </CardContent>
          </Card>
        );
      },
    },
  ];

  return (
    <div className="mrp-page">
      <PageHeader
        title="计划结果"
        subtitle="四层计划清单、需求计算与齐套追溯"
        actions={
          detailPlan ? (
            <PlanLifecycleActions
              detailPlan={detailPlan}
              isApprover={isApprover}
              permissions={permissions}
              hasPlanExecution={hasPlanExecution}
              busyAction={busyAction}
              actionReason={actionReason}
              changeQty={changeQty}
              forceCloseReason={forceCloseReason}
              onActionReasonChange={setActionReason}
              onChangeQtyChange={setChangeQty}
              onForceCloseReasonChange={setForceCloseReason}
              onSubmit={(id) => void handleSubmit(id)}
              onConfirm={(id) => void handleConfirm(id)}
              onReject={(id) => void handleReject(id)}
              onVoid={(id) => void handleVoid(id)}
              onRelease={(id) => void handleRelease(id)}
              onChange={(id) => void handleChange(id)}
              onForceClose={(id) => void handleForceClose(id)}
              onLock={(id, locked) => void handleLock(id, locked)}
            />
          ) : null
        }
      />

      {/*
       * docs/95：无 `plan-execution` → 页内版本门禁说明（与导航同一视觉语言），只读列表与详情不受影响。
       * doc 42 · O4b：这条说明**只在缺执行档位时出现**，正文已写明驳回 / 作废不受该限制，
       * 免得标准版用户以为整页动作都不可用（措辞机检见 `planExecutionGate.test.ts` ②）。
       */}
      {planExecutionGated ? (
        <div
          className="mrp-edition-gate mrp-plan-execution-gate"
          role="note"
          data-gated={PLAN_EXECUTION_FEATURE}
          data-feature={PLAN_EXECUTION_FEATURE}
        >
          <span className="mrp-topbar__sub is-locked">
            {PLAN_EXECUTION_GATE_LABEL}
            <em className="mrp-topbar__sub-tag">{EDITION_TAG_ENTERPRISE}</em>
          </span>
          <p className="mrp-readonly-hint">{PLAN_EXECUTION_GATE_HINT}</p>
        </div>
      ) : null}

      {/* docs/95：接口仍返回 403 时经 CreateFormError → LicenseErrorState 漏斗，不退化空态或通用报错 */}
      <CreateFormError error={actionError} />
      {actionMessage ? (
        <p role="alert" className="mrp-page__subtitle">
          {actionMessage}
        </p>
      ) : null}

      <TabbedSections<PlanTabKey>
        tabs={tabs}
        value={tab}
        onChange={onTabChange}
        ariaLabel="计划结果页签"
      />

      {/* ② 其余字段进详情抽屉；③ 风险码中文标签；④ 采购层建议供应商空值标记 */}
      <DetailDrawer
        open={detailPlan !== null}
        title={detailPlan ? `${detailPlan.materialCode} · ${detailPlan.materialName}` : ''}
        subtitle={detailPlan ? PLAN_TYPE_LABEL[detailPlan.planType] : undefined}
        width="wide"
        onClose={() => setDetailPlan(null)}
        items={
          detailPlan
            ? [
                { label: '计划层级', value: String(detailPlan.planLevel) },
                { label: '毛需求', value: String(detailPlan.grossRequirement) },
                { label: '即时库存', value: String(detailPlan.onHand) },
                { label: '预计入库', value: String(detailPlan.inTransit) },
                { label: '已分配', value: String(detailPlan.allocated) },
                { label: '净需求', value: String(detailPlan.netRequirement) },
                { label: '安全库存', value: String(detailPlan.safetyStock) },
                { label: '建议量', value: String(detailPlan.suggestedQty) },
                { label: '取整依据', value: detailPlan.roundingBasis },
                /*
                 * doc 38 §3（裁决③）：本行提前期依据 = 固定 X（+ 行级偏置 Y）。
                 * 落在**详情抽屉**而不是列表列——屏规格全局约定「列表最多 6 个数据列，其余进详情抽屉」
                 * （`bhmrp-screens/screens.prd.json` note），为一条文字依据破例加第 7 列不值当。
                 * 历史运算（迁移 0022 之前）没有留痕，如实显示「未记录」，不回填推断值。
                 */
                {
                  label: '提前期依据',
                  value: detailPlan.schedulingBasis ?? '未记录（历史运算，迁移 0022 之前无留痕）',
                },
                { label: '需求日', value: detailPlan.demandDate },
                { label: '最晚下单日', value: detailPlan.latestOrderDate },
                {
                  label: '建议供应商',
                  value: detailPlan.suggestedSupplierId ? '已指定（见供应商档案）' : '（未维护）',
                },
                { label: '风险', value: riskLabel(detailPlan.riskCode) },
                { label: '状态', value: PLAN_STATUS_LABEL[detailPlan.status] },
                /*
                 * doc 41 · A-5：锁定态与状态正交（不进 6.1 五值枚举），故单列一条。
                 * 锁定人与时间**不补列**（本批按裁决只落一个布尔），要追「谁在何时锁的」看审计
                 * （`plan-lock` / `plan-unlock`，MRP-22 审计日志屏）。
                 */
                {
                  label: '建议锁定',
                  value:
                    detailPlan.locked === true
                      ? `${lockIneffectiveReason(detailPlan) === null
                          ? '已锁定（后续重算保留本行的建议量与日期，冲突时产「锁定建议与重算冲突」例外；锁定人与时间见审计日志）'
                          : `已锁定，但${lockIneffectiveReason(detailPlan)}，重算不再读取它作为基准 —— 该标记不会约束下一轮运算（见审计日志）`}`
                      : '未锁定（重算按这次结果覆盖）',
                },
                { label: '版本', value: String(detailPlan.version) },
              ]
            : undefined
        }
      >
        {/*
         * doc 49 · A-7：面板抽到 `availabilityPanel.tsx`，理由与 `PlanSourceBreakdown` 同例
         * ——抽屉只在点开时渲染，混在屏组件里就没法静态渲染验收。
         * 未取到 / 取数失败时面板不给数字（不拿 0 或空日期冒充结论），承诺日算不出时
         * 原样念服务端的原因串。
         */}
        {detailPlan ? (
          <AvailabilityPanel
            data={availability.data ?? null}
            loading={availability.loading === true}
            error={availability.error ? availability.error.message : null}
            unavailable={typeof plansApi.getAvailability !== 'function'}
            allocation={allocation.data ?? null}
            allocationError={allocation.error ? allocation.error.message : null}
          />
        ) : null}
      </DetailDrawer>
    </div>
  );
}
