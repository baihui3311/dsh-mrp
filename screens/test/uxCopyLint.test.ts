/**
 * UX S0（item 39）文案 lint / 状态一致性 / 主按钮与筛选静态断言。
 *
 * 目标：把「技术词误上屏」变成会判红的回归机检，并钉住：
 *  ① 可见文案禁词（功能位 / 原始功能键 / 错误码 / reasonCode / runId / 英文占位 / 开发口吻 / 孤立编号）；
 *  ② LicenseErrorState 四码 + 默认分支业务化（发生什么 + 下一步，不含原始技术键）；
 *  ③ PermissionHint / editionGate 门禁文案业务化；
 *  ④ 关键屏提示条 ≤1、主按钮唯一、筛选区默认折叠但功能字段不丢；
 *  ⑤ 反向探针：合成回归样本必须判红（证明 lint 不是空转）。
 *
 * 识别口径（与任务书一致）：只检查**可能上屏**的字符串——JSX 文本、可见属性
 * （title/subtitle/description/label/placeholder/hint/aria-label/emptyText/…）、
 * 可见命名常量（*_LABEL/_TEXT/_TITLE/_SUBTITLE/_HINT/_NOTE/_DESCRIPTION/_COPY/_MESSAGE/_ERROR 等）
 * 与返回可见文案的函数返回值。内部标识符（key / type / 路由 path / className / data-* 属性）不在此列；
 * 因此 `'plan-execution' as const` 这类内部常量不会被误判，而一旦它被拼进标题/说明/JSX 文本就会判红。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ApiError, ApiUnavailableError } from '@mrp/api-client';
import {
  Button,
  DataState,
  DataTable,
  Dialog,
  Select,
  TextField,
  businessErrorMessage,
  genericErrorCopy,
  licenseErrorCopy,
  permissionLabel,
  type ResourceState,
} from '@mrp/ui';
import { PermissionHint } from '@mrp/screens/mrp/masterDataUi';
import {
  AUTH01_ACTIVATE_SCOPE_NOTICE,
  AUTH03_TRANSFER_SCOPE_NOTICE,
  AUTH04_LICENSE_IMPORT_GATE,
  EditionGateView,
  MRP_ENTERPRISE_ONLY_ENTRIES,
  PLAN_EXECUTION_GATE_HINT,
  enterpriseGateHint,
} from '@mrp/screens/mrp/editionGate';
import { MRP15AISuggestionsView, type MRP15AISuggestionsViewProps } from '@mrp/screens/mrp/MRP15AISuggestions';
import { MRP16McpView, type MRP16McpViewProps } from '@mrp/screens/mrp/MRP16Mcp';
import { MRP06MaterialsView } from '@mrp/screens/mrp/MRP06Materials';
import { MRP07BomView } from '@mrp/screens/mrp/MRP07Bom';
import { MRP08PartnersView } from '@mrp/screens/mrp/MRP08Partners';
import { MRP09CalendarView } from '@mrp/screens/mrp/MRP09Calendar';
import { MRP10ForecastsView } from '@mrp/screens/mrp/MRP10Forecasts';
import { MRP11SalesOrdersView } from '@mrp/screens/mrp/MRP11SalesOrders';
import { MRP12DemandPool } from '@mrp/screens/mrp/MRP12DemandPool';
import { MRP13InventoryView } from '@mrp/screens/mrp/MRP13Inventory';
import { MRP14SupplyBatchView } from '@mrp/screens/mrp/MRP14SupplyBatch';
import { MRP03Runs } from '@mrp/screens/mrp/MRP03Runs';
import { MRP04Plans, PlanLifecycleActions, type PlanLifecycleActionsProps } from '@mrp/screens/mrp/MRP04Plans';
import { MRP17ErpAdapter } from '@mrp/screens/mrp/MRP17ErpAdapter';
import { MRP18OpenApi } from '@mrp/screens/mrp/MRP18OpenApi';
import { MRP19Organization } from '@mrp/screens/mrp/MRP19Organization';
import { MRP20Locale } from '@mrp/screens/mrp/MRP20Locale';
import { MRP21Users } from '@mrp/screens/mrp/MRP21Users';
import { MRP22Audit, auditAfterValueText, auditObjectTypeLabel } from '@mrp/screens/mrp/MRP22Audit';
import { MRP23License } from '@mrp/screens/mrp/MRP23License';
import { AUTH01Activate } from '@mrp/screens/auth/AUTH01Activate';
import { AUTH02LicenseStatus } from '@mrp/screens/auth/AUTH02LicenseStatus';
import { AUTH03Transfer } from '@mrp/screens/auth/AUTH03Transfer';
import { AUTH04LicenseImport } from '@mrp/screens/auth/AUTH04LicenseImport';
import { AccountMenu, MrpShell } from '@mrp/ui-shell';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';
import type { PlanOrder, PlanStatus } from '@mrp/api-client';

const REPO = resolve(import.meta.dirname, '../..');

/* ─────────────────────────── ① 可见文案禁词扫描器 ─────────────────────────── */

const FORBIDDEN_RULES: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: '功能位/权限位', re: /功能位|权限位/ },
  { label: 'entitlement 原始键', re: /entitlement/i },
  { label: 'plan-execution 原始功能键', re: /plan-execution/ },
  { label: 'ai-suggestion 原始功能键', re: /ai-suggestion/ },
  { label: '许可四码原始错误码', re: /FEATURE_NOT_ENTITLED|LICENSE_READ_ONLY|LICENSE_LIMIT_EXCEEDED|\bFORBIDDEN\b/ },
  { label: 'reasonCode/runId/phase/snapshotId/orgId/userId 原始字段名', re: /reasonCode|\brunId\b|\bphase\b|\bsnapshotId\b|\borgId\b|\buserId\b/ },
  { label: 'mcp 原始功能键（小写）', re: /\bmcp\b/ },
  { label: '其它原始错误码', re: /\b[A-Z]{2,}_[A-Z0-9_]+\b/ },
  { label: '原始权限键', re: /\b(?:write-masterdata|write-demand|write-supply|trigger-run|confirm-plan|force-close-plan|save-parameters|manage-orgs|manage-users|manage-integration)\b/ },
  { label: '原始版本枚举', re: /\b(?:personal|enterprise)\b/ },
  { label: '英文占位', re: /Choose…|Select…|\bPlease\s|Please select|Search…|Pick a date|No results|Add row|Double-click|Show password|Hide password/ },
  { label: '接口路径/HTTP 码', re: /\/api\/v\d|HTTP_\d{3}/ },
  { label: '开发口吻/PRD 编号', re: /本轮|PRD\s*[§\d]|服务端|前端直接|接口返回错误|出路：|未订阅|不透明凭证|参数摘要\s*\+\s*执行|⑤\s*运算中保存退出|不删数据|不卸载程序/ },
  { label: '孤立编号', re: /[①-⑳]/ },
];

const VISIBLE_ATTRS = new Set([
  'title',
  'subtitle',
  'description',
  'label',
  'placeholder',
  'hint',
  'aria-label',
  'emptyTitle',
  'emptyText',
  'unavailableTitle',
  'unavailableText',
  'confirmLabel',
  'cancelLabel',
  'submitLabel',
  'moreLabel',
  'text',
  'notice',
  'message',
]);

const VISIBLE_PROP_NAMES = new Set([
  'label',
  'title',
  'subtitle',
  'description',
  'text',
  'hint',
  'placeholder',
  'confirmLabel',
  'cancelLabel',
  'submitLabel',
  'emptyTitle',
  'emptyText',
  'unavailableTitle',
  'unavailableText',
  'moreLabel',
  'message',
  'notice',
]);

const VISIBLE_CONST_RE =
  /(?:^|_)(?:LABEL|LABELS|TEXT|TITLE|SUBTITLE|NOTE|HINT|DESCRIPTION|COPY|MESSAGE|ERROR|WARNING|PROMPT|PLACEHOLDER|EMPTY|NOTICE)(?:_|$)/i;

const VISIBLE_FN_RE = /(?:Hint|Text|Label|Message|Notice|Title|Subtitle|Description|Copy|Note|Reason)$/;
const VISIBLE_FN_ALLOWLIST = new Set(['deriveMrpLoginStatus']);
const NON_VISIBLE_FN_RE = /(?:Path|Url|Endpoint|Request|Fetch|Key|Code|Id)$/;

export interface VisibleFragment {
  readonly text: string;
  readonly line: number;
}

export interface LintFinding {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly rule: string;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** 收集表达式里的可见静态文案：字符串、模板静态片段、三元分支；不扫描内部函数调用的参数 */
function collectFromExpr(node: ts.Expression | undefined, sf: ts.SourceFile, out: VisibleFragment[]): void {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push({ text: node.text, line: lineOf(sf, node) });
    return;
  }
  if (ts.isTemplateExpression(node)) {
    out.push({ text: node.head.text, line: lineOf(sf, node.head) });
    for (const span of node.templateSpans) out.push({ text: span.literal.text, line: lineOf(sf, span.literal) });
    return;
  }
  if (ts.isParenthesizedExpression(node)) {
    collectFromExpr(node.expression, sf, out);
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectFromExpr(node.whenTrue, sf, out);
    collectFromExpr(node.whenFalse, sf, out);
    return;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    collectFromExpr(node.left, sf, out);
    collectFromExpr(node.right, sf, out);
    return;
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) if (ts.isExpression(el)) collectFromExpr(el, sf, out);
  }
}

function nameText(name: ts.PropertyName | ts.BindingName | undefined): string {
  if (!name) return '';
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return '';
}

/** 扫描源码：返回所有可见字符串片段（不含注释、className、data-* 等内部标识） */
export function extractVisibleFragments(fileName: string, source: string): VisibleFragment[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const out: VisibleFragment[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const text = node.getText(sf).trim();
      if (text !== '') out.push({ text, line: lineOf(sf, node) });
    } else if (ts.isJsxAttribute(node)) {
      const attrName = nameText(node.name);
      if (VISIBLE_ATTRS.has(attrName) && node.initializer) {
        const init = node.initializer;
        if (ts.isStringLiteral(init)) out.push({ text: init.text, line: lineOf(sf, init) });
        else if (ts.isJsxExpression(init)) collectFromExpr(init.expression, sf, out);
      }
    } else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) {
      collectFromExpr(node.expression, sf, out);
    } else if (ts.isVariableDeclaration(node)) {
      const name = nameText(node.name);
      const internalName = /(?:^|_)(?:CODE|KEY|IDS?|PATH|URL|TOKEN)(?:_|$)/i.test(name);
      if (VISIBLE_CONST_RE.test(name) && !internalName && node.initializer) collectFromExpr(node.initializer, sf, out);
    } else if (ts.isPropertyAssignment(node)) {
      const prop = nameText(node.name);
      if (VISIBLE_PROP_NAMES.has(prop)) collectFromExpr(node.initializer, sf, out);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const calleeName = ts.isIdentifier(callee) ? callee.text : '';
      if (/^set(?:Notice|ActionError|SubmitError|Error|ActionMessage)$/.test(calleeName)) {
        for (const arg of node.arguments) collectFromExpr(arg, sf, out);
      }
    } else if (ts.isReturnStatement(node) && node.expression) {
      let fn: ts.Node | undefined = node.parent;
      while (fn && !ts.isFunctionDeclaration(fn) && !ts.isFunctionExpression(fn) && !ts.isArrowFunction(fn)) {
        fn = fn.parent;
      }
      const fnName = fn && 'name' in fn && fn.name && ts.isIdentifier(fn.name) ? fn.name.text : '';
      if (fn && (VISIBLE_FN_RE.test(fnName) || VISIBLE_FN_ALLOWLIST.has(fnName)) && !NON_VISIBLE_FN_RE.test(fnName)) {
        collectFromExpr(node.expression, sf, out);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return out;
}

export function lintSource(fileName: string, source: string): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const frag of extractVisibleFragments(fileName, source)) {
    for (const rule of FORBIDDEN_RULES) {
      if (rule.re.test(frag.text)) {
        findings.push({ file: fileName, line: frag.line, text: frag.text, rule: rule.label });
      }
    }
  }
  return findings;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'vendor' || name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.includes('.test.')) out.push(full);
  }
  return out;
}

const SCAN_ROOTS = [
  join(REPO, 'screens/src'),
  join(REPO, 'packages/ui/src/components'),
  join(REPO, 'packages/ui/src/i18n'),
  join(REPO, 'packages/ui-shell/src'),
  join(REPO, 'apps/preview/src'),
].flatMap((root) => walkFiles(root));

describe('① 静态禁词 lint：业务可见文案不含技术词/原始键/英文占位/开发口吻', () => {
  it('扫描全部业务 UI 可见字符串，禁词命中为 0', () => {
    const findings = SCAN_ROOTS.flatMap((file) => {
      const rel = relative(REPO, file);
      return lintSource(rel, readFileSync(file, 'utf8'));
    });
    const message = findings
      .map((f) => `${f.file}:${f.line} [${f.rule}] ${f.text.slice(0, 100)}`)
      .join('\n');
    expect(findings, `发现可见文案违规：\n${message}`).toEqual([]);
  });

  it('扫描范围覆盖至少 40 个业务 UI 文件（防空转）', () => {
    expect(SCAN_ROOTS.length).toBeGreaterThanOrEqual(40);
  });

  it('item 40 新 Agent 界面文件全部纳入扫描；affectUI 官方 vendor 源码按第三方原样排除', () => {
    const rels = SCAN_ROOTS.map((file) => relative(REPO, file));
    for (const rel of [
      'screens/src/agent/agentModel.ts',
      'screens/src/agent/AgentComposer.tsx',
      'screens/src/agent/AgentShell.tsx',
      // doc 68：会话面板与四卡是新写入面，一并纳入文案扫描
      'screens/src/agent/AgentSessionPanel.tsx',
      'screens/src/agent/AgentOverviewCards.tsx',
      'screens/src/agent/AgentEntry.tsx',
      'screens/src/agent/AgentConversation.tsx',
      'screens/src/agent/AgentWorkspace.tsx',
      'screens/src/agent/affectuiExports.ts',
      'apps/preview/src/agentRouting.ts',
    ]) {
      expect(rels, `${rel} 应被 uxCopyLint 扫描`).toContain(rel);
    }
    // 官方组件源码原样保留、英文内建文案不受本项目文案规范改写；外层包装与页面文案仍被上面的扫描覆盖
    expect(rels.some((rel) => rel.includes('/vendor/'))).toBe(false);
    // 反向探针：把新技术词写进新 Agent 文案常量 → 判红
    const bad = `export const AGENT_DEMO_HINT = '当前角色无 trigger-run 权限（服务端拒绝）';`;
    const findings = lintSource('screens/src/agent/synthetic.tsx', bad);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.map((f) => f.rule)).toContain('原始权限键');
  });

  it('反向探针：把「功能位 / plan-execution / FEATURE_NOT_ENTITLED / Choose…」写进 JSX/标签/常量 → 判红', () => {
    const bad = `
      export function Demo() {
        return (
          <div>
            <span>此功能需功能位 plan-execution</span>
            <TextField label="Choose…" />
            <Button title="FEATURE_NOT_ENTITLED">提交</Button>
          </div>
        );
      }
      export const DEMO_HINT = '未包含 ai-suggestion 功能位';
    `;
    const findings = lintSource('synthetic.tsx', bad);
    const labels = findings.map((f) => f.rule);
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(labels).toContain('功能位/权限位');
    expect(labels).toContain('plan-execution 原始功能键');
    expect(labels).toContain('许可四码原始错误码');
    expect(labels).toContain('英文占位');
  });

  it('反向探针：内部标识符/注释/className 中的同名词不误报（受控范围）', () => {
    const clean = `
      // 注释里提到 功能位 / plan-execution / Choose… 不是可见文案
      export const FEATURE = 'plan-execution' as const;
      export function Demo() {
        return <div className="mrp-ai-suggestions" data-feature="plan-execution">正常业务文案</div>;
      }
    `;
    expect(lintSource('clean.tsx', clean)).toEqual([]);
  });
});

/* ─────────────────────────── ② 错误 / 门禁文案业务化 ─────────────────────────── */

const FOUR_CODES: readonly { code: string; details: Record<string, unknown> }[] = [
  {
    code: 'LICENSE_LIMIT_EXCEEDED',
    details: { label: '组织数', limit: 1, current: 1, prospective: 2, edition: 'personal', licenseStatus: 'active' },
  },
  { code: 'FEATURE_NOT_ENTITLED', details: { edition: 'personal', feature: 'plan-execution' } },
  { code: 'LICENSE_READ_ONLY', details: { reasonCode: 'LICENSE_EXPIRED' } },
  { code: 'FORBIDDEN', details: { requiredPermission: 'write-masterdata' } },
];

const RAW_TECHNICAL_RE =
  /功能位|权限位|entitlement|plan-execution|ai-suggestion|FEATURE_NOT_ENTITLED|LICENSE_READ_ONLY|LICENSE_LIMIT_EXCEEDED|FORBIDDEN|reasonCode|runId|write-masterdata|write-demand|write-supply|trigger-run|confirm-plan|force-close-plan|save-parameters|manage-orgs|manage-users|manage-integration|\bpersonal\b|\benterprise\b/;

describe('② LicenseErrorState 四码 + 默认分支：发生什么 + 下一步，不裸出原始技术键', () => {
  for (const { code, details } of FOUR_CODES) {
    it(`${code}：标题/正文业务化且含下一步，无原始 code / 功能键 / 权限键 / 版本枚举`, () => {
      const copy = licenseErrorCopy(code, '请求被拒绝', details);
      const text = [copy.title, ...copy.lines].join(' ');
      expect(copy.title.length).toBeGreaterThan(4);
      expect(copy.lines.length).toBeGreaterThanOrEqual(2);
      expect(text).not.toMatch(RAW_TECHNICAL_RE);
      expect(text).not.toContain(code);
      expect(text).toMatch(/下一步|请|可在/);
    });
  }

  it('默认分支：未知错误码/含原始键的 message 不上屏，只给业务兜底 + 下一步', () => {
    const copy = licenseErrorCopy('SOME_NEW_CODE', '功能位 plan-execution 被 FEATURE_NOT_ENTITLED 拒绝（/api/v1/x）', null);
    const text = [copy.title, ...copy.lines].join(' ');
    expect(text).toContain('操作未完成');
    expect(text).toContain('请稍后重试');
    expect(text).not.toMatch(RAW_TECHNICAL_RE);
    expect(text).not.toContain('SOME_NEW_CODE');
    expect(text).not.toContain('/api/');
  });

  it('错误映射纯函数：ApiUnavailableError / 技术 message / 401 都映射为业务中文且含下一步', () => {
    const unavailable = businessErrorMessage(new ApiUnavailableError('/api/v1/runs'));
    expect(unavailable).toContain('本机服务尚未启动');
    expect(unavailable).not.toContain('/api/');
    const technical = businessErrorMessage(new ApiError('/api/v1/x', 403, 'FORBIDDEN', '当前角色无 write-masterdata 权限'));
    expect(technical).toContain('当前账号没有此操作权限');
    expect(technical).toContain('联系管理员');
    expect(technical).not.toContain('write-masterdata');
    const unauthorized = businessErrorMessage(new ApiError('/api/v1/x', 401, 'UNAUTHORIZED', '未登录'));
    expect(unauthorized).toContain('登录状态已失效');
    expect(genericErrorCopy('VALIDATION_FAILED', '组织编码必填。').lines.join(' ')).toContain('重新提交');
  });
});

describe('③ PermissionHint / editionGate 门禁文案业务化', () => {
  const visibleText = (html: string): string =>
    [...html.matchAll(/>([^<>]+)</g)].map((m) => m[1]!.trim()).filter(Boolean).join(' | ');

  it('PermissionHint：无权限映射中文业务名；许可只读给统一的只读提示；不裸出原始权限键', () => {
    for (const [perm, label] of [
      ['write-masterdata', '维护主数据'],
      ['write-demand', '维护需求'],
      ['write-supply', '维护供应'],
      ['manage-orgs', '管理组织'],
      ['export', '导出'],
    ] as const) {
      const html = renderToStaticMarkup(createElement(PermissionHint, { permission: perm }));
      expect(html).toContain('当前账号没有');
      expect(html).toContain(`${label}权限`);
      expect(html).toContain('请联系管理员为你的角色开通');
      expect(visibleText(html)).not.toContain(perm);
    }
    const ro = renderToStaticMarkup(createElement(PermissionHint, { permission: 'write-masterdata', readOnly: true }));
    expect(ro).toContain('许可已到期或处于只读状态，当前只能查看');
    expect(ro).toContain('续期或重新激活许可后即可继续操作');
    expect(visibleText(ro)).not.toContain('write-masterdata');
  });

  it('editionGate：企业版门禁 / AUTH 四屏适用范围 / 计划执行门禁均业务化，不裸出功能键/API 路径', () => {
    for (const entry of MRP_ENTERPRISE_ONLY_ENTRIES) {
      const hint = enterpriseGateHint(entry);
      expect(hint).toContain('企业版');
      expect(hint).toContain('许可与版本');
      expect(hint).not.toMatch(RAW_TECHNICAL_RE);
      expect(hint).not.toContain(entry.feature);
      expect(hint).not.toContain(entry.apiPath);
      const html = renderToStaticMarkup(
        createElement(EditionGateView, {
          gateKey: entry.key,
          feature: entry.feature,
          title: entry.label,
          subtitle: '当前版本暂不可用',
          label: entry.label,
          hint,
        }),
      );
      const text = visibleText(html);
      expect(text).not.toContain(entry.feature);
      expect(text).not.toContain('功能位');
    }
    for (const notice of [AUTH01_ACTIVATE_SCOPE_NOTICE, AUTH03_TRANSFER_SCOPE_NOTICE, AUTH04_LICENSE_IMPORT_GATE]) {
      expect(notice.hint).not.toMatch(RAW_TECHNICAL_RE);
      expect(notice.hint).toContain('许可');
    }
    expect(PLAN_EXECUTION_GATE_HINT).toContain('计划执行');
    expect(PLAN_EXECUTION_GATE_HINT).not.toMatch(RAW_TECHNICAL_RE);
    expect(PLAN_EXECUTION_GATE_HINT).toContain('许可与版本');
  });
});


describe('③b 组件默认文案与状态一致性：Select 占位 / DataState 加载与不可用 / AccountMenu 角色中文', () => {
  it('Select 未传 placeholder 时显示中文「请选择」，不出现 vendor 英文默认值 Choose…', () => {
    const html = renderToStaticMarkup(
      createElement(Select, { 'aria-label': '批量规则', options: [], value: null, onChange: () => undefined }),
    );
    expect(html).toContain('请选择');
    expect(html).not.toContain('Choose…');
  });

  it('DataState：加载有明确文案；接口不可用给原因 + 下一步，不出现旧开发说明', () => {
    const loading = renderToStaticMarkup(
      createElement(DataState as never, {
        state: { data: null, loading: true, unavailable: false, error: null, reload: () => undefined },
        children: () => null,
      }),
    );
    expect(loading).toContain('aria-busy="true"');
    expect(loading).toContain('正在加载数据…');

    const unavailable = renderToStaticMarkup(
      createElement(DataState as never, {
        state: { data: null, loading: false, unavailable: true, error: null, reload: () => undefined },
        children: () => null,
      }),
    );
    expect(unavailable).toContain('本机服务尚未启动');
    expect(unavailable).toContain('请确认本机服务已启动后重新进入本页');
    expect(unavailable).not.toContain('本轮为界面阶段');
    expect(unavailable).not.toContain('暂无数据');
  });

  it('AccountMenu 触发器：角色显示中文业务名，不裸出 admin 等原始角色键', () => {
    const html = renderToStaticMarkup(
      createElement(AccountMenu as never, {
        session: {
          accountId: 'admin',
          displayName: '管理员',
          orgId: 'default',
          roles: ['admin'],
          permissions: ['read', 'write-masterdata'],
          locale: 'zh-CN',
        },
        onLogout: () => undefined,
      }),
    );
    expect(html).toContain('管理员');
    expect(html).not.toMatch(/>admin</);
    expect(html).not.toContain('write-masterdata');
  });
});


describe('③c 审计页业务化：对象类型与变更后值不裸出内部键/JSON', () => {
  it('对象类型映射为中文；未知类型显示「其他记录」', () => {
    expect(auditObjectTypeLabel('auth-login')).toBe('登录');
    expect(auditObjectTypeLabel('auth-logout')).toBe('退出登录');
    expect(auditObjectTypeLabel('sample_dataset')).toBe('示例数据');
    expect(auditObjectTypeLabel('SOME_NEW_OBJECT')).toBe('其他记录');
  });

  it('变更后值：JSON 字段映射中文，布尔转「是/否」，不裸出 orgId / tokenInvalidated / is_sample', () => {
    const login = auditAfterValueText('auth-login', '{"account":"admin","remember":true,"orgId":"ORG-HZ"}');
    expect(login).toContain('账号：admin');
    expect(login).toContain('记住登录：是');
    expect(login).toContain('组织：当前组织');
    expect(login).not.toMatch(/orgId|remember|tokenInvalidated|[{}]/);
    const logout = auditAfterValueText('auth-logout', '{"ok":true,"tokenInvalidated":true}');
    expect(logout).toContain('结果：是');
    expect(logout).toContain('会话失效：是');
    expect(logout).not.toContain('tokenInvalidated');
    const sample = auditAfterValueText('sample_dataset', '示例数据集载入（全部行 is_sample = 1）');
    expect(sample).toBe('示例数据已载入');
    expect(sample).not.toContain('is_sample');
  });
});

/* ─────────────────────────── ④ 提示条 ≤1 / 主按钮唯一 / 筛选折叠 ─────────────────────────── */

const ready = <T,>(data: T): ResourceState<T> => ({
  data,
  loading: false,
  unavailable: false,
  error: null,
  reload: () => undefined,
});

function render(Component: unknown, props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(Component as never, props as never));
}

function primaryButtons(html: string): string[] {
  const clean = html.replace(/<style[\s\S]*?<\/style>/g, '');
  return [...clean.matchAll(/data-variant="primary"[\s\S]*?ui-button__label"[^>]*>([^<]*)</g)].map((m) => m[1]!.trim());
}

const ADMIN_PERMS = [
  'read',
  'export',
  'write-masterdata',
  'write-demand',
  'write-supply',
  'manage-orgs',
  'manage-users',
  'manage-integration',
  'trigger-run',
  'confirm-plan',
  'force-close-plan',
  'save-parameters',
];

describe('④ 关键屏：提示条 ≤1、唯一主按钮、筛选区默认折叠但字段不丢', () => {
  it('主数据 9 屏：写权限下列表视图最多 1 个 primary（且是屏主任务按钮）', () => {
    const materialRow = {
      materialId: 'M-1', code: 'M-1', name: '螺栓', materialType: 'purchased', acquisition: 'purchase',
      baseUnit: 'PC', purchaseLeadTimeDays: 3, manufacturingLeadTimeDays: null, safetyStock: 0,
      minOrderQty: 0, packMultiple: 0, fixedLot: 0, defaultSupplierId: null, status: 'enabled',
    };
    const cases: readonly [string, unknown, Record<string, unknown>, string | null][] = [
      ['MRP06', MRP06MaterialsView, { state: ready({ items: [materialRow], total: 1 }), canWrite: true, notice: null, onOpenCreate: () => undefined, onOpenEdit: () => undefined, onOpenStop: () => undefined, onOpenEnable: () => undefined }, '新增物料'],
      ['MRP07', MRP07BomView, { state: ready({ versions: { items: [], total: 0 }, lines: { items: [], total: 0 } }), canWrite: true, materials: [], notice: null, onOpenVersionCreate: () => undefined, onOpenVersionEdit: () => undefined, onOpenVersionStop: () => undefined, onOpenLineCreate: () => undefined, onOpenLineEdit: () => undefined, onOpenLineStop: () => undefined }, '新增 BOM 版本'],
      ['MRP08', MRP08PartnersView, { state: ready({ suppliers: { items: [], total: 0 }, customers: { items: [], total: 0 } }), canWrite: true, notice: null, onOpenSupplierCreate: () => undefined, onOpenSupplierEdit: () => undefined, onOpenSupplierStop: () => undefined, onOpenSupplierEnable: () => undefined, onOpenCustomerCreate: () => undefined, onOpenCustomerEdit: () => undefined, onOpenCustomerStop: () => undefined }, '新增供应商'],
      ['MRP09', MRP09CalendarView, { state: ready({ calendars: { items: [], total: 0 }, exceptions: { items: [], total: 0 } }), canWrite: true, notice: null, onOpenCalendarCreate: () => undefined, onOpenCalendarEdit: () => undefined, onOpenCalendarStop: () => undefined, onOpenExceptionCreate: () => undefined, onOpenExceptionEdit: () => undefined, onOpenExceptionStop: () => undefined }, '新增日历'],
      ['MRP10', MRP10ForecastsView, { state: ready({ batches: { items: [], total: 0 }, lines: { items: [], total: 0 } }), canWrite: true, materials: [], notice: null, onOpenBatchCreate: () => undefined, onOpenBatchEdit: () => undefined, onOpenBatchStop: () => undefined, onOpenLineCreate: () => undefined, onOpenLineEdit: () => undefined, onOpenLineStop: () => undefined }, '新增预测批次'],
      ['MRP11', MRP11SalesOrdersView, { state: ready({ items: [], total: 0 }), canWrite: true, materials: [], notice: null, onOpenCreate: () => undefined, onOpenEdit: () => undefined, onOpenStop: () => undefined }, '新增订单行'],
      // doc 57 · O8b1：本屏新增快照清单区（录入 / 导入两条入口都是 secondary，primary 仍是「录入现存批次」）
      ['MRP13', MRP13InventoryView, { state: ready({ onHandBatches: { items: [], total: 0 }, inTransit: { items: [], total: 0 } }), canWrite: true, materials: [], notice: null, onOpenCreate: () => undefined, snapshots: ready({ snapshots: [], notes: [] }), onOpenCapture: () => undefined, onOpenImport: () => undefined }, '录入现存批次'],
      ['MRP14', MRP14SupplyBatchView, { state: ready({ batches: { items: [], total: 0 }, wip: { items: [], total: 0 } }), canWrite: true, materials: [], notice: null, onOpenCreate: () => undefined, onOpenEdit: () => undefined, onOpenStop: () => undefined }, '新增供应批次'],
    ];
    for (const [name, Component, props, expectedLabel] of cases) {
      const html = render(Component, props);
      const labels = primaryButtons(html);
      expect(labels, `${name} 应有且仅有一个主按钮`).toEqual([expectedLabel]);
    }
  });

  it('其余业务屏：最多 1 个 primary；有主任务的屏主按钮文案清晰', () => {
    const auth03 = render(AUTH03Transfer, {
      activationApi: { activate: async () => ({}), transfer: async () => ({}) },
      licenseApi: { getStatus: async () => ({}), listEvents: async () => [] },
      edition: 'personal',
    });
    expect(primaryButtons(auth03).length).toBeLessThanOrEqual(1);

    const cases: readonly [string, unknown, Record<string, unknown>, string[]][] = [
      ['MRP03', MRP03Runs, { orgId: 'O-1', runsApi: { list: async () => [], getParameters: async () => ({}), get: async () => null, listStageEvents: async () => [], trigger: async () => ({}), retry: async () => ({}) }, canSaveParameters: false }, ['重新运算']],
      ['MRP04', MRP04Plans, { runId: 'r-1', plansApi: {}, isApprover: true }, []],
      ['MRP12', MRP12DemandPool, {}, []],
      ['MRP17', MRP17ErpAdapter, { edition: 'enterprise', permissions: ADMIN_PERMS }, ['保存配置']],
      ['MRP18', MRP18OpenApi, { edition: 'enterprise' }, []],
      ['MRP19', MRP19Organization, { permissions: ADMIN_PERMS }, ['创建组织']],
      ['MRP20', MRP20Locale, {}, []],
      ['MRP21', MRP21Users, { permissions: ADMIN_PERMS }, ['创建账号']],
      ['MRP22', MRP22Audit, {}, []],
      ['MRP23', MRP23License, {}, []],
      ['AUTH01', AUTH01Activate, { activationApi: { activate: async () => ({}), transfer: async () => ({}) }, licenseApi: { getStatus: async () => ({}), listEvents: async () => [] }, edition: 'personal' }, ['激活']],
      ['AUTH02', AUTH02LicenseStatus, { licenseApi: { getStatus: async () => ({}), listEvents: async () => [] } }, []],
      ['AUTH04', AUTH04LicenseImport, { licenseFileApi: { importFile: async () => ({}) }, loadedByAccountId: 'preview', edition: 'enterprise' }, []],
    ];
    for (const [name, Component, props, expected] of cases) {
      const labels = primaryButtons(render(Component, props));
      expect(labels.length, `${name} 不允许出现两个并列 primary`).toBeLessThanOrEqual(1);
      expect(labels, `${name} 主按钮`).toEqual(expected);
    }
  });

  it('MRP04 详情动作条：任一状态下最多 1 个 primary（不并列争夺注意力）', () => {
    const plan = (status: PlanStatus): PlanOrder => ({
      planId: 'p-1', runId: 'r-1', orgId: 'o-1', materialId: 'm-1', materialCode: 'FG-1', materialName: '成品',
      planType: 'mps', planLevel: 0, grossRequirement: 100, onHand: 10, inTransit: 0, allocated: 0,
      netRequirement: 90, safetyStock: 0, suggestedQty: 90, roundingBasis: '按需批量', demandDate: '2026-12-20',
      latestOrderDate: '2026-12-18', suggestedSupplierId: null, riskCode: null, status, version: 1,
    });
    const props = (status: PlanStatus): PlanLifecycleActionsProps => ({
      detailPlan: plan(status), isApprover: true, permissions: ADMIN_PERMS, hasPlanExecution: true, busyAction: null,
      actionReason: '原因', changeQty: '80', forceCloseReason: '关闭原因',
      onActionReasonChange: () => undefined, onChangeQtyChange: () => undefined,
      onForceCloseReasonChange: () => undefined, onSubmit: () => undefined, onConfirm: () => undefined,
      onReject: () => undefined, onVoid: () => undefined, onRelease: () => undefined,
      onChange: () => undefined, onForceClose: () => undefined,
    });
    for (const status of ['suggested', 'pending-review', 'confirmed', 'released'] as const) {
      const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props(status)));
      expect(primaryButtons(html).length, `${status} 动作条 primary 应 ≤1`).toBeLessThanOrEqual(1);
    }
  });

  it('提示条治理：主数据屏无权限/只读仅 1 条提示；MRP15/16 的只读与版本说明合并为 1 条', () => {
    const materialView = render(MRP06MaterialsView, {
      state: ready({ items: [], total: 0 }), canWrite: false, notice: null,
      onOpenCreate: () => undefined, onOpenEdit: () => undefined, onOpenStop: () => undefined, onOpenEnable: () => undefined,
    });
    expect((materialView.match(/class="mrp-readonly-hint"/g) ?? []).length).toBe(1);

    const roMaterialView = render(MRP06MaterialsView, {
      state: ready({ items: [], total: 0 }), canWrite: false, readOnly: true, notice: null,
      onOpenCreate: () => undefined, onOpenEdit: () => undefined, onOpenStop: () => undefined, onOpenEnable: () => undefined,
    });
    expect((roMaterialView.match(/class="mrp-readonly-hint"/g) ?? []).length).toBe(1);
    expect(roMaterialView).toContain('许可已到期或处于只读状态');

    const aiProps = aiViewProps();
    const aiRo = render(MRP15AISuggestionsView, {
      ...aiProps,
      readOnly: true,
    });
    expect((aiRo.match(/class="mrp-mcp-edition-note"/g) ?? []).length).toBe(1);

    const mcpProps = mcpViewProps();
    const mcpBoth = render(MRP16McpView, { ...mcpProps, edition: 'personal', readOnly: true });
    expect((mcpBoth.match(/class="mrp-mcp-edition-note"/g) ?? []).length).toBe(1);
    expect(mcpBoth).toContain('data-edition="personal"');
    expect(mcpBoth).toContain('data-read-only="true"');
    const mcpRo = render(MRP16McpView, { ...mcpProps, edition: 'enterprise', readOnly: true });
    expect((mcpRo.match(/class="mrp-mcp-edition-note"/g) ?? []).length).toBe(1);
  });

  it('壳层提示：LicenseBanner 最多 1 条；演示覆盖/引导/示例数据收成一条可展开的轻量说明', () => {
    const verify = {
      status: 'expired', edition: 'personal', entitlements: [], limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
      readOnly: true, reasonCode: 'LICENSE_EXPIRED', reasonMessage: '已过期',
    };
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(MrpShell as never, {
        navItems: buildMrpNavItems({ edition: 'personal', currentPath: '/runs' }),
        session: { accountId: 'admin', displayName: '管理员', orgId: 'default', roles: ['admin'], permissions: ADMIN_PERMS, locale: 'zh-CN' },
        currentPath: '/runs',
        verify,
        editionNotice: '演示覆盖：界面按个人版渲染，不授予任何权限。',
        setupIncomplete: true,
        sampleDataLoaded: true,
        onNavigate: noop,
        onOpenLicense: noop,
        onOpenSetup: noop,
        onPurgeSample: noop,
        children: createElement('div', null, '页面内容'),
      }),
    );
    expect((html.match(/class="mrp-license-banner mrp-license-banner--/g) ?? []).length).toBe(1);
    expect((html.match(/data-shell-status-details="true"/g) ?? []).length).toBe(1);
    expect(html).toContain('继续引导');
    expect(html).toContain('清除示例数据');
    expect(html).toContain('演示覆盖');
  });

  it('筛选区默认折叠：MRP15/MRP16 只暴露 2 个高频条件，其余进「更多筛选」，字段与回调仍保留', () => {
    const aiHtml = render(MRP15AISuggestionsView, aiViewProps());
    expect(aiHtml).toContain('更多筛选');
    expect(aiHtml).toContain('mrp-more-filters');
    expect(aiHtml).toContain('建议类型');
    // 默认折叠：<details> 不带 open
    expect(aiHtml).toMatch(/<details class="mrp-more-filters">/);
    const aiTree = MRP15AISuggestionsView(aiViewProps());
    expect(countElements(aiTree, Select)).toBe(3);

    const mcpHtml = render(MRP16McpView, mcpViewProps());
    expect(mcpHtml).toContain('更多筛选');
    expect(mcpHtml).toMatch(/<details class="mrp-more-filters">/);
    expect(mcpHtml).toContain('读写类型');
    expect(mcpHtml).toContain('调用方');
    const mcpTree = MRP16McpView(mcpViewProps());
    expect(countElements(mcpTree, Select)).toBe(3);
    expect(countElements(mcpTree, TextField)).toBeGreaterThanOrEqual(1);
  });
});

/* ─────────────────────────── 测试辅助 ─────────────────────────── */

function countElements(node: unknown, type: unknown, seen = new Set<unknown>()): number {
  let n = 0;
  const walk = (value: unknown): void => {
    if (value === null || value === undefined || typeof value === 'boolean') return;
    if (Array.isArray(value)) {
      for (const child of value) walk(child);
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    const el = value as { type?: unknown; props?: Record<string, unknown> };
    if (el.type === type) n += 1;
    for (const propValue of Object.values(el as Record<string, unknown>)) walk(propValue);
  };
  walk(node);
  return n;
}

function aiViewProps(): MRP15AISuggestionsViewProps {
  return {
    listState: ready({ items: [], total: 0, page: 1, pageSize: 20 }),
    filters: { type: '', priority: '', status: 'pending' },
    onFiltersChange: () => undefined,
    page: 1,
    pageSize: 20,
    onPageChange: () => undefined,
    onPageSizeChange: () => undefined,
    sort: null,
    onSortChange: () => undefined,
    detail: null,
    onOpenDetail: () => undefined,
    onCloseDetail: () => undefined,
    dialog: null,
    reason: '',
    busyAction: null,
    actionError: null,
    actionMessage: null,
    onReasonChange: () => undefined,
    onAction: () => undefined,
    onDialogCancel: () => undefined,
    onDialogConfirm: () => undefined,
    hasRunSnapshot: true,
    readOnly: false,
    timeZone: 'Asia/Shanghai',
  };
}

function mcpViewProps(): MRP16McpViewProps {
  return {
    edition: 'enterprise',
    permissions: ['read'],
    readOnly: false,
    timeZone: 'Asia/Shanghai',
    logsState: ready({ items: [], total: 0, page: 1, pageSize: 20 }),
    tools: [],
    filters: { tool: '', result: '', kind: '', caller: '' },
    onFiltersChange: () => undefined,
    page: 1,
    pageSize: 20,
    onPageChange: () => undefined,
    onPageSizeChange: () => undefined,
    sort: null,
    onSortChange: () => undefined,
    detail: null,
    onOpenDetail: () => undefined,
    onCloseDetail: () => undefined,
    canManage: false,
    purgeOpen: false,
    retentionInput: '90',
    retentionError: null,
    purgeBusy: false,
    purgeError: null,
    purgeResult: null,
    onOpenPurge: () => undefined,
    onRetentionInputChange: () => undefined,
    onPurgeCancel: () => undefined,
    onPurgeConfirm: async () => undefined,
  };
}

// 让未使用的导入显式被类型系统记录（DataTable/Dialog 仅用于保持类型覆盖面）
void DataTable;
void Dialog;
void Button;
