/**
 * `force-close-plan` 在 MRP 线的接线断言（服务端会话权限位 + MRP-04 界面显隐）。
 *
 * 手法与滚动线一致：**实读源码**，不手抄结论。要抓的三件事：
 * 1. 会话把服务端算出的权限位带给界面（前后端同一份角色矩阵，不各算一遍）；
 * 2. 界面按权限位决定「强制关闭」入口是否出现，且无权限时页内写明原因；
 * 3. 界面**不得**从角色名自算权限（那是第二套口径，迟早和后端漂移）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const MAIN = readFileSync(join(ROOT, 'apps/personal/server/main.ts'), 'utf8');
// 规则表已抽到两版共用的 guardRules.ts（docs/49）
const GUARD_RULES = readFileSync(join(ROOT, 'apps/personal/server/guardRules.ts'), 'utf8');
// docs/90 · C-6 断言迁移：账号 / 会话存储的实现文件已迁到 `packages/server`，
// 原 app 路径只剩薄再导出壳（不含权限位计算）→ 源码级机检随实现落点迁移，断言逐条不变
const ACCOUNTS = readFileSync(join(ROOT, 'packages/server/src/account/accountStore.ts'), 'utf8');
const SCREEN = readFileSync(join(ROOT, 'screens/src/mrp/MRP04Plans.tsx'), 'utf8');
const APP = readFileSync(join(ROOT, 'apps/preview/src/App.tsx'), 'utf8');
const CLIENT = readFileSync(join(ROOT, 'packages/api-client/src/mrpApi.ts'), 'utf8');
const SESSION_TYPE = readFileSync(join(ROOT, 'packages/api-client/src/mrp.ts'), 'utf8');

describe('强制关闭 · 接线', () => {
  it('roleGuard 里挂了 force-close 规则（权限位 force-close-plan）', () => {
    expect(GUARD_RULES).toContain(
      `{ path: '/api/v1/plans/*:force-close', method: 'POST', permission: 'force-close-plan' }`,
    );
    // 装配处确实引用了这份共用规则表（不是另写一份）
    expect(MAIN).toContain('routes: MRP_ROLE_RULES');
  });

  it('会话出口都带服务端算出的权限位（docs/71 后为三处内存出口 + session 按令牌计算）', () => {
    /*
     * **断言更新（17 号决策 17）**：import 里多了 `COMPOSITE_ROLES` ——
     * 首账号要建 `solo`（复合角色），而「哪个是复合角色」的唯一一份在 `core/roles.ts`，
     * 不在 accountStore 里另抄字面量 `'solo'`。权限位仍走 `effectivePermissions`（服务端矩阵），
     * 这条断言要钉的性质没变：**出口权限位由服务端算，界面不自算**。
     */
    expect(ACCOUNTS).toContain(
      `import { COMPOSITE_ROLES, ROLES, effectivePermissions, type Permission, type Role, type User } from '@mrp/core'`,
    );
    expect(ACCOUNTS).toContain('const SOLO_ROLE: Role = COMPOSITE_ROLES[0];');
    // docs/71：status/setup/login 三个出口仍由 activeUserPermissions（活动令牌）算出；
    // session 出口改为按**请求令牌**的 user 计算（多账号并行互不串用），同为服务端 effectivePermissions；
    // 批12（doc 103）：ssoEnsureSession 是第四个同口径出口（SSO 绑定登录的权限位同源）
    expect((ACCOUNTS.match(/permissions: activeUserPermissions\(\)/g) ?? []).length).toBe(4);
    expect(ACCOUNTS).toContain('session(token: string | undefined = activeToken ?? undefined)');
    expect(ACCOUNTS).toContain('permissions: user ? [...effectivePermissions(user)] : []');
  });

  it('客户端契约含 permissions 与 forceClosePlan', () => {
    expect(SESSION_TYPE).toContain('permissions: readonly string[]');
    expect(CLIENT).toContain('/api/v1/plans/${planId}:force-close');
    expect(CLIENT).toContain('forceClosePlan(planId: string, reason: string)');
  });
});

describe('MRP-04 计划清单 · 强制关闭按钮显隐', () => {
  it('按钮同时受状态与权限位约束', () => {
    expect(SCREEN).toContain(`(permissions ?? []).includes('force-close-plan')`);
    expect(SCREEN).toMatch(/detailPlan\.status === 'released' && canForceClose/);
    expect(SCREEN).toContain('plansApi.forceClosePlan(planId, forceCloseReason.trim())');
  });

  it('无权限 → 不渲染并写明原因（版本门禁才用置灰，本位无版本门禁）', () => {
    expect(SCREEN).toContain('当前账号没有{permissionLabel(\'force-close-plan\')}权限');
    expect(SCREEN).toContain('该入口不显示');
    expect(SCREEN).not.toContain('当前角色无 force-close-plan 权限');
    expect(SCREEN).toContain('mrp-readonly-hint');
  });

  /**
   * 统一口径（本轮验收定）：**角色无权限 → 不渲染动作按钮**；
   * 「置灰不可点」只留给版本门禁。`人工确认`（confirm-plan）过去是 `disabled={!isApprover}`，
   * 现在与强制关闭同一语义，本用例把「不许再用 disabled 表达角色无权」钉住。
   */
  /*
   * **断言迁移（docs/91 · M2 · A-4）**：确认改成 PRD 6.1 的**两段**
   * （建议态「提交确认」`trigger-run` + 待审核态「人工确认」`confirm-plan`），
   * 于是「人工确认」的权限闸门从 `isApprover ?` 挪进了按状态分支的 `canApproveEntry ?`。
   * 本条断言的**口径一字未改**：无权限 → 不渲染 + 页内说明，不用 disabled 表达角色无权；
   * 只是把匹配的形状从 `isApprover ?` 换成 `canApproveEntry ?`，并新增两条反向探针。
   */
  it('confirm-plan 也走「不渲染 + 说明」，不再用 disabled 表达角色无权', () => {
    expect(SCREEN).toMatch(/canApproveEntry \? \([\s\S]{0,400}人工确认/);
    expect(SCREEN).toContain('当前账号没有{permissionLabel(\'confirm-plan\')}权限');
    expect(SCREEN).toContain('该入口不显示');
    expect(SCREEN).not.toContain('当前角色无 confirm-plan 权限');
    expect(SCREEN).not.toContain('disabled={!isApprover}');
    // 反向探针：处置类动作的权限位同样不得用置灰表达
    expect(SCREEN).not.toContain('disabled={!canApproveEntry}');
    expect(SCREEN).not.toContain('disabled={!canSubmit}');
    const disabledLines = SCREEN.split('\n').filter((l) => l.includes('disabled={!'));
    expect(disabledLines, `动作按钮里仍有按权限置灰的写法：\n${disabledLines.join('')}`).toEqual([]);
  });

  it('界面不从角色名自算权限', () => {
    expect(SCREEN).not.toMatch(/role\s*===\s*'approver'/);
    expect(SCREEN).not.toContain('effectivePermissions');
  });

  it('预览入口把真实会话权限位传进屏，且不再写死 isApprover={false}', () => {
    expect(APP).toContain(`authApi`);
    expect(APP).toContain(`.permissions ?? []`);
    expect(APP).toContain('isApprover={permissions.includes(\'confirm-plan\')}');
    expect(APP).toContain('permissions={permissions}');
    expect(APP).not.toContain('isApprover={false}');
  });
});
