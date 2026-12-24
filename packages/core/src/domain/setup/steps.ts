/**
 * 引导步骤定义与状态机 —— PRD 5.1 / R-08。
 *
 * 阶段一 7 步两条线共用（`shared/mod_setup_a.md`）；阶段二按产品线分叉（MRP 2 步 / 滚动 3 步）。
 * RS-03：步骤定义支持「产品线」维度。
 */
import type { ProductLine } from '../licensing/ports';

export type SetupPhase = 'phase-1' | 'phase-2' | 'completed';

export type StepStatus = 'not-started' | 'in-progress' | 'completed' | 'needs-review' | 'failed';

export interface SetupStepDefinition {
  readonly stepId: string;
  readonly title: string;
  readonly description: string;
  readonly phase: 'phase-1' | 'phase-2';
  /** RS-03：`both` 表示两条线共用 */
  readonly productLine: ProductLine | 'both';
  /** 前置步骤；全部完成才允许进入本步 */
  readonly prerequisites: readonly string[];
  /** 阻断项未清零不允许进入下一步 */
  readonly blockingItems: readonly string[];
  readonly completionCriteria: string;
}

/** 引导版本：步骤定义变更时升版 */
export const SETUP_VERSION = '2026.12.1';

/** 阶段一 7 步（两条线共用） */
const PHASE1_STEPS: readonly SetupStepDefinition[] = [
  {
    stepId: 'setup-progress',
    title: '引导进度与断点续做',
    description: '创建引导进度并从第一步开始；中途退出后按定位规则落回断点。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: [],
    blockingItems: [],
    completionCriteria: '引导进度记录已创建。',
  },
  {
    stepId: 'org-init',
    title: '组织与账套初始化',
    description: '维护组织编码与名称、时区、界面语言、默认日历。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: ['setup-progress'],
    blockingItems: ['组织编码唯一', '默认日历已配置'],
    completionCriteria: '组织档案、时区基准、默认日历已保存。',
  },
  {
    stepId: 'masterdata-source',
    title: '主数据来源选择',
    description: '个人版为示例数据或导入模板；企业版为 ERP 同步或导入模板。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: ['org-init'],
    blockingItems: ['示例数据与真实数据混存需二次确认'],
    completionCriteria: '来源类型已记录。',
  },
  {
    stepId: 'sample-data-load',
    title: '示例数据载入',
    description: '后台批量写入物料、BOM、供应商、客户、预测、销售订单、库存快照、在途与在制，全部带示例标记。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: ['masterdata-source'],
    blockingItems: [],
    completionCriteria: '载入任务成功，按编码去重保证重试幂等。',
  },
  {
    stepId: 'masterdata-validate',
    title: '主数据就绪校验',
    description: '校验物料编码唯一、单位一致、提前期非负、BOM 无循环引用、BOM 版本生效期完整、供应商状态为合作中。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: ['sample-data-load'],
    blockingItems: ['阻断项必须清零才能进入下一步'],
    completionCriteria: '校验报告阻断项为零。',
  },
  {
    stepId: 'demand-supply-ready',
    title: '需求与供应就绪',
    description: '校验至少存在一条需求与一份库存快照，引用完整。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: ['masterdata-validate'],
    blockingItems: ['需求与供应均非空且引用完整'],
    completionCriteria: '需求条数、订单条数、预测批次数、库存快照号均已记录且非空。',
  },
  {
    stepId: 'phase1-review',
    title: '就绪复核与阶段完成',
    description: '汇总前六步完成状态；全部达标后标记阶段一完成并进入阶段二。',
    phase: 'phase-1',
    productLine: 'both',
    prerequisites: ['demand-supply-ready'],
    blockingItems: [],
    completionCriteria: '前六步全部已完成。',
  },
];

/** 阶段二 · MRP 线 2 步 */
const PHASE2_MRP_STEPS: readonly SetupStepDefinition[] = [
  {
    stepId: 'first-run',
    title: '首次运算引导',
    description: '确认运算参数摘要，触发运算任务并在引导内展示阶段进度。',
    phase: 'phase-2',
    productLine: 'mrp',
    prerequisites: ['phase1-review'],
    blockingItems: [],
    completionCriteria: '运算任务完成并产出计划订单行数。',
  },
  {
    stepId: 'result-tour',
    title: '看懂结果与引导完成',
    description: '按四层计划清单、需求计算表、齐套缺口三块依次导览。',
    phase: 'phase-2',
    productLine: 'mrp',
    prerequisites: ['first-run'],
    blockingItems: [],
    completionCriteria: '三个导览块全部已读。',
  },
];

/** 阶段二 · 滚动线 3 步（本轮不建，仅为 RS-03 预留分叉能力） */
const PHASE2_ROLLING_STEPS: readonly SetupStepDefinition[] = [
  {
    stepId: 'first-run',
    title: '首次运算引导',
    description: '滚动线首次运算。',
    phase: 'phase-2',
    productLine: 'rolling',
    prerequisites: ['phase1-review'],
    blockingItems: [],
    completionCriteria: '运算任务完成。',
  },
  {
    stepId: 'second-run-attribution',
    title: '第二次运算与差异归因',
    description: '滚动线比 MRP 多一步。',
    phase: 'phase-2',
    productLine: 'rolling',
    prerequisites: ['first-run'],
    blockingItems: [],
    completionCriteria: '差异归因结果已产出。',
  },
  {
    stepId: 'result-tour',
    title: '看懂结果与引导完成',
    description: '结果导览。',
    phase: 'phase-2',
    productLine: 'rolling',
    prerequisites: ['second-run-attribution'],
    blockingItems: [],
    completionCriteria: '导览块全部已读。',
  },
];

/** 按产品线取步骤定义（RS-03） */
export function stepsFor(line: ProductLine): readonly SetupStepDefinition[] {
  const phase2 = line === 'mrp' ? PHASE2_MRP_STEPS : PHASE2_ROLLING_STEPS;
  return [...PHASE1_STEPS, ...phase2];
}

export function findStep(
  line: ProductLine,
  stepId: string,
): SetupStepDefinition | undefined {
  return stepsFor(line).find((step) => step.stepId === stepId);
}

/** 某步骤的全部下游步骤（用于回退降级） */
export function downstreamOf(line: ProductLine, stepId: string): readonly string[] {
  const all = stepsFor(line);
  const result = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of all) {
      if (result.has(step.stepId)) continue;
      if (step.prerequisites.some((p) => p === stepId || result.has(p))) {
        result.add(step.stepId);
        changed = true;
      }
    }
  }
  return [...result];
}
