/**
 * 壳包「零向上依赖」的**闸机检**（2026-12-16 · S02 统一壳收口批）。
 *
 * ## 为什么这个文件存在
 * 第 1 批交付时 `packages/ui-shell` 是新建包，**没进 `tools/dependency-gate.ts` 的扫描面名单**
 * （门禁按包名枚举规则，新包不在名单里就等于没被扫）。当时「壳包不引数据/接入层」只由
 * `mrpShell.test.ts` 的一条源码机检兜着 —— 那是**手敲断言**：谁改了 import、谁往规则集里漏了一条，
 * 都不会有任何闸机报红。本批把它升级为闸机检：规则进 `defaultRules()`，
 * `npm run gate:deps` 与 vitest 都会真的扫到壳包源码。
 *
 * ## 钉住的四件事（防的东西不变、抓手换硬）
 * 1. 规则**在**：`defaultRules()` 里有壳包的界面层规则与反向依赖规则，禁止面与 `@mrp/ui` 同口径；
 * 2. 规则**真的扫到文件**（不是空转）：`scanDependencies()` 报出的壳包文件数 > 0；
 * 3. 规则**有牙**：合成违规（壳包引 `@mrp/server` / 引 `@rolling/*`）必须被判红，且标签对得上；
 * 4. **没有靠加豁免过关**：本批新增规则后豁免账本条数不增（只减不增），壳包零豁免。
 *
 * 探针全部走 `extraFiles` 的**内存通道**，不落盘 —— 不给仓库留违规代码，
 * 也不会被兄弟仓滚动线的 gate（它扫 MRP 的测试目录）误伤。
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_TO_APP_EXEMPTIONS,
  PACKAGE_LEVEL_EXEMPTIONS,
  REPO,
  defaultRules,
  scanDependencies,
  type GateRule,
} from '../../../tools/dependency-gate';

/** 反向依赖探针的说明符（拆开拼，避免源码里出现可被别的仓 grep 到的字面量） */
const ROLLING_SPEC = ['@', 'rolling', '/core'].join('');

const SHELL_UI_LABEL = '@mrp/ui-shell（界面壳包，不许引数据/接入层）';
const SHELL_ROLLING_LABEL = '反向依赖 @rolling/*（ui-shell）';

/** 取某条规则（按 dir 尾段认，避免标签文案改动就把测试打空） */
function ruleForShell(dirTail: string): GateRule | undefined {
  return defaultRules().find((r) => r.dir.endsWith(dirTail));
}

describe('壳包在依赖门禁的扫描面内', () => {
  it('规则在场：界面层禁止面与 @mrp/ui 同口径，且 srcOnly', () => {
    const rule = ruleForShell('packages/ui-shell');
    expect(rule, '壳包不在扫描面名单里（= 零向上依赖没有闸机检）').toBeDefined();
    expect(rule!.srcOnly).toBe(true);
    expect(rule!.forbidden).toContain('@mrp/data');
    expect(rule!.forbidden).toContain('@mrp/server');
    // 同口径：界面层允许引 api-client 契约与 screens 屏集合，只禁数据/接入两层
    const uiRule = defaultRules().find((r) => r.label.startsWith('@mrp/ui（'));
    expect(uiRule, '对照基准 @mrp/ui 规则不见了').toBeDefined();
    expect([...rule!.forbidden].sort()).toEqual([...uiRule!.forbidden].sort());
    expect(rule!.forbidden).not.toContain('@mrp/api-client');
    expect(rule!.forbidden).not.toContain('@mrp/screens');
  });

  it('规则在场：壳包也有 @rolling/* 反向依赖规则（与其余各包同惯例）', () => {
    const rule = defaultRules().find((r) => r.label === SHELL_ROLLING_LABEL);
    expect(rule, '壳包缺反向依赖规则').toBeDefined();
    expect(rule!.dir.endsWith('packages/ui-shell')).toBe(true);
    expect(rule!.forbidden).toContain('@rolling/');
    // 惯例核对：每个被扫的包都有一条反向依赖规则
    const rollingRules = defaultRules().filter((r) => r.label.startsWith('反向依赖 @rolling/*'));
    const dirs = rollingRules.map((r) => r.dir.split('/').slice(-1)[0]).sort();
    expect(dirs).toEqual(['api-client', 'apps', 'core', 'data', 'screens', 'server', 'ui', 'ui-shell']);
  });

  it('真的扫到文件：壳包源码数 > 0，且合计文件数因纳入扫描面而上升', () => {
    const result = scanDependencies();
    const scanned = result.scanned.find((s) => s.label === SHELL_UI_LABEL);
    expect(scanned, `扫描明细里没有「${SHELL_UI_LABEL}」`).toBeDefined();
    expect(scanned!.files).toBeGreaterThan(0);
    // 壳包 src 实盘 7 个 .ts/.tsx（MrpShell / AccountMenu / Icon / SearchDialog / RouteErrorBoundary / navGroups / index）
    expect(scanned!.files).toBeGreaterThanOrEqual(7);
    const rolling = result.scanned.find((s) => s.label === SHELL_ROLLING_LABEL);
    expect(rolling!.files).toBe(scanned!.files);
    // 现状干净：壳包源码没有越界引用（有就是违规，不是豁免）
    expect(result.violations.filter((v) => v.file.startsWith('packages/ui-shell/'))).toEqual([]);
  });
});

describe('壳包规则的牙（合成违规必须判红）', () => {
  const probes: readonly { file: string; code: string; expectLabel: string; note: string }[] = [
    {
      file: 'packages/ui-shell/src/__gateProbeShellToServer.ts',
      code: `import { createServer } from '@mrp/server';\nexport const probe = createServer;\n`,
      expectLabel: SHELL_UI_LABEL,
      note: '① 壳包引接入层',
    },
    {
      file: 'packages/ui-shell/src/__gateProbeShellToData.ts',
      code: `import { SqliteConnection } from '@mrp/data';\nexport const probe = SqliteConnection;\n`,
      expectLabel: SHELL_UI_LABEL,
      note: '② 壳包引数据层',
    },
    {
      file: 'packages/ui-shell/src/__gateProbeShellRolling.ts',
      code: `import { ROL_MODULES } from '${ROLLING_SPEC}';\nexport const probe = ROL_MODULES;\n`,
      expectLabel: SHELL_ROLLING_LABEL,
      note: '③ 壳包出现滚动线反向依赖',
    },
  ];

  it('三类合成违规全部被抓出（含标签与文件）', () => {
    const extraFiles: Record<string, string> = {};
    for (const p of probes) extraFiles[p.file] = p.code;
    const result = scanDependencies({ extraFiles });
    for (const p of probes) {
      const hit = result.violations.find((v) => v.file === p.file);
      expect(hit, `${p.note} 没被抓出`).toBeDefined();
      expect(hit!.label, `${p.note} 标签不对`).toBe(p.expectLabel);
    }
  });

  it('牙在「规则」上而不是在「路径前缀」上：拿掉壳包规则，同样的违规就抓不到', () => {
    // 对照组：规则集里去掉壳包那条，探针就不该被判红 ——
    // 证明前一条的判红确实来自新加的界面层规则，而不是某个全局匹配器在兜底。
    const without = defaultRules().filter((r) => !r.dir.endsWith('packages/ui-shell'));
    const code = probes[0]!.code;
    const hit = scanDependencies({ rules: without, extraFiles: { [probes[0]!.file]: code } });
    expect(hit.violations.some((v) => v.file === probes[0]!.file)).toBe(false);
    // 同一份违规代码放到还在扫描面的包里，立刻被抓（说明抓的是方向，不是壳包特例）
    const elsewhere = scanDependencies({
      extraFiles: { 'packages/ui/src/__gateProbeUiToServer.ts': code },
    });
    expect(elsewhere.violations.some((v) => v.file === 'packages/ui/src/__gateProbeUiToServer.ts')).toBe(true);
  });

  it('壳包测试目录不受界面层规则约束（srcOnly：测试是组装根，允许引具体实现）', () => {
    // 实盘：`mrpShell.test.ts` 就 import 了 `@mrp/screens/mrp/MRP05AppShell` 做对拍。
    // 若壳包规则误设 srcOnly=false，这条真实 import 会变成违规 → 用合成文件钉住 srcOnly 生效。
    const result = scanDependencies({
      extraFiles: {
        'packages/ui-shell/test/__gateProbeTestDir.ts': `import { MRP05AppShell } from '@mrp/screens/mrp/MRP05AppShell';\nexport const probe = MRP05AppShell;\n`,
      },
    });
    expect(result.violations.some((v) => v.file === 'packages/ui-shell/test/__gateProbeTestDir.ts')).toBe(false);
  });
});

describe('没有靠加豁免过关', () => {
  it('豁免账本条数不增（doc 86 · 子集换挡：app→app 3 + 包级 0 = 3，只减不增），且壳包零豁免', () => {
    // 棘轮口径与 `packages/server/test/dependencyGate.test.ts` 一致：精确钉住 app→app 3（doc 86 子集基线；item 13 收口
    // accountStore 两条后，产品大师确认）；item 36 候选 B 删包级 keyFormat 豁免后，包级精确钉 0、
    // 总豁免精确钉 3，钉住「别偷偷加豁免」。
    expect(APP_TO_APP_EXEMPTIONS.length).toBe(3);
    expect(PACKAGE_LEVEL_EXEMPTIONS.length).toBe(0);
    expect(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length).toBe(3);
    for (const e of [...APP_TO_APP_EXEMPTIONS, ...PACKAGE_LEVEL_EXEMPTIONS]) {
      expect(e.file.startsWith('packages/ui-shell/'), `壳包不该有豁免：${e.file}`).toBe(false);
    }
  });

  it('壳包现状不需要任何豁免就能过闸（空账本实测：壳包违规数仍为 0）', () => {
    const bare = scanDependencies({ ledger: [] });
    expect(bare.violations.filter((v) => v.file.startsWith('packages/ui-shell/'))).toEqual([]);
  });
});

describe('扫描面名单本身', () => {
  it('每条规则的目录都真实存在（防「名单写了但目录改名/打错」= 静默不扫）', () => {
    const rules = defaultRules();
    expect(rules.length).toBeGreaterThanOrEqual(15);
    for (const rule of rules) {
      expect(existsSync(rule.dir), `规则「${rule.label}」的目录不存在：${rule.dir}`).toBe(true);
      expect(rule.dir.startsWith(REPO), `规则目录不在仓库内：${rule.dir}`).toBe(true);
    }
  });

  it('壳包规则指的是磁盘上那个壳包目录（不是同名误指）', () => {
    const shellDir = defaultRules().find((r) => r.label === SHELL_UI_LABEL)!.dir;
    expect(resolve(shellDir)).toBe(resolve(join(REPO, 'packages', 'ui-shell')));
    // 目录里真的有 src（srcOnly 规则扫的是 <dir>/src）
    expect(existsSync(join(shellDir, 'src'))).toBe(true);
  });
});