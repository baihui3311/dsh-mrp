/**
 * M1 · A-3 —— 问题清单领域逻辑单测（PRD 5.7.5 问题诊断 / 10.3 缺版本不静默跳过）。
 *
 * 改造前 `issue` 表已存在，但问题码、级别与「条件必填」规则散落在运算编排里写字符串字面量，
 * `runMrp.ts` 与 `replayRun.ts` **各抄一份**；五个问题码里只有三个真的会被触发。
 * 本文件钉住收口后的唯一一份实现：
 *  1. 五个问题码（PRD 原词）与三个级别（高 / 中 / 低）；
 *  2. 五个构造器的消息**逐字**等于改造前编排里的字面量（输出不变，只是归属换了）；
 *  3. 5.7.5 的条件必填：物料编码 / 需求 / 路径；
 *  4. 「BOM 缺版本」级别取**高**（10.3：缺版本会让齐套缺口漏报）；
 *  5. 「冻结期」在 MRP 线**没有配置来源**，只定义码与构造能力，运算编排不触发；
 *  6. 页面只展示问题、不提供审批或忽略（5.7.5），故**没有**忽略 / 已处理一类状态能力。
 */
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors/codes';
import {
  ISSUE_CODE_LIST,
  ISSUE_CODES,
  ISSUE_SEVERITIES,
  ISSUE_SEVERITY_LABELS,
  ISSUE_SEVERITY_RANK,
  assertIssueValid,
  bomVersionMissingIssue,
  countIssuesBySeverity,
  cycleIssue,
  freezePeriodIssue,
  groupIssuesByCode,
  hasHighSeverityIssue,
  // doc 44 · 建议 #6：两条新码的构造器也纳入校验（此前从没过过校验器）
  lockedConflictIssue,
  makeIssue,
  periodLotUnconvergedIssue,
  noSupplierIssue,
  overdueIssue,
  requiresDemandQty,
  requiresMaterial,
  requiresPath,
  sortIssues,
  validateIssue,
  type Issue,
} from '../src/domain/plan/issues';

const RUN = 'RUN-1';

/* ───────────── 1 · 码表与级别 ───────────── */

describe('问题码与级别（PRD 5.7.5）', () => {
  it('七个问题码用 PRD 原词，前五条不改字', () => {
    // doc 39 追加「期间批量未收敛」：回灌不收敛必须能从问题诊断里看见，而不是被静默截断。
    // doc 41（A-5）追加「锁定建议与重算冲突」：锁定值不被覆盖，但差异必须交给人处置。
    // ⚠️ 前者按 doc 40 §2 留在运行诊断（处置是重算，不是计划动作），后者承接为例外码 EX-09。
    expect([...ISSUE_CODE_LIST]).toEqual([
      '缺少供应商',
      '冻结期',
      '已逾期',
      'BOM 缺版本',
      '循环引用',
      '期间批量未收敛',
      '锁定建议与重算冲突',
    ]);
    expect(ISSUE_CODES).toEqual({
      noSupplier: '缺少供应商',
      freezePeriod: '冻结期',
      overdue: '已逾期',
      bomVersionMissing: 'BOM 缺版本',
      cycle: '循环引用',
      periodLotUnconverged: '期间批量未收敛',
      lockedConflict: '锁定建议与重算冲突',
    });
  });

  it('级别三值（高 / 中 / 低）与排序权重', () => {
    expect([...ISSUE_SEVERITIES]).toEqual(['high', 'medium', 'low']);
    expect(ISSUE_SEVERITY_LABELS).toEqual({ high: '高', medium: '中', low: '低' });
    expect(ISSUE_SEVERITY_RANK.high).toBeLessThan(ISSUE_SEVERITY_RANK.medium);
    expect(ISSUE_SEVERITY_RANK.medium).toBeLessThan(ISSUE_SEVERITY_RANK.low);
  });

  it('全部问题码都与物料相关；数量与路径按码条件必填', () => {
    for (const code of ISSUE_CODE_LIST) expect(requiresMaterial({ issueCode: code }), code).toBe(true);
    expect(requiresMaterial({ issueCode: '随便一个码' })).toBe(false);

    for (const code of [ISSUE_CODES.noSupplier, ISSUE_CODES.overdue, ISSUE_CODES.bomVersionMissing]) {
      expect(requiresDemandQty({ issueCode: code }), code).toBe(true);
    }
    expect(requiresDemandQty({ issueCode: ISSUE_CODES.cycle })).toBe(false);
    expect(requiresDemandQty({ issueCode: ISSUE_CODES.freezePeriod })).toBe(false);

    // 锁定冲突必须带路径（指向那条锁定行），否则计划员不知道值是从哪一行留下来的
    expect(requiresPath({ issueCode: ISSUE_CODES.cycle })).toBe(true);
    for (const code of ISSUE_CODE_LIST.filter((c) => c !== ISSUE_CODES.cycle)) {
      expect(requiresPath({ issueCode: code }), code).toBe(false);
    }
  });

  it('**没有**忽略 / 已处理一类状态能力（5.7.5 页面只展示问题）', () => {
    // 问题行结构里不存在状态字段；这里用结构断言钉住，防止后来者自创
    const issue = noSupplierIssue({
      issueId: 'ISS-1',
      runId: RUN,
      materialId: 'M-1',
      materialCode: 'PCB-A',
      suggestedQty: 10,
    });
    expect(Object.keys(issue).sort()).toEqual([
      'demandQty',
      'issueCode',
      'issueId',
      'materialId',
      'message',
      'path',
      'runId',
      'severity',
    ]);
  });
});

/* ───────────── 2 · 五个构造器（消息与改造前逐字一致） ───────────── */

describe('问题构造器（消息口径唯一一份）', () => {
  it('缺少供应商：高，消息与改造前编排逐字一致', () => {
    const issue = noSupplierIssue({
      issueId: 'ISS-1',
      runId: RUN,
      materialId: 'M-1',
      materialCode: 'PCB-A',
      suggestedQty: 388400,
    });
    expect(issue).toEqual({
      issueId: 'ISS-1',
      runId: RUN,
      issueCode: '缺少供应商',
      severity: 'high',
      materialId: 'M-1',
      demandQty: 388400,
      path: null,
      message: '物料 PCB-A 为采购件但未维护默认供应商。',
    });
    expect(() => assertIssueValid(issue)).not.toThrow();
  });

  it('已逾期：中，消息带最晚下单日与快照日', () => {
    const issue = overdueIssue({
      issueId: 'ISS-2',
      runId: RUN,
      materialId: 'M-2',
      materialCode: 'RES-0603',
      suggestedQty: 1200,
      latestOrderDate: '2026-12-09',
      snapshotDate: '2026-12-14',
    });
    expect(issue.severity).toBe('medium');
    expect(issue.message).toBe('物料 RES-0603 的最晚下单日 2026-12-09 早于快照日 2026-12-14。');
    expect(issue.demandQty).toBe(1200);
  });

  it('BOM 缺版本：高（10.3 缺版本会导致缺口漏报），两种成因消息不同', () => {
    const noVersion = bomVersionMissingIssue({
      issueId: 'ISS-3',
      runId: RUN,
      materialId: 'M-3',
      materialCode: 'ASSY-B',
      suggestedQty: 500,
      snapshotDate: '2026-12-14',
      versionNo: null,
    });
    expect(noVersion.severity).toBe('high');
    expect(noVersion.message).toBe('物料 ASSY-B 快照日无生效 BOM 版本（2026-12-14），展开已终止，齐套缺口可能漏报。');

    const noLines = bomVersionMissingIssue({
      issueId: 'ISS-4',
      runId: RUN,
      materialId: 'M-3',
      materialCode: 'ASSY-B',
      suggestedQty: 500,
      snapshotDate: '2026-12-14',
      versionNo: 'V1',
    });
    expect(noLines.message).toBe('物料 ASSY-B 版本 V1 下无 BOM 行（2026-12-14），展开已终止，齐套缺口可能漏报。');
  });

  it('循环引用：高，路径给**完整链路**（首尾同一物料），需求为空', () => {
    const issue = cycleIssue({ issueId: 'ISS-5', runId: RUN, cycle: ['A', 'B', 'A'] });
    expect(issue.severity).toBe('high');
    expect(issue.path).toBe('A → B → A');
    expect(issue.materialId).toBe('A');
    expect(issue.demandQty).toBeNull();
    expect(issue.message).toBe('BOM 存在循环引用：A → B → A，已终止该链路展开。');
  });

  it('冻结期：MRP 线无配置来源，只保留构造能力（运算编排不触发）', () => {
    const issue = freezePeriodIssue({
      issueId: 'ISS-6',
      runId: RUN,
      materialId: 'M-6',
      freezeUntil: '2026-12-20',
      demandQty: 80,
    });
    expect(issue.issueCode).toBe('冻结期');
    expect(issue.severity).toBe('medium');
    expect(issue.message).toBe('需求落在冻结期内（至 2026-12-20），不得变更。');
    // 允许调用方自定义消息（滚动线口径可能不同）
    expect(
      freezePeriodIssue({ issueId: 'ISS-7', runId: RUN, materialId: null, freezeUntil: '2026-12-20', message: '自定义' }).message,
    ).toBe('自定义');
    expect(() => assertIssueValid(issue)).not.toThrow();
  });

  it('makeIssue 是唯一装配入口：需求按 4 位小数收口，缺省字段归一为 null', () => {
    const issue = makeIssue({
      issueId: 'ISS-8',
      runId: RUN,
      issueCode: ISSUE_CODES.overdue,
      severity: 'low',
      materialId: 'M-8',
      demandQty: 1.23456789,
      message: '消息',
    });
    expect(issue.demandQty).toBe(1.2346);
    expect(issue.path).toBeNull();
    expect(
      makeIssue({ issueId: 'ISS-9', runId: RUN, issueCode: ISSUE_CODES.cycle, severity: 'low', materialId: null, message: 'm' }).demandQty,
    ).toBeNull();
  });
});

/* ───────────── 3 · 条件必填校验 ───────────── */

describe('问题行校验（5.7.5 条件必填）', () => {
  /**
   * doc 44 · 建议 #6：构造器覆盖从五条扩到**七条**，标题里的数字改成由码表推导。
   *
   * 此前「码表齐备」那例只数条目数（加码不会红）、「五个构造器」那例又不含新码 →
   * `periodLotUnconverged` / `lockedConflict` 两条诊断行的**产出从未过过校验器**：
   * 级别是否落在三值内、`path` 是否给了该给的、消息串是否为空，全是空白。
   * 现在断言「送检集合 == 码表全集」，第四次加码而漏在这里时本例直接判红。
   */
  it('构造器的产出都通过校验（送检集合由码表推导，加码不漏检）', () => {
    const all: Issue[] = [
      noSupplierIssue({ issueId: 'I1', runId: RUN, materialId: 'M', materialCode: 'C', suggestedQty: 1 }),
      overdueIssue({ issueId: 'I2', runId: RUN, materialId: 'M', materialCode: 'C', suggestedQty: 1, latestOrderDate: '2026-12-09', snapshotDate: '2026-12-14' }),
      bomVersionMissingIssue({ issueId: 'I3', runId: RUN, materialId: 'M', materialCode: 'C', suggestedQty: 1, snapshotDate: '2026-12-14', versionNo: 'V1' }),
      cycleIssue({ issueId: 'I4', runId: RUN, cycle: ['A', 'A'] }),
      freezePeriodIssue({ issueId: 'I5', runId: RUN, materialId: 'M', freezeUntil: '2026-12-20' }),
      periodLotUnconvergedIssue({ issueId: 'I6', runId: RUN, materialId: 'M', materialCode: 'C', passes: 6, unresolvedCount: 2 }),
      lockedConflictIssue({ issueId: 'I7', runId: RUN, materialId: 'M', materialCode: 'C', lockedPlanId: 'PL-9', basis: '建议量 120 → 本轮算得 150' }),
    ];
    expect(all.map((issue) => issue.issueCode).sort()).toEqual([...ISSUE_CODE_LIST].sort());
    for (const issue of all) {
      expect(validateIssue(issue), issue.issueCode).toEqual([]);
      expect(() => assertIssueValid(issue), issue.issueCode).not.toThrow();
      // 计划员要能直接读懂：消息非空、级别落在三值内（校验器只管条件必填，这两条它不管）
      expect(issue.message.trim().length, issue.issueCode).toBeGreaterThan(10);
      expect(ISSUE_SEVERITIES as readonly string[], issue.issueCode).toContain(issue.severity);
    }
    // 两条新码各自的取值口径（级别与 path 都在文档里钉过，别让构造器随手改）
    const unconverged = all.find((issue) => issue.issueCode === ISSUE_CODES.periodLotUnconverged)!;
    expect(unconverged.severity).toBe('high');
    expect(unconverged.path).toBeNull();
    const conflict = all.find((issue) => issue.issueCode === ISSUE_CODES.lockedConflict)!;
    expect(conflict.severity).toBe('medium');
    expect(conflict.path).toBe('PL-9');
    expect(conflict.message).toContain('建议量 120 → 本轮算得 150');
  });

  it('缺物料编码 / 缺需求 / 缺路径 / 消息为空 / 级别非法 → 逐条报出', () => {
    const broken: Issue = {
      issueId: 'I6',
      runId: RUN,
      issueCode: ISSUE_CODES.noSupplier,
      severity: 'critical' as Issue['severity'],
      materialId: '  ',
      demandQty: null,
      path: null,
      message: '   ',
    };
    expect(validateIssue(broken).map((i) => `${i.field}:${i.code}`)).toEqual([
      'message:REQUIRED',
      'severity:ENUM',
      'materialId:CONDITIONAL_REQUIRED',
      'demandQty:CONDITIONAL_REQUIRED',
    ]);

    // 问题码不在 5.7.5 表内 → ENUM（且不再按码判定条件必填，避免一条脏数据报出一堆伪违规）
    expect(
      validateIssue({ ...broken, issueCode: '不在表里', severity: 'high', message: '消息', materialId: 'M', demandQty: 1 }).map(
        (i) => `${i.field}:${i.code}`,
      ),
    ).toEqual(['issueCode:ENUM']);

    // 与数量相关但需求为空
    expect(
      validateIssue({ ...noSupplierIssue({ issueId: 'I7', runId: RUN, materialId: 'M', materialCode: 'C', suggestedQty: 1 }), demandQty: null }).map(
        (i) => `${i.field}:${i.code}`,
      ),
    ).toEqual(['demandQty:CONDITIONAL_REQUIRED']);

    // 循环引用但没给路径
    expect(
      validateIssue({ ...cycleIssue({ issueId: 'I8', runId: RUN, cycle: ['A', 'A'] }), path: null }).map((i) => i.field),
    ).toEqual(['path']);
  });

  it('阻断级校验抛 VALIDATION_FAILED，details 带全部违规', () => {
    try {
      assertIssueValid({
        issueId: 'I9',
        runId: RUN,
        issueCode: '缺少供应商',
        severity: 'high',
        materialId: '',
        demandQty: null,
        path: null,
        message: '',
      });
      throw new Error('未按预期抛出');
    } catch (e) {
      const err = e as DomainError;
      expect(err.code).toBe('VALIDATION_FAILED');
      expect((err.details as { issues: unknown[] }).issues).toHaveLength(3);
    }
  });
});

/* ───────────── 4 · 排序与汇总 ───────────── */

describe('问题排序与汇总（5.7.5 展示口径）', () => {
  const issues: Issue[] = [
    overdueIssue({ issueId: 'I1', runId: RUN, materialId: 'M-B', materialCode: 'B', suggestedQty: 1, latestOrderDate: '2026-12-09', snapshotDate: '2026-12-14' }),
    noSupplierIssue({ issueId: 'I2', runId: RUN, materialId: 'M-A', materialCode: 'A', suggestedQty: 1 }),
    noSupplierIssue({ issueId: 'I3', runId: RUN, materialId: 'M-C', materialCode: 'C', suggestedQty: 1 }),
    freezePeriodIssue({ issueId: 'I4', runId: RUN, materialId: 'M-D', freezeUntil: '2026-12-20' }),
  ];

  it('高 → 中 → 低，同级别按物料编码（稳定顺序）', () => {
    expect(sortIssues(issues).map((i) => `${i.severity}/${i.materialId}`)).toEqual([
      'high/M-A',
      'high/M-C',
      'medium/M-B',
      'medium/M-D',
    ]);
    // 不改入参
    expect(issues[0]!.issueId).toBe('I1');
  });

  it('按问题码分组与按级别计数', () => {
    const grouped = groupIssuesByCode(issues);
    expect([...grouped.keys()]).toEqual(['已逾期', '缺少供应商', '冻结期']);
    expect(grouped.get('缺少供应商')!.map((i) => i.materialId)).toEqual(['M-A', 'M-C']);
    expect(countIssuesBySeverity(issues)).toEqual({ high: 2, medium: 2, low: 0 });
    expect(hasHighSeverityIssue(issues)).toBe(true);
    expect(hasHighSeverityIssue([issues[0]!, issues[3]!])).toBe(false);
  });
});