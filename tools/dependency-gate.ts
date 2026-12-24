/**
 * MRP 线依赖方向门禁 —— 与滚动线 `20-src/rolling/tools/dependency-gate.ts` 同一套口径。
 *
 * 扫的是**源码里的 import / export-from / require 字面量**（不是 package.json 声明），
 * 因为声明可以写对而代码里偷偷引。
 *
 * 退出码：0 通过；1 有违规 / 有陈旧豁免 / 扫描空转。
 *
 * ## 三类失败都算失败（不静默放过）
 * 1. **新违规**：命中禁止方向且不在豁免账本里；
 * 2. **陈旧豁免**：账本里登记的违规在代码里已经不存在 —— 逼着修完就把条目删掉，
 *    否则账本会变成"谁都不敢动的垃圾堆"；
 * 3. **扫描空转**：某条规则一个文件都没扫到（glob 失配 / 目录改名 / root 传错）——
 *    读不到文件绝不能当成通过（同类坑：tsconfig 空检查、测试目录不在 include）。
 *
 * ## 误伤防线
 * 只按**模块标识符的方向**判定，不按写法：
 * `@mrp/ui/components/orgTime`、`@mrp/core/domain/...` 这类**窄子路径**是允许的正常形式，
 * 卡口钉的是"谁引谁"，不是"怎么写 import 路径"。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

export const REPO = resolve(import.meta.dirname, '..');

export interface GateRule {
  /** 被检查目录（绝对路径） */
  readonly dir: string;
  readonly label: string;
  /** 该目录内禁止出现的模块标识符（精确或前缀） */
  readonly forbidden: readonly string[];
  /** 只扫 src/（测试是组装根，允许装配具体实现） */
  readonly srcOnly?: boolean;
}

export interface Exemption {
  /** 相对仓库根的文件路径 */
  readonly file: string;
  /** 被禁止的标识符（与原样 import 说明符一致） */
  readonly specifier: string;
  readonly reason: string;
  readonly todo: string;
}

export interface Violation {
  readonly label: string;
  readonly file: string;
  readonly specifier: string;
  readonly line: number;
}

const SPECIFIER =
  /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/**
 * 规则集（2026-12-09 实盘：① ② ④ ⑤ ⑥ 当前 0 违规，③ 有 1 处入账，app→app 22 处入账）。
 * **2026-12-17（item 13 工程债清理）**：accountStore 两条 app→app 豁免随企业版两处改引
 * `@mrp/server` 一并删除（app→app 19 → 17，总 20 → 18）；规则与判据未放宽，棘轮只减不增。
 * **2026-12-17（item 36 · 候选 B）**：key 格式/校验位判错迁
 * `packages/core/src/domain/licensing/keyFormat.ts`，server licensing 与 key-portal keygen
 * 改引 `@mrp/core`；包级豁免 1 → 0（总 18 → 17），规则与判据未放宽。
 *
 * **2026-12-16（S02 统一壳收口批）追加 `@mrp/ui-shell`**：界面层规则 + 反向依赖规则各一条，
 * 禁止面与 `@mrp/ui` 同口径。此前壳包的「零向上依赖」只有源码机检（`mrpShell.test.ts`）兜着，
 * 纳入本文件后升级为**闸机检**（`npm run gate:deps` 与 vitest 都会扫到）。
 */
export function defaultRules(root = REPO): readonly GateRule[] {
  const pkg = (name: string) => join(root, 'packages', name);
  return [
    {
      dir: pkg('core'),
      label: '@mrp/core（领域层，不许引任何上层）',
      forbidden: ['@mrp/data', '@mrp/server', '@mrp/ui', '@mrp/api-client', '@mrp/screens'],
      srcOnly: true,
    },
    {
      dir: pkg('data'),
      label: '@mrp/data（数据层，不许引接入/界面层）',
      forbidden: ['@mrp/server', '@mrp/ui', '@mrp/api-client', '@mrp/screens'],
      srcOnly: true,
    },
    {
      dir: pkg('server'),
      label: '@mrp/server（接入层，不许引界面层）',
      // 2026-12-17（item 36 · 候选 B）：key 格式校验已迁 `@mrp/core`，接入层不再引 `@mrp/screens`；
      // 若回退为 `@mrp/screens/auth/keyFormat` 等窄子路径，仍按方向违规判红（包级账本已空）。
      forbidden: ['@mrp/ui', '@mrp/api-client', '@mrp/screens'],
      srcOnly: true,
    },
    {
      dir: pkg('ui'),
      label: '@mrp/ui（界面层，不许引数据/接入层）',
      forbidden: ['@mrp/data', '@mrp/server'],
      srcOnly: true,
    },
    {
      // 2026-12-16（S02 统一壳收口批）：新包 `@mrp/ui-shell` 此前不在扫描面里，
      // 「壳包零向上依赖」只由 `mrpShell.test.ts` 的源码机检保证（手敲断言，漏改就静默失效）。
      // 纳入闸机检后，方向由本文件钉住；禁止面与同为界面层的 `@mrp/ui` **同口径**
      // （界面层可引 api-client 契约，不可引 data/server）。
      dir: pkg('ui-shell'),
      label: '@mrp/ui-shell（界面壳包，不许引数据/接入层）',
      forbidden: ['@mrp/data', '@mrp/server'],
      srcOnly: true,
    },
    {
      dir: pkg('api-client'),
      label: '@mrp/api-client（客户端契约，不许引数据/接入/界面层）',
      forbidden: ['@mrp/data', '@mrp/server', '@mrp/ui', '@mrp/screens'],
      srcOnly: true,
    },
    {
      // 屏集合在仓库根的 `screens/`（不是 packages 下的包），srcOnly 指到 screens/src
      dir: join(root, 'screens'),
      label: '@mrp/screens（屏集合，不许引数据/接入层）',
      forbidden: ['@mrp/data', '@mrp/server'],
      srcOnly: true,
    },
    // 反向依赖：MRP 线绝不能引滚动线的包（附录 C：只允许 rolling → mrp 单向）
    {
      dir: pkg('core'),
      label: '反向依赖 @rolling/*（core）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
      srcOnly: true,
    },
    {
      dir: pkg('data'),
      label: '反向依赖 @rolling/*（data）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
      srcOnly: true,
    },
    {
      dir: pkg('server'),
      label: '反向依赖 @rolling/*（server）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
      srcOnly: true,
    },
    {
      dir: pkg('ui'),
      label: '反向依赖 @rolling/*（ui）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
      srcOnly: true,
    },
    {
      dir: pkg('ui-shell'),
      label: '反向依赖 @rolling/*（ui-shell）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
      srcOnly: true,
    },
    {
      dir: pkg('api-client'),
      label: '反向依赖 @rolling/*（api-client）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
      srcOnly: true,
    },
    {
      dir: join(root, 'apps'),
      label: '反向依赖 @rolling/*（apps）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
    },
    {
      dir: join(root, 'screens'),
      label: '反向依赖 @rolling/*（screens/）',
      forbidden: ['@rolling/', 'rolling-core', 'rolling-data', 'rolling-app', 'rolling-server'],
    },
  ];
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const full = join(dir, name);
    /*
     * B5（2026-12-16 · 壳缺口修复批）：容忍「`readdir` 之后条目消失」。**实测判红过，不是假想竞态。**
     *
     * 成因：`packages/server/test/dependencyGate.test.ts` 的「真实落盘」用例把探针**真写进**
     * `packages/data/src/__gateProbeReal.ts`，扫完再 `unlinkSync`；vitest 按文件并行（90 workers），
     * `packages/ui-shell/test/shellDependencyGate.test.ts` 同时在另一个 worker 里做实盘全扫 →
     * 它的 `readdirSync` 看到探针文件、`statSync` 时文件已被删，ENOENT 把整次扫描抛穿
     * （该次全量：`Test Files 1 failed | 89 passed`、`Tests 1 failed | 1281 passed`）。
     *
     * 修在**扫描器**而不是修在写盘的那个用例：后者在 `packages/server/`，是本批硬边界的零改动区。
     * 语义上也该修在这儿 —— 一个此刻不存在的文件本来就扫不到，跳过它**不放松任何判据**：
     * 违规判定读的是 `readFileSync` 的内容与 `extraFiles` 内存通道，两者都不受本行影响；
     * 与上一行 `existsSync(dir)` 挡目录消失是同一条口径，只是把粒度降到条目。
     * 非 ENOENT 的错误（EACCES / ELOOP 等）**照旧抛出**，不吞真实故障。
     */
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') continue;
      throw error;
    }
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

/**
 * 读一个文件的全部文本；**列表里的文件在读的那一刻消失** → 返回 `null`，由调用方 `continue` 跳过。
 *
 * 建议 #4（评审 `02-壳三批独立评审.md` §2，2026-12-16）：B5 只修了 `walk()` 的 `statSync`，
 * 而 `scanDependencies()` 的两处 `readFileSync`（方向规则扫描 / app→app 扫描）**先跑完整个
 * `walk()` 再逐个读** → 「`stat` 之后、`read` 之前消失」那一段照旧抛穿，闸机仍会偶发判红
 * （实测成因见 `walk()` 头注：另一个 worker 真写真删 `__gateProbeReal.ts`）。
 *
 * **判据一条不放松**：只容忍 `ENOENT`（此刻不存在的文件本来就扫不到内容，跳过它不可能漏掉违规）；
 * `EACCES` / `ELOOP` / `EMFILE` 等**照旧抛出**，不吞真实故障。与 `walk()` 里那段是同一条口径、
 * 同一个粒度（条目级），抽成一份是为了两处不再各写一遍（散着写迟早会只修一处）。
 */
function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  }
}

/** 某个 import 说明符落到哪个 app（相对路径解析后判断），落不到返回 null */
function resolvedAppOf(root: string, file: string, spec: string, selfApp: string): string | null {
  if (spec.startsWith('.')) {
    const abs = resolve(file, '..', spec);
    const rel = relative(root, abs).split(sep).join('/');
    const m = /^apps\/([^/]+)\//.exec(rel);
    if (m && m[1] !== selfApp) return m[1];
    return null;
  }
  const alias = /^@mrp\/(personal|enterprise|key-portal|preview)(\/|$)/.exec(spec);
  if (alias && alias[1] !== selfApp) return alias[1];
  return null;
}

export interface ScanResult {
  readonly violations: Violation[];
  readonly stale: readonly string[];
  readonly scanned: readonly { label: string; files: number }[];
  readonly totalFiles: number;
}

/**
 * 执行扫描。`options.extraFiles` 供反向探针注入合成违规源码
 * （键 = 虚拟相对路径，值 = 文件内容），不会落盘。
 */
export function scanDependencies(options: {
  root?: string;
  rules?: readonly GateRule[];
  ledger?: readonly Exemption[];
  appToAppScope?: string;
  extraFiles?: Readonly<Record<string, string>>;
} = {}): ScanResult {
  const root = options.root ?? REPO;
  const rules = options.rules ?? defaultRules(root);
  const ledger = options.ledger ?? [...APP_TO_APP_EXEMPTIONS, ...PACKAGE_LEVEL_EXEMPTIONS];
  const violations: Violation[] = [];
  const scanned: { label: string; files: number }[] = [];
  const matchedExemptions = new Set<string>();
  const fileSet = new Set<string>();

  for (const rule of rules) {
    const dir = rule.srcOnly === true ? join(rule.dir, 'src') : rule.dir;
    const files = walk(dir);
    scanned.push({ label: rule.label, files: files.length });
    for (const file of files) {
      fileSet.add(file);
      const rel = relative(root, file).split(sep).join('/');
      const text = readOrNull(file);
      if (text === null) continue; // 竞态：`walk()` 收进来时还在、读的时候已被删（与建议 #4 头注同口径）
      const lines = text.split('\n');
      lines.forEach((lineText, i) => {
        const trimmed = lineText.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
        SPECIFIER.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = SPECIFIER.exec(lineText)) !== null) {
          const spec = m[1] ?? m[2] ?? m[3] ?? '';
          for (const bad of rule.forbidden) {
            if (spec === bad || spec.startsWith(`${bad}/`) || spec.includes(bad)) {
              // 账本对**所有方向规则**生效（不只是 app→app），否则包级豁免永远命中不了
              const key = `${rel} :: ${spec}`;
              if (ledger.some((e) => e.file === rel && e.specifier === spec)) {
                matchedExemptions.add(key);
                break;
              }
              violations.push({ label: rule.label, file: rel, specifier: spec, line: i + 1 });
              break;
            }
          }
        }
      });
    }
  }

  // app→app：只扫 apps/<x>/{server,web,tools,src}，测试文件同样计入（同一份账本管）
  const appsDir = join(root, options.appToAppScope ?? 'apps');
  const appFiles = walk(appsDir);
  scanned.push({ label: 'app→app 直接引用', files: appFiles.length });
  for (const file of appFiles) {
    fileSet.add(file);
    const rel = relative(root, file).split(sep).join('/');
    const selfApp = /^apps\/([^/]+)\//.exec(rel)?.[1];
    if (selfApp === undefined) continue;
    const text = readOrNull(file);
    if (text === null) continue; // 同上：竞态窗口在「`walk()` 收完、`readFileSync` 之前」那一段
    const lines = text.split('\n');
    lines.forEach((lineText, i) => {
      const trimmed = lineText.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      SPECIFIER.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SPECIFIER.exec(lineText)) !== null) {
        const spec = m[1] ?? m[2] ?? m[3] ?? '';
        const other = resolvedAppOf(root, file, spec, selfApp);
        if (other === null) continue;
        const key = `${rel} :: ${spec}`;
        const exempt = ledger.find((e) => e.file === rel && e.specifier === spec);
        if (exempt !== undefined) {
          matchedExemptions.add(key);
          continue;
        }
        violations.push({ label: `app→app（apps/${selfApp} → apps/${other}）`, file: rel, specifier: spec, line: i + 1 });
      }
    });
  }

  // 合成违规（反向探针）：不落盘，直接按同样规则解析
  for (const [rel, text] of Object.entries(options.extraFiles ?? {})) {
    const selfApp = /^apps\/([^/]+)\//.exec(rel)?.[1];
    const lines = text.split('\n');
    lines.forEach((lineText, i) => {
      SPECIFIER.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SPECIFIER.exec(lineText)) !== null) {
        const spec = m[1] ?? m[2] ?? m[3] ?? '';
        for (const rule of rules) {
          const base = relative(root, rule.dir).split(sep).join('/');
          const inDir = rule.srcOnly === true ? rel.startsWith(`${base}/src/`) : rel.startsWith(`${base}/`);
          if (!inDir) continue;
          for (const bad of rule.forbidden) {
            if (spec === bad || spec.startsWith(`${bad}/`) || spec.includes(bad)) {
              violations.push({ label: rule.label, file: rel, specifier: spec, line: i + 1 });
            }
          }
        }
        if (selfApp !== undefined) {
          const other = resolvedAppOf(root, join(root, rel), spec, selfApp);
          if (other !== null) {
            const key = `${rel} :: ${spec}`;
            if (ledger.some((e) => `${e.file} :: ${e.specifier}` === key)) {
              matchedExemptions.add(key);
            } else {
              violations.push({ label: `app→app（apps/${selfApp} → apps/${other}）`, file: rel, specifier: spec, line: i + 1 });
            }
          }
        }
      }
    });
    scanned.push({ label: `合成探针 ${rel}`, files: 1 });
  }

  // 空转防线：任何一条规则一个文件都没扫到 → 判红（读不到不等于通过）
  const idle = scanned.filter((s) => s.label.startsWith('反向依赖') || s.label.startsWith('@mrp/') || s.label === 'app→app 直接引用');
  const stale: string[] = [];
  for (const e of ledger) {
    if (!matchedExemptions.has(`${e.file} :: ${e.specifier}`)) stale.push(`${e.file} :: ${e.specifier}`);
  }
  if (idle.some((s) => s.files === 0)) {
    const empty = idle.filter((s) => s.files === 0).map((s) => `${s.label}（0 个文件）`);
    violations.push({
      label: '扫描空转（读不到文件不得当成通过）',
      file: '<gate>',
      specifier: empty.join(' / '),
      line: 0,
    });
  }
  return { violations, stale, scanned, totalFiles: fileSet.size };
}

/**
 * 包与包之间的已登记违规（当前 0 处）。
 * 2026-12-17（item 36 · 候选 B）：唯一一条 `packages/server/src/routes/licensing.ts :: @mrp/screens/auth/keyFormat`
 * 已随 keyFormat 原样迁 `packages/core/src/domain/licensing/keyFormat.ts`（server 改引 `@mrp/core`）删除；
 * 保留空账本与包级/总棘轮断言（包级精确 0、总精确 17），防止后续再从包级账本绕过。
 * 与 app→app 账本分开，是为了让「方向」与「跨 app」两类问题各自可数、各自只减不增。
 */
export const PACKAGE_LEVEL_EXEMPTIONS: readonly Exemption[] = [];

/**
 * app→app 豁免账本（**显式登记，不静默放过**）。
 * 2026-12-09 实盘共 22 处；本轮选择"先卡口 + 登记豁免 + 棘轮只减不增"，
 * 理由见 `docs/64` §3：收拢需要把 7 个 app 内模块整体迁进 packages，
 * 会连带改动两版装配与十余条既有机器检（含滚动线侧读 MRP 路径的断言），
 * 不属于"补卡口"这一件的范围。
 *
 * **2026-12-17（item 13）**：`accountStore` 两条已收口（企业版装配与测试改引 `@mrp/server`），
 * 账本 19 → 17；`packages/ui-shell/test/shellDependencyGate.test.ts` 与
 * `packages/server/test/dependencyGate.test.ts` 的棘轮断言已按产品大师确认同步收紧为精确 17
 * （item 13 时总豁免 18，只减不增）。
 * **2026-12-17（item 36 · 候选 B）**：包级 `keyFormat` 豁免已随实现迁 `@mrp/core` 删除（包级 1 → 0），
 * 总豁免 18 → 17；两处测试断言同步收紧为包级精确 0、总精确 17。
 */
export const APP_TO_APP_EXEMPTIONS: readonly Exemption[] = [
  // doc 86 · 开源同步批：staging 子集不含 apps/enterprise ⇒ 账本 14 条 enterprise 指向条目剔除，
  // 保留 personal→key-portal(rateLimit) 实现复用 3 条；棘轮基线在子集换挡为 3（只减不增，doc 86 §四闸）
  {
    file: 'apps/personal/server/main.ts',
    specifier: '../../key-portal/server/rateLimit',
    reason: '三处装配与门户共用同一份固定窗口计数器（docs/50/51），刻意只有一份实现',
    todo: '把 RateLimiter 迁到 packages/server/src/rateLimit.ts，personal/enterprise/key-portal 与相关机器检（含滚动线侧读 MRP 路径的断言）一并改引包',
  },
  {
    file: 'apps/personal/test/personalRateLimit.test.ts',
    specifier: '../../key-portal/server/rateLimit',
    reason: '三处装配与门户共用同一份固定窗口计数器（docs/50/51），刻意只有一份实现',
    todo: '把 RateLimiter 迁到 packages/server/src/rateLimit.ts，personal/enterprise/key-portal 与相关机器检（含滚动线侧读 MRP 路径的断言）一并改引包',
  },
  {
    file: 'apps/personal/test/rateLimitBuckets.test.ts',
    specifier: '../../key-portal/server/rateLimit',
    reason: '三处装配与门户共用同一份固定窗口计数器（docs/50/51），刻意只有一份实现',
    todo: '把 RateLimiter 迁到 packages/server/src/rateLimit.ts，personal/enterprise/key-portal 与相关机器检（含滚动线侧读 MRP 路径的断言）一并改引包',
  },
];

function main(): void {
  const result = scanDependencies();
  console.log('MRP 依赖方向门禁（与滚动线同口径）');
  for (const s of result.scanned) console.log(`  扫描 ${s.label}：${String(s.files)} 个源文件`);
  console.log(`  合计去重文件数：${String(result.totalFiles)}`);
  if (result.stale.length > 0) {
    console.error(`\n✗ 豁免账本里有 ${String(result.stale.length)} 条已不存在的登记（修完请把条目删掉）：`);
    for (const s of result.stale) console.error(`  ${s}`);
  }
  if (result.violations.length > 0) {
    console.error(`\n✗ 发现 ${String(result.violations.length)} 处未登记的越界引用：`);
    for (const v of result.violations) console.error(`  ${v.label}  ${v.file}:${String(v.line)}  →  ${v.specifier}`);
    process.exit(1);
  }
  if (result.stale.length > 0) process.exit(1);
  console.log(
    `\n✓ 依赖方向通过：core/data/server/ui/ui-shell/api-client/screens 无向上或反向依赖；` +
      `全仓无 @rolling/*；已登记豁免 ${String(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length)} 条` +
      `（app→app ${String(APP_TO_APP_EXEMPTIONS.length)} 条 + 包级 ${String(PACKAGE_LEVEL_EXEMPTIONS.length)} 条，只减不增）`,
  );
}

// 仅在直接执行时跑 CLI（被测试 import 时不退出进程）
if (process.argv[1] !== undefined && process.argv[1].endsWith('dependency-gate.ts')) main();
