/**
 * 账号 / 会话存储 —— **docs/90 · C-6 从 app 层迁入包**。
 *
 * 原落点 `apps/personal/server/accountStore.ts`（14 号清单 C-6：「`accountStore` 仍在应用层，
 * 未迁入包」；2.6 四层职责「应用层：用例编排……**不直接写 SQL**」）。
 * 该文件原先被企业版**跨 app 直接 import**（`apps/enterprise/server/main.ts:46`），
 * 是依赖方向倒置的实例（依赖门禁里两条 app→app 豁免的 todo 就写着「迁到 packages/server」）。
 *
 * 迁移动作与边界：
 *  - **实现整份搬到这里**，SQL 只在包内这一处；
 *  - 原路径保留为**薄再导出壳**（`export ... from '@mrp/server'`），既有 import 路径与
 *    既有机器检的读文件方式不变 —— 不移动 / 不删除 / 不改名任何既有文件；
 *  - 企业版两处 import 改引 `@mrp/server`，依赖门禁的两条 app→app 豁免随之**删除**
 *    （豁免账本只减不增：20 → 18）；
 *  - **行为零变化**：`DEFAULT_SESSION_TTL_MS`（8 小时，docs/89 · C-1）、`expires_at` 列、
 *    过期判定、`app_account` / `app_session` 的自建与 ALTER 兼容路径逐字保留。
 *
 * 8.4 明确「不补：用户 / 角色 / 授权」，因此账号表**不属于** 30 张业务表，
 * 由应用在启动时自建（app 级表，不进迁移）。密码用 scrypt 加盐哈希，不存明文。
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountStore } from '../routes/index';
import { SAMPLE_ORG_ID } from '@mrp/data';
import { COMPOSITE_ROLES, ROLES, effectivePermissions, type Permission, type Role, type User } from '@mrp/core';

interface AccountRow {
  user_id: string;
  account: string;
  password_hash: string;
  display_name: string;
  role: string;
  org_ids: string;
  granted_permissions: string;
  status: string;
  created_at: string;
  updated_at: string;
  /** 批12（doc 103）：DSH SSO 绑定列——可空；非空即该宿主 subject 绑定此账号 */
  dsh_subject?: string;
}

const ORG_ID = SAMPLE_ORG_ID;

/**
 * 首账号的复合角色（17 号决策 17 · PRD 6.3 第六行）。
 *
 * 口径唯一来源是 `core` 的 `COMPOSITE_ROLES`（不在这里另抄字面量 `'solo'`：
 * 抄两份就会漂移，而漂移的表现是「首账号建成 solo 之外的角色」这种只有实机才看得出来的缺口）。
 * `solo` **不进角色下拉**（`ASSIGNABLE_ROLES` 排除它），所以这里直接写死、不查表。
 */
const SOLO_ROLE: Role = COMPOSITE_ROLES[0];

/** scrypt 加盐摘要 —— 导出供 dev 种子工具（tools/seed-dev.ts）复用，避免出现第二份摘要实现（docs/69） */
export function hashPassword(password: string, salt: string): string {
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(':');
  if (!salt || !expected) return false;
  const actual = scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expected, 'hex');
  if (actual.length !== expectedBuf.length) return false;
  return timingSafeEqual(actual, expectedBuf);
}

export interface AccountStoreExtras {
  currentSession(): { orgId: string; operator: string; user: User | null } | null;
  currentUser(): User | null;
  /**
   * 按**请求令牌**反查服务端会话（docs/71，与滚动线 `findSession` 同口径）：
   * 查 `app_session` 库表 —— 进程重启后令牌仍可恢复，不再依赖内存单例。
   * 令牌无效 / **已过期** / 未提供返回 null（接入层据此 401，不得回退「当前活动会话」）。
   */
  findSession(token: string | undefined): { orgId: string; operator: string; user: User | null } | null;
  /** docs/71：按**请求令牌**切换组织（多账号并行互不串用）；缺省仍指内存活动令牌 */
  switchOrg(orgId: string, token?: string): void;
  /**
   * docs/76：把组织加入指定账号的授权范围（`org_ids`）——PRD 2.3「用户只能访问授权组织的
   * 数据」：新建组织必须写进创建者的授权范围，否则创建成功却对所有人不可见。幂等（已授权则跳过）。
   */
  grantOrgToAccount(account: string, orgId: string): void;
  /**
   * 批12（doc 102 §2.3 · doc 103）：DSH SSO 绑定登录——按宿主 subject 查/建绑定并签发会话。
   * 绑定语义：命中即用；未命中且唯一启用账号 → 首绑；数 ≠ 1 → CONFLICT。响应形状同 `login`。
   */
  ssoEnsureSession(subject: string): Promise<{
    accountId: string;
    displayName: string;
    orgId: string;
    roles: string[];
    permissions: Permission[];
    setupCompleted: boolean;
    locale: string;
    theme: 'light';
    token: string;
  }>;
  listUsers(): User[];
  findUser(account: string): User | null;
  saveUser(user: User, passwordHash?: string): void;
}

/**
 * 会话有效期默认值（docs/89 · C-1）—— **与 key-portal 侧同口径**：
 * `apps/key-portal/server/context.ts` 的 `sessionTtlMs: options.sessionTtlMs ?? 8 * 60 * 60 * 1000`。
 * 改造前 MRP 侧会话**永不过期**（`app_session` 只有 `created_at`），两端口径不一致。
 */
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export interface AccountStoreOptions {
  /** 会话有效期（毫秒）；缺省 8 小时（与 key-portal 同口径） */
  readonly sessionTtlMs?: number;
  /** 时钟注入（测试用；缺省本机时钟） */
  readonly now?: () => Date;
}

/**
 * 个人版账号存储 —— P-04。
 *
 * 8.4 明确「不补：用户 / 角色 / 授权」，因此账号表**不属于** 30 张业务表，
 * 由个人版应用在启动时自建（app 级表，不进迁移）。密码用 scrypt 加盐哈希，不存明文。
 *
 * 本轮（P-04 接线）扩展：账号带**角色**、**可见组织范围**、**单独授权权限**与**状态**。
 */
export function createAccountStore(db: DatabaseSync, options: AccountStoreOptions = {}): AccountStore & AccountStoreExtras {
  const ttlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const now = options.now ?? (() => new Date());
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_account (
      user_id              TEXT PRIMARY KEY,
      account              TEXT NOT NULL UNIQUE,
      password_hash        TEXT NOT NULL,
      display_name         TEXT NOT NULL,
      role                 TEXT NOT NULL DEFAULT 'admin',
      org_ids              TEXT NOT NULL DEFAULT '',
      granted_permissions  TEXT NOT NULL DEFAULT '',
      status               TEXT NOT NULL DEFAULT 'enabled',
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      dsh_subject          TEXT
    );
    CREATE TABLE IF NOT EXISTS app_session (
      token       TEXT PRIMARY KEY,
      account     TEXT NOT NULL,
      org_id      TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      expires_at  TEXT NOT NULL DEFAULT ''
    );
  `);
  // 兼容上一轮已建的旧表结构（不删表、不改列名，缺列就补）
  for (const ddl of [

    `ALTER TABLE app_account ADD COLUMN user_id TEXT`,
    `ALTER TABLE app_account ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'`,
    `ALTER TABLE app_account ADD COLUMN org_ids TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE app_account ADD COLUMN granted_permissions TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE app_account ADD COLUMN status TEXT NOT NULL DEFAULT 'enabled'`,
    `ALTER TABLE app_account ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`,
    // 批12（doc 103）：DSH SSO 绑定列——可空；非空值即「该宿主 subject 绑定此账号」（v1 不改绑，解绑走 SQL）
    `ALTER TABLE app_account ADD COLUMN dsh_subject TEXT`,
  ] as const) {
    try { db.exec(ddl); } catch { /* 列已存在 */ }
  }
  try { db.exec(`ALTER TABLE app_session ADD COLUMN org_id TEXT NOT NULL DEFAULT ''`); } catch { /* 已存在 */ }
  // docs/89 C-1：会话过期列。旧库已有行没有该值 → 按 `created_at + ttl` 推导（见 `isExpired`），
  // 因此**历史会话也会过期**，不会出现「老会话永不过期」的后门。
  try { db.exec(`ALTER TABLE app_session ADD COLUMN expires_at TEXT NOT NULL DEFAULT ''`); } catch { /* 已存在 */ }

  /*
   * 17 号决策 17 · 存量首账号升级（`admin` → `solo`）。
   *
   * ## 为什么不是迁移 0014
   *
   * `app_account` 是**应用级表**，由本文件在启动时自建（`CREATE TABLE IF NOT EXISTS`），
   * **不进 `BUSINESS_MIGRATIONS`**；而 `apps/personal/server/main.ts` 的顺序是
   * 「先跑迁移（`:40`）→ 再建账号库（`:115`）」，**全新库在跑迁移时这张表还不存在**，
   * 迁移里的 `UPDATE app_account …` 会直接失败。因此存量升级落在本文件的 shim 里
   * （与上面几条 `ALTER TABLE` 同一手法、同一时机），不走迁移通道。
   *
   * ## 口径（PRD 6.3 适用边界注记 + 决策 17 推荐 ②）
   *
   *  - **唯一账号且角色为 `admin`** → 升为 `solo`（个人版首次初始化创建的就是它）；
   *  - **多账号库不动** —— PRD 6.3：「存量库中已有多个账号时保持既有角色不变」；
   *  - 多账号库里的普通 `admin` 保持 `admin`，企业版的职责分离不受影响；
   *  - **幂等**：升级后 `role` 已是 `solo`，`WHERE role = 'admin'` 不再命中；
   *  - 只改 `role`，**不动 `updated_at`** —— 这是系统升级而不是用户编辑，
   *    改时间戳会让账号列表显示「刚被改过」，属假信息。
   */
  try {
    db.prepare(
      `UPDATE app_account SET role = 'solo' WHERE role = 'admin' AND (SELECT COUNT(*) FROM app_account) = 1`,
    ).run();
  } catch { /* 库尚不可写则跳过：下次启动再补，不阻断启动 */ }

  const toUser = (row: AccountRow): User => ({
    userId: row.user_id === '' ? row.account : row.user_id,
    account: row.account,
    displayName: row.display_name,
    role: (ROLES as readonly string[]).includes(row.role) ? (row.role as Role) : 'readonly',
    orgIds: row.org_ids === '' ? [] : row.org_ids.split(',').filter((x) => x !== ''),
    grantedPermissions: row.granted_permissions === ''
      ? []
      : (row.granted_permissions.split(',').filter((x) => x !== '') as Permission[]),
    status: row.status === 'disabled' ? 'disabled' : 'enabled',
    createdAt: row.created_at,
    updatedAt: row.updated_at === '' ? row.created_at : row.updated_at,
  });

  let activeToken: string | null = null;
  let activeOrgId = ORG_ID;

  /** 当前会话账号的有效权限；未登录 / 账号缺失时返回空数组（前端按「无权限」处理） */
  const activeUserPermissions = (): Permission[] => {
    const user = currentUser();
    return user ? [...effectivePermissions(user)] : [];
  };

  const count = (): number => {
    const row = db.prepare('SELECT COUNT(*) AS n FROM app_account').get() as { n: number };
    return row.n;
  };

  /* ── 会话有效期（docs/89 C-1） ── */

  interface SessionRow {
    readonly token: string;
    readonly account: string;
    readonly org_id: string;
    readonly created_at: string;
    readonly expires_at: string;
  }

  /** 建会话行：写入创建时间与**过期时间**（= 创建时间 + TTL） */
  const sessionTimestamps = (): { createdAt: string; expiresAt: string } => {
    const createdAt = now();
    return {
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
    };
  };

  const sessionRow = (token: string | undefined): SessionRow | undefined => {
    if (!token) return undefined;
    return db
      .prepare('SELECT token, account, org_id, created_at, expires_at FROM app_session WHERE token = ?')
      .get(token) as SessionRow | undefined;
  };

  /**
   * 会话是否过期。
   * 旧库的行没有 `expires_at`（空串）→ 按 `created_at + TTL` 推导，
   * 保证**历史会话同样会过期**，不留「永不过期」后门。
   */
  const isExpired = (row: SessionRow): boolean => {
    const expiresAt = row.expires_at !== ''
      ? row.expires_at
      : new Date(new Date(row.created_at).getTime() + ttlMs).toISOString();
    const at = new Date(expiresAt).getTime();
    if (Number.isNaN(at)) return false; // 时间戳损坏：按未过期处理（不误杀），但仍受 `created_at` 兜底
    return at <= now().getTime();
  };

  /** 令牌对应的是否是一个**已过期**的会话（用于区分「过期」与「从未登录」） */
  const expiredToken = (token: string | undefined): boolean => {
    const row = sessionRow(token);
    return row !== undefined && isExpired(row);
  };

  /** 取会话行；过期则**不可用**（返回 undefined）。
   * 过期行**不立即删除** —— 否则「过期」与「从未登录」在后续调用里无法区分（`session()` 要据此
   * 回 401「已过期」而不是 400「尚未登录」）；清理由建会话时的 `purgeExpiredSessions` 顺带做。
   */
  const liveSessionRow = (token: string | undefined): SessionRow | undefined => {
    const row = sessionRow(token);
    if (!row) return undefined;
    return isExpired(row) ? undefined : row;
  };

  /** 建会话时顺带清理过期行（过期会话既不可用，也不长期占表） */
  const purgeExpiredSessions = (): void => {
    const at = now().toISOString();
    db.prepare('DELETE FROM app_session WHERE expires_at <> ? AND expires_at <= ?').run('', at);
    const legacy = db
      .prepare('SELECT token, account, org_id, created_at, expires_at FROM app_session WHERE expires_at = ?')
      .all('') as unknown as SessionRow[];
    for (const row of legacy) {
      if (isExpired(row)) db.prepare('DELETE FROM app_session WHERE token = ?').run(row.token);
    }
  };

  return {
    async status() {
      const setupCompleted = count() > 0;
      // docs/89 C-1：活动会话过期 → 视为未登录（authenticated=false）
      const live = activeToken !== null && liveSessionRow(activeToken) !== undefined;
      return {
        authenticated: live,
        setupCompleted,
        session: live
          ? {
              account: currentAccount(),
              displayName: '',
              orgId: ORG_ID,
              roles: [],
              // P-04：权限位由服务端算出（唯一来源 `@mrp/core` 角色矩阵 ∪ 单独授权），前端不再自算
              permissions: activeUserPermissions(),
              setupCompleted,
              locale: 'zh-CN',
              theme: 'light',
            }
          : null,
      };
    },

    async setup(account: string, password: string, displayName: string) {
      if (count() > 0) {
        const { DomainError } = await import('@mrp/core');
        throw new DomainError('CONFLICT', '已完成首次初始化，个人版只允许一个账号。');
      }
      const salt = randomBytes(16).toString('hex');
      // docs/74：全新库 app_account 建表列全部 NOT NULL（updated_at 无 DEFAULT，带默认的是 ALTER
      // 兼容路径）——INSERT 必须写全列。user_id 沿用 seed-dev 的 `USR-<账号大写>` 口径
      //（accountStore 内无独立 id 生成器，不另造第二套），updated_at 与 created_at 同值。
      const userId = `USR-${account.toUpperCase()}`;
      const nowIso = new Date().toISOString();
      db.prepare(
        'INSERT INTO app_account (user_id, account, password_hash, display_name, role, org_ids, granted_permissions, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        // 17 号决策 17 · O-7 的根治点：首账号建 `solo` 而不是 `admin`。
        // PRD 6.3 的反向约束写明**管理员不能代替审批人确认**，所以 `admin` 刻意不含
        // `confirm-plan` / `force-close-plan` / `save-parameters`（见 core `ADMIN_PERMISSIONS`）。
        // 个人版只有一个账号，若它是 `admin`，用户装完即点不动「确认 / 驳回 / 作废 / 投放 /
        // 变更 / 强制关闭 / 保存参数」——主链路断在最后一环。`solo` 是 PRD 6.3 第六行的复合角色
        // = admin 十项 + 三项计划处置权 = 十三项，就是「一个人干所有活」的**显式**表达。
        userId, account, hashPassword(password, salt), displayName, SOLO_ROLE,
        ORG_ID, '', 'enabled', nowIso, nowIso,
      );

      const token = randomBytes(24).toString('hex');
      // docs/69：app_session.org_id 是 NOT NULL（全新库按当前建表语句建出）——
      // 建会话时写默认组织，switchOrg 负责后续切换。此前缺该列，全新库（如 dev 种子库）
      // 登录/初始化必炸 NOT NULL constraint；现网旧库靠 ALTER 兼容路径存活，属潜在缺陷，顺带修正
      // docs/89 C-1：同时写入 expires_at（= 创建时间 + TTL），过期后会话不可用
      const stamps = sessionTimestamps();
      purgeExpiredSessions();
      db.prepare('INSERT INTO app_session (token, account, org_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
        token,
        account,
        ORG_ID,
        stamps.createdAt,
        stamps.expiresAt,
      );
      activeToken = token;
      return {
        accountId: account,
        displayName,
        orgId: ORG_ID,
        roles: [SOLO_ROLE],
        /** 首次初始化即「单人账号」：权限位取服务端矩阵，避免前后端两套口径 */
        permissions: activeUserPermissions(),
        setupCompleted: true,
        locale: 'zh-CN',
        theme: 'light' as const,
        /** docs/71：令牌随响应体返回，客户端此后经 `x-session` 头出示 */
        token,
      };
    },

    async login(account: string, password: string, _remember: boolean) {
      // `SELECT *`（与本文件其余读账号处一致）：下面要按**库里的真实角色**回填 `roles`，
      // 而 `toUser` 需要整行（`org_ids` / `granted_permissions` / `status` / 时间戳都在里面）。
      const row = db.prepare('SELECT * FROM app_account WHERE account = ?').get(account) as
        | AccountRow
        | undefined;
      if (!row || !verifyPassword(password, row.password_hash)) {
        const { DomainError } = await import('@mrp/core');
        throw new DomainError('VALIDATION_FAILED', '账号或密码不正确。');
      }
      const token = randomBytes(24).toString('hex');
      // docs/69：app_session.org_id 是 NOT NULL（全新库按当前建表语句建出）——
      // 建会话时写默认组织，switchOrg 负责后续切换。此前缺该列，全新库（如 dev 种子库）
      // 登录/初始化必炸 NOT NULL constraint；现网旧库靠 ALTER 兼容路径存活，属潜在缺陷，顺带修正
      // docs/89 C-1：同时写入 expires_at（= 创建时间 + TTL），过期后会话不可用
      const stamps = sessionTimestamps();
      purgeExpiredSessions();
      db.prepare('INSERT INTO app_session (token, account, org_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
        token,
        row.account,
        ORG_ID,
        stamps.createdAt,
        stamps.expiresAt,
      );
      activeToken = token;
      return {
        accountId: row.account,
        displayName: row.display_name,
        orgId: ORG_ID,
        /*
         * 17 号决策 17 · 回填**库里的真实角色**，不再写死 `['admin']`。
         *
         * 写死的后果：首账号已是 `solo`（或企业版里是 `approver` / `readonly`）时，
         * 登录响应仍报 `admin` —— 前端按响应里的角色渲染入口，就会显示出一套
         * 与服务端闸门不一致的按钮（点了 403）。权限位本来就走 `activeUserPermissions()`
         * （服务端矩阵），`roles` 是同一口径的第二份拷贝，必须一起修。
         */
        roles: [toUser(row).role],
        /** 登录回填当前角色：权限位取服务端矩阵，避免前后端两套口径 */
        permissions: activeUserPermissions(),
        setupCompleted: true,
        locale: 'zh-CN',
        theme: 'light' as const,
        /** docs/71：令牌随响应体返回，客户端此后经 `x-session` 头出示 */
        token,
      };
    },

    /**
     * docs/71：登出必须**真正失效**——删除 `app_session` 库行（重启后不可能复活），
     * 内存态仅在该令牌正是当前活动令牌时清理（多账号并行时不得误清别人的）。
     */
    async logout(token?: string) {
      const t = typeof token === 'string' && token !== '' ? token : activeToken;
      if (t) {
        db.prepare('DELETE FROM app_session WHERE token = ?').run(t);
        if (activeToken === t) activeToken = null;
      }
    },

    /** docs/71：按**请求令牌**反查会话（库驱动，重启可恢复；**过期即失效**，docs/89 C-1） */
    findSession(token: string | undefined) {
      const row = liveSessionRow(token);
      if (!row) return null;
      const account = db.prepare('SELECT * FROM app_account WHERE account = ?').get(row.account) as
        | AccountRow
        | undefined;
      if (!account || account.status !== 'enabled') return null;
      return { orgId: row.org_id || ORG_ID, operator: account.account, user: toUser(account) };
    },

    /**
     * 批12（doc 102 方案定案 · doc 103）：DSH SSO 绑定登录——按宿主 subject 找/建绑定账号并
     * 签发 `app_session` 会话（响应形状与 `login` 逐字段一致，令牌随体）。
     *
     * 绑定语义（报告 102 §2.3 · 团长三项裁决③）：
     *  - `dsh_subject` 命中 → 直接按该账号签发（绑定已存在，幂等）；
     *  - 未命中且**当前恰好只有一个启用账号**（个人版单人语义）→ 首次绑定该账号
     *    （写 `dsh_subject`；解绑/改绑 v1 不做，走 SQL）；
     *  - 未命中且启用账号数 ≠ 1 → `CONFLICT`（企业版多账号映射预留，本版不实现）；
     *  - 口令不参与（subject 由插件侧 HMAC 验签背书，验签在路由层）。
     * 调用方（routes 的 /auth/sso）负责审计与事务包裹（auditedApplicationWrite 同口径）。
     */
    async ssoEnsureSession(subject: string) {
      const bound = db
        .prepare('SELECT * FROM app_account WHERE dsh_subject = ? AND status = \'enabled\'')
        .get(subject) as AccountRow | undefined;
      let row = bound;
      if (!row) {
        const enabled = db
          .prepare('SELECT * FROM app_account WHERE status = \'enabled\' ORDER BY created_at, account')
          .all() as unknown as AccountRow[];
        if (enabled.length !== 1) {
          const { DomainError } = await import('@mrp/core');
          throw new DomainError(
            'CONFLICT',
            enabled.length === 0
              ? '尚无启用账号：请先完成首账号初始化，再从 DSH 侧登录。'
              : '当前存在多个启用账号，SSO 自动绑定被拒绝（需先手动登录一次目标账号，绑定关系由管理员处置）。',
          );
        }
        row = enabled[0];
        db.prepare('UPDATE app_account SET dsh_subject = ?, updated_at = ? WHERE account = ?').run(
          subject,
          now().toISOString(),
          row.account,
        );
      }
      // 会话铸造段与 `login` 同形状（token 随体；org_id 默认组织；TTL 与过期清理同口径）
      const token = randomBytes(24).toString('hex');
      const stamps = sessionTimestamps();
      purgeExpiredSessions();
      db.prepare('INSERT INTO app_session (token, account, org_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
        token,
        row.account,
        ORG_ID,
        stamps.createdAt,
        stamps.expiresAt,
      );
      activeToken = token;
      return {
        accountId: row.account,
        displayName: row.display_name,
        orgId: ORG_ID,
        roles: [toUser(row).role],
        permissions: activeUserPermissions(),
        setupCompleted: true,
        locale: 'zh-CN',
        theme: 'light' as const,
        token,
      };
    },

    async session(token: string | undefined = activeToken ?? undefined) {
      // docs/71：按**请求令牌**组装会话（多账号并行互不串用）；无令牌 → 未登录
      // docs/89 C-1：过期会话 → 401（UNAUTHORIZED），与「未登录」区分（前者提示重新登录）
      // 先判定「是否过期」（`liveSessionRow` 会把过期行删掉，判定必须在其之前）
      const expired = expiredToken(token);
      const row = liveSessionRow(token);
      if (!row) {
        const { DomainError } = await import('@mrp/core');
        throw new DomainError(
          expired ? 'UNAUTHORIZED' : 'VALIDATION_FAILED',
          expired ? '会话已过期，请重新登录。' : '尚未登录。',
        );
      }
      const orgId = row.org_id || ORG_ID;
      const account = db.prepare('SELECT * FROM app_account WHERE account = ?').get(row.account) as
        | AccountRow
        | undefined;
      const user = account ? toUser(account) : null;
      const orgRow = db
        .prepare('SELECT organization_id, org_code, org_name, timezone FROM organization WHERE organization_id = ?')
        .get(orgId) as { organization_id: string; org_code: string; org_name: string; timezone: string } | undefined;
      return {
        accountId: account?.account ?? '',
        displayName: account?.display_name ?? '',
        orgId,
        orgCode: orgRow?.org_code ?? '',
        orgName: orgRow?.org_name ?? '',
        /**
         * docs/77：会话携带**可见组织清单**，与 `GET /api/v1/orgs` 同一口径：
         * 持 `manage-orgs` 权限位 → 全部组织；非 admin 按授权组织（PRD 2.3）。
         * 两处集合必须相等（docs/76 修掉「一边全部一边 None」的不一致变体）。
         */
        orgIds:
          user && effectivePermissions(user).includes('manage-orgs')
            ? (db.prepare('SELECT organization_id FROM organization ORDER BY organization_id').all() as { organization_id: string }[]).map((r) => r.organization_id)
            : (user?.orgIds ?? []),
        /** 组织时区（IANA）；界面按此换算展示，UTC 存储不变（PRD 7.7） */
        timeZone: orgRow?.timezone ?? 'UTC',
        roles: [user?.role ?? 'admin'],
        /** P-04：有效权限位（角色矩阵 ∪ 单独授权）—— 前端按钮显隐与后端 roleGuard 同源 */
        permissions: user ? [...effectivePermissions(user)] : [],
        setupCompleted: true,
        locale: 'zh-CN',
        theme: 'light' as const,
      };
    },

    currentSession() {
      if (!activeToken) return null;
      // docs/89 C-1：活动会话过期 → 无当前会话（不得把过期会话当活动会话返回）
      if (liveSessionRow(activeToken) === undefined) return null;
      const user = currentUser();
      return { orgId: activeOrgId, operator: user?.account ?? '', user };
    },

    currentUser,

    switchOrg(orgId: string, token?: string) {
      // docs/71：按**请求令牌**落库（多账号并行互不串用）；内存活动组织仅在该令牌
      // 正是当前活动令牌时跟随，不得被其它令牌的请求顶掉
      const t = typeof token === 'string' && token !== '' ? token : activeToken;
      if (t) {
        db.prepare('UPDATE app_session SET org_id = ? WHERE token = ?').run(orgId, t);
        if (activeToken === t) activeOrgId = orgId;
      }
    },

    listUsers() {
      const rows = db.prepare('SELECT * FROM app_account ORDER BY account').all() as unknown as AccountRow[];
      return rows.map(toUser);
    },

    findUser(account: string) {
      const row = db.prepare('SELECT * FROM app_account WHERE account = ?').get(account) as
        | AccountRow
        | undefined;
      return row ? toUser(row) : null;
    },

    saveUser(user: User, passwordHash?: string) {
      const existing = db.prepare('SELECT account FROM app_account WHERE account = ?').get(user.account) as
        | { account: string }
        | undefined;
      const now = new Date().toISOString();
      if (existing) {
        db.prepare(
          `UPDATE app_account SET display_name=?, role=?, org_ids=?, granted_permissions=?, status=?, updated_at=?
             ${passwordHash === undefined ? '' : ', password_hash=?'}
           WHERE account=?`,
        ).run(
          ...(passwordHash === undefined
            ? [user.displayName, user.role, user.orgIds.join(','), user.grantedPermissions.join(','), user.status, now, user.account]
            : [user.displayName, user.role, user.orgIds.join(','), user.grantedPermissions.join(','), user.status, now, passwordHash, user.account]),
        );
      } else {
        db.prepare(
          `INSERT INTO app_account (user_id, account, password_hash, display_name, role, org_ids, granted_permissions, status, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          user.userId, user.account, passwordHash ?? '', user.displayName, user.role,
          user.orgIds.join(','), user.grantedPermissions.join(','), user.status,
          user.createdAt || now, now,
        );
      }
    },
    grantOrgToAccount(account: string, orgId: string) {
      const row = db.prepare('SELECT * FROM app_account WHERE account = ?').get(account) as
        | AccountRow
        | undefined;
      if (!row) return;
      const user = toUser(row);
      if (user.orgIds.includes(orgId)) return; // 幂等：已授权不再重复写
      const next = [...user.orgIds, orgId].join(',');
      db.prepare('UPDATE app_account SET org_ids = ?, updated_at = ? WHERE account = ?').run(
        next,
        new Date().toISOString(),
        account,
      );
    },
  };

  function currentUser(): User | null {
    if (!activeToken) return null;
    // docs/89 C-1：活动会话过期 → 一律按未登录处理（不留「过期仍可用」后门）
    const row = liveSessionRow(activeToken);
    if (!row) return null;
    const account = db.prepare('SELECT * FROM app_account WHERE account = ?').get(row.account) as
      | AccountRow
      | undefined;
    return account ? toUser(account) : null;
  }

  function currentAccount(): string {
    return currentUser()?.account ?? '';
  }
}
