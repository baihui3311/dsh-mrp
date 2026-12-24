/**
 * docs/89 · C-4 · dev 种子的**许可参数化**（个人版 / 企业版 + 续期口径）。
 *
 * 抽成独立模块的原因：`seed-dev.ts` 是**带顶层副作用的 CLI 脚本**（import 即建库、种账号、种许可），
 * 没法被测试 import。本模块只放**纯逻辑**（参数解析 + 许可档案 + 快照构造），脚本与单测共用一份实现，
 * 避免「脚本里写一套、测试里抄一套」的同义反复。
 *
 * 口径（与改造前一致 + 按已定口径修正）：
 *  - 缺省：**个人版**；
 *  - 企业版档案：`mcp / erp-adapter / multi-org / open-api / ai-suggestion / webhook / plan-execution`
 *    （集成入口在 seed 环境不再必然 403，计划生命周期写动作在 seed 环境可执行）；
 *  - 续期：**7 天周期 / 14 天宽限**（改造前写死 30 天，与已定口径不符）。
 *
 * ## docs/92 · 决策 19（回执「采纳」）· 功能位档案重排
 *
 * 功能位档案是**商务承诺的技术载体**，应与已批决策一致，而不是让 dev 种子的取值
 * 反过来否定产品裁决。本轮按第一批决策 2（「AI 建议两版都有」）与 PRD 1.4 重排：
 *
 * | 版本 | 改造前 | 现在 | 差 |
 * |---|---|---|---|
 * | 个人版（标准版） | `mcp` | `mcp` + **`ai-suggestion`** | 补 `ai-suggestion` |
 * | 企业版 | `mcp` / `erp-adapter` / `multi-org` / `open-api` | 上述四位 + **`ai-suggestion`** + **`webhook`** | 补两位 |
 *
 * **`scheduled-run` 两版都不签** —— 第一批决策 1 裁决它归滚动计划线，MRP 线零定时路由。
 *
 * ## docs/94 · item 2「版本档位落地」· `plan-execution` 功能位（2026-12-16）
 *
 * 按第一批预批 A（确认 / 下达 / 下推闭环归企业版）、PRD 6.3 注记与 18 号 §3.4 / §5⑦ **案 (c)**
 * 重定义两档档案：
 *
 * | 版本 | 功能位档案（docs/94 后） | 差 |
 * |---|---|---|
 * | 个人版（标准版） | `mcp` + `ai-suggestion`（**保持两位，不签 `plan-execution`**） | 无变化 |
 * | 企业版 | `mcp` / `erp-adapter` / `multi-org` / `open-api` / `ai-suggestion` / `webhook` / **`plan-execution`**（7 位） | 补 `plan-execution` |
 *
 * 验收口径（18 号 §3.4）：标准版档案只含 `mcp` / `ai-suggestion`，**不含**
 * `plan-execution` / `open-api` / `multi-org` / `erp-adapter` / `webhook` / `scheduled-run`。
 * 机检断言见 `apps/personal/test/seedDevLicense.test.ts`（逐位字面量 + 集合比较）。
 * **本批同样不重刷实机许可** —— `apps/personal/.dev-data/` 保持 `enterprise + active + user_limit=50`
 * 定稿件不动，只改档案定义与机检。
 *
 * ⚠️ **为什么「签了但能力未实现」是可接受的**（`16` 号 §4.2 已登记三处口径差：
 * 个人版 `mcp` 能力零实现、企业版 `erp-adapter`/`open-api` 只有配置链路）：
 * 决策 19 的候选 ② 是「只签已实现的能力」，被否的原因是它会造成
 * **「每交付一个能力就要给已部署客户重签 license」**（企业版是灾难：重新签发、重新激活、
 * 重新绑定机器指纹）。签多了最多是「灯亮了用不了」，不是「要重签」。
 * 因此**界面侧必须区分「已授权」与「已授权 · 功能开发中」**（决策 19 附带要求 2）——
 * 该条随决策 18 的多时区接线批次做（都要动屏），**不在本批**，见 docs/92 §7 未尽事项。
 *
 * ⚠️ **本批不重刷实机许可**：用户裁决 `apps/personal/.dev-data/` 的定稿件保持
 * `enterprise + mcp,erp-adapter,multi-org` 不动。本轮**只改档案定义与机检**，
 * 不对实机库执行 seed（`licenseMatches` 的「拒绝覆盖不一致许可」守卫因此仍会拦住
 * 任何试图把实机许可改档的 seed 调用 —— 那正是它该有的行为）。
 */

export type SeedEdition = 'personal' | 'enterprise';

export interface SeedLicenseProfile {
  readonly edition: SeedEdition;
  readonly features: readonly string[];
  readonly limits: {
    readonly orgLimit: number;
    readonly userLimit: number;
    readonly snapshotRetention: number;
    readonly instanceLimit: number;
  };
  readonly transferLimit: number;
  /** 续期周期（天） */
  readonly renewIntervalDays: number;
  /** 宽限（天） */
  readonly graceDays: number;
}

/**
 * 两种许可档案。缺省版本 = 个人版；功能位集合按决策 19 + docs/94（`plan-execution`）重排（见文件头）。
 *
 * 顺序刻意**追加在末尾**而不是按 `ports.ts` 的词表顺序重排：重排会让
 * `licenseMatches()` 之外的任何「按数组字面量比对」的既有取值（文档、演示脚本、
 * 验收记录）全部对不上，而功能位判定本来就是**集合**语义（`licenseMatches` 也是按集合比的）。
 * 集合口径由 `seedDevLicense.test.ts` 的机检钉住（排序后比对，顺序变化不判红）。
 */
export const LICENSE_PROFILES: Readonly<Record<SeedEdition, SeedLicenseProfile>> = {
  personal: {
    edition: 'personal',
    // 决策 19 · 第一批决策 2「AI 建议两版都有」→ 补 `ai-suggestion`；
    // docs/94 · 18 号 §3.4：标准版不含 plan-execution / open-api / multi-org / erp-adapter / webhook
    features: ['mcp', 'ai-suggestion'],
    limits: { orgLimit: 1, userLimit: 10, snapshotRetention: 12, instanceLimit: 1 },
    transferLimit: 3,
    renewIntervalDays: 7,
    graceDays: 14,
  },
  enterprise: {
    edition: 'enterprise',
    // 决策 19 · 原四位 + `ai-suggestion` + `webhook`；
    // docs/94 · item 2：追加 `plan-execution`（7 位）；`scheduled-run` 仍不签（第一批决策 1）
    features: ['mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution'],
    limits: { orgLimit: 10, userLimit: 50, snapshotRetention: 12, instanceLimit: 5 },
    transferLimit: 5,
    renewIntervalDays: 7,
    graceDays: 14,
  },
};

export interface SeedLicenseOptions {
  readonly edition: SeedEdition;
  readonly features: readonly string[];
  /** 允许覆盖与请求不一致的既有许可（显式开关，不静默变更） */
  readonly forceLicense: boolean;
}

/** 取 `--flag=value` 形式的参数值（也接受 `--flag value`） */
export function flagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = argv.find((a) => a.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length);
  const at = argv.indexOf(`--${name}`);
  if (at >= 0) {
    const next = argv[at + 1];
    if (next !== undefined && !next.startsWith('--')) return next;
  }
  return undefined;
}

/**
 * 解析种子参数：命令行优先于环境变量，缺省个人版。
 * 非法值（版本名错、功能位为空）抛错 —— 由调用方转成退出码 2 的拒绝执行。
 */
export function parseSeedLicenseOptions(
  argv: readonly string[],
  env: Record<string, string | undefined> = {},
): SeedLicenseOptions {
  const editionRaw = (flagValue(argv, 'edition') ?? env['MRP_DEV_EDITION'] ?? 'personal').trim();
  if (editionRaw !== 'personal' && editionRaw !== 'enterprise') {
    throw new Error(`许可版本只能是 personal 或 enterprise（收到「${editionRaw}」）`);
  }
  const edition = editionRaw as SeedEdition;
  const profile = LICENSE_PROFILES[edition];
  const featuresRaw = flagValue(argv, 'features') ?? env['MRP_DEV_FEATURES'];
  const features =
    featuresRaw === undefined
      ? [...profile.features]
      : featuresRaw.split(',').map((f) => f.trim()).filter((f) => f !== '');
  if (features.length === 0) {
    throw new Error('功能位列表为空（--features 至少给一项）');
  }
  return { edition, features, forceLicense: argv.includes('--force-license') };
}

/** 许可快照（写库的载荷）—— 纯函数，时间与指纹由调用方注入 */
export function licenseSnapshotFor(
  options: SeedLicenseOptions,
  fingerprint: string,
  now: Date,
): {
  readonly record: {
    readonly status: 'active';
    readonly renewIntervalDays: number;
    readonly graceDays: number;
    readonly lastSuccessHeartbeatAt: Date;
    readonly renewDueAt: Date;
    readonly graceEndsAt: Date;
    readonly lastServerTime: Date;
    readonly revokedAt: null;
    readonly revokeReason: null;
    readonly machineFingerprint: string;
  };
  readonly edition: SeedEdition;
  readonly entitlements: readonly {
    readonly line: 'mrp' | 'rolling';
    readonly enabled: boolean;
    readonly features: readonly string[];
  }[];
  readonly limits: SeedLicenseProfile['limits'];
  readonly transferLimit: number;
  readonly transferUsed: number;
  readonly expiresAt: null;
} {
  const profile = LICENSE_PROFILES[options.edition];
  const renewDueAt = new Date(now.getTime() + profile.renewIntervalDays * 86_400_000);
  const graceEndsAt = new Date(renewDueAt.getTime() + profile.graceDays * 86_400_000);
  return {
    record: {
      status: 'active',
      renewIntervalDays: profile.renewIntervalDays,
      graceDays: profile.graceDays,
      lastSuccessHeartbeatAt: now,
      renewDueAt,
      graceEndsAt,
      lastServerTime: now,
      revokedAt: null,
      revokeReason: null,
      machineFingerprint: fingerprint,
    },
    edition: options.edition,
    entitlements: [{ line: 'mrp', enabled: true, features: options.features }],
    limits: { ...profile.limits },
    transferLimit: profile.transferLimit,
    transferUsed: 0,
    expiresAt: null,
  };
}

/** 既有许可与本次请求是否一致（版本 + 功能位集合）—— 不一致时脚本拒绝覆盖 */
export function licenseMatches(
  existing: { readonly edition: string; readonly features: readonly string[] },
  options: SeedLicenseOptions,
): boolean {
  const sameEdition = existing.edition === options.edition;
  const sameFeatures =
    existing.features.length === options.features.length &&
    options.features.every((f) => existing.features.includes(f));
  return sameEdition && sameFeatures;
}
