/**
 * 个人版本机服务入口 —— R-13。端口 5089（5088 已被 bhmrp-web 的 mock BFF 占用）。
 * 启动顺序：迁移 → 装配仓储与适配器 → 起 server。
 * `business.db` 与 `license.db` 分文件（D-AUTH-01）。
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  BUSINESS_MIGRATIONS,
  LICENSE_MIGRATIONS,
  SqliteConnection,
  createBusinessRepositories,
  createLicenseRepositories,
  createLicenseStateReader,
  runMigrations,
  seedSampleData,
  SAMPLE_ORG_ID,
} from '@mrp/data';
import { buildRouter, createLicenseGuard, createServer, createRoleGuard, activationResponseToSnapshot, createAuditTrail, registerExportBackupRoutes, registerOrgRoutes, registerAuditBackupRoutes, registerUserRoutes, coarseBucketOf, positiveIntFromEnv } from '@mrp/server';
import { PersonalKeyLicenseVerifier, isValidTimeZone, type VerifyResult } from '@mrp/core';
import { config } from './config';
import { previewSamplePurge, purgeSampleMasterData } from './purgeSample';
import { createAccountStore } from './accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from './guardRules';
import { createSessionResolver, registerErpAdapterRoutes, registerOpenApiTokenRoutes, requireErpCredentialVaultFromEnv } from '@mrp/server';
// 许可功能位规则表（docs/56）—— 与企业版共用同一份，避免两套口径分叉
import { MRP_LICENSE_RULES } from './licenseRules';
// 数量上限执行件（docs/59 → docs/66）：userCount 维度随共享用户路由下沉到 @mrp/server
import { rateBucketOf } from './rateBuckets';
// 复用已有的固定窗口限流实现（含 retryAfterSeconds），不重写第二份（docs/51）
import { RateLimiter } from '../../key-portal/server/rateLimit';
import { createLicenseStatus } from './licenseStatus';
import { createAdapters, createIdGenerator } from './adapters';
import { collectMachineIdentity } from './machineIdentity';
import { createActivationClient } from './activationClient';
import { startRenewalHeartbeat } from './heartbeat';

const business = SqliteConnection.open(config.businessDbPath);
const license = SqliteConnection.open(config.licenseDbPath);

runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
runMigrations(license, LICENSE_MIGRATIONS, { target: 'license' });

const repos = createBusinessRepositories(business);
const licenseRepos = createLicenseRepositories(license);

/* ───────────── 许可装配（个人版） ───────────── */

/** 机器指纹：启动后只采集一次；取不到 machineId 时抛错，不回退随机值（§1.2） */
let machineIdentityCache: ReturnType<typeof collectMachineIdentity> | null = null;
function machineIdentity(): ReturnType<typeof collectMachineIdentity> {
  machineIdentityCache ??= collectMachineIdentity();
  return machineIdentityCache;
}

const stateReader = createLicenseStateReader(licenseRepos, license);
const verifier = new PersonalKeyLicenseVerifier({
  reader: stateReader,
  currentFingerprint: () => machineIdentity().fingerprint,
});

const portalClient = createActivationClient({ baseUrl: config.portalBaseUrl });

/** 明文 key 只驻留内存，**永不落库**（§3.3.1 只存 key_digest） */
let inMemoryKey: string | null = null;

/**
 * 包一层：把用户提交的明文 key 留在**内存**里供心跳使用。
 * **明文 key 永不落库**（§3.3.1 只存 `key_digest`），进程重启后需要用户重新提交。
 */
const activationClient = {
  activate: (req: Parameters<typeof portalClient.activate>[0]) => {
    inMemoryKey = req.key;
    return portalClient.activate(req);
  },
  renew: (req: Parameters<typeof portalClient.renew>[0]) => {
    inMemoryKey = req.key;
    return portalClient.renew(req);
  },
  transfer: (req: Parameters<typeof portalClient.transfer>[0]) => {
    inMemoryKey = req.key;
    return portalClient.transfer(req);
  },
  verifyResponseSignature: portalClient.verifyResponseSignature,
};

/**
 * 内存许可态：licenseGuard 只读它，**不重复读文件、不重复验签**（§4.3）。
 * 由激活 / 续期 / 换机写入后立即失效；另有 30 秒兜底刷新（只读本地库，不碰 license 文件与签名）。
 */
let cachedVerify: { at: number; value: VerifyResult } | null = null;
const VERIFY_CACHE_MS = 30_000;

async function currentVerify(): Promise<VerifyResult> {
  const nowMs = Date.now();
  if (cachedVerify && nowMs - cachedVerify.at < VERIFY_CACHE_MS) return cachedVerify.value;
  const value = await verifier.verify({
    now: new Date(),
    productLine: 'mrp',
    requiredFeatures: [],
    currentOrgCount: 1,
    currentUserCount: 1,
    currentInstanceCount: 1,
  });
  cachedVerify = { at: nowMs, value };
  return value;
}

/** 许可态变化后立即失效缓存（§1.4.2「立即降级」，不等 30 秒兜底） */
function invalidateVerifyCache(): void {
  cachedVerify = null;
}

const adapted = createAdapters(repos, business);
const ids = createIdGenerator();
/** docs/97 · M3 · A-11：应用侧写端点共用的审计落点（业务写 + 审计同事务） */
const audit = createAuditTrail(adapted, ids);
const accounts = createAccountStore(business.database);

const ORG_ID = SAMPLE_ORG_ID;

/**
 * 限流（docs/51）—— 此前这里是恒真的 `rateLimit: () => true`，个人版等于完全没有速率限制。
 *
 * - 实现**复用 key-portal 服务的固定窗口计数器** `RateLimiter`（与企业版同一份实现）；
 * - **按会话主体分桶**：已登录用 `operator`，未登录的公开条目落 `anonymous` 桶，
 *   互不污染；
 * - 默认 **120 次 / 60 秒**：与个人版/企业版/滚动线同一口径
 *   （滚动线 `apps/server/main.ts` 注释「默认与生产一致（120 次 / 60 秒）」），
 *   可用 `MRP_PERSONAL_RATE_LIMIT` / `MRP_PERSONAL_RATE_WINDOW_MS` 覆盖；
 *   非正整数**拒绝启动**，不静默退化成 `NaN`。
 * - 单进程内存实现：个人版本机单进程部署下有效；多实例需换共享存储（见 docs/50 §4）。
 */
const RATE_LIMIT_PER_WINDOW = Number(process.env.MRP_PERSONAL_RATE_LIMIT ?? '120');
const RATE_LIMIT_WINDOW_MS = Number(process.env.MRP_PERSONAL_RATE_WINDOW_MS ?? '60000');
if (!Number.isFinite(RATE_LIMIT_PER_WINDOW) || RATE_LIMIT_PER_WINDOW <= 0) {
  throw new RangeError(
    `MRP_PERSONAL_RATE_LIMIT 必须是正整数，收到 ${process.env.MRP_PERSONAL_RATE_LIMIT ?? '未设置'}。`,
  );
}
if (!Number.isFinite(RATE_LIMIT_WINDOW_MS) || RATE_LIMIT_WINDOW_MS <= 0) {
  throw new RangeError(
    `MRP_PERSONAL_RATE_WINDOW_MS 必须是正整数毫秒，收到 ${process.env.MRP_PERSONAL_RATE_WINDOW_MS ?? '未设置'}。`,
  );
}
const rateLimiter = new RateLimiter();

/**
 * 粗粒度限流（docs/55）—— **鉴权之前的第一道闸门**，按 socket 地址建桶。
 *
 * 上面那道细桶发生在 `roleGuard` 之后，而会话解析 / 权限守卫 / licenseGuard 的拒绝分支
 * 都是提前 return，**不经过细桶**（评审实机确认：未登录打 `/api/v1/runs` 的 401、
 * 打不存在路径的 404 都不占桶），于是 401 洪泛、404 路径扫描、403 权限位探测零成本。
 *
 * 默认 **3000 次 / 60 秒**（约细桶 120 次/60 秒的 25 倍）：
 * 单机部署时所有请求的 socket 地址都是 `127.0.0.1`，同一格要同时装下多个账号与页面轮询；
 * 3000/分钟 ≈ 50 req/s，正常操作碰不到，而扫描/洪泛脚本一秒就能打满。
 * 覆盖变量 `MRP_PERSONAL_COARSE_RATE_LIMIT` / `MRP_PERSONAL_COARSE_RATE_WINDOW_MS`，
 * **非正整数拒绝启动**（与细桶同一做法，复用 `positiveIntFromEnv`）。
 * 键只取 `req.socket.remoteAddress`，**不读 `x-forwarded-for`**（见 `router.ts` 的 `coarseIpOf`）。
 */
const COARSE_RATE_LIMIT_PER_WINDOW = positiveIntFromEnv(process.env, 'MRP_PERSONAL_COARSE_RATE_LIMIT', 3000);
const COARSE_RATE_WINDOW_MS = positiveIntFromEnv(process.env, 'MRP_PERSONAL_COARSE_RATE_WINDOW_MS', 60000);
const coarseRateLimiter = new RateLimiter();

/**
 * 允许未登录访问的路径 —— **由 `guardRules.ts` 的 method-aware 声明派生**（docs/49）。
 * 收紧前这里是手写的一份 Set，与 `roleGuard` 的 `publicPaths` 各写一份，
 * 导致 guard 里的 `/api/v1/license`、`/api/v1/session` 三条长期空转（运行时仍要登录）。
 * 现在两份清单只有一个来源，`publicPathPolicy.test.ts` 有机检防止再次分叉。
 */

/**
 * 清除示例数据（docs/92 · D-1 地雷修复批 / doc 38 §4）。
 *
 * 原先这里自己抄了一份 `organization_id = ? AND is_sample = 1` 的表清单，
 * 而 `bom_line` / `calendar_exception` **没有 `organization_id` 列**（实测抛
 * `no such column: organization_id`）→ 预览与清除两个入口一进就崩、事务整体回滚。
 * 现在范围谓词唯一一份在 `@mrp/data/purge` 的 `sampleScopeFor()`，
 * 本文件只保留事务钩子（`purge_record` + 审计与删除同事务）。
 *
 * 示例数据的作用域取本机唯一组织的 `ORG_ID`（个人版单组织实例，改造前也是这个口径），
 * 而 `purge_record` / 审计按调用方传入的 `orgId` 记账 —— 两处都保留改造前行为。
 */
const previewPurge = () => {
  const { previewCount, tables, blockers, blocked, blockReason } = previewSamplePurge(business, ORG_ID);
  // doc 46 · O6a：拒绝原因随预览一起回传（界面在点「确认清除」之前就要说清楚）
  return {
    previewCount,
    tables: tables.map((entry) => ({ table: entry.table, count: entry.count })),
    blockers,
    blocked,
    blockReason,
  };
};

const router = buildRouter({
  ...adapted,
  resolveVerify: currentVerify,
  ids,
  clock: { now: () => new Date() },
  // PRD 7.7：快照日按「当前组织时区」当日取；组织表里的时区可改（合规 IANA），
  // 缺失/非法时才回退到部署默认 config.orgTimeZone（不再整版写死 Asia/Shanghai）
  orgTimeZone: (orgId: string) => {
    const tz = repos.organization.findById(orgId)?.timezone;
    return tz && isValidTimeZone(tz) ? tz : config.orgTimeZone;
  },
  hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
  /**
   * doc 60 · 裁决③：快照留存归档目录（与备份同层，`<数据目录>/archives/snapshots/<org>/<号>.ndjson`）。
   * 位置就在业务库旁边 ⇒ 备份一次带走库与归档；**这里只是配置落点，写入发生在运算收尾的裁剪里**。
   */
  snapshotArchiveDir: resolve(config.businessDbPath, '..', 'archives', 'snapshots'),
  accounts,
  licenseStatus: createLicenseStatus(verifier),
  // 批12（doc 102 §2 · doc 103）：DSH SSO 共享密钥——envFile 通道给出（如 dsh-sso-key.txt 的
  // MRP_SSO_SECRET 行）；**密钥即开关**：不配则 /api/v1/auth/sso 路由不注册（404），standalone 不变
  ssoSecret: process.env['MRP_SSO_SECRET'],
  licensing: {
    verifier,
    stateReader,
    repos: {
      findCurrent: () => licenseRepos.license.findCurrent(),
      listEntitlements: (licenseId: string) => licenseRepos.licenseEntitlement.listByLicense(licenseId),
      listEvents: (licenseId: string, limit: number) => licenseRepos.licenseEvent.listByLicense(licenseId, limit),
      listLicenseFiles: (licenseId: string) => licenseRepos.licenseFile.listByLicense(licenseId),
    },
    activationClient,
    machineIdentity,
    // 许可态一变（激活 / 续期 / 换机 / **降级**）立即失效缓存，§1.4.2「立即降级」
    onStateChanged: invalidateVerifyCache,
    clientVersion: config.clientVersion,
    clock: { now: () => new Date() },
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    persistActivation: async (response, eventType, keyDigest) => {
      const previous = await stateReader.read();
      const identity = machineIdentity();
      await stateReader.write(activationResponseToSnapshot(response, identity.fingerprint, previous), {
        eventType,
        reasonCode: 'PORTAL_RESPONSE',
        reasonMessage: `key-portal 返回 ${response.status}`,
        occurredAt: new Date().toISOString(),
        serverTime: response.serverTime,
        credential: {
          keyId: response.keyId,
          keyDigest,
          activationId: response.activationId,
          responseSignature: response.signature,
          signatureKid: response.kid,
        },
      });
      // 写入后立即失效内存许可态
      cachedVerify = null;
    },
  },
  sampleData: {
    async load(orgId, operator) {
      // 示例数据写入 + 引导任务 + 审计同一事务（审计/任务写失败 → 示例行整体回滚）
      return adapted.unitOfWork.transaction(async () => {
        const result = seedSampleData(business);
        const taskId = ids.next('TASK');
        const now = new Date().toISOString();
        await adapted.setupRepo.createTask({
          taskId,
          orgId,
          taskType: 'sample-data-load',
          relatedStep: 'sample-data-load',
          status: 'succeeded',
          progress: 100,
          totalCount: result.rowCount,
          doneCount: result.rowCount,
          idempotencyKey: `sample-load-${orgId}`,
          errorCode: null,
          errorDetail: null,
          startedAt: now,
          endedAt: now,
        });
        await adapted.auditRepo.append({
          auditId: ids.next('AUD'),
          orgId,
          operator,
          objectType: '示例数据',
          objectId: taskId,
          beforeValue: null,
          afterValue: `写入 ${result.rowCount} 行`,
          occurredAt: now,
        });
        return { taskId, totalCount: result.rowCount };
      });
    },
    async previewPurge() {
      return previewPurge();
    },
    async purge(orgId, operator) {
      const preview = previewPurge();
      const purgeId = ids.next('PURGE');
      const now = new Date().toISOString();
      // 删除 + purge_record + 审计同一事务：任一步失败整体回滚（不留「删了却没留痕」）
      const deletedCount = purgeSampleMasterData(business, ORG_ID, (deleted) => {
        business.run(
          `INSERT INTO purge_record (purge_id, organization_id, object_type, preview_count, deleted_count, related_run_ids, purged_at, operator)
           VALUES (?,?,?,?,?,?,?,?)`,
          [purgeId, orgId, '主数据', preview.previewCount, deleted, null, now, operator],
        );
        business.run(
          `INSERT INTO audit_log (audit_id, organization_id, operator, object_type, object_id, before_value, after_value, operated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
          [
            ids.next('AUD'),
            orgId,
            operator,
            '示例数据',
            purgeId,
            JSON.stringify({ previewCount: preview.previewCount, tables: preview.tables }),
            JSON.stringify({ purgeId, deletedCount: deleted }),
            now,
          ],
        );
      });
      return { purgeId, previewCount: preview.previewCount, deletedCount };
    },
  },
});

// P1-1：导出与备份端点 —— 只读降级态下**必须可用**（这正是该功能的全部意义）
registerExportBackupRoutes(router, {
  businessDbPath: config.businessDbPath,
  backupDir: resolve(config.businessDbPath, '..', 'backups'),
  listTables: () => business.listTables(),
  queryAll: (sql: string) => business.all<Record<string, unknown>>(sql),
  audit,
});

// ── P-01 组织路由接线（替换原 501 占位） ──
registerOrgRoutes(router, {
  listOrgs: () => repos.organization.list(),
  findOrg: (id) => repos.organization.findById(id),
  findOrgByCode: (code) => repos.organization.findByCode(code),
  saveOrg: (record) =>
    repos.organization.save({
      ...record,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never),
  currentUser: () => accounts.currentUser(),
  currentOrgId: () => accounts.currentSession()?.orgId ?? ORG_ID,
  switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
  // docs/76：新建组织后授予创建者（可见范围按授权组织，PRD 2.3）
  grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
  newId: () => ids.next('ORG'),
  now: () => new Date(),
  audit,
  // docs/59：数量上限执行点需要当前许可态；与 licenseGuard 的 resolveVerify 同一来源
  verify: currentVerify,
});

// ── P-04 用户 CRUD（docs/66）：与企业版共用同一份实现 ──
registerUserRoutes(router, {
  listUsers: () => accounts.listUsers(),
  findUser: (account) => accounts.findUser(account),
  saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
  currentUser: () => accounts.currentUser(),
  audit,
  nextUserId: () => ids.next('USR'),
  // docs/59：userCount 额度判定与企业版同一执行件（个人版许可 userLimit=1）
  verify: currentVerify,
});


// ── docs/78 · I-1 前半：ERP 适配器配置路由（ERP 凭据加密，缺 MRP_ERP_CREDENTIAL_KEY 直接 fail-fast 拒启动）──
registerErpAdapterRoutes(router, {
  resolveVerify: currentVerify,
  vault: requireErpCredentialVaultFromEnv(),
  connection: business,
  newConfigId: () => ids.next('ERPCFG'),
  now: () => new Date(),
  audit,
});

// ── docs/81 · I-2：开放接口令牌管理（签发/吊销/列表；open-api 功能位 handler 内读写都过）──
registerOpenApiTokenRoutes(router, {
  resolveVerify: currentVerify,
  connection: business,
  newTokenId: () => ids.next('OATKN'),
  now: () => new Date(),
  audit,
});


// ── P-05 审计与备份查询 ──
registerAuditBackupRoutes(router, {
  queryAudit: (q) => repos.auditLog.query(q),
  backupDir: resolve(config.businessDbPath, '..', 'backups'),
  currentOrgId: () => accounts.currentSession()?.orgId ?? ORG_ID,
  audit,
});

const server = createServer(router, {
  /** 鉴权之前的粗桶（docs/55）：401 / 403 / 404 / OPTIONS 也计数，键只取 socket 地址 */
  coarseRateLimit: ({ ip }) =>
    coarseRateLimiter.check(coarseBucketOf(ip), COARSE_RATE_LIMIT_PER_WINDOW, COARSE_RATE_WINDOW_MS),
  // docs/71：只认 `x-session` 头里的服务端会话（库驱动，重启可恢复）；未命中且路径
  // 不在免登录清单 → 401。**严禁回退「当前活动会话」**——那等于无需凭据即可操作（滚动线同口径）
  resolveSession: createSessionResolver({
    findSession: (token) => accounts.findSession(token),
    publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
    anonymousOrgId: ORG_ID,
  }),
  /**
   * 认证态按 `operator` 分桶（行为未改）；**匿名侧按路径组分桶**（docs/53）：
   * 原先所有未登录请求共用一格，把 `GET /api/v1/auth/status` 打满 120 次/分钟
   * 就会顺带把 `POST /api/v1/auth/login` 与 `POST /api/v1/activation/activate` 限成 429
   * —— 而激活/续期/换机是许可到期或吊销后唯一的自助恢复通道，等于把恢复路径一起关掉。
   */
  rateLimit: ({ operator, path }) =>
    rateLimiter.check(rateBucketOf(operator, path), RATE_LIMIT_PER_WINDOW, RATE_LIMIT_WINDOW_MS),
  // P-04：角色守卫接线 —— 业务写接口按权限位裁剪
  roleGuard: createRoleGuard({
    // 规则表与免登录清单抽到 `guardRules.ts`，与企业版共用同一份（docs/49）
    routes: MRP_ROLE_RULES,
    // method-aware 精确声明（原来是无 method 的通配：`/api/v1/auth/*`、`/api/v1/license/*` 等）
    publicPaths: PERSONAL_PUBLIC_PATHS,
  }),
  // 每个请求都过 licenseGuard（§4.3「每次请求」）；只读态拦截写操作，GET 与导出永不拦截
  // docs/56：必须传 `routes` —— 空规则表会让「按路由声明功能位」那一支永不可达（个人版许可此前能建任意组织）
  licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
  resolveVerify: currentVerify,
});

/* ───────────── 后台续期心跳（A-09 / §1.5 / §1.6） ───────────── */
const heartbeat = startRenewalHeartbeat({
    // P0-5：心跳触发状态变更后立即失效 30 秒许可态缓存
    onStateChanged: invalidateVerifyCache,
  stateReader,
  client: activationClient,
  machineIdentity,
  getKey: () => inMemoryKey,
  getActivationId: () => licenseRepos.license.findCurrent()?.activationId ?? '',
  clientVersion: config.clientVersion,
  hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
});

process.on('SIGINT', () => {
  heartbeat.stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  heartbeat.stop();
  process.exit(0);
});

server.listen(config.port, '127.0.0.1', () => {
  process.stdout.write(`MRP 个人版本机服务已启动：http://127.0.0.1:${config.port}\n`);
  process.stdout.write(`business.db: ${config.businessDbPath}\n`);
  process.stdout.write(`license.db : ${config.licenseDbPath}\n`);
  process.stdout.write(`key-portal : ${config.portalBaseUrl}（本轮未实现，激活/续期会真实连接失败）\n`);
  process.stdout.write(`心跳调度   : 初始 5 分钟，×2，上限 6 小时，每日最多 8 次；renewDueAt-3 天起每日 1 次\n`);
});
