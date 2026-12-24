/**
 * 17 号决策 17 · `solo` 复合角色落地断言（**O-7 的根治**）。
 *
 * ## 要抓的缺陷是什么
 *
 * PRD 6.3 的三条反向约束里第一条是「管理员**不能**代替审批人确认」，所以 `admin`
 * 刻意不含 `confirm-plan` / `force-close-plan` / `save-parameters`
 * （`packages/core/src/domain/platform/roles.ts` 的 `ADMIN_PERMISSIONS`）。
 * 而个人版**只有一个账号**，首次初始化（`accountStore.setup()`）过去建的就是 `admin` ——
 * 于是用户装完即点不动「确认 / 驳回 / 作废 / 投放 / 变更 / 强制关闭 / 保存参数」，
 * **主链路断在最后一环**（验收报告 O-7）。
 *
 * 口径（PRD 6.3 第六行 + 决策 17）：首账号建复合角色 `solo`
 * = admin 十项 + 三项计划处置权 = **十三项**；`solo` **不进角色下拉**
 * （用户把自己降级成 `readonly` 后，个人版只有一个账号，没有别人能改回来）。
 *
 * ## 手法
 *
 * ①–⑤ 走**真实账号库**（临时目录 + `createAccountStore`，不碰 `apps/personal/data/`、
 * 不启动服务、不跑浏览器），因为「库里落的角色」与「响应里的角色」是两件事 ——
 * 只断言响应 would 漏掉「响应好看、库里还是 admin」这种变体。
 * ⑥–⑧ 实读源码（与 `forceCloseVisibility.test.ts` 同手法），钉住界面与路由的口径：
 * 下拉挑不出 `solo`、服务端按 `ASSIGNABLE_ROLES` 校验、守卫规则要的权限位 `solo` 全有。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SqliteConnection, runMigrations } from '@mrp/data';
import { ASSIGNABLE_ROLES, COMPOSITE_ROLES, permissionsOf, type Permission } from '@mrp/core';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';

const REPO = resolve(import.meta.dirname, '../../..');
const ACCOUNTS_SRC = readFileSync(join(REPO, 'packages/server/src/account/accountStore.ts'), 'utf8');
const ACCOUNT_ROUTES_SRC = readFileSync(join(REPO, 'packages/server/src/routes/accounts.ts'), 'utf8');
const USERS_SCREEN_SRC = readFileSync(join(REPO, 'screens/src/mrp/MRP21Users.tsx'), 'utf8');
const GUARD_RULES_SRC = readFileSync(join(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');

/** `solo` 必须有的三项计划处置权（PRD 6.3 第六行逐字） */
const PLAN_DISPOSAL: readonly Permission[] = ['confirm-plan', 'force-close-plan', 'save-parameters'];

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(tag: string): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), `solo-${tag}-`));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

const roleOf = (connection: SqliteConnection, account: string): string | undefined =>
  connection.get<{ role: string }>('SELECT role FROM app_account WHERE account = ?', [account])?.role;

describe('17 号决策 17 · 首账号 = solo（O-7 根治）', () => {
  it('① setup 建 solo：响应十三项、库里也是 solo（不是只有响应好看）', async () => {
    const connection = tempDb('setup');
    const accounts = createAccountStore(connection.database);

    const out = (await accounts.setup('owner', 'pw-12345678', '老板')) as {
      roles: readonly string[];
      permissions: readonly string[];
    };
    expect(out.roles).toEqual(['solo']);
    expect(out.permissions).toHaveLength(13);
    for (const p of PLAN_DISPOSAL) expect(out.permissions).toContain(p);
    // 落库口径：`role` 列写的是 solo（存量升级与登录都读这一列）
    expect(roleOf(connection, 'owner')).toBe('solo');

    // 会话出口（status）同一口径：权限位由服务端矩阵算出，界面不自算
    const status = (await accounts.status()) as { session: { permissions: readonly string[] } | null };
    expect(status.session?.permissions).toHaveLength(13);
    connection.close();
  });

  it('② solo 点得动主链路最后一环：守卫规则要的计划处置权它全有', async () => {
    // 规则表里凡属「计划处置 / 保存参数」的写路由，权限位必须落在 solo 的十三项内，
    // 否则「首账号建 solo」就只是换了个名字、按钮依旧 403（O-7 的变体）。
    const required = [...GUARD_RULES_SRC.matchAll(/permission:\s*'([a-z-]+)'/g)]
      .map((m) => m[1] as Permission)
      .filter((p) => PLAN_DISPOSAL.includes(p));
    expect(required.length).toBeGreaterThan(0); // 规则表若被清空，这条断言要炸而不是静默通过
    const solo = permissionsOf('solo');
    for (const p of required) expect(solo).toContain(p);
    // 反向约束仍只对五个单一职责角色成立：admin 依旧不能确认（PRD 6.3）
    expect(permissionsOf('admin')).not.toContain('confirm-plan');
    expect(COMPOSITE_ROLES).toEqual(['solo']);
    expect(ASSIGNABLE_ROLES).not.toContain('solo');
  });

  it('③ 登录回填库里的真实角色（不再写死 admin）', async () => {
    const connection = tempDb('login');
    const accounts = createAccountStore(connection.database);
    await accounts.setup('owner', 'pw-12345678', '老板');
    await accounts.logout();
    const logged = (await accounts.login('owner', 'pw-12345678', false)) as {
      roles: readonly string[];
      permissions: readonly string[];
    };
    expect(logged.roles).toEqual(['solo']);
    expect(logged.permissions).toHaveLength(13);
    connection.close();
  });

  it('④ 存量单账号库：重启后 admin → solo，且不动 updated_at（系统升级不是用户编辑）', async () => {
    const connection = tempDb('legacy-one');
    const first = createAccountStore(connection.database);
    const at = '2026-12-01T00:00:00.000Z';
    first.saveUser(
      {
        userId: 'USR-OWNER', account: 'owner', displayName: '老板', role: 'admin',
        orgIds: [], grantedPermissions: [], status: 'enabled',
        createdAt: at, updatedAt: at,
      },
      hashPassword('pw-123456', 'salt-legacy'),
    );
    expect(roleOf(connection, 'owner')).toBe('admin');

    // 「重启」= 在同一库上再建一次账号存储（shim 在建存储时跑，与进程重启同语义）
    // 先记下**升级前**的 updated_at：shim 只改 role，不该动时间戳
    //（改了就会让账号列表显示「刚被改过」，属假信息 —— 这是系统升级而不是用户编辑）
    const updatedAtBefore = connection.get<{ updated_at: string }>(
      'SELECT updated_at FROM app_account WHERE account = ?',
      ['owner'],
    )?.updated_at;
    createAccountStore(connection.database);
    expect(roleOf(connection, 'owner')).toBe('solo');
    // 幂等：再重启一次仍是 solo，不报错、不重复写时间戳
    createAccountStore(connection.database);
    expect(roleOf(connection, 'owner')).toBe('solo');
    expect(
      connection.get<{ updated_at: string }>('SELECT updated_at FROM app_account WHERE account = ?', ['owner'])
        ?.updated_at,
    ).toBe(updatedAtBefore);
    connection.close();
  });

  it('⑤ 多账号库一律不动（PRD 6.3：保持既有角色不变）', async () => {
    const connection = tempDb('legacy-many');
    const store = createAccountStore(connection.database);
    const at = '2026-12-01T00:00:00.000Z';
    for (const [account, role] of [['boss', 'admin'], ['approver', 'approver'], ['viewer', 'readonly']] as const) {
      store.saveUser(
        {
          userId: `USR-${account}`, account, displayName: account, role,
          orgIds: [], grantedPermissions: [], status: 'enabled',
          createdAt: at, updatedAt: at,
        },
        hashPassword('pw-123456', `salt-${account}`),
      );
    }
    createAccountStore(connection.database); // 重启
    // 企业版职责分离不受影响：admin 仍是 admin（**不会**被提成十三项的 solo）
    expect(roleOf(connection, 'boss')).toBe('admin');
    expect(roleOf(connection, 'approver')).toBe('approver');
    expect(roleOf(connection, 'viewer')).toBe('readonly');
    connection.close();
  });
});

describe('17 号决策 17 · solo 不进下拉、也塞不进 API', () => {
  it('⑥ 用户管理界面的角色下拉只有五项（挑不出 solo），但列表能认出「单人账号」', () => {
    const options = USERS_SCREEN_SRC.slice(
      USERS_SCREEN_SRC.indexOf('const ROLE_OPTIONS'),
      USERS_SCREEN_SRC.indexOf('const ROLE_LABEL'),
    );
    expect(options).toContain("value: 'admin'");
    expect(options).not.toContain("value: 'solo'");
    // 展示标签另有一份：首账号在列表里要显示「单人账号」，而不是裸字符串 solo
    expect(USERS_SCREEN_SRC).toContain("solo: '单人账号'");
  });

  it('⑦ 服务端按 ASSIGNABLE_ROLES 校验：新建拒绝 solo，改别人为 solo 也拒绝', () => {
    // 旧的「按 ROLES 校验」必须消失（ROLES 现含复合角色 solo，放行它就是 API 侧的提权后门）
    expect(ACCOUNT_ROUTES_SRC).not.toContain('{ ROLES,');
    expect(ACCOUNT_ROUTES_SRC).toContain('ASSIGNABLE_ROLES.join');
    // 两处校验（POST 新建 / PUT 改角色）都换成可指派清单
    const guardSnippet = 'ASSIGNABLE_ROLES as readonly string[]).includes(role)';
    expect(ACCOUNT_ROUTES_SRC.split(guardSnippet).length - 1).toBe(2);
    // PUT 必须放行「角色没变」：首账号就是 solo，改个显示名称不该吃 400
    expect(ACCOUNT_ROUTES_SRC).toContain('if (role !== existing.role && !(ASSIGNABLE_ROLES');
  });

  it('⑧ 首账号角色不在 accountStore 里另抄字面量（口径唯一来源是 core）', () => {
    expect(ACCOUNTS_SRC).toContain('const SOLO_ROLE: Role = COMPOSITE_ROLES[0];');
    // 建账号走这个常量（不是又一份 `'solo'` / `'admin'` 字面量）
    expect(ACCOUNTS_SRC).toContain('hashPassword(password, salt), displayName, SOLO_ROLE');
    // setup 的响应出口也回填同一个常量（界面据 `roles` 渲染，不能与库里的角色各说一套）
    expect(ACCOUNTS_SRC).toContain('roles: [SOLO_ROLE]');
    // 存量升级的 SQL（字面量只允许出现在这一处 SQL 里）
    expect(ACCOUNTS_SRC).toContain("SET role = 'solo' WHERE role = 'admin'");
    // 登录出口回填真实角色，不再写死 admin
    expect(ACCOUNTS_SRC).toContain('roles: [toUser(row).role]');
    expect(ACCOUNTS_SRC).not.toContain("roles: ['admin']");
  });
});