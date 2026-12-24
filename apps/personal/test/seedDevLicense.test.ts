/**
 * docs/89 · C-4 · dev 种子（`apps/personal/tools/seed-dev.ts`）的**许可参数化**断言。
 *
 * 缺陷（14 号清单 C-4）：许可写死 `edition: 'personal'` + 只带 `mcp` + `renewDueAt=+30 天`
 * → ① 造不出企业版许可；② seed 环境里集成入口必然 403；③ 30 天续期与已定口径
 * （7 天周期 / 14 天宽限）不符。
 *
 * 断言分两层：
 *  ① **纯函数层**（`tools/seedLicense.ts`：参数解析、许可档案、快照构造、一致性判定）；
 *  ② **脚本机检层**（`seed-dev.ts` 必须用共享模块、必须带「拒绝覆盖不一致许可」的守卫）。
 *
 * 环境：不跑 `apps/personal/.dev-data/`（既有定稿件），也不碰 `apps/personal/data/`；
 * 本文件只跑纯函数与源码机检，**不执行种子脚本**（脚本跑在临时目录的验证记录在 docs/89）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LICENSE_PROFILES,
  licenseMatches,
  licenseSnapshotFor,
  parseSeedLicenseOptions,
} from '../tools/seedLicense';

const REPO = resolve(import.meta.dirname, '../../..');
const SEED_SRC = readFileSync(join(REPO, 'apps/personal/tools/seed-dev.ts'), 'utf8');

describe('docs/89 C-4 · seed 许可参数化（个人版 / 企业版）', () => {
  /**
   * **断言改写（docs/92 · 决策 19，行为变更驱动；逐条登记见 docs/92 §6）**
   *
   * 改前：`toEqual(['mcp'])`（改造前档案的唯一一位）+ 标题「缺省仍是个人版 + 仅 mcp」。
   * 改后：`toEqual(['mcp', 'ai-suggestion'])`。
   * 理由：第一批决策 2 裁决「AI 建议两版都有」，档案里不签等于**用 dev 种子的取值否定产品裁决**
   * （决策 19 推荐 ① 的第一条理由）。**「缺省是个人版」这条性质没变**，仍照断。
   *
   * docs/94 · item 2：标准版（个人版）档案保持 `['mcp', 'ai-suggestion']` 不变 ——
   * 18 号 §3.4 验收口径明确「标准版档案只含 mcp / ai-suggestion，不含 plan-execution 及
   * open-api / multi-org / erp-adapter / webhook / scheduled-run」，故本条字面量**无需迁移**。
   */
  it('① 缺省是个人版 + mcp/ai-suggestion（决策 19 重排后；docs/94 保持两位）', () => {
    const options = parseSeedLicenseOptions([], {});
    expect(options.edition).toBe('personal');
    expect(options.features).toEqual(['mcp', 'ai-suggestion']);
    expect(options.forceLicense).toBe(false);
  });

  /**
   * **断言改写（docs/92 · 决策 19）**：改前四位 `['mcp','erp-adapter','multi-org','open-api']`，
   * 改后补 `ai-suggestion` + `webhook` 共六位。**配额对比（orgLimit / userLimit 企业版更大）
   * 与「集成入口不再必然 403」这两条性质一字未动**。
   *
   * **断言改写（docs/94 · item 2，行为变更驱动）**：docs/94 后企业版追加 `plan-execution`
   * 共 **7 位**（18 号 §3.4 / §5⑦ 案 (c)：规划执行闭环归企业版，标准版不签）。
   * 改前：六位字面量；改后：末尾追加 `plan-execution` 的七位字面量。
   */
  it('② `--edition=enterprise` → 企业版 + 集成 / AI / webhook / plan-execution 功能位（docs/94 后七位）', () => {
    const options = parseSeedLicenseOptions(['--edition=enterprise'], {});
    expect(options.edition).toBe('enterprise');
    expect(options.features).toEqual([
      'mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution',
    ]);
    // 档案本身：企业版配额更大
    expect(LICENSE_PROFILES.enterprise.limits.orgLimit).toBeGreaterThan(LICENSE_PROFILES.personal.limits.orgLimit);
    expect(LICENSE_PROFILES.enterprise.limits.userLimit).toBeGreaterThan(LICENSE_PROFILES.personal.limits.userLimit);
  });

  it('③ 环境变量与命令行都可传（命令行优先），`--features` 可覆盖功能位', () => {
    expect(parseSeedLicenseOptions([], { MRP_DEV_EDITION: 'enterprise' }).edition).toBe('enterprise');
    expect(parseSeedLicenseOptions([], { MRP_DEV_FEATURES: 'mcp,open-api' }).features).toEqual(['mcp', 'open-api']);
    // 命令行优先于环境变量
    expect(parseSeedLicenseOptions(['--edition=personal'], { MRP_DEV_EDITION: 'enterprise' }).edition).toBe('personal');
    // `--flag value` 形态也认
    expect(parseSeedLicenseOptions(['--edition', 'enterprise'], {}).edition).toBe('enterprise');
    expect(parseSeedLicenseOptions(['--force-license'], {}).forceLicense).toBe(true);
  });

  it('④ 非法输入被拒（版本名错 / 功能位为空）', () => {
    expect(() => parseSeedLicenseOptions(['--edition=pro'], {})).toThrow(/personal 或 enterprise/);
    expect(() => parseSeedLicenseOptions(['--features='], {})).toThrow(/功能位列表为空/);
  });

  it('⑤ 续期口径 = 7 天周期 / 14 天宽限（改造前的 30 天已改）', () => {
    for (const edition of ['personal', 'enterprise'] as const) {
      expect(LICENSE_PROFILES[edition].renewIntervalDays).toBe(7);
      expect(LICENSE_PROFILES[edition].graceDays).toBe(14);
    }
    const now = new Date('2026-12-14T00:00:00.000Z');
    const snapshot = licenseSnapshotFor(parseSeedLicenseOptions(['--edition=enterprise'], {}), 'FP', now);
    expect(snapshot.record.renewDueAt.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(snapshot.record.graceEndsAt.toISOString()).toBe('2027-01-04T00:00:00.000Z'); // 到期日 + 14 天宽限
    expect(snapshot.record.status).toBe('active');
    expect(snapshot.edition).toBe('enterprise');
    // 决策 19 重排 + docs/94 追加 `plan-execution` 后企业版是七位；这里写**字面量**而不是
    // `[...LICENSE_PROFILES.enterprise.features]` —— 拿档案跟档案自己比是同义反复，钉不住任何东西
    expect(snapshot.entitlements[0]!.features).toEqual([
      'mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution',
    ]);
    expect(snapshot.record.machineFingerprint).toBe('FP');
  });

  /**
   * **断言改写（docs/92 · 决策 19）**：`:77` 的「一致」样本原本抄的是改造前四位，
   * 重排后会变成 `false`（脚本据此**拒绝覆盖**，退出码 3）—— 那是断言跟不上档案，
   * 不是判定逻辑坏了。改后「一致」样本用重排后的六位。
   * 三条判定的**性质**一字未动：版本不同 → 不一致；功能位不同 → 不一致；相同 → 一致。
   *
   * **断言改写（docs/94 · item 2）**：企业版档案追加 `plan-execution` 后为七位，
   * 「一致」样本与乱序样本同步迁到七位；另新增「缺 `plan-execution` 的旧六位样本 → 不一致」
   * 与「个人版两位样本对个人版 → 一致（缺省语义不变）」两条断言，判定逻辑一字未改。
   */
  it('⑥ 一致性判定：版本或功能位不同 → 不一致（脚本据此拒绝覆盖）', () => {
    const enterprise = parseSeedLicenseOptions(['--edition=enterprise'], {});
    const personal = parseSeedLicenseOptions([], {});
    expect(licenseMatches({
      edition: 'enterprise',
      features: ['mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution'],
    }, enterprise)).toBe(true);
    expect(licenseMatches({ edition: 'personal', features: ['mcp', 'ai-suggestion'] }, enterprise)).toBe(false);
    expect(licenseMatches({ edition: 'enterprise', features: ['mcp'] }, enterprise)).toBe(false);
    // docs/94 新增：缺 `plan-execution` 的旧六位样本 → 不一致（脚本据此拒绝覆盖）
    expect(licenseMatches({
      edition: 'enterprise',
      features: ['mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook'],
    }, enterprise)).toBe(false);
    // 顺序不同但集合相同 → 仍判一致（功能位是集合语义；脚本不该因为顺序拒覆盖）
    expect(licenseMatches({
      edition: 'enterprise',
      features: ['plan-execution', 'webhook', 'open-api', 'multi-org', 'erp-adapter', 'mcp', 'ai-suggestion'],
    }, enterprise)).toBe(true);
    // `--edition=personal` 缺省口径不变：两位样本仍判一致
    expect(licenseMatches({ edition: 'personal', features: ['ai-suggestion', 'mcp'] }, personal)).toBe(true);
  });

  it('⑦ 机检：脚本用共享模块 + 有「拒绝覆盖不一致许可」的守卫（退出码 3）', () => {
    expect(SEED_SRC).toContain("from './seedLicense'");
    expect(SEED_SRC).toContain('parseSeedLicenseOptions(process.argv, process.env)');
    expect(SEED_SRC).toContain('licenseSnapshotFor(seedOptions, fingerprint, now)');
    expect(SEED_SRC).toContain('process.exit(3)');
    expect(SEED_SRC).toContain('--force-license');
    // 改造前的写死值不得再出现
    expect(SEED_SRC).not.toContain("edition: 'personal',");
    expect(SEED_SRC).not.toContain('30 * 86_400_000');
  });

  /**
   * 决策 19 **附带要求 1**：机检钉住两版档案的功能位集合
   * （与 `packages/server/test/licenseLimits.test.ts:478` 钉住 `MRP_LICENSE_RULES` 有 4 条同一手法）。
   *
   * 不钉会怎样：下次改档案又漂移，而漂移的后果是决策 19「不决策的后果」第 3 条 ——
   * **已部署客户要重签 license**（重新签发、重新激活、重新绑定机器指纹）。
   * 比对一律**排序后**做：功能位是集合语义，顺序变化不该判红（`licenseMatches` 也是按集合比的）。
   *
   * **断言迁移（docs/94 · item 2）**：词表由七位扩到八位（追加 `plan-execution`）；
   * 企业版集合由六位迁到七位；新增 18 号 §3.4 验收口径的显式反向断言
   * （标准版不含 plan-execution / open-api / multi-org / erp-adapter / webhook / scheduled-run）。
   */
  it('⑧ 机检：两版档案功能位集合 = 决策 19 + docs/94 口径，且都在词表内、都不含 scheduled-run', () => {
    /*
     * 词表唯一一份是 `packages/core/src/domain/licensing/ports.ts` 的 `Feature` 联合（八位）。
     * 这里写字面量是因为 `Feature` 是**类型**、运行期取不到值（core 没有导出对应的数组常量）；
     * 下面「都在词表内」那条断言就是防手误造位 —— 造了的位许可校验器不认，等于签了个假承诺。
     */
    const VOCABULARY: readonly string[] = [
      'mcp', 'erp-adapter', 'open-api', 'webhook', 'scheduled-run', 'multi-org', 'ai-suggestion', 'plan-execution',
    ];
    const sorted = (xs: readonly string[]): string[] => [...xs].sort();
    const editions = ['personal', 'enterprise'] as const;

    expect(sorted(LICENSE_PROFILES.personal.features)).toEqual(sorted(['mcp', 'ai-suggestion']));
    expect(sorted(LICENSE_PROFILES.enterprise.features)).toEqual(
      sorted(['mcp', 'erp-adapter', 'multi-org', 'open-api', 'ai-suggestion', 'webhook', 'plan-execution']),
    );
    // docs/94 · 18 号 §3.4 验收口径：标准版只含 mcp / ai-suggestion，
    // 不含 plan-execution / open-api / multi-org / erp-adapter / webhook / scheduled-run
    expect(LICENSE_PROFILES.personal.features).toEqual(['mcp', 'ai-suggestion']);
    for (const forbidden of ['plan-execution', 'open-api', 'multi-org', 'erp-adapter', 'webhook', 'scheduled-run']) {
      expect(LICENSE_PROFILES.personal.features, `标准版不得签 ${forbidden}`).not.toContain(forbidden);
    }
    // 企业版含 plan-execution，且为 7 位
    expect(LICENSE_PROFILES.enterprise.features).toContain('plan-execution');
    expect(LICENSE_PROFILES.enterprise.features).toHaveLength(7);
    // 企业版 ⊇ 个人版（个人版能用的，企业版必须能用）
    for (const f of LICENSE_PROFILES.personal.features) {
      expect(LICENSE_PROFILES.enterprise.features).toContain(f);
    }
    for (const edition of editions) {
      const features = LICENSE_PROFILES[edition].features;
      for (const f of features) expect(VOCABULARY).toContain(f);
      // 无重复位（重复会让「几位功能位」名不副实）
      expect(new Set(features).size).toBe(features.length);
      // `scheduled-run` 两版都不签（第一批决策 1：归滚动计划线，MRP 线零定时路由）
      expect(features).not.toContain('scheduled-run');
    }
  });

  /**
   * docs/94 · `.dev-data` 护栏：本测试只导入纯逻辑模块（`seedLicense.ts` 无顶层副作用），
   * **不执行** `seed-dev.ts`、不拉起子进程、不触碰 `apps/personal/.dev-data/` 或 `data/` 许可库。
   * 机检自身源码保持这条既有性质，防止后人把「跑一遍 seed 看结果」塞进单测。
   */
  it('⑨ 机检：本测试不执行 seed 脚本、不触碰 .dev-data（既有性质保持）', () => {
    const testSrc = readFileSync(join(REPO, 'apps/personal/test/seedDevLicense.test.ts'), 'utf8');
    expect(testSrc).not.toMatch(/from\s+['"]node:child_process['"]/);
    expect(testSrc).not.toMatch(/\b(execFileSync|execSync|spawnSync|spawn)\s*\(/);
    expect(testSrc).not.toMatch(/import\(\s*['"][^'"]*seed-dev/);
    expect(testSrc).not.toMatch(/from\s+['"][^'"]*seed-dev['"]/);
    // 被导入的纯逻辑模块不得带文件系统副作用（只做纯计算）
    const pureSrc = readFileSync(join(REPO, 'apps/personal/tools/seedLicense.ts'), 'utf8');
    expect(pureSrc).not.toMatch(/from\s+['"]node:(fs|child_process)['"]/);
  });
});
