/**
 * docs/92 · D-1 地雷修复批（doc 38 §4）—— 个人版「清除示例数据」的组织范围口径。
 *
 * 地雷原文：`apps/personal/server/main.ts` 自己抄了一份清除清单，
 * 统一按 `WHERE organization_id = ? AND is_sample = 1` 删；但实读 schema 后
 * **缺 `organization_id` 列的表不止 `bom_line`，还有 `calendar_exception`**
 * （探针实测两张都抛 `no such column: organization_id`）。
 * 后果不是「少删」，而是**预览与清除两个入口一进就抛错、事务整体回滚**。
 *
 * 本文件钉四件事：
 *  1. 修复后预览与清除**不再抛错**，且 `bom_line` / `calendar_exception` 的示例行确实被清掉；
 *  2. **跨组织不越界**：另一组织同样打了示例标记的 BOM 行必须原样保留 ——
 *     这正是「不得把组织谓词删掉」的正向证明（删谓词就能过第 1 条，但会跨组织清库）；
 *  3. **非示例数据保留**：本组织 `is_sample = 0` 的 BOM 版本与行不受影响；
 *  4. **反向探针**：旧谓词直接跑必须抛 `no such column`，钉住「必须经父表 join 收口」这件事，
 *     而不是让下一个人以为加个 `try/catch` 就过去了。
 *
 * ⚠️ **doc 44 · O5 必须修 #1 加了第 5 组断言（并把第 3 条的夹具形状补齐）**：
 * 评审实盘指出第 3 条「非示例数据保留」**名字对、形状没对**——原夹具只造了
 * 「示例行挂示例版本」与「真实行挂真实版本」两种**对齐**形状，于是
 * 「示例判定被写在父表上」这一半缺陷完全不判红。现补两条**混合形状**：
 *  - `BL-MIX-REAL`（本行 `is_sample = 0`，挂**示例**版本）→ **必须保留**（旧谓词会误删真实行）；
 *  - `BL-MIX-SAMPLE`（本行 `is_sample = 1`，挂**非示例**版本）→ **必须被删**（旧谓词删不掉它，留孤儿）。
 * 两条合起来才把「示例看本行、组织看父表」钉成一句话，缺一侧就判红。
 *
 * ⚠️ **doc 46 · O6a 再加第 6 组（fail-closed 拒绝）**：O5 只做到「真实子行不被删」，
 * 但示例父记录本身照删 ⇒ 真实子行留下指向已删父记录的悬空引用。用户裁决改为**拒绝**：
 *  - 预览就要回传拒绝项（`blocked` / `blockers` / `blockReason`），不能等点确认才 409；
 *  - 拒绝时**零写**（不是删一半再回滚）；
 *  - 把真实子行迁走之后，纯示例形状**仍可正常清除**（防把功能整个关死）。
 * 本文件因此把「清除」用例拆成三段：拒绝 → 零写 → 处理后放行。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  SAMPLE_MASTER_PURGE_TABLES,
  SAMPLE_ORG_ID,
  SAMPLE_SCOPE_VIA_PARENT,
  SqliteConnection,
  runMigrations,
  sampleScopeFor,
  seedSampleData,
} from '@mrp/data';
import { previewSamplePurge, purgeSampleMasterData } from '../server/purgeSample';
import { sampleDeletionBlockers } from '@mrp/data';

const REPO = resolve(import.meta.dirname, '../../..');
const OTHER_ORG = 'ORG-OTHER';

let dir: string;
let business: SqliteConnection;
/**
 * 演示库里的示例 BOM 版本 / 示例日历（`beforeAll` 里查出来，供各用例引用同一行）。
 * 不写死编号：种子换夹具时用例应跟着走，而不是假红或假绿。
 */
let SAMPLE_VERSION_ID = '';
let SAMPLE_CALENDAR_ID = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mrp-o2b-purge-'));
  business = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(business);

  // 另一组织的示例 BOM（清除本组织时不得被牵连）
  business.run(
    `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, is_sample)
     VALUES ('M-OTHER', ?, 'FG-OTHER', '外组织成品', 'finished', 'self-made', 'PCS', 1)`,
    [OTHER_ORG],
  );
  business.run(
    `INSERT INTO bom_version (version_id, organization_id, parent_material_id, version_no, effective_from, is_sample)
     VALUES ('BV-OTHER', ?, 'M-OTHER', 'A', '2026-01-01', 1)`,
    [OTHER_ORG],
  );
  business.run(
    `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate, is_sample, offset_days)
     VALUES ('BL-OTHER', 'BV-OTHER', 'M-OTHER', 1, 0, 1, 0)`,
  );

  // 本组织的**非示例** BOM（真实数据，必须留下）
  business.run(
    `INSERT INTO bom_version (version_id, organization_id, parent_material_id, version_no, effective_from, is_sample)
     VALUES ('BV-REAL', ?, 'M-OTHER', 'R', '2026-01-01', 0)`,
    [SAMPLE_ORG_ID],
  );
  business.run(
    `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate, is_sample, offset_days)
     VALUES ('BL-REAL', 'BV-REAL', 'M-OTHER', 1, 0, 0, 0)`,
  );

  /*
   * ── doc 44 · 混合形状（原夹具缺的就是这两条）──
   * 一个「真实行挂示例版本」、一个「示例行挂真实版本」：
   * 前者证明**本行**示例标记才是删除依据（父表只是组织范围的通道），
   * 后者证明「父表不再要求示例」——旧谓词下它既删不掉也预览不到，正是不留孤儿口径的反例。
   * `BV-SAMPLE` 用演示库里真实存在的示例版本（种子 BOM 的头版本），避免再造一份假形状。
   */
  const sampleVersion = business.get<{ version_id: string }>(
    `SELECT version_id FROM bom_version WHERE organization_id = ? AND is_sample = 1 ORDER BY version_id LIMIT 1`,
    [SAMPLE_ORG_ID],
  )!;
  SAMPLE_VERSION_ID = String(sampleVersion.version_id);
  // 真实行迁走后落位的真实版本（同版本同子件唯一，不能塞回 BV-REAL——那里已有同子件的示例行）
  business.run(
    `INSERT INTO bom_version (version_id, organization_id, parent_material_id, version_no, effective_from, is_sample)
     VALUES ('BV-REAL2', ?, 'M-OTHER', 'R2', '2026-01-01', 0)`,
    [SAMPLE_ORG_ID],
  );
  // 混合行专用的子件（`uq_bom_line_version_child` 要求同版本同子件唯一，不能复用 M-OTHER）
  business.run(
    `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, is_sample)
     VALUES ('M-MIX-CHILD', ?, 'RM-MIX', '混合夹具子件', 'raw', 'purchase', 'PCS', 1)`,
    [SAMPLE_ORG_ID],
  );
  business.run(
    `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate, is_sample, offset_days)
     VALUES ('BL-MIX-REAL', ?, 'M-MIX-CHILD', 1, 0, 0, 0)`,
    [SAMPLE_VERSION_ID],
  );
  business.run(
    `INSERT INTO bom_line (line_id, version_id, child_material_id, usage, scrap_rate, is_sample, offset_days)
     VALUES ('BL-MIX-SAMPLE', 'BV-REAL', 'M-MIX-CHILD', 1, 0, 1, 0)`,
  );
  // 日历例外同形：本行示例 + 父日历非示例（BV-REAL 的对应物是 CAL-REAL）
  business.run(
    `INSERT INTO work_calendar (calendar_id, organization_id, calendar_code, calendar_name, is_sample)
     VALUES ('CAL-REAL', ?, 'CAL-REAL', '真实日历', 0)`,
    [SAMPLE_ORG_ID],
  );
  business.run(
    `INSERT INTO calendar_exception (exception_id, calendar_id, exception_date, is_working_day, exception_name, is_sample)
     VALUES ('CE-MIX-SAMPLE', 'CAL-REAL', '2026-05-01', 1, '调休上班（示例行挂真实日历）', 1)`,
  );
  // 反方向一条：真实例外挂**示例**日历（必须保留）
  const sampleCalendar = business.get<{ calendar_id: string }>(
    `SELECT calendar_id FROM work_calendar WHERE organization_id = ? AND is_sample = 1 ORDER BY calendar_id LIMIT 1`,
    [SAMPLE_ORG_ID],
  )!;
  SAMPLE_CALENDAR_ID = String(sampleCalendar.calendar_id);
  business.run(
    `INSERT INTO calendar_exception (exception_id, calendar_id, exception_date, is_working_day, exception_name, is_sample)
     VALUES ('CE-MIX-REAL', ?, '2026-05-02', 0, '放假（真实行挂示例日历）', 0)`,
    [SAMPLE_CALENDAR_ID],
  );
});

afterAll(() => {
  business.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('D-1 · 清除范围谓词唯一一份', () => {
  it('缺 organization_id 的两张子表都登记了父表收口，且示例判定落在**本行**', () => {
    expect(Object.keys(SAMPLE_SCOPE_VIA_PARENT).sort()).toEqual(['bom_line', 'calendar_exception']);
    for (const table of ['bom_line', 'calendar_exception']) {
      const { where, params } = sampleScopeFor(table, SAMPLE_ORG_ID);
      expect(where).toContain('SELECT');
      // 组织范围仍经父表（这是 D-1 的原口径，一条没松）
      expect(where).toContain('"organization_id" = ?');
      /**
       * doc 44 · 必须修 #1 的形状钉法：整条谓词里 `is_sample` **只许出现一次**，
       * 且必须出现在子查询之前（= 判本行，不判父表）。
       * 上一版是「只在子查询里出现一次」，两种写法条数相同、语义相反，
       * 所以只能靠位置 + 前缀断言区分，不能只数出现次数。
       */
      expect((where.match(/is_sample/g) ?? []).length).toBe(1);
      expect(where.startsWith('"is_sample" = 1 AND ')).toBe(true);
      expect(where.slice(where.indexOf('SELECT'))).not.toContain('is_sample');
      expect(params).toEqual([SAMPLE_ORG_ID]);
    }
    const own = sampleScopeFor('material', SAMPLE_ORG_ID);
    expect(own.where).toBe('"organization_id" = ? AND "is_sample" = 1');
  });

  /**
   * 反向探针（doc 44 · 必须修 #1 的「旧谓词必判红」）：
   * 用**旧谓词**跑 SELECT 能同时抓到两种坏法，说明本批的混合夹具真的有牙。
   * 只读不删，放在清除用例之前跑。
   */
  it('反向探针：旧谓词（示例判定写在父表）会误删真实行、也删不掉孤儿', () => {
    const oldPredicate = business
      .all<{ line_id: string }>(
        `SELECT line_id FROM bom_line WHERE version_id IN (SELECT version_id FROM bom_version WHERE organization_id = ? AND is_sample = 1)`,
        [SAMPLE_ORG_ID],
      )
      .map((row) => row.line_id);
    // 坏法①：本行 is_sample=0 的真实行被算进删除范围（用户点「清除示例」却删了自己的行）
    expect(oldPredicate, '旧谓词把真实行算进示例范围（正是要修的方向）').toContain('BL-MIX-REAL');
    // 坏法②：本行 is_sample=1 的行不在范围内 → 清了还留在库里（孤儿）
    expect(oldPredicate, '旧谓词漏掉挂真实版本下的示例行（不留孤儿口径的反例）').not.toContain('BL-MIX-SAMPLE');
    // 新谓词两条都判对
    const { where, params } = sampleScopeFor('bom_line', SAMPLE_ORG_ID);
    const newPredicate = business
      .all<{ line_id: string }>(`SELECT line_id FROM bom_line WHERE ${where}`, params)
      .map((row) => row.line_id);
    expect(newPredicate).toContain('BL-MIX-SAMPLE');
    expect(newPredicate).not.toContain('BL-MIX-REAL');
  });

  /**
   * doc 46 · O6a 反向探针：拒绝必须**只因**「示例父 + 真实子」这一形状。
   * 把真实子行改标成示例（等价于用户确认「这些也是示例」）后，拒绝项立刻消失且计数为 0 ——
   * 证明抓它的是 `is_sample = 0` 这个判据，而不是「示例版本一律不许删」的粗暴闸门。
   */
  it('反向探针：真实子行改标示例后拒绝项消失（判据是本行标记而非父表一刀切）', () => {
    expect(sampleDeletionBlockers(business, SAMPLE_ORG_ID).length).toBeGreaterThan(0);
    /*
     * 改动放在**显式事务里并回滚**：本文件多个用例共用同一个库，
     * 真改数据会让后面的用例测到的是被前面用例改过的形状（顺序耦合的假绿）。
     */
    business.exec('BEGIN IMMEDIATE');
    try {
      business.run(`UPDATE bom_line SET is_sample = 1 WHERE line_id = 'BL-MIX-REAL'`);
      business.run(`UPDATE calendar_exception SET is_sample = 1 WHERE exception_id = 'CE-MIX-REAL'`);
      const after = sampleDeletionBlockers(business, SAMPLE_ORG_ID);
      expect(after.map((item) => item.childTable)).not.toContain('bom_line');
      expect(after.map((item) => item.childTable)).not.toContain('calendar_exception');
      expect(previewSamplePurge(business, SAMPLE_ORG_ID).blocked).toBe(false);
    } finally {
      business.exec('ROLLBACK');
    }
    // 回滚确实生效（否则上面那条是「改坏了库」换来的绿，后面的用例也会跟着失真）
    expect(sampleDeletionBlockers(business, SAMPLE_ORG_ID).length).toBeGreaterThan(0);
  });

  it('反向探针：旧谓词直接跑必须抛 no such column（钉住「必须 join」而不是加 try/catch）', () => {
    for (const table of ['bom_line', 'calendar_exception']) {
      expect(
        () =>
          business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ? AND is_sample = 1`, [
            SAMPLE_ORG_ID,
          ]),
        table,
      ).toThrow(/no such column: organization_id/);
    }
  });

  /**
   * doc 46 · O6a 任务书要求的「**撤拒绝必红**」探针：把闸门摘掉、只按谓词删，
   * 上一批修好的「真实子行不被删」就会立刻变成**指向已删父记录的悬空引用**。
   *
   * 这条探针证明的是「为什么必须有闸门」，而不是「闸门有没有生效」（后者由拒绝用例证明）：
   * O5 只保证真实行不被删，父记录仍会被删掉 —— 真实行留在库里但已无归属，
   * 读通道 join 不上 ⇒ 用户看不到它，删掉它的人也不知道它还在。
   * 全程在显式事务里跑并回滚，**不落库**（否则后面的用例拿到的是被探针改过的库）。
   */
  it('反向探针：摘掉闸门按谓词直删，示例父被删后真实子行成悬空引用（必须判红，故回滚）', () => {
    const blockersBefore = sampleDeletionBlockers(business, SAMPLE_ORG_ID);
    expect(blockersBefore.length, '混合形状不在位时本探针是空转').toBeGreaterThan(0);
    const versionAlive = business
      .get<{ n: number }>(`SELECT COUNT(*) AS n FROM bom_version WHERE version_id = ?`, [SAMPLE_VERSION_ID])!
      .n;
    expect(versionAlive, '夹具里的示例父记录必须在库').toBe(1);

    // 只跑形状相关这两张表（`inventory_snapshot_line` 等追加保护表必须走归档通道，与本探针无关）
    expect(SAMPLE_MASTER_PURGE_TABLES).toContain('bom_version');
    expect(SAMPLE_MASTER_PURGE_TABLES).toContain('bom_line');
    business.exec('BEGIN IMMEDIATE');
    try {
      for (const table of ['bom_version', 'bom_line']) {
        const { where, params } = sampleScopeFor(table, SAMPLE_ORG_ID);
        business.run(`DELETE FROM ${table} WHERE ${where}`, params);
      }
      expect(
        business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM bom_version WHERE version_id = ?`, [SAMPLE_VERSION_ID])!
          .n,
        '按谓词直删确实把示例父记录删掉了',
      ).toBe(0);
      expect(
        business
          .get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM bom_line l
              WHERE l.is_sample = 0 AND NOT EXISTS (SELECT 1 FROM bom_version v WHERE v.version_id = l.version_id)`,
          )!
          .n,
        '没有闸门就会留下指向已删版本的真实行',
      ).toBeGreaterThanOrEqual(1);
    } finally {
      business.exec('ROLLBACK');
    }
    // 回滚生效：库回到混合形状，闸门仍然拦得住（探针没把库改脏）
    expect(
      business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM bom_version WHERE version_id = ?`, [SAMPLE_VERSION_ID])!
        .n,
    ).toBe(1);
    expect(sampleDeletionBlockers(business, SAMPLE_ORG_ID).map((item) => item.childTable)).toEqual(
      blockersBefore.map((item) => item.childTable),
    );
  });

  it('机检：接入层不得再自抄谓词清单（回归为单一实现）', () => {
    const mainSrc = readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8');
    expect(mainSrc).not.toMatch(/DELETE FROM \$\{table\} WHERE organization_id = \? AND is_sample = 1/);
    expect(mainSrc).toContain("from './purgeSample'");
    // 清单也只剩一份来源
    const moduleSrc = readFileSync(join(REPO, 'apps/personal/server/purgeSample.ts'), 'utf8');
    expect(moduleSrc).toContain('sampleScopeFor');
    expect(moduleSrc).toContain('SAMPLE_MASTER_PURGE_TABLES');
  });

  /**
   * doc 46 · O6a 口径 3「**措辞只有一份**」的机检：拒绝话术只能在 `@mrp/core` 的
   * `sampleGuard.ts` 里出现一次，数据层 / 接入层 / 单条停用 / 界面都只能引它。
   * 为什么值得钉：三处入口（批量清除 + 停版本 + 停日历）各写一句「含 N 行真实数据」
   * 是必然漂移的形状，而漂移的代价是用户在界面上看到的数字与 409 里的数字不一致。
   */
  it('机检：拒绝措辞唯一一份，界面与接入层只做透传', () => {
    const WORDING = '行真实录入的';
    const guardSrc = readFileSync(join(REPO, 'packages/core/src/domain/masterdata/sampleGuard.ts'), 'utf8');
    expect(guardSrc).toContain(WORDING);
    for (const file of [
      'apps/personal/server/main.ts',
      'apps/personal/server/purgeSample.ts',
      'packages/server/src/routes/businessWrites.ts',
      'screens/src/mrp/MRP02Setup.tsx',
    ]) {
      expect(readFileSync(join(REPO, file), 'utf8'), `${file} 不该自己写一份拒绝话术`).not.toContain(WORDING);
    }
    // 接入层与界面都必须把拒绝原因透传出去（不是只回一个 blocked 布尔让用户猜）
    expect(readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8')).toContain('blockReason');
    const screenSrc = readFileSync(join(REPO, 'screens/src/mrp/MRP02Setup.tsx'), 'utf8');
    expect(screenSrc).toContain('blockReason');
    expect(screenSrc).toContain('purgeBlocked');
  });
  /**
   * doc 52 · 建议 #7：把 doc 46 §1.3 那条**一次性人工结论**（「无第四个删除入口」）变成断言。
   * 手法与本文件上面「措辞唯一一份」同款（`readFileSync` 实扫），但覆盖面是全仓源码面 ——
   * 所以判定规则必须写死并自证扫得到（否则「扫不到」会被当成「没问题」）。
   * 三条：
   *  ① 端口作废方法 `voidVersion(` / `voidCalendar(` 的**出现文件集合**恰好等于登记的三处
   *     （端口声明 / 端口实现 / 唯一路由入口）；多一处即判红并要求接 `assertNoSampleConflict`；
   *  ② 全仓**没有**绕过端口直接点名 `bom_version` / `work_calendar` 的作废或删除 SQL；
   *  ③ 通用清除路径（`purge.ts` 的表登记表）里这两张表必须仍是 `sampleScoped: true`
   *     —— 否则将来加一张示例主数据表时会绕过闸门，而①②照旧绿。
   */
  it('机检：删除入口集合被钉住（新增第四个入口必红，不再靠一次性 grep 结论）', () => {
    const srcFiles: string[] = [];
    for (const dir of ['packages/core/src', 'packages/data/src', 'packages/server/src', 'apps/personal/server', 'screens/src']) {
      const walk = (current: string): void => {
        for (const entry of readdirSync(join(REPO, current), { withFileTypes: true })) {
          const rel = join(current, entry.name);
          if (entry.isDirectory()) walk(rel);
          else if (/\.(ts|tsx)$/.test(entry.name)) srcFiles.push(rel);
        }
      };
      walk(dir);
    }
    expect(srcFiles.length, '扫描面空转（目录没读到就等于什么都没检）').toBeGreaterThan(120);

    /** 去掉块注释与行注释：注释里提到方法名不该算入口（doc 43 教训） */
    const code = (file: string) =>
      readFileSync(join(REPO, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

    const voidCallers = srcFiles.filter((file) => /\bvoid(?:Version|Calendar)\s*\(/.test(code(file))).sort();
    expect(voidCallers, '主数据作废入口变了：新入口必须接 assertNoSampleConflict 并登记到这里').toEqual([
      'apps/personal/server/adapters.ts', // 端口实现（唯一真正改 `voided` 的地方）
      'packages/core/src/application/ports/repositories.ts', // 端口声明
      'packages/server/src/routes/businessWrites.ts', // 唯一路由入口
    ]);

    // ② 绕过端口的物理删除 / 直接作废 SQL：当前一份都不许有
    const rawSql = srcFiles.filter((file) =>
      /(UPDATE\s+bom_version|UPDATE\s+work_calendar|DELETE\s+FROM\s+bom_version|DELETE\s+FROM\s+work_calendar)/i.test(
        code(file),
      ),
    );
    expect(rawSql, '不许出现绕过端口直接作废 / 删除示例主数据的 SQL').toEqual([]);
    // 反空转：同一条规则喂合成源码必须命中（否则上面那条 `toEqual([])` 只是扫不到）
    expect(
      /(UPDATE\s+bom_version|UPDATE\s+work_calendar|DELETE\s+FROM\s+bom_version|DELETE\s+FROM\s+work_calendar)/i.test(
        'db.run("UPDATE bom_version SET voided = 1 WHERE version_id = ?")',
      ),
    ).toBe(true);
    expect(/\bvoid(?:Version|Calendar)\s*\(/.test('await planRepo.voidVersion(id);')).toBe(true);

    // ③ 唯一入口必须先过闸门再改库
    const entry = code('packages/server/src/routes/businessWrites.ts');
    for (const call of ['voidVersion(', 'voidCalendar(']) {
      const at = entry.indexOf(call);
      expect(at, `入口里找不到 ${call}`).toBeGreaterThan(-1);
      expect(entry.slice(0, at).includes('assertNoSampleConflict'), `${call} 之前必须先过示例冲突闸门`).toBe(true);
    }

    // ④ 通用清除路径里这两张表仍是「示例范围」表（漏登记 = 新表绕过闸门而①②照旧绿）
    const purgeSrc = code('packages/data/src/purge.ts');
    for (const table of ['bom_version', 'work_calendar']) {
      expect(purgeSrc, `${table} 不在清除登记表里`).toContain(`{ table: '${table}'`);
      const row = purgeSrc.slice(purgeSrc.indexOf(`{ table: '${table}'`), purgeSrc.indexOf(`{ table: '${table}'`) + 160);
      expect(row, `${table} 必须标 sampleScoped: true（否则按组织清示例数据会漏掉它）`).toContain('sampleScoped: true');
    }
    expect(code('packages/data/src/purge.ts')).toContain('assertNoSampleConflict');
    expect(code('apps/personal/server/purgeSample.ts')).toContain('assertNoSampleConflict');
  });
});

describe('D-1 · 预览与清除真的能跑通', () => {
  it('预览不再抛错，且两张子表的示例行确实进了统计范围', () => {
    const preview = previewSamplePurge(business, SAMPLE_ORG_ID);
    const counts = new Map(preview.tables.map((t) => [t.table, t.count]));
    expect(counts.get('bom_line'), '示例 BOM 行应被统计到').toBeGreaterThan(0);
    expect(counts.get('calendar_exception'), '日历例外应被统计到').toBeGreaterThan(0);
    expect(preview.previewCount).toBeGreaterThan(0);
    // 清单里每一张表都能算出条数（有一张崩就整批崩，这正是原缺陷的形态）
    for (const table of SAMPLE_MASTER_PURGE_TABLES) {
      expect(preview.tables.some((t) => t.table === table) || (counts.get(table) ?? 0) === 0).toBe(true);
    }
  });

  /**
   * doc 46 · O6a 第一段：**混合形状在 ⇒ 预览就回传拒绝项**（逐表逐父计数）。
   */
  it('预览回传拒绝项：示例版本 / 示例日历底下的真实行逐表计数', () => {
    const preview = previewSamplePurge(business, SAMPLE_ORG_ID);
    expect(preview.blocked).toBe(true);
    expect(preview.blockers.map((item) => `${item.childTable}|${item.parentId}|${item.realChildCount}`).sort()).toEqual(
      [
        `bom_line|${SAMPLE_VERSION_ID}|1`,
        `calendar_exception|${SAMPLE_CALENDAR_ID}|1`,
      ].sort(),
    );
    expect(preview.blockReason).toContain('真实录入的BOM 行');
    expect(preview.blockReason).toContain('已拒绝');
    expect(preview.blockReason).toContain('共 2 个示例记录含真实数据');
    // 与数据层那份唯一实现同源（接入层没自己数一遍）
    expect(preview.blockers.length).toBe(sampleDeletionBlockers(business, SAMPLE_ORG_ID).length);
  });

  /**
   * doc 46 · O6a 第二段：**拒绝时零写**——示例行还在、`purge_record` 没落、引导进度没被复位。
   * 这条是「不是删了一半再回滚」的证据（回滚依赖调用方，闸门不依赖）。
   */
  it('清除被拒且零写：示例行仍在、无 purge_record、进度标记未复位', () => {
    const beforePurgeRecords = business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM purge_record`)!.n;
    const beforeSetup = business.get<{ sample_data_loaded: number }>(
      `SELECT sample_data_loaded FROM setup_progress WHERE organization_id = ?`,
      [SAMPLE_ORG_ID],
    )!.sample_data_loaded;
    expect(() => purgeSampleMasterData(business, SAMPLE_ORG_ID)).toThrow(/已拒绝/);
    // 示例数据一行没动
    expect(
      business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM bom_line WHERE line_id = 'BL-FG-HEAD'`)?.n,
      '拒绝后示例 BOM 行应仍在（不是删一半回滚，而是一开始就没删）',
    ).toBe(1);
    expect(business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM bom_line WHERE line_id = 'BL-MIX-SAMPLE'`)!.n).toBe(1);
    expect(business.get<{ n: number }>(`SELECT COUNT(*) AS n FROM purge_record`)!.n).toBe(beforePurgeRecords);
    expect(
      business.get<{ sample_data_loaded: number }>(
        `SELECT sample_data_loaded FROM setup_progress WHERE organization_id = ?`,
        [SAMPLE_ORG_ID],
      )!.sample_data_loaded,
    ).toBe(Number(beforeSetup));
  });

  /**
   * doc 46 · O6a 第三段 + O5 原断言：把真实子行迁到真实父记录之后，
   * **纯示例形状仍可正常清除**（拒绝不是把功能关死），且 O5 的两条混合断言一字未删。
   */
  it('清除：把真实子行迁到真实父记录下后，示例数据正常删除且真实数据保留', () => {
    // 用户侧的「先处理再清除」：真实行迁到真实版本 / 真实日历
    business.run(`UPDATE bom_line SET version_id = 'BV-REAL2' WHERE line_id = 'BL-MIX-REAL'`);
    business.run(`UPDATE calendar_exception SET calendar_id = 'CAL-REAL' WHERE exception_id = 'CE-MIX-REAL'`);
    expect(previewSamplePurge(business, SAMPLE_ORG_ID).blocked).toBe(false);

    const deleted = purgeSampleMasterData(business, SAMPLE_ORG_ID, (count, preview) => {
      expect(preview.previewCount).toBeGreaterThanOrEqual(count);
    });
    expect(deleted).toBeGreaterThan(0);

    const mine = business.all<{ line_id: string }>(`SELECT line_id FROM bom_line ORDER BY line_id`).map((r) => r.line_id);
    expect(mine).toContain('BL-REAL');
    expect(mine).toContain('BL-OTHER');
    expect(mine).not.toContain('BL-FG-HEAD');
    /**
     * doc 44 · 混合形状的执行结果（评审点名的第 3 条口径终于测到了）：
     * 真实行留、示例行走，**与父表的示例标记无关**。
     */
    expect(mine, '人工录入的行不该被「清除示例数据」删掉').toContain('BL-MIX-REAL');
    expect(mine, '示例行即使挂在真实版本下也要清掉（否则留孤儿）').not.toContain('BL-MIX-SAMPLE');
    const exceptions = business
      .all<{ exception_id: string }>(`SELECT exception_id FROM calendar_exception ORDER BY exception_id`)
      .map((r) => r.exception_id);
    expect(exceptions, '真实例外挂示例日历也必须保留').toContain('CE-MIX-REAL');
    expect(exceptions, '示例例外挂真实日历也必须清掉').not.toContain('CE-MIX-SAMPLE');

    const otherLines = business.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM bom_line WHERE version_id = 'BV-OTHER'`,
    );
    expect(otherLines?.n).toBe(1);

    // 承载真实行的示例版本本身按本行标记删除；这里只登记形状，不断言级联（级联属另一口径）
    const sampleCalendars = business.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM work_calendar WHERE organization_id = ? AND is_sample = 1`,
      [SAMPLE_ORG_ID],
    );
    expect(sampleCalendars?.n).toBe(0);
    const orphanExceptions = business.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM calendar_exception WHERE calendar_id IN (SELECT calendar_id FROM work_calendar WHERE organization_id = ? AND is_sample = 1)`,
      [SAMPLE_ORG_ID],
    );
    expect(orphanExceptions?.n).toBe(0);

    // 再次预览应为空（幂等 + 不留孤儿）
    const again = previewSamplePurge(business, SAMPLE_ORG_ID);
    expect(again.previewCount).toBe(0);
  });
});
