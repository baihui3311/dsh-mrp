/**
 * 许可 / 权限四码结构化错误态（docs/67）。
 *
 * 背景（PRD 2.6 + docs/59 + docs/66）：服务端已能返回结构化 details
 * （`{ subject, label, limit, current, prospective, edition, … }`），但界面此前把
 * 一切错误渲染成 EmptyState 的「接口返回错误 / code：message」—— 既不可定位，
 * 视觉上还是空态。历史上「错误被降级成空态」的缺陷在本仓出现过两次
 * （错误类继承链不对导致 403/429 伪装成空态；PortalError extends Error 而非 ApiError）。
 *
 * 本文件钉五件事：
 *  ① LICENSE_LIMIT_EXCEEDED 渲染 label / limit / current / prospective / edition 的可读输出，
 *    且**不含**空态标识（「暂无数据」/ EmptyState 组件）；
 *  ② 四码（LICENSE_LIMIT_EXCEEDED / FEATURE_NOT_ENTITLED / LICENSE_READ_ONLY / FORBIDDEN）
 *    渲染出**互不相同**的提示（文案集合两两不等，不许四码共用一句）；
 *  ③ 文案红线：无威胁表述、无价格 / 购买流程编造；
 *  ④ 错误链路机检：useResource 的 ApiError 走 setError（错误态）、DataState error 分支渲染
 *    LicenseErrorState 而非 EmptyState；client.ts 解析 `error.{code,message,details}` 线格式；
 *    **反向探针**：把 error 分支改回 EmptyState / 摘掉 instanceof ApiError 分支的合成版本必须判红；
 *  ⑤ edition 文案随 details.edition 变化（personal → 标准版 / enterprise → 企业版，统一走 `editionDisplayName`），不写死。
 *
 * 渲染用 `react-dom/server` 静态渲染（沿 docs/58 手法，本仓库无 DOM 环境）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@mrp/api-client';
import { DataState, licenseErrorCopy, type ResourceState } from '@mrp/ui';

const UI_SRC = resolve(import.meta.dirname, '..');
const DATASTATE_SRC = readFileSync(join(UI_SRC, 'src/components/DataState.tsx'), 'utf8');
const LICENSE_SRC = readFileSync(join(UI_SRC, 'src/components/LicenseErrorState.tsx'), 'utf8');
const CLIENT_SRC = readFileSync(
  resolve(import.meta.dirname, '../../api-client/src/client.ts'),
  'utf8',
);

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

function apiError(code: string, details: Record<string, unknown> | null, message = '请求被拒绝'): ApiError {
  return new ApiError('/api/v1/orgs', 403, code, message, details);
}

const LIMIT_DETAILS = {
  subject: 'orgCount',
  label: '组织数',
  limit: 1,
  prospective: 2,
  current: 1,
  edition: 'personal',
  licenseStatus: 'active',
  reasonCode: 'ACTIVE',
  method: 'POST',
  path: '/api/v1/orgs',
};

function stateOf(error: ApiError | null): ResourceState<never> {
  return { data: null, loading: false, unavailable: false, error, reload: () => {} } as ResourceState<never>;
}

function renderDataState(error: ApiError | null): string {
  return renderToStaticMarkup(
    createElement(DataState as never, {
      state: stateOf(error),
      hasData: () => false,
      emptyTitle: '暂无组织',
      emptyText: '当前账号没有可见组织。',
      children: () => null,
    }),
  );
}

/** 从静态 HTML 抽可见文本（docs/58 手法） */
function visibleTexts(html: string): string[] {
  return [...html.matchAll(/>([^<>]+)</g)].map((m) => m[1]!.trim()).filter((t) => t.length > 0);
}

const FOUR_CODES: readonly { code: string; details: Record<string, unknown> }[] = [
  { code: 'LICENSE_LIMIT_EXCEEDED', details: LIMIT_DETAILS },
  { code: 'FEATURE_NOT_ENTITLED', details: { edition: 'personal', feature: 'multi-org' } },
  { code: 'LICENSE_READ_ONLY', details: { reasonCode: 'LICENSE_EXPIRED' } },
  { code: 'FORBIDDEN', details: { requiredPermission: 'manage-orgs' } },
];

/* ───────────── ① 限维结构化渲染 ───────────── */

describe('① LICENSE_LIMIT_EXCEEDED 渲染结构化可定位提示', () => {
  const html = renderDataState(apiError('LICENSE_LIMIT_EXCEEDED', LIMIT_DETAILS));

  it('包含 label / limit / current / prospective / edition 的可读输出', () => {
    expect(html).toContain('组织数'); // label
    expect(html).toMatch(/当前 1 个/); // current
    expect(html).toMatch(/本次操作要达到 2 个/); // prospective
    expect(html).toMatch(/许可上限 1 个/); // limit
    expect(html).toContain('标准版'); // edition（随 details 经 editionDisplayName 映射，docs/95）
    expect(html).not.toContain('个人版');
    expect(html).not.toContain('personal');
    expect(html).toContain('许可状态：已激活');
    expect(html).toContain('alert'); // 错误态标识（role="alert"）
  });

  it('不含空态标识：不是「暂无数据」，也没有 EmptyState 的文案位', () => {
    expect(html).not.toContain('暂无数据');
    expect(html).not.toContain('暂无组织');
    expect(html).not.toContain('当前账号没有可见组织');
  });

  it('告知出路（变更许可），且已有数据不受影响的安抚句在场', () => {
    expect(html).toContain('变更许可');
    expect(html).toContain('已有数据不受影响');
  });
});

/* ───────────── ② 四码互异 ───────────── */

describe('② 四个码渲染出互不相同的提示', () => {
  const rendered = FOUR_CODES.map(({ code, details }) => ({
    code,
    html: renderDataState(apiError(code, details)),
  }));

  it('四份渲染的可见文本集合两两不等', () => {
    for (let i = 0; i < rendered.length; i += 1) {
      for (let j = i + 1; j < rendered.length; j += 1) {
        const a = visibleTexts(rendered[i]!.html).join('|');
        const b = visibleTexts(rendered[j]!.html).join('|');
        expect(a, `${rendered[i]!.code} 与 ${rendered[j]!.code} 文案相同`).not.toBe(b);
      }
    }
  });

  it('每码各含自己的业务定位字段（中文映射），且不裸出 feature / reasonCode / requiredPermission 原始键', () => {
    const byCode = new Map(rendered.map((r) => [r.code, r.html]));
    expect(byCode.get('LICENSE_LIMIT_EXCEEDED')).toContain('组织数');
    expect(byCode.get('FEATURE_NOT_ENTITLED')).toContain('多组织');
    expect(byCode.get('LICENSE_READ_ONLY')).toContain('已到期');
    expect(byCode.get('FORBIDDEN')).toContain('管理组织');
    for (const html of byCode.values()) {
      expect(html).not.toContain('multi-org');
      expect(html).not.toContain('LICENSE_EXPIRED');
      expect(html).not.toContain('manage-orgs');
      expect(html).not.toMatch(/功能位|权限位|requiredPermission|reasonCode/);
    }
  });

  it('额度用完 ≠ 版本不含能力 ≠ 只读态 ≠ 角色无权限（标题四互异，纯函数级再钉一道）', () => {
    const titles = FOUR_CODES.map(({ code, details }) =>
      licenseErrorCopy(code, '请求被拒绝', details).title,
    );
    expect(new Set(titles).size).toBe(4);
  });
});

/* ───────────── ③ 文案红线 ───────────── */

describe('③ 文案红线：无威胁表述、无价格 / 购买编造', () => {
  const RED_LINE = /将被锁定|会被删除|数据将被|限期|价格|¥|元\/年|立即购买|扫码支付/;

  it('四码 × 两版（personal/enterprise）× 含/缺 details 共 12 份渲染全部不触线', () => {
    for (const { code, details } of FOUR_CODES) {
      for (const edition of ['personal', 'enterprise']) {
        for (const d of [details, null]) {
          const html = renderDataState(
            apiError(code, d === null ? (edition === 'personal' ? null : null) : { ...details, edition }),
          );
          expect(html, `${code}/${edition}`).not.toMatch(RED_LINE);
        }
      }
    }
  });

  it('licenseErrorCopy 纯函数全码不触线', () => {
    for (const { code, details } of FOUR_CODES) {
      const copy = licenseErrorCopy(code, '请求被拒绝', details);
      expect(copy.title).not.toMatch(RED_LINE);
      for (const line of copy.lines) expect(line).not.toMatch(RED_LINE);
    }
  });
});

/* ───────────── ⑤ edition 随 details 变化 ───────────── */

describe('⑤ 提示文案随 details.edition 变化（统一走 editionDisplayName，不写死版本名）', () => {
  it('personal → 标准版；enterprise → 企业版；未知 → 当前许可；两份渲染不同', () => {
    const personal = renderDataState(apiError('LICENSE_LIMIT_EXCEEDED', { ...LIMIT_DETAILS, edition: 'personal' }));
    const enterprise = renderDataState(apiError('LICENSE_LIMIT_EXCEEDED', { ...LIMIT_DETAILS, edition: 'enterprise' }));
    expect(personal).toContain('标准版');
    expect(personal).not.toContain('个人版');
    expect(personal).not.toContain('personal');
    expect(enterprise).toContain('企业版');
    expect(enterprise).not.toContain('个人版');
    expect(enterprise).not.toContain('标准版');
    expect(enterprise).not.toContain('enterprise');
    expect(personal).not.toBe(enterprise);
    // docs/95：plan-execution 的 FEATURE_NOT_ENTITLED 显示「标准版」与中文能力名，不裸出 feature 键
    const planPersonal = licenseErrorCopy('FEATURE_NOT_ENTITLED', '不含', { edition: 'personal', feature: 'plan-execution' });
    expect(planPersonal.title).toBe('当前许可版本不包含此能力');
    expect(planPersonal.lines.join(' ')).toContain('标准版');
    expect(planPersonal.lines.join(' ')).toContain('计划执行');
    expect(planPersonal.lines.join(' ')).not.toContain('plan-execution');
    expect(planPersonal.lines.join(' ')).not.toContain('personal');
    const unknown = licenseErrorCopy('FEATURE_NOT_ENTITLED', '不含', { edition: 'unknown', feature: 'plan-execution' });
    expect(unknown.lines.join(' ')).toContain('当前许可');
  });

  it('机检：edition 文案统一引用 navEdition 的 editionDisplayName，组件内无写死版本文案', () => {
    const src = stripComments(LICENSE_SRC);
    expect(src).toContain("import { editionDisplayName } from './navEdition'");
    expect(src).toContain('editionDisplayName(');
    expect(src).not.toContain('个人版');
    expect(src).not.toMatch(/personal\s*:\s*'/);
    const navSrc = stripComments(readFileSync(join(UI_SRC, 'src/components/navEdition.ts'), 'utf8'));
    expect(navSrc).toContain("personal: '标准版'");
    expect(navSrc).toContain('enterprise: EDITION_TAG_ENTERPRISE');
    // 反向：把统一映射调用改回写死「个人版」→ 「不含个人版 + 调用 editionDisplayName」两条断言同时判红
    const corrupted = src.replace('editionDisplayName(', "('个人版' as unknown as (e: unknown) => string)(");
    expect(corrupted).not.toBe(src);
    expect(corrupted).toContain('个人版');
    expect(corrupted).not.toContain('const name = editionDisplayName(');
  });
});

/* ───────────── ④ 错误链路机检 + 反向探针 ───────────── */

/** 机检：错误链路必须「ApiError → setError → DataState error 分支 → LicenseErrorState」 */
function errorChainOk(dataStateSrc: string, licenseSrc = LICENSE_SRC): boolean {
  const ds = stripComments(dataStateSrc);
  const lic = stripComments(licenseSrc);
  // ① useResource catch：ApiError 分支走 setError（不是 setUnavailable，更不是吞掉）
  if (!/else if \(err instanceof ApiError\)\s*\{\s*setError\(err\);/.test(ds)) return false;
  // ② DataState error 分支渲染 LicenseErrorState，且该分支先于空态（data 兜底）判定
  if (!ds.includes('if (state.error)')) return false;
  const errorBranch = ds.slice(ds.indexOf('if (state.error)'));
  if (!errorBranch.includes('<LicenseErrorState')) return false;
  const beforeEmpty = ds.indexOf('<LicenseErrorState') < ds.indexOf('state.data === null');
  if (!beforeEmpty) return false;
  // ③ error 分支不得再出现 EmptyState（错误 ≠ 空态）
  const branchBody = ds.slice(ds.indexOf('if (state.error)'), ds.indexOf('if (state.data === null'));
  if (branchBody.includes('<EmptyState')) return false;
  // ④ 四码映射在组件里按 code 分派（四码各走各的文案）
  for (const code of ['LICENSE_LIMIT_EXCEEDED', 'FEATURE_NOT_ENTITLED', 'LICENSE_READ_ONLY', 'FORBIDDEN']) {
    if (!lic.includes(`case '${code}'`)) return false;
  }
  return true;
}

describe('④ 错误链路机检与反向探针', () => {
  it('正向：useResource → setError → DataState → LicenseErrorState 全链就位', () => {
    expect(errorChainOk(DATASTATE_SRC)).toBe(true);
  });

  it('机检：client.ts 解析服务端线格式 error.{code,message,details}，ApiError 携带 details', () => {
    const src = stripComments(CLIENT_SRC);
    expect(src).toContain('payload.error ?? payload');
    expect(src).toContain("payload.error?.details ?? payload.details ?? null");
    expect(src).toContain('new ApiError(path, response.status, code, message, details)');
  });

  it('反向探针①：error 分支改回 EmptyState（把错误当空态）的合成版本 → 判红', () => {
    const corrupted = DATASTATE_SRC.replace(
      'return <LicenseErrorState error={state.error} />;',
      'return <EmptyState title="暂无数据" text="没有符合条件的记录。" />;',
    );
    expect(corrupted).not.toBe(DATASTATE_SRC);
    expect(errorChainOk(corrupted)).toBe(false);
  });

  it('反向探针②：摘掉 instanceof ApiError 分支（403 落进 unavailable/空态）→ 判红', () => {
    const corrupted = DATASTATE_SRC.replace(
      /else if \(err instanceof ApiError\)\s*\{\s*setError\(err\);\s*\}\s*else/,
      'else',
    );
    expect(corrupted).not.toBe(DATASTATE_SRC);
    expect(errorChainOk(corrupted)).toBe(false);
  });

  it('反向探针③：LicenseErrorState 退回「四码共用一句」（case 全删）→ 判红', () => {
    const corrupted = LICENSE_SRC.replace(/case '(LICENSE_LIMIT_EXCEEDED|FEATURE_NOT_ENTITLED|LICENSE_READ_ONLY|FORBIDDEN)':/g, 'case "REMOVED":');
    expect(corrupted).not.toBe(LICENSE_SRC);
    expect(errorChainOk(DATASTATE_SRC, corrupted)).toBe(false);
  });
});
