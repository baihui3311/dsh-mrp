/**
 * docs/72 · MRP-19 / MRP-21 新增表单（PRD 2.6 的界面前提：得有新增入口才「试得了」）。
 *
 * 五条判定（按本仓无 DOM 环境的分层测试惯例，交互点击属验收方）：
 *  ① 静态渲染：有权角色（permissions 含 manage-orgs / manage-users）下表单可见且必填项齐；
 *    无权角色 / 未传权限 → **不渲染新增入口**，页内给说明；
 *  ② 提交链路机检：前端校验 early return 必须在 `createOrg`/`createUser` 调用之前（必填缺失
 *    **不发请求**），成功分支必须 `reload()` 刷新列表；校验规则用纯函数逐条断言（与服务端同口径）；
 *  ③ 四码失败路径：喂四种真实形状的 403 ApiError 给屏树内的 `CreateFormError`（→ LicenseErrorState
 *    漏斗），断言各自专属文案——额度那一份必须含 label/limit/current/prospective/edition——且均非空态；
 *  ④ 权限差异文案（页内说明、非置灰——这两屏没有企业版专属入口，版本门禁置灰口径不适用）；
 *  ⑤ 机检 + 反向探针：两屏必须经 `CreateFormError`（LicenseErrorState 漏斗）渲染提交错误，
 *    屏内不得自写四码文案；把错误处理改回通用提示的合成版本必须判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@mrp/api-client';
import {
  CreateFormError,
  validateOrgForm,
  validateUserForm,
} from '@mrp/screens/mrp/createForms';
import { MRP19Organization } from '@mrp/screens/mrp/MRP19Organization';
import { MRP21Users } from '@mrp/screens/mrp/MRP21Users';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';

const SCREENS = resolve(import.meta.dirname, '../src/mrp');
const MRP19_SRC = readFileSync(join(SCREENS, 'MRP19Organization.tsx'), 'utf8');
const MRP21_SRC = readFileSync(join(SCREENS, 'MRP21Users.tsx'), 'utf8');
const SHELL_SRC = readFileSync(join(SCREENS, 'MRP05AppShell.tsx'), 'utf8');
const CREATE_FORMS_SRC = readFileSync(join(SCREENS, 'createForms.tsx'), 'utf8');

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

function render19(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(MRP19Organization as never, props as never));
}

function render21(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(MRP21Users as never, props as never));
}

const ADMIN_PERMS = ['read', 'export', 'manage-orgs', 'manage-users'];
const PLANNER_PERMS = ['read', 'trigger-run'];

const LIMIT_DETAILS = {
  subject: 'orgCount', label: '组织数', limit: 1, current: 1, prospective: 2,
  edition: 'personal', licenseStatus: 'active', reasonCode: 'ACTIVE', method: 'POST', path: '/api/v1/orgs',
};

const FOUR_403: readonly { code: string; error: ApiError; mustContain: string }[] = [
  { code: 'LICENSE_LIMIT_EXCEEDED', error: new ApiError('/api/v1/orgs', 403, 'LICENSE_LIMIT_EXCEEDED', '组织数超限', LIMIT_DETAILS), mustContain: '组织数' },
  { code: 'FEATURE_NOT_ENTITLED', error: new ApiError('/api/v1/orgs', 403, 'FEATURE_NOT_ENTITLED', '不含 multi-org', { edition: 'personal', feature: 'multi-org' }), mustContain: '多组织' },
  { code: 'LICENSE_READ_ONLY', error: new ApiError('/api/v1/orgs', 403, 'LICENSE_READ_ONLY', '许可只读', { reasonCode: 'LICENSE_EXPIRED' }), mustContain: '已到期' },
  { code: 'FORBIDDEN', error: new ApiError('/api/v1/orgs', 403, 'FORBIDDEN', '无权限', { requiredPermission: 'manage-orgs' }), mustContain: '管理组织' },
];

/* ───────────── ① 静态渲染：有权可见、无权不渲染 ───────────── */

describe('① 新增入口按权限渲染（有权可见必填项齐，无权不渲染）', () => {
  it('MRP-19：admin 可见表单与四个必填字段 + 提交按钮', () => {
    const html = render19({ permissions: ADMIN_PERMS });
    expect(html).toContain('新增组织');
    expect(html).toContain('组织编码（必填）');
    expect(html).toContain('组织名称（必填）');
    expect(html).toContain('时区（必填，如 Asia/Shanghai）');
    expect(html).toContain('默认日历（必填）');
    expect(html).toContain('创建组织');
    expect(html).toContain('标准版新增第二个组织会被许可拒绝并给出明确提示。'); // docs/95 改名
    expect(html).not.toContain('个人版');
    expect(html).not.toContain('新增组织入口不显示');
  });

  it('MRP-21：admin 可见表单与账号/显示名称/密码/角色字段 + 授权组织说明', () => {
    const html = render21({ permissions: ADMIN_PERMS });
    expect(html).toContain('新增用户');
    expect(html).toContain('账号（必填，全局唯一）');
    expect(html).toContain('显示名称（必填）');
    expect(html).toMatch(/密码（必填，至少 8 位）/);
    expect(html).toContain('角色（必填）');
    expect(html).toContain('授权组织：');
    expect(html).toContain('创建账号');
    expect(html).not.toContain('（标准版单组织）'); // 批11 降噪：表单说明句已删，字段标签自解释（docs/95 改名口径不变）
    expect(html).not.toContain('个人版');
  });

  it('MRP-19：planner / 未传权限 → 不渲染新增入口，页内给说明', () => {
    for (const props of [{ permissions: PLANNER_PERMS }, {}]) {
      const html = render19(props);
      // 表单特征字段与提交按钮不得出现（hint 文案含「新增组织」子串，故按表单特征断言）
      expect(html).not.toContain('组织编码（必填）');
      expect(html).not.toContain('创建组织');
      expect(html).toContain('当前账号没有管理组织权限');
      expect(html).toContain('新增组织入口不显示');
      expect(html).not.toContain('manage-orgs');
    }
  });

  it('MRP-21：planner / 未传权限 → 不渲染新增入口，页内给说明', () => {
    for (const props of [{ permissions: PLANNER_PERMS }, {}]) {
      const html = render21(props);
      // 表单特征字段与提交按钮不得出现（hint 文案含「新增用户」子串，故按表单特征断言）
      expect(html).not.toContain('账号（必填，全局唯一）');
      expect(html).not.toContain('创建账号');
      expect(html).toContain('当前账号没有管理用户权限');
      expect(html).toContain('新增用户入口不显示');
      expect(html).not.toContain('manage-users');
    }
  });
});

/* ───────────── ② 提交链路：校验纯函数 + 提交/刷新机检 ───────────── */

describe('② 前端校验与提交链路（必填缺失不发请求；成功后刷新列表）', () => {
  it('validateOrgForm：与服务端同口径（必填 + 2–32 位编码正则）', () => {
    expect(validateOrgForm({ orgCode: '', orgName: '', timezone: '', defaultCalendarId: '', parentOrganizationId: '' })).toEqual({
      orgCode: '组织编码必填。',
      orgName: '组织名称必填。',
      timezone: '时区必填（例如 Asia/Shanghai）。',
      defaultCalendarId: '默认日历必填。',
    });
    expect(validateOrgForm({ orgCode: '!bad', orgName: 'X', timezone: 'UTC', defaultCalendarId: 'CAL-STD', parentOrganizationId: '' }).orgCode).toContain('2–32 位');
    expect(validateOrgForm({ orgCode: 'SZFAC1', orgName: '苏州工厂', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD', parentOrganizationId: '' })).toEqual({});
  });

  it('validateUserForm：必填 + 密码最少 8 位（与服务端 validatePassword 同策略）', () => {
    expect(validateUserForm({ account: '', displayName: '', password: 'short', role: '' })).toEqual({
      account: '账号必填。',
      displayName: '显示名称必填。',
      password: '密码至少需要 8 个字符',
      role: '角色必填。',
    });
    expect(validateUserForm({ account: 'u-approver', displayName: '审批人小王', password: 'longenough1', role: 'approver' })).toEqual({});
  });

  it('机检：校验失败 early return 在 api 调用之前；成功分支 reload() 刷新列表（两屏）', () => {
    for (const [name, src, validate, api] of [
      ['MRP-19', MRP19_SRC, 'validateOrgForm(values)', 'createOrg ??'],
      ['MRP-21', MRP21_SRC, 'validateUserForm(values)', 'createUser ??'],
    ] as const) {
      const code = stripComments(src);
      // ① 校验先行
      expect(code.indexOf(`const errors = ${validate}`), `${name} 校验调用`).toBeGreaterThan(-1);
      // ② 必填缺失 → early return（不发请求）
      const guardAt = code.indexOf('if (Object.keys(errors).length > 0) return;');
      expect(guardAt, `${name} early return`).toBeGreaterThan(-1);
      // ③ api 调用在 early return 之后（必填缺失路径根本触达不到请求）
      const apiAt = code.indexOf(`await (${api}`);
      expect(apiAt, `${name} api 调用点`).toBeGreaterThan(guardAt);
      // ④ 成功分支刷新列表
      expect(code.indexOf('res.reload()'), `${name} 成功刷新`).toBeGreaterThan(apiAt);
    }
  });
});

/* ───────────── ③ 四码失败路径：屏树内真实渲染专属文案 ───────────── */

describe('③ 四种 403 响应体喂给屏错误漏斗 → 专属文案（额度含五字段），均非空态', () => {
  for (const { code, error, mustContain } of FOUR_403) {
    it(`${code} → 屏树内渲染专属文案`, () => {
      const html = renderToStaticMarkup(createElement(CreateFormError, { error }));
      expect(html).toContain(mustContain);
      expect(html).toContain('alert'); // 错误态（role="alert"）
      expect(html).not.toContain('暂无'); // 不是空态
      expect(html).not.toMatch(/multi-org|LICENSE_EXPIRED|manage-orgs|个人版|personal/);
    });
  }

  it('额度那一份必须含 label/limit/current/prospective/edition 的可读输出', () => {
    const html = renderToStaticMarkup(createElement(CreateFormError, { error: FOUR_403[0]!.error }));
    expect(html).toContain('组织数'); // label
    expect(html).toMatch(/当前 1 个/); // current
    expect(html).toMatch(/本次操作要达到 2 个/); // prospective
    expect(html).toMatch(/许可上限 1 个/); // limit
    expect(html).toContain('标准版'); // edition（docs/95：统一走 editionDisplayName）
    expect(html).not.toContain('个人版');
    expect(html).not.toContain('personal');
    expect(html).toContain('变更许可'); // 出路
  });

  it('无错误时不渲染任何错误块（form 表单区干净）', () => {
    expect(renderToStaticMarkup(createElement(CreateFormError, { error: null }))).toBe('');
  });
});

/* ───────────── ⑤ 机检 + 反向探针：漏斗唯一，不得自写文案 ───────────── */

describe('⑤ 机检 + 反向探针：两屏经 LicenseErrorState 漏斗，不自写错误文案', () => {
  function createFormFunnelOk(src: string): boolean {
    const code = stripComments(src);
    // 提交失败必须存入 state 并经 CreateFormError 漏斗渲染
    if (!code.includes('<CreateFormError error={submitError} />')) return false;
    if (!code.includes('import { CreateFormError, ')) return false;
    // 屏内不得自写四码文案（四码文案唯一来源是 LicenseErrorState / createForms 漏斗）
    if (/额度：当前|已达许可数量上限|当前许可版本不包含此能力/.test(code)) return false;
    return true;
  }

  it('正向：两屏源码通过漏斗机检', () => {
    expect(createFormFunnelOk(MRP19_SRC)).toBe(true);
    expect(createFormFunnelOk(MRP21_SRC)).toBe(true);
    // 漏斗本体就是 LicenseErrorState（单一实现，docs/67/70）
    expect(CREATE_FORMS_SRC).toContain('<LicenseErrorState error={error} />');
  });

  it('反向探针：MRP-19 错误处理改回通用提示的合成版 → 判红', () => {
    const corrupted = MRP19_SRC.replace(
      '<CreateFormError error={submitError} />',
      '<Badge tone="danger">提交失败，请重试。</Badge>',
    );
    expect(corrupted).not.toBe(MRP19_SRC);
    expect(createFormFunnelOk(corrupted)).toBe(false);
  });

  it('反向探针：MRP-21 屏内自写额度文案（绕开漏斗）的合成版 → 判红', () => {
    const corrupted = MRP21_SRC.replace(
      '<CreateFormError error={submitError} />',
      '<Badge tone="danger">已达许可数量上限，无法创建。</Badge>',
    );
    expect(corrupted).not.toBe(MRP21_SRC);
    expect(createFormFunnelOk(corrupted)).toBe(false);
  });
});


/* ───────────── ⑥ 导航隐入口（docs/75 用户裁决：角色无权限 = 不渲染入口） ───────────── */

describe('⑥ 导航按权限隐去「用户与权限」入口（路由不移除，直访仍 403 错误态）', () => {
  const nav = (permissions?: readonly string[]) =>
    buildMrpNavItems({ edition: 'personal', currentPath: '/runs', permissions });

  it('planner 导航项集合不含「用户与权限」（mrp-21 隐去）', () => {
    const items = nav(PLANNER_PERMS);
    expect(items.some((it) => it.key === 'mrp-21')).toBe(false);
    expect(items.some((it) => it.label === '用户与权限')).toBe(false);
    // 其它项不受影响（回归：隐去是精确按权限位，不是整组消失）
    expect(items.some((it) => it.key === 'mrp-20')).toBe(true);
    expect(items.some((it) => it.key === 'mrp-19')).toBe(true);
  });

  it('admin 导航项集合含「用户与权限」', () => {
    const items = nav(ADMIN_PERMS);
    expect(items.some((it) => it.key === 'mrp-21' && it.label === '用户与权限')).toBe(true);
  });

  it('不传 permissions（undefined）保持全集——历史调用方行为不变', () => {
    expect(nav(undefined).some((it) => it.key === 'mrp-21')).toBe(true);
  });

  it('路由本身不移除：无权直访 MRP-21 的屏仍渲染，且其列表错误经 DataState→LicenseErrorState 漏斗', () => {
    const html = render21({ permissions: PLANNER_PERMS });
    // 屏还在（页面级说明卡渲染），不是路由级 404/空壳
    expect(html).toContain('用户与权限');
    expect(html).toContain('当前账号没有管理用户权限');
    expect(html).toContain('新增用户入口不显示');
    // 列表区的 403 结构化错误态由 DataState → LicenseErrorState 全局漏斗兜底
    //（docs/67 钉过四码专属文案非空态；docs/71 sessionCredential 钉过 planner 直访 403 FORBIDDEN 结构化 body）
    const src = stripComments(MRP21_SRC);
    expect(src).toContain('<DataState');
    expect(src).not.toMatch(/暂无账号[\s\S]{0,80}FORBIDDEN/);
  });

  it('机检：buildMrpNavItems 必须按 permissions 过滤 mrp-21（反向探针：无条件渲染的合成版判红）', () => {
    const src = stripComments(SHELL_SRC);
    // 过滤逻辑在场：mrp-21 需要 manage-users（批8 后该过滤作用于 editionFiltered 链，锚串同步）
    expect(src).toContain("it.key !== 'mrp-21' || options.permissions!.includes('manage-users')");
    // 反向探针：把过滤换成「无条件渲染」的合成版 → 机检判红
    const corrupted = SHELL_SRC.replace(
      "editionFiltered.filter((it) => it.key !== 'mrp-21' || options.permissions!.includes('manage-users'))",
      'editionFiltered',
    );
    expect(corrupted).not.toBe(SHELL_SRC);
    const corruptedCode = stripComments(corrupted);
    expect(corruptedCode).not.toContain("it.key !== 'mrp-21'");
  });
});
