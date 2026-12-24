/**
 * MRP 依赖方向门禁自身的回归（docs/64）。
 *
 * 这条测试是**卡口的卡口**：`npm run gate:deps` 是手敲的，没人保证它一定被执行；
 * 放进 vitest 里跑，才能保证「提交前一定过一遍」。
 *
 * 三件事必须同时成立：
 * 1. 现状干净（无未登记违规、无陈旧豁免）；
 * 2. 反向探针：四种合成违规**必须**被判红（否则卡口是摆设）；
 * 3. 空转防线：扫不到文件时必须判红，而不是「没违规 = 通过」。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_TO_APP_EXEMPTIONS,
  PACKAGE_LEVEL_EXEMPTIONS,
  REPO,
  defaultRules,
  scanDependencies,
  type Exemption,
} from '../../../tools/dependency-gate';

/** 反向依赖探针的说明符（拆开拼，避免源码里出现可被别的仓 grep 到的字面量） */
const ROLLING_SPEC = ['@', 'rolling', '/core'].join('');

/** 探针产生的真实临时文件（必须清干净，不给仓库留违规代码） */
const created: string[] = [];

afterEach(() => {
  for (const f of created.splice(0)) {
    if (existsSync(f)) unlinkSync(f);
  }
});

describe('MRP 依赖方向门禁 · 现状', () => {
  it('全仓干净：无未登记违规、无陈旧豁免', () => {
    const result = scanDependencies();
    if (result.violations.length > 0) {
      console.log('未登记违规：', result.violations.map((v) => `${v.label} ${v.file}:${v.line} → ${v.specifier}`));
    }
    if (result.stale.length > 0) console.log('陈旧豁免：', result.stale);
    expect(result.violations).toEqual([]);
    expect(result.stale).toEqual([]);
  });

  it('扫描确实覆盖到源码（不是空跑）', () => {
    const result = scanDependencies();
    expect(result.totalFiles).toBeGreaterThan(200);
    // 每条规则都必须真的扫到文件
    for (const s of result.scanned) {
      if (s.label.startsWith('合成探针')) continue;
      expect(s.files, `规则「${s.label}」一个文件都没扫到`).toBeGreaterThan(0);
    }
  });

  it('豁免账本必须是「带理由与待办」的完整条目，且 app→app 计数与账本一致（棘轮只减不增）', () => {
    for (const e of [...APP_TO_APP_EXEMPTIONS, ...PACKAGE_LEVEL_EXEMPTIONS]) {
      expect(e.file, '豁免条目缺 file').toBeTruthy();
      expect(e.specifier, '豁免条目缺 specifier').toBeTruthy();
      expect(e.reason.length, `豁免条目 ${e.file} 缺理由`).toBeGreaterThan(8);
      expect(e.todo.length, `豁免条目 ${e.file} 缺待办`).toBeGreaterThan(8);
    }
    // 账本外的 app→app 引用一律算违规 —— 用空账本实测数量，等于账本条数才允许
    const bare = scanDependencies({ ledger: [] });
    const appPairs = new Set(
      bare.violations.filter((v) => v.label.startsWith('app→app')).map((v) => `${v.file} :: ${v.specifier}`),
    );
    expect(appPairs.size).toBe(APP_TO_APP_EXEMPTIONS.length);
    // item 13（产品大师确认）：accountStore 两条收口后棘轮精确钉数（只减不增，新增/异常减少都判红）。
    // doc 86 · 开源子集换挡：企业版 14 条剔除后 staging 账本 = personal→key-portal(rateLimit) 3 条（棘轮基线 3）。
    expect(APP_TO_APP_EXEMPTIONS.length).toBe(3);
    expect(PACKAGE_LEVEL_EXEMPTIONS.length).toBe(0);
    expect(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length).toBe(3);
    expect(
      APP_TO_APP_EXEMPTIONS.some((e) => e.specifier.endsWith('/accountStore')),
      'accountStore 两条豁免已收口，不应再出现在账本里',
    ).toBe(false);
  });
});

describe('MRP 依赖方向门禁 · 反向探针（必须判红）', () => {
  const probes: readonly { file: string; code: string; expectLabel: string; note: string }[] = [
    {
      file: 'packages/core/src/__gateProbeCoreToData.ts',
      code: `import { SqliteConnection } from '@mrp/data';\nexport const probe = SqliteConnection;\n`,
      expectLabel: '@mrp/core（领域层，不许引任何上层）',
      note: '① core 引 data',
    },
    {
      file: 'packages/data/src/__gateProbeDataToServer.ts',
      code: `import { createServer } from '@mrp/server';\nexport const probe = createServer;\n`,
      expectLabel: '@mrp/data（数据层，不许引接入/界面层）',
      note: '② data 引 server',
    },
    {
      // 说明符运行期拼接：兄弟仓滚动线的 gate 会连 MRP 的**测试目录**一起扫
      // （`rolling/tools/dependency-gate.ts` 的 @mrp/server 规则没有 srcOnly），
      // 留字面量会把对方的 gate:deps 判红 —— 方向钉的是真实依赖，不是注释里的字符串。
      file: 'packages/server/src/__gateProbeRolling.ts',
      code: `import { ROL_MODULES } from '${ROLLING_SPEC}';\nexport const probe = ROL_MODULES;\n`,
      expectLabel: '反向依赖 @rolling/*（server）',
      note: '③ 出现 rolling 反向依赖',
    },
    {
      file: 'apps/personal/server/__gateProbeAppToApp.ts',
      code: `import { config as entConfig } from '../../enterprise/server/config';\nexport const probe = entConfig;\n`,
      expectLabel: 'app→app（apps/personal → apps/enterprise）',
      note: '④ app 引 app（不在账本里）',
    },
  ];

  it('四类合成违规全部被抓出（含标签与文件）', () => {
    const extraFiles: Record<string, string> = {};
    for (const p of probes) extraFiles[p.file] = p.code;
    const result = scanDependencies({ extraFiles });
    for (const p of probes) {
      const hit = result.violations.find((v) => v.file === p.file);
      expect(hit, `${p.note} 没被抓出`).toBeDefined();
      expect(hit!.label, `${p.note} 标签不对`).toBe(p.expectLabel);
    }
  });

  it('真实落盘的文件同样被抓出，且清理后立刻恢复干净（不留违规代码）', () => {
    const file = join(REPO, 'packages/data/src/__gateProbeReal.ts');
    writeFileSync(file, `import { createServer } from '@mrp/server';\nexport const probe = createServer;\n`);
    // 探针文件本身也要被 gate 扫到（写盘后立刻扫，不依赖 extraFiles 通道）
    created.push(file);
    const dirty = scanDependencies();
    expect(dirty.violations.some((v) => v.file === 'packages/data/src/__gateProbeReal.ts')).toBe(true);

    unlinkSync(file);
    const clean = scanDependencies();
    expect(existsSync(file)).toBe(false);
    expect(clean.violations).toEqual([]);
  });

  it('账本不能当垃圾桶：登记的豁免若与代码不符（陈旧）必须判红', () => {
    const fakeLedger: Exemption[] = [
      {
        file: 'apps/personal/server/does-not-exist.ts',
        specifier: '../../enterprise/server/nope',
        reason: '一条与代码对不上的登记，用来验证棘轮',
        todo: '验证用',
      },
    ];
    const result = scanDependencies({ ledger: [...APP_TO_APP_EXEMPTIONS, ...PACKAGE_LEVEL_EXEMPTIONS, ...fakeLedger] });
    expect(result.stale).toContain('apps/personal/server/does-not-exist.ts :: ../../enterprise/server/nope');
  });

  it('豁免只能覆盖它自己那一条：改个 specifier 就仍然判红', () => {
    const result = scanDependencies({
      ledger: [{ file: 'apps/personal/server/main.ts', specifier: '../../key-portal/server/signing', reason: '故意写错的说明符', todo: '验证豁免按 file+specifier 精确匹配' }],
      extraFiles: {
        'apps/personal/server/main.ts': `import { RateLimiter } from '../../key-portal/server/rateLimit';\n`,
      },
    });
    expect(result.violations.some((v) => v.file === 'apps/personal/server/main.ts')).toBe(true);
  });

  it('item13 反向探针：企业版若退回旧 accountStore 路径（账本已删条目）必须判红', () => {
    const oldImport = ['..', '..', 'personal', 'server', 'accountStore'].join('/');
    const result = scanDependencies({
      extraFiles: {
        'apps/enterprise/server/__gateProbeAccountStoreOldPath.ts': `import { createAccountStore } from '${oldImport}';\nexport const probe = createAccountStore;\n`,
      },
    });
    expect(
      result.violations.some(
        (v) => v.file === 'apps/enterprise/server/__gateProbeAccountStoreOldPath.ts' && v.label.startsWith('app→app'),
      ),
    ).toBe(true);
  });

  it('item36 反向探针：server 若退回 @mrp/screens/auth/keyFormat（包级账本已空）必须判红', () => {
    const oldImport = ['@mrp', 'screens', 'auth', 'keyFormat'].join('/');
    const result = scanDependencies({
      extraFiles: {
        'packages/server/src/__gateProbeKeyFormatOldPath.ts': `import { validateKeyFormat } from '${oldImport}';\nexport const probe = validateKeyFormat;\n`,
      },
    });
    expect(
      result.violations.some(
        (v) =>
          v.file === 'packages/server/src/__gateProbeKeyFormatOldPath.ts' &&
          v.label.startsWith('@mrp/server（接入层'),
      ),
    ).toBe(true);
  });
});

describe('MRP 依赖方向门禁 · 空转防线', () => {
  it('根目录不存在 / 一条规则都扫不到文件时，必须判红而不是判绿', () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'gate-empty-'));
    try {
      const result = scanDependencies({
        root: emptyRoot,
        rules: [{ dir: join(emptyRoot, 'packages/core'), label: '@mrp/core（空目录探针）', forbidden: ['@mrp/data'], srcOnly: true }],
        ledger: [],
      });
      expect(result.totalFiles).toBe(0);
      const idle = result.violations.find((v) => v.label.startsWith('扫描空转'));
      expect(idle, '扫不到文件却被当成通过').toBeDefined();
      expect(idle!.specifier).toContain('0 个文件');
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('规则目录写错（少了 src 层）同样会被空转检测抓到', () => {
    const result = scanDependencies({
      rules: [{ dir: resolve(REPO, 'packages/does-not-exist'), label: '@mrp/typo（目录写错探针）', forbidden: ['@mrp/data'], srcOnly: true }],
    });
    expect(result.scanned.find((s) => s.label === '@mrp/typo（目录写错探针）')?.files).toBe(0);
    expect(result.violations.some((v) => v.label.startsWith('扫描空转'))).toBe(true);
  });
});

describe('MRP 依赖方向门禁 · CLI 与脚本入口', () => {
  it('package.json 有 gate:deps 脚本且指向本工具', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['gate:deps']).toBe('tsx tools/dependency-gate.ts');
  });

  it('默认规则集覆盖四条必钉方向（core 向上、data 向上、@rolling、app→app）', () => {
    const rules = defaultRules();
    const labels = rules.map((r) => r.label).join(' | ');
    expect(labels).toContain('@mrp/core');
    expect(labels).toContain('@mrp/data');
    expect(labels).toContain('@mrp/server');
    expect(labels).toContain('反向依赖 @rolling/*（apps）');
    // app→app 由独立扫描分支负责，且真的扫了 apps 目录
    const result = scanDependencies();
    expect(result.scanned.find((s) => s.label === 'app→app 直接引用')!.files).toBeGreaterThan(50);
  });
});
