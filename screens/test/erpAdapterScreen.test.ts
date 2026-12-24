/**
 * docs/79 · MRP-17（ERP 适配器）屏接上 I-1 服务端能力的屏级回归。
 *
 * 五条判定（无 DOM 环境分层；真实点击属验收方）：
 *  ① 静态渲染：企业版 + `manage-integration` → 当前配置区 + 表单（连接器/认证/方向/对象/凭据）+
 *    保存/清除入口；标准版 → **不渲染写入口**，且只渲染**单一版本门禁视图**
 *    （docs/95：`role="note"` + `data-gated="mrp-17"` + `data-feature="erp-adapter"` +
 *    功能位 / 与角色无关 / 可在「许可与版本」查看，不再堆叠第二张错误卡）；
 *    企业版无 `manage-integration` → 写入口隐藏 + 页内说明；
 *  ② 四码失败路径：四种 403 响应体喂给屏内 `CreateFormError` 漏斗 → 专属文案两两互异 + 定位字段可见；
 *  ③ 凭据不回显：密码型控件 + 渲染结果不含提交明文；**源码机检：明文字段不得写入
 *    localStorage / sessionStorage**；
 *  ④ 校验不过不发请求：`validateErpConfig` 纯函数逐条 + 提交链路机检（early return 先于 save）
 *    + 初始渲染零调用断言；
 *  ⑤ 机检 + 反向探针：入口清单来自 `MRP_ENTERPRISE_ONLY_ENTRIES`（屏内无路径字面量）、
 *    错误经 `LicenseErrorState` 漏斗；两处改回自写的合成版本均判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@mrp/api-client';
import {
  ERP_AUTH_TYPES,
  ERP_CONNECTORS,
  ERP_DIRECTIONS,
  ERP_OBJECTS,
  MRP17ErpAdapter,
  validateErpConfig,
} from '@mrp/screens/mrp/MRP17ErpAdapter';
import { CreateFormError } from '@mrp/screens/mrp/createForms';

const SCREENS = resolve(import.meta.dirname, '../src/mrp');
const MRP17_SRC = readFileSync(join(SCREENS, 'MRP17ErpAdapter.tsx'), 'utf8');
const EDITION_GATE_SRC = readFileSync(join(SCREENS, 'editionGate.tsx'), 'utf8');

/** 去注释（加固版，docs/56 起共用）：只删行首起的块注释 → 丢整行注释 → 截行尾注释并跳过 URL 的 :// */
function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

function render17(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(MRP17ErpAdapter as never, props as never));
}

const ADMIN_PERMS = ['read', 'manage-integration'];
const PLANNER_PERMS = ['read'];

/* ───────────── ① 静态渲染 ───────────── */

describe('① 静态渲染：企业版有读写界面；标准版为单一版本门禁视图（docs/95）', () => {
  it('企业版 + manage-integration → 当前配置区、表单四字段、保存/清除入口、密码型凭据', () => {
    const html = render17({ edition: 'enterprise', permissions: ADMIN_PERMS });
    expect(html).toContain('当前配置');
    expect(html).toContain('连接器（必填）');
    expect(html).toContain('认证方式（必填）');
    expect(html).toContain('同步方向（必填）');
    expect(html).toContain('同步对象（必填，至少一项）');
    expect(html).toContain('凭据（提交后加密存储；留空 = 保留已有凭据）');
    expect(html).toContain('type="password"');
    expect(html).toContain('保存配置');
    expect(html).toContain('清除配置');
  });

  it('标准版 → 不渲染写入口；单一门禁视图保留 data-gated / data-feature / role="note" 与关键信息，无堆叠', () => {
    const html = render17({ edition: 'personal', permissions: ADMIN_PERMS });
    expect(html).not.toContain('保存配置');
    expect(html).not.toContain('清除配置');
    expect(html).not.toContain('连接器（必填）');
    // 单一版本门禁视图（与导航同一视觉语言）
    expect(html).toContain('mrp-edition-gate');
    expect(html).toContain('is-locked');
    expect(html).toContain('role="note"');
    expect(html).toContain('data-gated="mrp-17"');
    expect(html).toContain('data-feature="erp-adapter"');
    expect(html).toContain('企业版');
    expect(html).toContain('当前许可是标准版');
    expect(html).not.toContain('个人版');
    // 关键信息：中文能力名「ERP 适配」/ 未包含提示 / 可在「许可与版本」查看；不裸出原始功能键
    expect(html).toContain('ERP 适配');
    expect(html).toContain('未包含');
    expect(html).toContain('许可与版本');
    expect(html).not.toContain('功能位');
    expect(html).not.toContain('功能位 erp-adapter');
    // 不再堆叠第二张 FEATURE_NOT_ENTITLED 错误卡，也不出现重复页面标题
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('当前许可版本不包含此能力');
    expect(html.split('mrp-page__title').length - 1).toBe(1);
    expect(html.split('mrp-edition-gate').length - 1).toBe(1);
    expect(html).not.toContain('暂无');
  });

  it('企业版 + 无 manage-integration → 写入口隐藏 + 页内说明（角色无权限口径）', () => {
    const html = render17({ edition: 'enterprise', permissions: PLANNER_PERMS });
    expect(html).not.toContain('保存配置');
    expect(html).not.toContain('连接器（必填）');
    expect(html).toContain('当前账号没有管理集成配置权限');
    expect(html).toContain('配置写入口不显示');
    expect(html).not.toContain('manage-integration');
  });
});

/* ───────────── ② 四码失败路径 ───────────── */

describe('② 四种 403 喂给屏内漏斗 → 专属文案互异且定位字段可见', () => {
  const CASES = [
    { name: '额度', error: new ApiError('/api/v1/integration/erp/config', 403, 'LICENSE_LIMIT_EXCEEDED', '超限', { subject: 'orgCount', label: '组织数', limit: 1, current: 1, prospective: 2, edition: 'personal' }), mustContain: '组织数' },
    { name: '功能位', error: new ApiError('/api/v1/integration/erp/config', 403, 'FEATURE_NOT_ENTITLED', '不含', { feature: 'erp-adapter', edition: 'personal' }), mustContain: 'ERP 适配' },
    { name: '只读', error: new ApiError('/api/v1/integration/erp/config', 403, 'LICENSE_READ_ONLY', '只读', { reasonCode: 'LICENSE_EXPIRED' }), mustContain: '已到期' },
    { name: '权限', error: new ApiError('/api/v1/integration/erp/config', 403, 'FORBIDDEN', '无权限', { requiredPermission: 'manage-integration' }), mustContain: '管理集成配置' },
  ] as const;

  it('四种文案两两互异', () => {
    const texts = CASES.map(({ error }) =>
      renderToStaticMarkup(createElement(CreateFormError, { error }))
        .match(/>([^<>]+)</g)!.join('|'),
    );
    expect(new Set(texts).size).toBe(4);
  });

  for (const { name, error, mustContain } of CASES) {
    it(`${name}：定位字段可见且非空态`, () => {
      const html = renderToStaticMarkup(createElement(CreateFormError, { error }));
      expect(html).toContain(mustContain);
      expect(html).toContain('alert');
      expect(html).not.toContain('暂无');
    });
  }
});

/* ───────────── ③ 凭据不回显 ───────────── */

describe('③ 凭据不回显（前端不缓存明文；密码型控件）', () => {
  it('初始渲染的凭据输入为空且是密码型；不含任何明文值', () => {
    const html = render17({ edition: 'enterprise', permissions: ADMIN_PERMS });
    expect(html).toContain('type="password"');
    expect(html).not.toContain('erp-super-secret');
  });

  it('机检：MRP-17 源码不得把明文字段写进 localStorage / sessionStorage（加固版 stripComments）', () => {
    const code = stripComments(MRP17_SRC);
    expect(code).not.toMatch(/localStorage|sessionStorage/);
    // 反向探针：合成「明文入库」版本必须判红
    const corrupted = MRP17_SRC.replace(
      'autoComplete="new-password"',
      'autoComplete="off"',
    ).replace(
      "const [values, setValues] = useState<ErpFormValues>",
      "try { sessionStorage.setItem('erp.credential', 'leaked'); } catch {}\\n  const [values, setValues] = useState<ErpFormValues>",
    );
    expect(stripComments(corrupted)).toMatch(/sessionStorage/);
  });
});

/* ───────────── ④ 校验不过不发请求 ───────────── */

describe('④ 必填/枚举校验不过 → 不发请求（调用次数 0）', () => {
  it('validateErpConfig：全空 → 四项必填错误；合法 → 空对象', () => {
    expect(validateErpConfig({ connector: '', authType: '', direction: '', objects: [], credential: '' })).toEqual({
      connector: '连接器必填（云星空 / U9 / Business One / NetSuite）。',
      authType: '认证方式必填。',
      direction: '同步方向必填（入向 / 出向 / 双向）。',
      objects: '同步对象至少选择一项。',
    });
    expect(validateErpConfig({ connector: 'U9', authType: 'API Key', direction: '双向', objects: ['物料'], credential: '' })).toEqual({});
  });

  it('枚举值与 PRD §5.9.1 逐字一致（连接器 4 / 方向 3 / 对象 7）', () => {
    expect([...ERP_CONNECTORS]).toEqual(['云星空', 'U9', 'Business One', 'NetSuite']);
    expect([...ERP_DIRECTIONS]).toEqual(['入向', '出向', '双向']);
    expect([...ERP_OBJECTS]).toEqual(['物料', 'BOM', '销售订单', '采购订单', '库存', '在制', '计划订单']);
    // 认证方式的枚举值 PRD 未列（服务端 handler 口径）——见 docs/79 待裁决
    expect([...ERP_AUTH_TYPES]).toEqual(['用户名密码', 'API Key', 'OAuth2']);
  });

  it('静态渲染（无交互）绝不触发 save/clear；校验失败路径的 early return 先于 api 调用（机检）', () => {
    const save = vi.fn();
    const clear = vi.fn();
    render17({
      edition: 'enterprise',
      permissions: ADMIN_PERMS,
      erpConfigApi: { load: async () => ({ configured: false }), save, clear },
    });
    expect(save.mock.calls.length).toBe(0);
    expect(clear.mock.calls.length).toBe(0);
    const code = stripComments(MRP17_SRC);
    const guardAt = code.indexOf('if (Object.keys(errors).length > 0) return;');
    const saveAt = code.indexOf('await cfg.save(body);');
    expect(guardAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(guardAt);
  });
});

/* ───────────── ⑤ 机检 + 反向探针 ───────────── */

describe('⑤ 机检 + 反向探针：清单唯一来源 + 单一门禁视图 + 提交错误漏斗唯一', () => {
  function screenWired(src: string, gateSrc: string = EDITION_GATE_SRC): boolean {
    const code = stripComments(src);
    // 入口清单来自 editionGate（屏内不得自写路径/「企业版」tag 字面量）
    if (!code.includes("from './editionGate'")) return false;
    if (/['"`]\/api\/v1\/integration\//.test(code)) return false;
    if (code.includes("tag: '企业版'")) return false;
    // 提交错误必须经漏斗（CreateFormError → LicenseErrorState）
    if (!code.includes('<CreateFormError error={submitError} />')) return false;
    // docs/95：标准版直访只渲染单一 EnterpriseGateNotice，不得再叠加第二张 CreateFormError / 自写文案
    if (!code.includes('return <EnterpriseGateNotice entry={MRP17_ENTRY} />;')) return false;
    if (code.includes('featureBlockedError')) return false;
    if (/已达许可数量上限|当前许可版本不包含此能力/.test(code)) return false;
    // 共用门禁说明：中文能力名 + 未包含提示 + 许可与版本查看，版本名统一走 editionDisplayName
    const gateCode = stripComments(gateSrc);
    if (!gateCode.includes('featureLabel(entry.feature)')) return false;
    if (!gateCode.includes('未包含')) return false;
    if (!gateCode.includes('许可与版本')) return false;
    if (!gateCode.includes("editionDisplayName('personal')")) return false;
    return true;
  }

  it('正向：单一门禁视图 + 提交错误漏斗 + 共用清单全部就位', () => {
    expect(screenWired(MRP17_SRC)).toBe(true);
    expect(stripComments(EDITION_GATE_SRC)).toContain('configApiPath');
  });

  it('反向探针①：标准版门禁改回自写文案（绕开共用门禁视图）的合成版 → 判红', () => {
    const corrupted = MRP17_SRC.replace(
      'return <EnterpriseGateNotice entry={MRP17_ENTRY} />;',
      'return <Badge tone="danger">此功能仅企业版可用，请升级许可（¥ 元/年）。</Badge>;',
    );
    expect(corrupted).not.toBe(MRP17_SRC);
    expect(screenWired(corrupted)).toBe(false);
  });

  it('反向探针②：提交错误改回通用提示（绕开漏斗）的合成版 → 判红', () => {
    const corrupted = MRP17_SRC.replace(
      '<CreateFormError error={submitError} />',
      '<Badge tone="danger">提交失败，请重试。</Badge>',
    );
    expect(corrupted).not.toBe(MRP17_SRC);
    expect(screenWired(corrupted)).toBe(false);
  });

  it('反向探针③：标准版分支重新堆叠第二张错误卡 / 删掉「许可与版本」出路说明 → 判红', () => {
    const stacked = MRP17_SRC.replace(
      'return <EnterpriseGateNotice entry={MRP17_ENTRY} />;',
      'return (<><EnterpriseGateNotice entry={MRP17_ENTRY} /><CreateFormError error={featureBlockedError(MRP17_ENTRY)} /></>);',
    );
    expect(stacked).not.toBe(MRP17_SRC);
    expect(screenWired(stacked)).toBe(false);

    const weakenedHint = EDITION_GATE_SRC.replaceAll('许可与版本', '');
    expect(weakenedHint).not.toBe(EDITION_GATE_SRC);
    expect(screenWired(MRP17_SRC, weakenedHint)).toBe(false);
  });
});
