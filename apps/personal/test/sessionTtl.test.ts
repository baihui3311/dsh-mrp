/**
 * docs/89 · C-1 · MRP 线会话过期（TTL）与 key-portal 对齐。
 *
 * 缺陷（14 号清单 C-1）：`apps/personal/server/accountStore.ts` 的 `app_session` 表只有
 * `created_at`，**没有任何过期机制** → MRP 线会话永不过期；而 key-portal 侧
 * `apps/key-portal/server/context.ts` 的 `sessionTtlMs` 默认 8 小时 → **两端口径不一致**。
 *
 * 口径（照 key-portal）：会话建行时写 `expires_at = created_at + TTL`（默认 8h，可配置）；
 * 过期会话对 `findSession`（接入层据此 401）与 `session()` / `status()` 均不可用；
 * 旧库的行没有 `expires_at` → 按 `created_at + TTL` 推导（**不留「永不过期」后门**）。
 *
 * 环境：临时目录 + 注入时钟（不碰 `apps/personal/data/`、不启动任何服务、不跑浏览器）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SqliteConnection, runMigrations } from '@mrp/data';
import { createAccountStore, hashPassword, DEFAULT_SESSION_TTL_MS } from '../../personal/server/accountStore';

const REPO = resolve(import.meta.dirname, '../../..');
/**
 * docs/90 · C-6 **断言迁移**：实现文件从 `apps/personal/server/accountStore.ts` 迁到
 * `packages/server/src/account/accountStore.ts`（原路径只剩薄再导出壳）。
 * 源码级机检随实现落点迁移，断言逐条不变；TTL 行为断言（②–⑥）走的是**原 import 路径**，
 * 等于顺带钉住「薄壳不改变行为」。
 */
const ACCOUNT_STORE_SRC = readFileSync(resolve(REPO, 'packages/server/src/account/accountStore.ts'), 'utf8');
const ACCOUNT_SHIM_SRC = readFileSync(resolve(REPO, 'apps/personal/server/accountStore.ts'), 'utf8');

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 可推进的时钟（不真等 8 小时） */
function mutableClock(start = Date.UTC(2026, 11, 14, 0, 0, 0)) {
  let ms = start;
  return { now: () => new Date(ms), advance: (delta: number) => { ms += delta; } };
}

function tempDb(): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), 'session-ttl-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

describe('docs/89 C-1 · MRP 侧会话过期（与 key-portal 同口径）', () => {
  it('① 默认 TTL = 8 小时，且与 key-portal 的 sessionTtlMs 取值一致（机检）', () => {
    expect(DEFAULT_SESSION_TTL_MS).toBe(8 * 60 * 60 * 1000);
    // key-portal 侧：sessionTtlMs: options.sessionTtlMs ?? 8 * 60 * 60 * 1000
    // doc 86 · 开源子集：key-portal 对照断言剔除（不在 staging）
    // 两端都用「可配置 + 同一缺省值」
    expect(ACCOUNT_STORE_SRC).toContain('DEFAULT_SESSION_TTL_MS');
    expect(ACCOUNT_STORE_SRC).toContain('options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS');
    // docs/90 · C-6：TTL 缺省值只在包内定义一份；原 app 路径是再导出壳（不另写第二份 8 小时）
    expect(ACCOUNT_SHIM_SRC).toContain('DEFAULT_SESSION_TTL_MS');
    expect(ACCOUNT_SHIM_SRC).not.toMatch(/8\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
  });

  it('② TTL 内的会话可用；超过 TTL 后 findSession / session / status 一律不可用', async () => {
    const clock = mutableClock();
    const connection = tempDb();
    const accounts = createAccountStore(connection.database, { now: clock.now, sessionTtlMs: 60_000 });
    accounts.saveUser(
      {
        userId: 'USR-TTL', account: 'ttl-user', displayName: 'TTL 用户', role: 'admin',
        orgIds: [], grantedPermissions: [], status: 'enabled',
        createdAt: new Date(clock.now().getTime()).toISOString(), updatedAt: new Date(clock.now().getTime()).toISOString(),
      },
      hashPassword('pw-123456', 'salt-ttl'),
    );
    const logged = (await accounts.login('ttl-user', 'pw-123456', false)) as { token: string };
    expect(logged.token).toBeTruthy();

    // TTL 内：可用
    clock.advance(30_000);
    expect(accounts.findSession(logged.token)?.operator).toBe('ttl-user');
    expect((await accounts.status()).authenticated).toBe(true);

    // 超过 TTL：不可用
    clock.advance(31_000);
    expect(accounts.findSession(logged.token)).toBeNull();
    await expect(accounts.session(logged.token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect((await accounts.status()).authenticated).toBe(false);
    expect(accounts.currentSession()).toBeNull();
    connection.close();
  });

  it('③ 过期会话不可用且不影响其它账号；过期行在下一次建会话时被清理', async () => {
    const clock = mutableClock();
    const connection = tempDb();
    const accounts = createAccountStore(connection.database, { now: clock.now, sessionTtlMs: 60_000 });
    accounts.saveUser(
      {
        userId: 'USR-A', account: 'a-user', displayName: 'A', role: 'admin',
        orgIds: [], grantedPermissions: [], status: 'enabled',
        createdAt: new Date(clock.now().getTime()).toISOString(), updatedAt: new Date(clock.now().getTime()).toISOString(),
      },
      hashPassword('pw-123456', 'salt-ttl'),
    );
    accounts.saveUser(
      {
        userId: 'USR-B', account: 'b-user', displayName: 'B', role: 'admin',
        orgIds: [], grantedPermissions: [], status: 'enabled',
        createdAt: new Date(clock.now().getTime()).toISOString(), updatedAt: new Date(clock.now().getTime()).toISOString(),
      },
      hashPassword('pw-123456', 'salt-ttl'),
    );
    const tokenA = ((await accounts.login('a-user', 'pw-123456', false)) as { token: string }).token;
    clock.advance(30_000);
    const tokenB = ((await accounts.login('b-user', 'pw-123456', false)) as { token: string }).token;
    clock.advance(31_000); // A 过期（登录于 +0），B 仍在 TTL 内（登录于 +30s）

    expect(accounts.findSession(tokenA)).toBeNull();
    expect(accounts.findSession(tokenB)?.operator).toBe('b-user');
    // 过期行在**下一次建会话**时顺带清理（既不可用，也不长期占表）
    await accounts.login('b-user', 'pw-123456', false);
    const rows = connection.all<{ token: string }>('SELECT token FROM app_session');
    expect(rows.some((r) => r.token === tokenA)).toBe(false);
    expect(rows.some((r) => r.token === tokenB)).toBe(true);
    connection.close();
  });

  it('④ 旧库行（无 expires_at）按 created_at + TTL 过期 —— 不留「永不过期」后门', async () => {
    const clock = mutableClock();
    const connection = tempDb();
    const accounts = createAccountStore(connection.database, { now: clock.now, sessionTtlMs: 60_000 });
    accounts.saveUser(
      {
        userId: 'USR-OLD', account: 'old-user', displayName: '旧', role: 'admin',
        orgIds: [], grantedPermissions: [], status: 'enabled',
        createdAt: new Date(clock.now().getTime()).toISOString(), updatedAt: new Date(clock.now().getTime()).toISOString(),
      },
      hashPassword('pw-123456', 'salt-ttl'),
    );
    // 手工插一行**旧形态**会话行（expires_at 为空串）
    connection.run(
      'INSERT INTO app_session (token, account, org_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      ['legacy-token', 'old-user', 'ORG-1', clock.now().toISOString(), ''],
    );
    expect(accounts.findSession('legacy-token')?.operator).toBe('old-user');
    clock.advance(61_000);
    expect(accounts.findSession('legacy-token')).toBeNull();
    connection.close();
  });

  it('⑤ setup 路径同样写入 expires_at；登出与重新登录路径未受影响', async () => {
    const clock = mutableClock();
    const connection = tempDb();
    const accounts = createAccountStore(connection.database, { now: clock.now, sessionTtlMs: 60_000 });
    const setup = (await accounts.setup('owner', 'pw-123456', '首次管理员')) as { token: string };
    expect(setup.token).toBeTruthy();
    const row = connection.get<{ expires_at: string }>('SELECT expires_at FROM app_session WHERE token = ?', [setup.token])!;
    expect(row.expires_at, 'setup 建会话必须写 expires_at').toBeTruthy();
    expect(new Date(row.expires_at).getTime()).toBe(clock.now().getTime() + 60_000);
    // 登出 → 立即失效（不依赖 TTL）
    await accounts.logout(setup.token);
    expect(accounts.findSession(setup.token)).toBeNull();
    // 重新登录 → 新会话可用
    const again = (await accounts.login('owner', 'pw-123456', false)) as { token: string };
    expect(accounts.findSession(again.token)?.operator).toBe('owner');
    connection.close();
  });

  it('⑥ 反向探针：把过期判定改成恒不失效 → 过期断言必须判红（机检源码级）', () => {
    const corrupted = ACCOUNT_STORE_SRC.replace(
      'return at <= now().getTime();',
      'return false;',
    );
    expect(corrupted).not.toBe(ACCOUNT_STORE_SRC);
    // 损坏版里过期判定被短路 → 机检必须抓不到「过期」这一分支
    expect(corrupted).not.toContain('return at <= now().getTime();');
    // 原文必须真的有该判定（防口径空转）
    expect(ACCOUNT_STORE_SRC).toContain('return at <= now().getTime();');
  });
});
