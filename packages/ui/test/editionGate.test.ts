/**
 * 版本门禁（方案 B，docs/58）：个人版把企业版专属入口置灰 + 标「企业版」+ 不发请求；
 * 企业版同一入口行为一字未改。
 *
 * 渲染断言用 `react-dom/server` 的静态渲染（本仓库没有 DOM 环境，
 * 既有 UI 测试同样是「可 computed / 可字符串判定」的路子）：
 *  - 门禁分支**不调用任何 hook**，所以能直接断言它没有挂载数据组件；
 *  - 「未发请求」用注入的 api 桩计数 + 结构断言双重证明
 *    （发请求的唯一代码点在数据组件里，见机检 §E）。
 * 基线指纹是**改动前实测抓取**的（2026-12-09 09:2x，见 docs/58 §3），用于证明未误伤。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MRP15AISuggestions } from '@mrp/screens/mrp/MRP15AISuggestions';
import { MRP16Mcp } from '@mrp/screens/mrp/MRP16Mcp';
import { MRP17ErpAdapter, MRP17_ENTRY, loadErpAdapterData } from '@mrp/screens/mrp/MRP17ErpAdapter';
import { MRP18OpenApi, MRP18_ENTRY, loadOpenApiData } from '@mrp/screens/mrp/MRP18OpenApi';
import {
  EDITION_TAG_ENTERPRISE,
  MRP_ENTERPRISE_ONLY_ENTRIES,
  enterpriseGateHint,
  isEnterpriseOnlyApi,
  isEnterpriseOnlyRoute,
} from '@mrp/screens/mrp/editionGate';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';

const SCREENS = resolve(import.meta.dirname, '../../../screens/src/mrp');
const SHELL_SRC = readFileSync(join(SCREENS, 'MRP05AppShell.tsx'), 'utf8');
const MRP17_SRC = readFileSync(join(SCREENS, 'MRP17ErpAdapter.tsx'), 'utf8');
const MRP18_SRC = readFileSync(join(SCREENS, 'MRP18OpenApi.tsx'), 'utf8');

/** 去注释：只删行首起的块注释 → 丢整行注释 → 截行尾注释（跳过 URL） */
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

function render(Component: (props?: never) => unknown, props: Record<string, unknown> = {}): string {
  const html = renderToStaticMarkup(createElement(Component as never, props as never));
  return html.slice(html.search(/<div class="mrp-page[ "]/));
}

/** 结构指纹（类名序列 / aria / 文本节点）—— 比整段 HTML 更稳，比对更严 */
function fingerprint(html: string) {
  return {
    classes: [...html.matchAll(/class="([^"]+)"/g)].map((m) => m[1]!),
    aria: [...html.matchAll(/aria-(busy|disabled|live)="([^"]+)"/g)].map((m) => `aria-${m[1]}=${m[2]}`),
    texts: [...html.matchAll(/>([^<>]+)</g)]
      .map((m) => m[1]!.trim())
      .filter((t) => t !== ''),
  };
}

/**
 * 改动前实测抓取的结构指纹（2026-12-09，屏尚未加门禁时）。
 * docs/98 · item 28：MRP15 / MRP16 已由「本轮未建表」空态桩升级为真实数据屏，
 * 旧空态指纹按 docs/79 MRP17 同一先例迁移为下方 `MRP15_SSR_CLASSES` / `MRP16_SSR_CLASSES`
 * 精确类名序列 + 新业务文案 + 403/空态机检（只收紧不弱化，逐条登记见 docs/98 §断言迁移）。
 */
const MRP15_SSR_CLASSES = [
  'mrp-page mrp-ai-suggestions',
  'mrp-page__head', 'mrp-page__title', 'mrp-page__subtitle',
  'ui-crd', 'ui-crd__card', 'ui-crd__head', 'ui-crd__titles', 'ui-crd__title', 'ui-crd__desc', 'ui-crd__body',
  'mrp-filter-bar', 'kfilter', 'kfilter__grid',
  'kfilter__field', 'kfilter__label', 'ui-sel', 'ui-sel__trigger', 'ui-sel__value', 'ui-sel__chevron',
  'kfilter__field', 'kfilter__label', 'ui-sel', 'ui-sel__trigger', 'ui-sel__value', 'ui-sel__chevron',
  'kfilter__actions', 'mrp-more-filters', 'mrp-more-filters__body',
  'kfilter__label', 'ui-sel', 'ui-sel__trigger', 'ui-sel__value', 'ui-sel__chevron',
  'ui-button', 'ui-button__label',
  'ui-skl', 'ui-skl', 'ui-skl',
] as const;

const MRP16_SSR_CLASSES = [
  'mrp-page mrp-mcp-logs',
  'mrp-page__head', 'mrp-page__title', 'mrp-page__subtitle',
  'mrp-mcp-edition-note',
  'ui-crd', 'ui-crd__card', 'ui-crd__head', 'ui-crd__titles', 'ui-crd__title', 'ui-crd__desc', 'ui-crd__body',
  'mrp-filter-bar', 'kfilter', 'kfilter__grid',
  'kfilter__field', 'kfilter__label', 'ui-sel', 'ui-sel__trigger', 'ui-sel__value', 'ui-sel__chevron',
  'kfilter__field', 'kfilter__label', 'ui-sel', 'ui-sel__trigger', 'ui-sel__value', 'ui-sel__chevron',
  'kfilter__actions', 'mrp-more-filters', 'mrp-more-filters__body',
  'kfilter__field', 'kfilter__label', 'ui-sel', 'ui-sel__trigger', 'ui-sel__value', 'ui-sel__chevron',
  'kfilter__field', 'kfilter__label', 'ui-tf', 'ui-tf__box', 'ui-tf__input',
  'ui-button', 'ui-button__label',
  'ui-skl', 'ui-skl', 'ui-skl',
] as const;

const BASELINE = {
  MRP17: {
    classes: ['mrp-page', 'mrp-page__head', 'mrp-page__title', 'mrp-page__subtitle', 'ui-crd', 'ui-crd__card', 'ui-crd__head', 'ui-crd__titles', 'ui-crd__title', 'ui-crd__body', 'ui-skl', 'ui-skl', 'ui-skl'],
    aria: ['aria-busy=true', 'aria-live=polite'],
    texts: ['ERP 适配器', '本轮未建表，界面渲染诚实空态。', 'ERP 适配器'],
  },
  MRP18: {
    classes: ['mrp-page', 'mrp-page__head', 'mrp-page__title', 'mrp-page__subtitle', 'ui-crd', 'ui-crd__card', 'ui-crd__head', 'ui-crd__titles', 'ui-crd__title', 'ui-crd__body', 'ui-skl', 'ui-skl', 'ui-skl'],
    aria: ['aria-busy=true', 'aria-live=polite'],
    texts: ['开放接口与 Webhook', '按调用方权限与组织范围裁剪返回；Webhook 按事件推送并支持重试。', '接口调用方与 Webhook 订阅', '正在加载数据…'],
  },
} as const;

function spyApi() {
  const calls: string[] = [];
  return {
    calls,
    request: async (path: string) => {
      calls.push(path);
      return { items: [], total: 0 } as never;
    },
  };
}

describe('A · 个人版：企业版专属入口置灰 + 标「企业版」+ 不发请求', () => {
  for (const [name, Component, entry] of [
    ['MRP17ErpAdapter', MRP17ErpAdapter, MRP17_ENTRY],
    ['MRP18OpenApi', MRP18OpenApi, MRP18_ENTRY],
  ] as const) {
    it(`${name} 在个人版渲染门禁视图，且零请求`, async () => {
      const api = spyApi();
      const html = render(Component as never, { edition: 'personal', api });
      console.log(`A·${name} 个人版 ->`, html.slice(0, 260), '…');
      // ① 置灰 + 版本标记 + 页内说明
      expect(html).toContain('mrp-edition-gate');
      expect(html).toContain('is-locked');
      expect(html).toContain(`aria-disabled="true"`);
      expect(html).toContain(`data-gated="${entry.key}"`);
      expect(html).toContain(`data-feature="${entry.feature}"`);
      expect(html).toContain(EDITION_TAG_ENTERPRISE);
      expect(html).toContain(enterpriseGateHint(entry));
      // ② 文案红线：不威胁、不编造资费或办理流程
      expect(html).not.toMatch(/将被锁定|会被删除|数据将被|限期|价格|¥|元\/年|续费优惠|立即购买|扫码支付/);
      expect(enterpriseGateHint(entry)).not.toMatch(/将被锁定|会被删除|数据将被|价格|¥|元\/年|立即购买/);
      // ③ 数据组件没被挂载 → 没有骨架/空态卡片，也没有任何请求
      expect(html).not.toContain('ui-crd');
      expect(html).not.toContain('本轮未建表');
      expect(api.calls).toEqual([]);
      await new Promise((r) => setTimeout(r, 10));
      expect(api.calls, `${name} 在个人版仍然发起了请求`).toEqual([]);
    });
  }

  it('许可版本未知（null / undefined）时不门禁，避免误伤可用功能', () => {
    for (const edition of [null, undefined]) {
      expect(isEnterpriseOnlyApi(MRP17_ENTRY.apiPath, edition)).toBe(false);
    }
    const api = spyApi();
    const html = render(MRP17ErpAdapter as never, { api });
    expect(html).not.toContain('mrp-edition-gate');
    expect(html).toContain('ui-crd');
  });
});

describe('B · 企业版：MRP17 升级为真实配置读写（docs/79），MRP18 行为不变', () => {
  /**
   * docs/79：MRP-17 从「诚实空态」升级为**真实配置读写界面**（服务端 I-1 已建表与路由）——
   * 旧空态基线指纹被**有意替换**：这里改为断言新能力特征（比逐字符指纹更能钉住功能本身）。
   * MRP-18 未动，其旧基线指纹继续有效。
   */
  it('MRP17 enterprise：配置表单 + 保存/清除 + 密码型凭据 + 当前配置区在场（docs/79 新能力特征）', () => {
    const html = render(MRP17ErpAdapter as never, { edition: 'enterprise', permissions: ['read', 'manage-integration'] });
    expect(html).toContain('当前配置');
    expect(html).toContain('连接配置');
    expect(html).toContain('保存配置');
    expect(html).toContain('清除配置');
    expect(html).toContain('type="password"');
    expect(html).toContain('连接器（必填）');
    expect(html).toContain('同步对象（必填，至少一项）');
    expect(html).not.toContain('本轮未建表');
  });

  it('MRP18 在 enterprise 下的结构指纹等于改动前基线（本轮未动）', () => {
    expect(fingerprint(render(MRP18OpenApi as never, { edition: 'enterprise' }))).toEqual({
      classes: [...BASELINE.MRP18.classes],
      aria: [...BASELINE.MRP18.aria],
      texts: [...BASELINE.MRP18.texts],
    });
  });

  it('企业版取数走配置接口（请求接线随 I-1 升级；MRP18 仍按原路径）', async () => {
    const erp = spyApi();
    await loadErpAdapterData(erp as never);
    expect(erp.calls).toEqual(['/api/v1/integration/erp/config']);

    const open = spyApi();
    await loadOpenApiData(open as never);
    expect(open.calls).toEqual(['/api/v1/integration/api']);
  });
});

describe('C · 两版共有的入口：MRP15 / MRP16 升级为真实数据屏（docs/98 · item 28），整屏不按版本门禁', () => {
  it('MRP15（AI 建议）与 MRP16（MCP）在个人版仍渲染数据视图（不整屏门禁），旧空态指纹迁移为真实能力特征', () => {
    expect(isEnterpriseOnlyApi('/api/v1/ai/suggestions', 'personal')).toBe(false);
    expect(isEnterpriseOnlyApi('/api/v1/mcp/logs', 'personal')).toBe(false);

    const html15 = render(MRP15AISuggestions as never, { edition: 'personal' });
    expect(fingerprint(html15).classes).toEqual([...MRP15_SSR_CLASSES]);
    expect(fingerprint(html15).aria).toEqual(['aria-busy=true', 'aria-live=polite']);
    expect(html15).toContain('基于当前运算快照的净需求归因与处置建议；每条建议均可核对来源与计算过程。');
    expect(html15).toContain('正在加载数据…');
    expect(html15).toContain('建议类型');
    expect(html15).toContain('优先级');
    expect(html15).toContain('采纳状态');
    expect(html15).toContain('待处理');
    expect(html15).not.toContain('本轮未建表');
    expect(html15).not.toMatch(/生成\s*AI\s*建议|生成建议/);
    expect(html15).not.toContain('mrp-edition-gate');

    const html16 = render(MRP16Mcp as never, { edition: 'personal' });
    expect(fingerprint(html16).classes).toEqual([...MRP16_SSR_CLASSES]);
    expect(fingerprint(html16).aria).toEqual(['aria-busy=true', 'aria-live=polite']);
    expect(html16).toContain('记录 AI 助手对六类 MCP 工具的每次调用、入参、耗时与结果；查询类只读，写操作仅限触发运算与导出。');
    expect(html16).toContain('当前为标准版：MCP 服务仅支持本机已登录会话身份调用（单组织）');
    expect(html16).toContain('工具名');
    expect(html16).toContain('调用结果');
    expect(html16).toContain('读写类型');
    expect(html16).toContain('调用方');
    expect(html16).not.toContain('本轮未建表');
    expect(html16).not.toContain('mrp-edition-gate');
  });

  it('这两屏源码不出现整屏版本门禁引用；MRP-15 仅动作级 plan-execution 门禁，MRP-16 不再出现旧空态桩路径', () => {
    for (const file of ['MRP15AISuggestions.tsx', 'MRP16Mcp.tsx']) {
      const code = stripComments(readFileSync(join(SCREENS, file), 'utf8'));
      expect(code, `${file} 不该出现整屏版本门禁`).not.toContain('EnterpriseGateNotice');
      expect(code).not.toContain('isEnterpriseOnlyApi');
      expect(code).not.toContain('MRP_ENTERPRISE_ONLY_ENTRIES');
      expect(code).not.toContain('本轮未建表');
    }
    const m15 = stripComments(readFileSync(join(SCREENS, 'MRP15AISuggestions.tsx'), 'utf8'));
    expect(m15).toContain('hasPlanExecution');
    expect(m15).toContain('availableActions');
    const m16 = readFileSync(join(SCREENS, 'MRP16Mcp.tsx'), 'utf8');
    expect(m16).not.toContain('/api/v1/ai/mcp');
  });

  it('顶栏导航的置灰集合与页面门禁共用同一份清单（不会两套口径）', () => {
    const personal = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    const lockedRoutes = personal.filter((n) => n.locked).map((n) => n.to).sort();
    expect(lockedRoutes).toEqual(MRP_ENTERPRISE_ONLY_ENTRIES.map((e) => e.route).sort());
    for (const n of personal.filter((x) => x.locked)) expect(n.tag).toBe(EDITION_TAG_ENTERPRISE);
    const enterprise = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(enterprise.filter((n) => n.locked)).toEqual([]);
    // AI / MCP 两屏不在门禁集合里（PRD：MCP 两版都支持；AI 建议未定义）
    expect(isEnterpriseOnlyRoute('/ai/suggestions', 'personal')).toBe(false);
    expect(isEnterpriseOnlyRoute('/ai/mcp', 'personal')).toBe(false);
  });
});

describe('E · 机检与反向探针（stripComments，只读代码不读注释）—— docs/79 适配：MRP17 换「配置读写」新口径，MRP18 保留旧 loader 口径', () => {
  /** MRP18 旧口径：唯一 `.request(` 在 loader 体内（未改动，机检原样保留） */
  function requestOnlyInLoader18(code: string): boolean {
    const calls = [...code.matchAll(/\.request\(/g)];
    if (calls.length !== 1) return false;
    const at = calls[0]!.index!;
    const loaderAt = code.search(/export async function load\w*\(/);
    if (loaderAt < 0) return false;
    const loaderEnd = code.indexOf('\nexport', loaderAt + 5);
    return at > loaderAt && (loaderEnd === -1 || at < loaderEnd);
  }

  /** 共通：分发器（带门禁分支的那个 export function）体内没有 `.request(` 或 `useResource(` */
  function dispatcherIsPure(code: string): boolean {
    const at = code.search(/export function MRP1[78]\w*\(props/);
    if (at < 0) return false;
    const end = code.indexOf('\nfunction ', at);
    const body = code.slice(at, end < 0 ? code.length : end);
    return (
      body.includes('isEnterpriseOnlyApi(') &&
      !body.includes('.request(') &&
      !body.includes('useResource(')
    );
  }

  /** 路径常量只能来自共用清单，屏内不得硬编码 */
  function noHardcodedApiPath(code: string): boolean {
    return !/['"`]\/api\/v1\/integration\//.test(code);
  }

  /** 门禁视图必须真的被分发器使用 */
  function gateWired(code: string): boolean {
    return code.includes('isEnterpriseOnlyApi(') && code.includes('<EnterpriseGateNotice');
  }

  /** 顶栏必须循环共用清单（而不是自己再写两条） */
  function shellUsesSharedList(code: string): boolean {
    return /for \(const entry of MRP_ENTERPRISE_ONLY_ENTRIES\)/.test(code);
  }

  /**
   * MRP17 docs/79 新口径的结构性保证：
   * ① 请求**集中在 `defaultErpConfigApi` 工厂**（load/save/clear 三处 client.request），
   *    路径来自共用清单的 `configApiPath`（屏内无硬编码）；
   * ② 分发器体内无请求、无 hook（个人版门禁分支连数据组件都不挂载）；
   * ③ 提交错误经 `CreateFormError` 漏斗；凭据输入是密码型；
   * ④ 明文字段**不进 localStorage / sessionStorage**（docs/79 凭据红线）。
   */
  function erpConfigWired17(code: string): boolean {
    if (!code.includes('function defaultErpConfigApi(): ErpConfigApi {')) return false;
    const factoryAt = code.indexOf('function defaultErpConfigApi');
    const factoryEnd = code.indexOf('\n}', factoryAt + 10);
    const factory = code.slice(factoryAt, factoryEnd < 0 ? code.length : factoryEnd);
    if ((factory.match(/client\.request\(/g) ?? []).length !== 3) return false; // load/save/clear
    if (!factory.includes('MRP17_ENTRY.configApiPath')) return false; // 路径来自共用清单
    // 分发器纯净（同旧口径）
    if (!dispatcherIsPure(code)) return false;
    // 错误漏斗 + 密码型凭据
    if (!code.includes('<CreateFormError error={submitError} />')) return false;
    if (!code.includes('type="password"')) return false;
    // 凭据明文不进浏览器存储
    if (/localStorage|sessionStorage/.test(code)) return false;
    // 校验纯函数被引用（必填/枚举不过不发请求的判定来源）
    if (!code.includes('validateErpConfig(values)')) return false;
    if (!code.includes('if (Object.keys(errors).length > 0) return;')) return false;
    return true;
  }

  it('正向：MRP17 接了门禁 + 配置 API 集中 + 分发器纯净 + 漏斗与密码控件；MRP18 保留旧 loader 口径', () => {
    const m17 = stripComments(MRP17_SRC);
    const m18 = stripComments(MRP18_SRC);
    expect(gateWired(m17)).toBe(true);
    expect(erpConfigWired17(m17)).toBe(true);
    expect(gateWired(m18)).toBe(true);
    expect(requestOnlyInLoader18(m18)).toBe(true);
    expect(dispatcherIsPure(m18)).toBe(true);
    expect(noHardcodedApiPath(m17)).toBe(true);
    expect(noHardcodedApiPath(m18)).toBe(true);
    expect(m17).toContain("from './editionGate'");
    // 共用清单内容正确且是唯一来源（apiPath + docs/79 的 configApiPath）
    expect(MRP_ENTERPRISE_ONLY_ENTRIES.map((e) => e.apiPath).sort()).toEqual([
      '/api/v1/integration/api',
      '/api/v1/integration/erp',
    ]);
    expect(MRP_ENTERPRISE_ONLY_ENTRIES.map((e) => e.feature).sort()).toEqual(['erp-adapter', 'open-api']);
    expect(MRP17_ENTRY.configApiPath).toBe('/api/v1/integration/erp/config');
    const shell = stripComments(SHELL_SRC);
    expect(shellUsesSharedList(shell)).toBe(true);
    expect(shell).toContain('isEnterpriseOnlyRoute(');
    expect(shell).not.toContain("tag: '企业版'");
  });

  it('反向探针①：把门禁分支删掉（个人版照样挂载数据组件）→ 机检判红', () => {
    const regression = MRP17_SRC.replace(
      'if (isEnterpriseOnlyApi(MRP17_ENTRY.apiPath, edition)) {',
      'if (false) {',
    );
    expect(regression, '探针没改动任何文本').not.toBe(MRP17_SRC);
    expect(gateWired(stripComments(regression))).toBe(false);
  });

  it('反向探针②：把请求写回分发器（个人版又会发请求）→ 机检判红', () => {
    const regression = MRP17_SRC.replace(
      'export function MRP17ErpAdapter(props: MRP17ErpAdapterProps = {}) {',
      'export function MRP17ErpAdapter(props: MRP17ErpAdapterProps = {}) {\n  void client.request(MRP17_ENTRY.apiPath);',
    );
    const code = stripComments(regression);
    expect(code).not.toBe(stripComments(MRP17_SRC));
    expect(dispatcherIsPure(code), '分发器里多出请求点，却没被抓出').toBe(false);
  });

  it('反向探针③：屏内硬编码接口路径（绕过共用清单）→ 机检判红', () => {
    const regression = MRP17_SRC.replace(
      "const path = MRP17_ENTRY.configApiPath!;",
      "const path = '/api/v1/integration/erp/config';",
    );
    expect(regression).not.toBe(MRP17_SRC);
    expect(noHardcodedApiPath(stripComments(regression))).toBe(false);
  });

  it('反向探针④：顶栏退回自己写两条（两套口径分叉）→ 机检判红', () => {
    const regression = SHELL_SRC.replace(
      'for (const entry of MRP_ENTERPRISE_ONLY_ENTRIES) {',
      "for (const entry of [{ key: 'mrp-17', label: 'ERP 适配器', route: '/integration/erp' }] as never[]) {",
    );
    expect(regression).not.toBe(SHELL_SRC);
    expect(shellUsesSharedList(stripComments(regression))).toBe(false);
  });
});
