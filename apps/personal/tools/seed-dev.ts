/**
 * 个人版 dev 种子（docs/69）—— 解「开发期口令不可恢复」的硬阻塞。
 *
 * 背景：5089 重启后内存会话丢失，`app_account` 三个账号的口令是 scrypt 摘要不可逆，
 * 首次建号时的 CSPRNG 口令无处可查 → 任何需要登录的真实路径验收全部卡死。
 *
 * 本脚本在**隔离的 dev 数据目录**（默认 `apps/personal/.dev-data`，已 gitignore）
 * 里建一套全新的库并种入三个角色账号与一份**激活态**本地许可：
 *  - **绝不读写** `apps/personal/data`（用户现场数据）；脚本内硬断言目录互斥；
 *  - 口令：首次 CSPRNG 生成，写入 `<dev>/secrets/dev-accounts.json`（0600，已 gitignore）；
 *    **不进源码常量**。同一 dev 库生命周期内口令确定不变（幂等重跑复用文件口令）；
 *  - 幂等：账号已存在且口令文件在 → 复用，不改库；账号在但文件丢 → **拒绝**（退出 1），
 *    提示 `--reset` 显式轮换（轮换会改口令并重写文件，不做静默变更）；
 *  - 激活快照：`status='active'`、指纹=本机（`collectMachineIdentity`，换机判定可过）、
 *    续期 **7 天周期 / 14 天宽限**（已定口径）、`userLimit=10`（够三个账号 + 验收再建号）——
 *    让 dev 实例的 `verify` 是**真实的 active**（同一份 `PersonalKeyLicenseVerifier` + 状态机判定），
 *    不注入、不绕过 licenseGuard / assertWritable；
 *  - **许可可参数化（docs/89 C-4）**：`--edition=personal|enterprise` 造个人版**或企业版**许可
 *    （企业版带 erp-adapter / multi-org / open-api / ai-suggestion / webhook / plan-execution 功能位，
 *    集成入口与计划执行写动作在 seed 环境不再必然 403；docs/94）；
 *    `--features=` 可覆盖功能位；缺省口径 = 个人版档案（`mcp` + `ai-suggestion`）；
 *  - **不得覆盖不一致的既有许可**：dev 库里已有许可且版本/功能位与请求不一致 → **拒绝执行**
 *    （退出码 3），需显式 `--force-license` 才覆盖 —— 避免把已定稿的 `.dev-data` 许可冲掉；
 *  - **零生产行为改动**：本脚本不进服务运行时；服务端没有任何「dev 口令」分支，
 *    生成环境（不设 `MRP_PERSONAL_DATA_DIR`）的登录路径与从前一字不差。
 *
 * ⚠️ 仅限开发/验收。正式环境的账号创建不得使用本工具。
 *
 * 用法：
 *   npx tsx apps/personal/tools/seed-dev.ts           # 幂等种子（可重复执行）
 *   npx tsx apps/personal/tools/seed-dev.ts --reset   # 显式轮换口令
 *   npx tsx apps/personal/tools/seed-dev.ts --edition=enterprise   # 造企业版许可（含集成功能位）
 *   npx tsx apps/personal/tools/seed-dev.ts --features=mcp,open-api
 *   npx tsx apps/personal/tools/seed-dev.ts --force-license        # 允许覆盖不一致的既有许可
 * 环境变量：
 *   MRP_DEV_DATA_DIR   dev 数据目录（默认 apps/personal/.dev-data）
 *   MRP_DEV_EDITION    许可版本（personal / enterprise；等价于 --edition）
 *   MRP_DEV_FEATURES   功能位列表（逗号分隔；等价于 --features）
 * 起对应 dev 实例（另开终端，用未占用端口）：
 *   MRP_PERSONAL_DATA_DIR=<dev目录> MRP_PERSONAL_PORT=5092 npx tsx apps/personal/server/main.ts
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUSINESS_MIGRATIONS,
  LICENSE_MIGRATIONS,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createLicenseRepositories,
  createLicenseStateReader,
  runMigrations,
} from '@mrp/data';
import { collectMachineIdentity } from '../server/machineIdentity';
import { createAccountStore, hashPassword } from '../server/accountStore';
import {
  LICENSE_PROFILES,
  licenseMatches,
  licenseSnapshotFor,
  parseSeedLicenseOptions,
  type SeedLicenseOptions,
} from './seedLicense';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, '../../..');
/** 生产现场数据目录 —— 本脚本绝不读写 */
const PROD_DATA = resolve(REPO, 'apps/personal/data');
const devDir = resolve(process.env.MRP_DEV_DATA_DIR ?? resolve(REPO, 'apps/personal/.dev-data'));

/** 硬防护：dev 目录不得与生产现场重合（含子目录关系） */
if (devDir === PROD_DATA || devDir.startsWith(`${PROD_DATA}/`) || PROD_DATA.startsWith(`${devDir}/`)) {
  process.stderr.write(`拒绝执行：dev 数据目录（${devDir}）不得覆盖生产现场（${PROD_DATA}）。\n`);
  process.exit(2);
}

const secretsDir = resolve(devDir, 'secrets');
const secretsPath = resolve(secretsDir, 'dev-accounts.json');
const reset = process.argv.includes('--reset');

/* ── 许可参数（docs/89 · C-4：可造个人版 / 企业版许可；纯逻辑在共享模块，便于单测） ── */
let seedOptions: SeedLicenseOptions;
try {
  seedOptions = parseSeedLicenseOptions(process.argv, process.env);
} catch (error) {
  process.stderr.write(`拒绝执行：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
const profile = LICENSE_PROFILES[seedOptions.edition];
const { features, forceLicense } = seedOptions;

interface DevAccount {
  readonly account: string;
  readonly role: 'admin' | 'planner' | 'readonly';
  readonly displayName: string;
  readonly password: string;
}

function randomPassword(): string {
  return `dev-${randomBytes(15).toString('base64url')}`;
}

function readSecrets(): { accounts: DevAccount[] } | null {
  if (!existsSync(secretsPath)) return null;
  return JSON.parse(readFileSync(secretsPath, 'utf8')) as { accounts: DevAccount[] };
}

function writeSecrets(accounts: DevAccount[]): void {
  mkdirSync(secretsDir, { recursive: true });
  writeFileSync(
    secretsPath,
    `${JSON.stringify({ generatedAt: new Date().toISOString(), accounts }, null, 2)}\n`,
    { mode: 0o600 },
  );
  chmodSync(secretsPath, 0o600);
}

/* ── 1. 建隔离库 ── */
mkdirSync(devDir, { recursive: true });
const business = SqliteConnection.open(resolve(devDir, 'business.db'));
runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
const license = SqliteConnection.open(resolve(devDir, 'license.db'));
runMigrations(license, LICENSE_MIGRATIONS, { target: 'license' });

const accounts = createAccountStore(business.database);
const nowIso = new Date().toISOString();

/* ── 2. 种组织（GET /api/v1/orgs 与会话的组织名需要这一行） ── */
const orgCount = (business.all<{ n: number }>('SELECT COUNT(*) AS n FROM organization')[0]?.n ?? 0) as number;
if (orgCount === 0) {
  business.run(
    `INSERT INTO organization (organization_id, org_code, org_name, parent_organization_id, timezone, default_calendar_id, erp_org_code, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [
      SAMPLE_ORG_ID, 'HZBASE', '杭州基地（dev）', null, 'Asia/Shanghai', 'CAL-STD', null,
      'enabled', nowIso, nowIso,
    ],
  );
}

/* ── 3. 种三个角色账号（幂等：已存在则不动，口令以文件为准） ── */
const WANTED: readonly { account: string; role: DevAccount['role']; displayName: string }[] = [
  { account: 'admin', role: 'admin', displayName: 'dev 管理员' },
  { account: 'u-planner', role: 'planner', displayName: 'dev 计划员' },
  { account: 'u-readonly', role: 'readonly', displayName: 'dev 只读' },
];

const existing = WANTED.filter((w) => accounts.findUser(w.account) !== null);
const secrets = readSecrets();

if (existing.length > 0 && secrets === null && !reset) {
  process.stderr.write(
    `拒绝执行：dev 库已有 ${existing.length} 个账号（${existing.map((e) => e.account).join('、')}），` +
      `但口令文件缺失（${secretsPath}）。口令不可恢复；如确要重建请加 --reset（会轮换口令并重写文件）。\n`,
  );
  process.exit(1);
}

let outAccounts: DevAccount[];
if (existing.length > 0 && !reset) {
  // 幂等：账号与口令文件都在 → 原样复用，不改库、不改文件
  outAccounts = secrets!.accounts;
  process.stdout.write(`已存在 ${existing.length} 个 dev 账号，口令复用文件（幂等，未做任何修改）。\n`);
} else {
  // 首次建号或 --reset：生成 CSPRNG 口令
  outAccounts = WANTED.map((w) => {
    const reused = !reset ? secrets?.accounts.find((a) => a.account === w.account) : undefined;
    const password = reused?.password ?? randomPassword();
    accounts.saveUser(
      {
        userId: `USR-${w.account.toUpperCase()}`,
        account: w.account,
        displayName: w.displayName,
        role: w.role,
        orgIds: [SAMPLE_ORG_ID],
        grantedPermissions: [],
        status: 'enabled',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      hashPassword(password, randomBytes(16).toString('hex')),
    );
    return { account: w.account, role: w.role, displayName: w.displayName, password };
  });
  writeSecrets(outAccounts);
  process.stdout.write(`已种入 ${outAccounts.length} 个 dev 账号${reset ? '（--reset 口令已轮换）' : ''}。\n`);
}

/* ── 4. 种激活态本地许可（真实 verifier 链路，不注入） ── */
const licenseRepos = createLicenseRepositories(license);
const stateReader = createLicenseStateReader(licenseRepos, license);
const fingerprint = collectMachineIdentity().fingerprint;
const now = new Date();
// docs/89 C-4：续期按已定口径 —— 7 天周期 / 14 天宽限（改造前写死 30 天）
const renewDueAt = licenseSnapshotFor(seedOptions, fingerprint, now).record.renewDueAt;

/**
 * 既有许可一致性检查：**已有许可且版本/功能位与请求不一致 → 拒绝执行**（退出码 3）。
 * 理由：`.dev-data` 的许可是用户拍板保持原样的定稿件（企业版 + erp-adapter/multi-org/mcp），
 * 一次误跑的 seed 会把它悄悄冲成个人版 + 仅 mcp —— 集成入口随即 403，且不易察觉。
 * 需要覆盖时显式加 `--force-license`（不静默变更）。
 */
const existingLicense = await stateReader.read();
const existingFeatures = existingLicense.entitlements
  .flatMap((e) => e.features)
  .filter((f): f is string => typeof f === 'string');
const existingHasRecord = existingLicense.record !== null;
const sameEdition = licenseMatches({ edition: existingLicense.edition, features: existingFeatures }, seedOptions);

if (existingHasRecord && !sameEdition && !forceLicense) {
  process.stderr.write(
    `拒绝执行：dev 库里已有许可（版本 ${existingLicense.edition} / 功能位 ${existingFeatures.join('、') || '无'}），` +
      `与本次请求（版本 ${profile.edition} / 功能位 ${features.join('、')}）不一致。\n` +
      `如确需覆盖请加 --force-license（会改写既有许可，请确认不是 .dev-data 定稿件）。\n`,
  );
  process.exit(3);
}

if (existingHasRecord && sameEdition) {
  process.stdout.write(
    `已有许可与本次请求一致（版本 ${profile.edition} / 功能位 ${features.join('、')}），幂等：未改写许可。\n`,
  );
} else {
  await stateReader.write(licenseSnapshotFor(seedOptions, fingerprint, now), {
    eventType: 'activate',
    reasonCode: 'ACTIVE',
    reasonMessage: 'dev 种子激活态（仅限开发/验收）',
    occurredAt: nowIso,
    serverTime: nowIso,
  });
  process.stdout.write(
    `已种入许可：版本 ${profile.edition} / 功能位 ${features.join('、')} / ` +
      `续期 ${String(profile.renewIntervalDays)} 天周期 + ${String(profile.graceDays)} 天宽限 / ` +
      `到期 ${renewDueAt.toISOString().slice(0, 10)}。\n`,
  );
}

business.close();
license.close();

const mode = statSync(secretsPath).mode & 0o777;
process.stdout.write(`dev 数据目录：${devDir}\n`);
process.stdout.write(`口令文件：${secretsPath}（${mode.toString(8)}，已 gitignore）\n`);
for (const a of outAccounts) {
  process.stdout.write(`  ${a.account.padEnd(12)} ${a.role.padEnd(10)} ${a.password}\n`);
}
process.stdout.write('\n起 dev 实例（另开终端，勿占 5089/5090/8790）：\n');
process.stdout.write(`  MRP_PERSONAL_DATA_DIR=${devDir} MRP_PERSONAL_PORT=5092 npx tsx apps/personal/server/main.ts\n`);
process.stdout.write('⚠️ 仅限开发/验收；正式环境账号不得使用本工具。\n');
