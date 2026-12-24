/**
 * item 46 · Agent 确定性意图路由与模型计划校验单测。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_EMPTY_RUN_TEXT,
  AGENT_MATERIAL_CLARIFY_TEXT,
  AGENT_SUPPORTED_SCOPE_TEXT,
  classifyAgentIntent,
  extractDateFromText,
  extractMaterialCode,
  extractPlanId,
  normalizeAgentPlan,
  parseExportFormat,
} from '../src/index';

describe('item 46 · Agent 确定性意图路由（无模型配置可用）', () => {
  it('五类预设意图 + 未匹配：文本路由稳定', () => {
    expect(classifyAgentIntent('本周缺料影响交期').intent).toBe('shortage_impact');
    expect(classifyAgentIntent('看看本周哪些料影响交付和订单').intent).toBe('shortage_impact');
    expect(classifyAgentIntent('RM-LED-3030 为什么缺料')).toMatchObject({
      intent: 'material_shortage_reason',
      materialCode: 'RM-LED-3030',
    });
    expect(classifyAgentIntent('某料为什么缺料').intent).toBe('material_shortage_reason');
    expect(classifyAgentIntent('重新运算并告诉我变了什么').intent).toBe('rerun_changes');
    expect(classifyAgentIntent('导出本周缺料清单').intent).toBe('export_shortage_list');
    expect(classifyAgentIntent('导出缺料清单 json').format).toBe('json');
    expect(classifyAgentIntent('导出缺料清单 csv').format).toBe('csv');
    expect(classifyAgentIntent('导出缺料清单')).toMatchObject({ intent: 'export_shortage_list', format: 'xlsx' });
    expect(classifyAgentIntent('导出计划结果')).toMatchObject({ intent: 'export_results', format: 'xlsx' });
    expect(classifyAgentIntent('导出计划结果 json')).toMatchObject({ intent: 'export_results', format: 'json' });
    expect(classifyAgentIntent('提交计划订单 PL-001-FG-HEADLAMP-L')).toMatchObject({
      intent: 'plan_submit',
      planId: 'PL-001-FG-HEADLAMP-L',
    });
    expect(classifyAgentIntent('确认计划订单 PL-001-FG-HEADLAMP-L')).toMatchObject({
      intent: 'plan_confirm',
      planId: 'PL-001-FG-HEADLAMP-L',
    });
    expect(classifyAgentIntent('确认建议采购单')).toMatchObject({ intent: 'plan_confirm' });
    expect(classifyAgentIntent('投放计划订单 PL-001-FG-HEADLAMP-L')).toMatchObject({
      intent: 'plan_release',
      planId: 'PL-001-FG-HEADLAMP-L',
    });
    expect(classifyAgentIntent('下推生成建议采购单 PL-001-FG-HEADLAMP-L')).toMatchObject({
      intent: 'plan_release',
      planId: 'PL-001-FG-HEADLAMP-L',
    });
    expect(classifyAgentIntent('把 PL-001-FG-HEADLAMP-L 改期到 2026-12-30')).toMatchObject({
      intent: 'plan_change',
      planId: 'PL-001-FG-HEADLAMP-L',
      date: '2026-12-30',
    });
    expect(classifyAgentIntent('你好')).toEqual({ intent: 'unknown', materialCode: null, format: null });
    expect(classifyAgentIntent('   ')).toEqual({ intent: 'unknown', materialCode: null, format: null });
  });

  it('物料编码抽取与格式解析：只取含分隔符的 ASCII 编码，排除 csv/json 等停用词', () => {
    expect(extractMaterialCode('查一下 RM-DRV-IC-7080 为什么缺')).toBe('RM-DRV-IC-7080');
    expect(extractMaterialCode('export csv 文件')).toBeNull();
    expect(extractMaterialCode('FG-HEADLAMP-L 缺料影响')).toBe('FG-HEADLAMP-L');
    expect(parseExportFormat('导出 json')).toBe('json');
    expect(parseExportFormat('导出 csv')).toBe('csv');
    expect(parseExportFormat('导出')).toBe('xlsx');
    expect(extractPlanId('计划行 PL-001-FG-HEADLAMP-L 与 PLN-abc123')).toBe('PL-001-FG-HEADLAMP-L');
    expect(extractPlanId('没有计划号')).toBeNull();
    expect(extractDateFromText('改期到 2026-12-30')).toBe('2026-12-30');
    expect(extractDateFromText('改期到 2026-02-30')).toBeNull();
  });

  it('模型计划校验：只接受白名单意图；多余字段（含模型编造的数字/答案）一律丢弃', () => {
    expect(normalizeAgentPlan({ intent: 'shortage_impact' })).toEqual({
      intent: 'shortage_impact',
      materialCode: null,
      format: null,
      planId: null,
    });
    expect(
      normalizeAgentPlan({
        intent: 'material_shortage_reason',
        materialCode: ' RM-LED-3030 ',
        format: 'xml',
        answer: '本周缺料影响 99999 单',
        fabricated: 123,
      }),
    ).toEqual({ intent: 'material_shortage_reason', materialCode: 'RM-LED-3030', format: null, planId: null });
    expect(normalizeAgentPlan({ intent: 'export_results', format: 'xlsx' })).toEqual({
      intent: 'export_results',
      materialCode: null,
      format: 'xlsx',
      planId: null,
    });
    expect(normalizeAgentPlan({ intent: 'plan_confirm', planId: 'PL-001-FG-HEADLAMP-L' })).toEqual({
      intent: 'plan_confirm',
      materialCode: null,
      format: null,
      planId: 'PL-001-FG-HEADLAMP-L',
    });
    expect(normalizeAgentPlan({ intent: 'run_sql' })).toBeNull();
    expect(normalizeAgentPlan({ intent: 'shortage_impact', materialCode: 'x'.repeat(200) })).toEqual({
      intent: 'shortage_impact',
      materialCode: null,
      format: null,
      planId: null,
    });
    expect(normalizeAgentPlan(null)).toBeNull();
    expect(normalizeAgentPlan([])).toBeNull();
  });

  it('诚实兜底文案存在且不出现内部功能位/权限码', () => {
    for (const text of [AGENT_SUPPORTED_SCOPE_TEXT, AGENT_MATERIAL_CLARIFY_TEXT, AGENT_EMPTY_RUN_TEXT]) {
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/FEATURE_NOT_ENTITLED|NO_PERMISSION|trigger-run|plan-execution|mcp/i);
    }
  });
});
