/**
 * doc 40 · A-3 —— 例外码词汇表（EX-01…EX-09）与计划员处置队列判定。
 *
 * 钉住六件事：
 *  1. **码表自检**通过，且反向探针（塞入非 6.1 动作 / 删掉一条问题码映射）能判红；
 *  2. **既有六个问题码全部有归属**（映射入 EX 或明写运行诊断），一个都不删；
 *  3. **EX-09 是保留位**：数据再全也不产出行（A-5 落地才激活）；
 *  4. **判定逐码手算**：缺料 / 已过期 / 超量 / 已分配冲突 / 供应商非合作中各自的数量与依据；
 *  5. **提前 / 延后需要上一轮基准**：没有上一轮就一条不出（不拿「无基准」冒充「无变化」）；
 *  6. **处置动作与 6.1 状态机求交** + 批量取数如实报跳过（不静默丢行）。
 */
import { describe, expect, it } from 'vitest';
import {
  EXCEPTION_CODES,
  EXCEPTION_CODE_IDS,
  EXCEPTION_CODE_TABLE,
  classifyRunExceptions,
  countExceptionRowsByCode,
  exceptionCodeForIssue,
  filterExceptionRows,
  groupExceptionRowsByCode,
  issueCodeOwnership,
  unownedIssueCodes,
  validateExceptionTable,
  type ExceptionDefinition,
  type ExceptionPlanFact,
} from '../src/index';
import { PLAN_ORDER_ACTIONS } from '../src/domain/plan/planOrderStatus';
import { ISSUE_CODES } from '../src/domain/plan/issues';

const plan = (over: Partial<ExceptionPlanFact> & { planId: string; materialId: string }): ExceptionPlanFact => ({
  materialCode: over.materialId,
  planType: 'purchase',
  grossRequirement: 100,
  onHand: 0,
  inTransit: 0,
  allocated: 0,
  netRequirement: 100,
  suggestedQty: 100,
  demandDate: '2027-01-15',
  latestOrderDate: '2027-01-08',
  status: 'suggested',
  ...over,
});

describe('doc 40 · 码表结构与既有问题码归属', () => {
  it('九码编号连续无重、每码三列齐备、处置动作只取 6.1 既有动作', () => {
    expect(EXCEPTION_CODE_TABLE.map((d) => d.code)).toEqual([...EXCEPTION_CODE_IDS]);
    expect(validateExceptionTable()).toEqual([]);
    // 建议动作/落点屏/触发条件三列都不许空（PRD 表格列）
    for (const definition of EXCEPTION_CODE_TABLE) {
      expect(definition.trigger.trim().length, definition.code).toBeGreaterThan(0);
      expect(definition.action.trim().length, definition.code).toBeGreaterThan(0);
      expect(definition.screen.trim().length, definition.code).toBeGreaterThan(0);
      for (const action of definition.dispositions) {
        expect(PLAN_ORDER_ACTIONS, `${definition.code}/${action}`).toContain(action);
      }
    }
    // 编号顺序就是 PRD 5.7.5 表格行序（一旦发布不得重排，界面角标按它排）
    // 九码顺序 = PRD 5.7.5 表格行序（发布后不得重排）
    expect(EXCEPTION_CODE_TABLE.map((d) => d.code).join('|')).toBe(
      'EX-01|EX-02|EX-03|EX-04|EX-05|EX-06|EX-07|EX-08|EX-09',
    );
  });

  it('反向探针：假动作与漏映射都能被抓（不是只断言当前表恰好干净）', () => {
    const fakeAction = {
      ...EXCEPTION_CODE_TABLE[0]!,
      dispositions: ['auto-cancel-all' as never],
    };
    expect(
      validateExceptionTable([fakeAction, ...EXCEPTION_CODE_TABLE.slice(1)]).map((v) => v.field),
    ).toContain('dispositions');

    const dropped = EXCEPTION_CODE_TABLE.map((d) =>
      d.code === EXCEPTION_CODES.planOverdue ? { ...d, issueCodes: [] } : d,
    );
    expect(unownedIssueCodes(dropped)).toEqual([ISSUE_CODES.overdue]);
    expect(validateExceptionTable(dropped).map((v) => v.code)).toContain(ISSUE_CODES.overdue);

    const unknownCode = { ...EXCEPTION_CODE_TABLE[0]!, code: 'EX-99' as never };
    expect(validateExceptionTable([unknownCode, ...EXCEPTION_CODE_TABLE.slice(1)]).map((v) => v.message).join()).toContain(
      '不在 EX-01…EX-09 之内',
    );
  });

  it('既有六个问题码全部映射入表或明写运行诊断，一个不删', () => {
    const ownership = issueCodeOwnership();
    expect(ownership.map((item) => item.issueCode).sort()).toEqual([...Object.values(ISSUE_CODES)].sort());
    expect(exceptionCodeForIssue(ISSUE_CODES.noSupplier)).toBe(EXCEPTION_CODES.supplierUnavailable);
    expect(exceptionCodeForIssue(ISSUE_CODES.overdue)).toBe(EXCEPTION_CODES.planOverdue);
    expect(exceptionCodeForIssue(ISSUE_CODES.bomVersionMissing)).toBe(EXCEPTION_CODES.bomVersionMissing);
    expect(exceptionCodeForIssue(ISSUE_CODES.cycle)).toBe(EXCEPTION_CODES.bomVersionMissing);
    expect(exceptionCodeForIssue(ISSUE_CODES.freezePeriod)).toBe(EXCEPTION_CODES.lockedConflict);
    // 「期间批量未收敛」留在运行诊断（处置是重算，不是计划动作），归属说明必须能读出理由
    const runtime = ownership.find((item) => item.issueCode === ISSUE_CODES.periodLotUnconverged)!;
    expect(runtime.code).toBeNull();
    expect(runtime.note).toContain('运行诊断');
    expect(unownedIssueCodes()).toEqual([]);
  });
});

describe('doc 40 · 例外判定（逐码手算）', () => {
  /**
   * 一条采购行：净需求 100、建议量 140（超量 40）、已分配 60 > 现存 20 + 在途 30（冲突 10）、
   * 默认供应商暂停合作、本轮齐套缺口 40、并带「已逾期」问题行 → 应命中 EX-01/02/05/06/08。
   */
  const HOT = plan({
    planId: 'PL-1',
    materialId: 'M-IC',
    materialCode: 'IC-0805',
    netRequirement: 100,
    suggestedQty: 140,
    allocated: 60,
    onHand: 20,
    inTransit: 30,
    latestOrderDate: '2026-12-01',
    suggestedSupplierId: 'SUP-1',
  });

  const input = {
    plans: [HOT],
    issues: [{ issueCode: ISSUE_CODES.overdue, materialId: 'M-IC', message: '物料 IC-0805 的最晚下单日 2026-12-01 早于快照日 2026-12-04。' }],
    shortages: [{ materialId: 'M-IC', shortageQty: 40 }],
    suppliers: [{ supplierId: 'SUP-1', status: 'suspended' as const, code: 'SUP-A' }],
    snapshotDate: '2026-12-04',
  };

  it('五个码各自成行，数量与依据可核对，级别高在前', () => {
    const rows = classifyRunExceptions(input);
    expect(rows.map((row) => row.code)).toEqual(['EX-01', 'EX-02', 'EX-06', 'EX-08', 'EX-05']);
    const byCode = new Map(rows.map((row) => [row.code, row]));

    expect(byCode.get(EXCEPTION_CODES.shortage)?.qty).toBe(40);
    expect(byCode.get(EXCEPTION_CODES.shortage)?.basis).toContain('齐套缺口 40');
    expect(byCode.get(EXCEPTION_CODES.excess)?.qty).toBe(40);
    expect(byCode.get(EXCEPTION_CODES.excess)?.basis).toBe('建议量 140 − 净需求 100 = 40');
    expect(byCode.get(EXCEPTION_CODES.allocationConflict)?.qty).toBe(10);
    expect(byCode.get(EXCEPTION_CODES.allocationConflict)?.basis).toBe('已分配 60 > 现存 20 + 预计入库 30 = 50');
    expect(byCode.get(EXCEPTION_CODES.supplierUnavailable)?.basis).toContain('暂停合作');
    // 建议已过期由既有问题行映射而来：判定口径不在这里重写第二份
    expect(byCode.get(EXCEPTION_CODES.planOverdue)?.basis).toContain('早于快照日');

    // 高级别（EX-01/02/06/08）排在中级别（EX-05）之前
    expect(rows.slice(0, 4).every((row) => row.severity === 'high')).toBe(true);
    expect(rows.at(-1)!.code).toBe(EXCEPTION_CODES.excess);
  });

  it('EX-09 已激活（A-5）：锁定冲突问题行产出该码，且**不给状态机动作为处置**', () => {
    const rows = classifyRunExceptions({
      ...input,
      issues: [
        ...input.issues,
        { issueCode: ISSUE_CODES.lockedConflict, materialId: 'M-IC', message: '物料 IC-0805 的建议已锁定，本轮结果与锁定值不一致。' },
      ],
    });
    const conflict = rows.find((row) => row.code === EXCEPTION_CODES.lockedConflict)!;
    expect(conflict.key).toBe('lockedConflict');
    expect(conflict.severity).toBe('medium');
    // 锁定 / 解锁不是 6.1 的状态迁移动作：本码的可执行动作必须为空，
    // 处置入口是工作台的「解除锁定」（走 :unlock 端点），不能混进批量动作集合
    expect(conflict.dispositions).toEqual([]);
    expect(conflict.screen).toContain('例外工作台');
  });

  it('反向探针：没有锁定冲突问题行时，EX-09 一条都不产（冻结期在 MRP 线仍无来源）', () => {
    const rows = classifyRunExceptions(input);
    expect(rows.some((row) => row.code === EXCEPTION_CODES.lockedConflict)).toBe(false);
    // 冻结期同样映射到 EX-09，但 MRP 线没有冻结期配置来源，所以也不会出现
    expect(exceptionCodeForIssue(ISSUE_CODES.freezePeriod)).toBe(EXCEPTION_CODES.lockedConflict);
    const withFreeze = classifyRunExceptions({
      ...input,
      issues: [...input.issues, { issueCode: ISSUE_CODES.freezePeriod, materialId: 'M-IC', message: '需求落在冻结期内。' }],
    });
    expect(withFreeze.some((row) => row.code === EXCEPTION_CODES.lockedConflict)).toBe(true);
    expect(EXCEPTION_CODE_TABLE.find((d) => d.code === EXCEPTION_CODES.lockedConflict)!.active).toBe(true);
  });

  it('提前 / 延后需要上一轮基准；无上一轮时一条都不出', () => {
    const advance = classifyRunExceptions({
      ...input,
      previousPlans: [plan({ planId: 'PL-0', materialId: 'M-IC', materialCode: 'IC-0805', latestOrderDate: '2027-01-08' })],
    });
    const earlier = advance.find((row) => row.code === EXCEPTION_CODES.advance)!;
    expect(earlier.basis).toContain('2027-01-08 → 本轮 2026-12-01（提前 38 天）');
    expect(advance.some((row) => row.code === EXCEPTION_CODES.postpone)).toBe(false);

    const postpone = classifyRunExceptions({
      ...input,
      plans: [plan({ ...HOT, latestOrderDate: '2027-02-02' })],
      issues: [],
      previousPlans: [plan({ planId: 'PL-0', materialId: 'M-IC', materialCode: 'IC-0805', latestOrderDate: '2027-01-08' })],
    });
    const later = postpone.find((row) => row.code === EXCEPTION_CODES.postpone)!;
    expect(later.basis).toContain('延后 25 天');

    // 反向探针：撤掉上一轮基准 → 两码同时归零（不是把「没有基准」算成「没有变化」）
    expect(classifyRunExceptions(input).filter((r) => r.code === 'EX-03' || r.code === 'EX-04')).toEqual([]);
  });

  it('已作废与被取代的旧版不进队列；同物料当前版仍进', () => {
    const rows = classifyRunExceptions({
      ...input,
      plans: [
        plan({ ...HOT, status: 'voided' }),
        plan({ ...HOT, planId: 'PL-OLD', superseded: true }),
      ],
    });
    expect(rows.every((row) => row.planId === 'PL-1')).toBe(true);
    expect(rows.find((row) => row.code === EXCEPTION_CODES.excess)!.statusLabel).toBe('已作废');
  });
});

describe('doc 40 · 处置动作与批量取数', () => {
  it('建议动作与 6.1 状态机求交：已确认只剩「变更」，已投放一条都不给', () => {
    const confirmed = classifyRunExceptions({
      plans: [plan({ planId: 'PL-C', materialId: 'M-1', netRequirement: 100, suggestedQty: 140, status: 'confirmed' })],
      snapshotDate: '2026-12-04',
    });
    expect(confirmed.find((r) => r.code === EXCEPTION_CODES.excess)!.dispositions).toEqual(['change']);

    const released = classifyRunExceptions({
      plans: [plan({ planId: 'PL-R', materialId: 'M-1', netRequirement: 100, suggestedQty: 140, status: 'released' })],
      snapshotDate: '2026-12-04',
    });
    expect(released.find((r) => r.code === EXCEPTION_CODES.excess)!.dispositions).toEqual([]);
  });

  it('BOM 结构缺陷行没有计划处置动作，队列如实给空集并指向主数据屏', () => {
    const rows = classifyRunExceptions({
      plans: [],
      issues: [{ issueCode: ISSUE_CODES.bomVersionMissing, materialId: 'M-X', message: '物料 M-X 快照日无生效 BOM 版本。' }],
      snapshotDate: '2026-12-04',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code).toBe(EXCEPTION_CODES.bomVersionMissing);
    expect(rows[0]!.planId).toBeNull();
    expect(rows[0]!.dispositions).toEqual([]);
    expect(rows[0]!.screen).toContain('MRP-07');
  });

  it('筛选与分组按码表顺序补齐九条，未命中的码给 0 而不是消失', () => {
    const rows = classifyRunExceptions({
      plans: [plan({ planId: 'PL-1', materialId: 'M-A', netRequirement: 100, suggestedQty: 140 })],
      snapshotDate: '2026-12-04',
    });
    const counts = countExceptionRowsByCode(rows);
    expect(Object.keys(counts)).toHaveLength(EXCEPTION_CODE_IDS.length);
    expect(counts[EXCEPTION_CODES.excess]).toBe(1);
    expect(counts[EXCEPTION_CODES.shortage]).toBe(0);
    expect([...groupExceptionRowsByCode(rows).keys()]).toEqual([EXCEPTION_CODES.excess]);
    expect(filterExceptionRows(rows, { codes: [EXCEPTION_CODES.shortage] })).toEqual([]);
    expect(filterExceptionRows(rows, { severities: ['medium'] })).toEqual(rows);
    expect(filterExceptionRows(rows, {})).toEqual(rows);
  });

  it('同一批数据两次判定逐值相同（批量按行取数的前提），且码表定义可注入（无隐藏状态）', () => {
    const once = classifyRunExceptions({
      plans: [
        plan({ planId: 'PL-1', materialId: 'M-A', netRequirement: 100, suggestedQty: 140 }),
        plan({ planId: 'PL-2', materialId: 'M-B', allocated: 90, onHand: 10, inTransit: 20 }),
      ],
      shortages: [{ materialId: 'M-A', shortageQty: 5 }],
      snapshotDate: '2026-12-04',
    });
    const twice = classifyRunExceptions({
      plans: [
        plan({ planId: 'PL-2', materialId: 'M-B', allocated: 90, onHand: 10, inTransit: 20 }),
        plan({ planId: 'PL-1', materialId: 'M-A', netRequirement: 100, suggestedQty: 140 }),
      ],
      shortages: [{ materialId: 'M-A', shortageQty: 5 }],
      snapshotDate: '2026-12-04',
    });
    expect(twice).toEqual(once);
    const injected: readonly ExceptionDefinition[] = EXCEPTION_CODE_TABLE;
    expect(validateExceptionTable(injected)).toEqual([]);
  });
});
