/**
 * doc 52 · O7a 必须修 #1 / 建议 #4 —— **api-client ↔ 领域层**的参数契约对账机检。
 *
 * 为什么要有这一份：`packages/api-client` 是跨仓 / 跨端消费者（`apps/preview`、滚动线、后续集成方）
 * 依赖的那一份传输契约，此前却**没人对账**（只有屏侧镜像有对账），于是它漂移成库里的列名
 * `horizon` / `planLevels` —— 服务端按 `horizonWeeks` / `planLevel` 解析，
 * 按旧类型构造的字面量会被**静默忽略**且仍返回 200（用户以为存了 8 周展望期，实际没存）。
 * 本仓历史上同类缺陷已经靠「屏 ↔ 领域」逐值对账挡过一批（`screens/test/whatIfPanel.test.ts`），
 * 这条把同一张网补到客户端这一侧，于是**领域 / 屏 / 客户端三处挂到同一份事实**上。
 *
 * 三条纪律：
 *  1. 对账以**领域源码**为唯一事实（`RUN_PARAMETER_FIELDS` 与四张枚举表），不信任何一侧自述；
 *  2. 解析器自带**反空转**（喂一份「旧契约」合成源码必须被读出旧名字并判不通过），
 *     否则「解析不到字段」会被当成「没问题」；
 *  3. 编译期探针（本文件末尾的字面量构造）与运行期对账**双向**兜：
 *     改名回去 ⇒ `tsc` 红；只改注释绕开 ⇒ 文本对账红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LotSizingRule, PeriodLotBasis, PlanLevel, RunParameters, RunParametersInput, SubstituteStrategy } from '@mrp/api-client';

const ROOT = resolve(import.meta.dirname, '../../..');
const CLIENT_SRC = readFileSync(resolve(ROOT, 'packages/api-client/src/mrp.ts'), 'utf8');
const SCREENS_RUNS = readFileSync(resolve(ROOT, 'screens/src/mrp/MRP03Runs.tsx'), 'utf8');
const FIELDS_SRC = readFileSync(resolve(ROOT, 'packages/core/src/domain/plan/runParameters.ts'), 'utf8');
const LOT_SRC = readFileSync(resolve(ROOT, 'packages/core/src/domain/engine/lotSizing.ts'), 'utf8');
const PERIOD_SRC = readFileSync(resolve(ROOT, 'packages/core/src/domain/engine/periodLotSizing.ts'), 'utf8');

const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** 取 `export interface X { … }` 整块（大括号配平，接口里不含嵌套对象字面量） */
function interfaceBlock(source: string, name: string): string {
  const code = strip(source);
  const head = `export interface ${name} {`;
  const start = code.indexOf(head);
  expect(start, `源码里找不到 ${head}`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = start + head.length - 1; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(start + head.length, i);
    }
  }
  throw new Error(`${name} 接口块没闭合`);
}

/** 接口成员名（按声明顺序，认 `readonly` 前缀与可选标记） */
function memberNames(block: string): string[] {
  return [...block.matchAll(/^\s{2}(?:readonly\s+)?([A-Za-z]\w*)\??\s*:/gm)].map((m) => m[1]!);
}

/** 某个成员的声明类型文本（到行尾分号为止） */
function memberType(block: string, member: string): string {
  const m = block.match(new RegExp(`^\\s{2}${member}\\??\\s*:\\s*([^;]+);`, 'm'));
  expect(m, `接口里找不到成员 ${member}`).not.toBeNull();
  return String(m![1]).replace(/\s+/g, ' ').trim();
}

/** `export type X = 'a' | 'b';` 的联合成员（含跨行写法） */
function unionMembers(source: string, name: string): string[] {
  const code = strip(source);
  const head = `export type ${name} =`;
  const start = code.indexOf(head);
  expect(start, `源码里找不到 ${head}`).toBeGreaterThan(-1);
  const body = code.slice(start + head.length, code.indexOf(';', start));
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

/** 领域侧对象字面量常量（`export const PLAN_LEVELS = { mps: …, mrp: … }`）的键 */
function domainRecordKeys(source: string, marker: string): string[] {
  const code = strip(source);
  const start = code.indexOf(marker);
  expect(start, `领域源码里找不到 ${marker}`).toBeGreaterThan(-1);
  const block = code.slice(start);
  const open = block.indexOf('{');
  const close = block.indexOf('}', open);
  return block
    .slice(open + 1, close)
    .split(',')
    .map((piece) => {
      const m = piece.match(/^\s*'?([A-Za-z-]+)'?\s*:/);
      return m ? m[1]! : '';
    })
    .filter(Boolean);
}

/** 领域侧数组常量（`RUN_PARAMETER_FIELDS`） */
function domainArrayItems(source: string, marker: string): string[] {
  const code = strip(source);
  const start = code.indexOf(marker);
  expect(start, `领域源码里找不到 ${marker}`).toBeGreaterThan(-1);
  const block = code.slice(start, start + 900);
  return [...block.slice(block.indexOf('[') + 1, block.indexOf(']')).matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]!);
}

const DOMAIN_FIELDS = domainArrayItems(FIELDS_SRC, 'export const RUN_PARAMETER_FIELDS = [');

describe('doc 52 · O7a：api-client 的运算参数契约与领域层同源', () => {
  it('① 成员集合 == 领域九项 + `parameterVersion`（旧列名不许复活）', () => {
    const members = memberNames(interfaceBlock(CLIENT_SRC, 'RunParameters'));
    expect(members.sort(), '客户端契约成员与领域字段清单漂移').toEqual(
      [...DOMAIN_FIELDS, 'parameterVersion'].sort(),
    );
    expect(DOMAIN_FIELDS).toHaveLength(9);
    // 库列名 / 端口旧映射名一律不许出现在传输契约里（它们正是「看着对、发出去被忽略」的那两个）
    const legacy = ['horizon', 'planLevels', 'plan_levels', 'horizon_weeks'];
    for (const name of legacy) {
      expect(members, `传输契约里出现了库列名 ${name}`).not.toContain(name);
      expect(interfaceBlock(CLIENT_SRC, 'RunParameters'), `${name} 不该再是成员`).not.toMatch(
        new RegExp(`^\\s{2}${name}\\??\\s*:`, 'm'),
      );
    }
  });

  it('② 字段名与类型逐个钉：horizonWeeks 数值、planLevel 字符串枚举、periodLotBasis 四值', () => {
    const block = interfaceBlock(CLIENT_SRC, 'RunParameters');
    expect(memberType(block, 'horizonWeeks')).toBe('number');
    expect(memberType(block, 'planLevel'), '计划层级是枚举，不是库里那个数值').toBe('PlanLevel');
    expect(memberType(block, 'lotSizingRule')).toBe('LotSizingRule');
    expect(memberType(block, 'substituteStrategy')).toBe('SubstituteStrategy');
    // 后加的三项是可选的（旧响应没带），但类型必须是枚举联合而不是手抄的字符串联合
    expect(block).toMatch(/^\s{2}periodLotBasis\?\s*:\s*PeriodLotBasis;/m);
    expect(memberType(block, 'periodLotBasis')).toBe('PeriodLotBasis');
    expect(memberType(block, 'includeScrap')).toBe('boolean');
  });

  it('③ 四张枚举联合与领域源码逐值相同（顺序也比，防「同一档位两种写法」）', () => {
    expect(unionMembers(CLIENT_SRC, 'PlanLevel')).toEqual(domainRecordKeys(FIELDS_SRC, 'export const PLAN_LEVELS = {'));
    expect(unionMembers(CLIENT_SRC, 'SubstituteStrategy')).toEqual(
      domainRecordKeys(FIELDS_SRC, 'export const SUBSTITUTE_STRATEGIES = {'),
    );
    expect(unionMembers(CLIENT_SRC, 'LotSizingRule')).toEqual(
      domainRecordKeys(LOT_SRC, 'LOT_SIZING_RULE_LABELS: Readonly<Record<LotSizingRuleSelection, string>> = {'),
    );
    expect(unionMembers(CLIENT_SRC, 'PeriodLotBasis')).toEqual(
      domainRecordKeys(PERIOD_SRC, 'PERIOD_LOT_BASIS_LABELS: Readonly<Record<PeriodLotBasisSelection, string>> = {'),
    );
  });

  it('④ 同名不同义钉住：`PlanOrder.planLevel` 是 BOM 层级（数值），不许被误改成语义联合', () => {
    // 评审报告 51 把这两个 `planLevel` 当成同一件事（判「服务端给字符串」）。
    // 实盘不是：计划行的这一列在库里就是 `plan_level INTEGER DEFAULT 0`
    // （`packages/data/src/migrations/0001_init_core.ts:312`、
    //   `packages/core/src/application/ports/repositories.ts:325`、
    //   `packages/server/src/routes/viewExport.ts:94` 的导出列 `col('planLevel','number','层级')`）。
    // 这条断言把差异固定下来：谁顺手把它改成 `'mps' | 'mrp'`，这里当场红。
    const planOrder = interfaceBlock(CLIENT_SRC, 'PlanOrder');
    expect(memberType(planOrder, 'planLevel')).toBe('number');
    expect(interfaceBlock(CLIENT_SRC, 'RunParameters')).toContain('planLevel: PlanLevel;');
    // 且这个差异**写在注释里**（不是只靠测试兜）
    expect(CLIENT_SRC).toContain('**BOM 层级**（整数，根件 0 逐层加深）');
  });

  it('⑤ 写体收紧：保存 / 发起的参数类型不含服务端生成字段，屏侧不许再用强转绕过', () => {
    const apiSrc = readFileSync(resolve(ROOT, 'packages/api-client/src/mrpApi.ts'), 'utf8');
    expect(apiSrc).toContain('saveParameters(orgId: string, params: RunParametersInput)');
    expect(apiSrc).toContain('trigger(orgId: string, params?: RunParametersInput)');
    expect(CLIENT_SRC).toContain("RunParametersInput = Partial<Omit<RunParameters, 'parameterVersion'>>");
    // 曾经的绕过手法：`as unknown as Record<string, unknown>` + `?? data.horizon` 死分支。
    // 扫**去注释后**的代码：历史缺陷的说明留在注释里是允许的，代码里再出现就判红。
    const runsCode = strip(SCREENS_RUNS);
    expect(runsCode).not.toContain('as unknown as Record<string, unknown>');
    expect(runsCode).not.toMatch(/data\.horizon\b/);
    expect(runsCode).not.toMatch(/data\.planLevels\b/);
    expect(runsCode).toContain('data.horizonWeeks');
    expect(runsCode).toContain('data.planLevel');
  });

  it('⑥ 反空转：解析器读出旧契约时确实会判不一致（不是解析不到 = 假装通过）', () => {
    const legacySrc = `
export interface RunParameters {
  horizon: number;
  planLevels: number;
  lotSizingRule: string;
  substituteStrategy: string;
  includeScrap: boolean;
  calendarId: string;
  parameterVersion: string;
}
`;
    const legacyMembers = memberNames(interfaceBlock(legacySrc, 'RunParameters'));
    expect(legacyMembers).toContain('horizon');
    expect(legacyMembers.sort(), '合成旧契约必须与领域字段清单不等').not.toEqual(
      [...DOMAIN_FIELDS, 'parameterVersion'].sort(),
    );
    // 联合解析器同理：喂进去的名字读不出来，就等于整条对账空转
    expect(unionMembers("export type PlanLevel = 'mps' | 'mrp';", 'PlanLevel')).toEqual(['mps', 'mrp']);
    expect(memberType(interfaceBlock(legacySrc, 'RunParameters'), 'planLevels')).toBe('number');
  });

  it('⑦ 屏 / 客户端 / 领域三份表达同源（客户端这一份此前是漂移的那一份）', () => {
    const modelSrc = readFileSync(resolve(ROOT, 'screens/src/mrp/whatIfModel.ts'), 'utf8');
    const screenFields = [...modelSrc.slice(modelSrc.indexOf('export const WHAT_IF_FIELDS')).matchAll(/'([A-Za-z]+)'/g)]
      .map((m) => m[1]!)
      .slice(0, DOMAIN_FIELDS.length);
    expect(screenFields).toEqual(DOMAIN_FIELDS);
    expect(memberNames(interfaceBlock(CLIENT_SRC, 'RunParameters')).filter((n) => n !== 'parameterVersion').sort()).toEqual(
      [...screenFields].sort(),
    );
    // 屏侧结构化类型也必须同名（`as unknown as` 删掉后它就是编译期那道闸）
    const structural = memberNames(interfaceBlock(modelSrc, 'WhatIfCurrentParameters'));
    expect(structural.sort()).toEqual(DOMAIN_FIELDS.slice().sort());
  });
});

/* ───────────── 编译期探针（doc 52 · 必须修 #1 的「改回旧类型必红」）─────────────
 * 这两段没有运行期断言：它们的价值在 `tsc --noEmit`。
 * 若有人把契约改回 `horizon` / `planLevels`（或把 `planLevel` 改回数值），
 * 下面的字面量立刻编译失败——这正是评审要的「按客户端类型构造字面量」那条路。
 */
const wireShape: RunParameters = {
  horizonWeeks: 26,
  planLevel: 'mps' as PlanLevel,
  lotSizingRule: 'min-order' as LotSizingRule,
  substituteStrategy: 'when-short' as SubstituteStrategy,
  includeScrap: false,
  calendarId: 'CAL-STD',
  offsetBackwardDays: 3,
  offsetForwardDays: 5,
  periodLotBasis: 'week' as PeriodLotBasis,
  parameterVersion: 'PV-1',
};
/** 写体不带 `parameterVersion`（服务端生成） */
const inputShape: RunParametersInput = { horizonWeeks: wireShape.horizonWeeks, planLevel: wireShape.planLevel };

describe('doc 52 · O7a：契约字面量的类型层自检（值必须原样带过去）', () => {
  it('按客户端类型构造的字面量，字段名与值都对得上领域九项', () => {
    expect(Object.keys(inputShape).sort()).toEqual(['horizonWeeks', 'planLevel']);
    expect(inputShape.horizonWeeks).toBe(26);
    expect(inputShape.planLevel).toBe('mps');
    // 旧名字在这份契约上根本不存在（运行期同样自证一次，防「类型删了但值还在传」）
    expect('horizon' in wireShape).toBe(false);
    expect('planLevels' in wireShape).toBe(false);
    expect(Object.keys(wireShape).filter((k) => k !== 'parameterVersion').sort()).toEqual([...DOMAIN_FIELDS].sort());
  });
});
