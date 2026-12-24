/**
 * 预览装配的 `edition` 来源（docs/60）：从许可快照派生，不再写死常量。
 *
 * 断言分三层，缺一层都可能假绿：
 * 1. **派生函数**：给定服务端快照 → 前端拿到的 edition 与之一致（不断言常量）；
 * 2. **演示覆盖只在界面**：覆盖值只进 props / notice，不改变快照对象，也不进任何请求参数；
 *    「服务端仍按真实许可判定」这一条由 `packages/server/test/licenseLimits.test.ts` 的隔离实例钉住
 *    （同一请求在个人版许可下必被拒，与前端声称的版本无关），本轮不重复起服务；
 * 3. **源码机检 + 反向探针**：装配里不许再出现写死版本的派生。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { VerifyResult } from '@mrp/api-client';
import { hasFeature } from '@mrp/ui';
import {
  DEMO_OVERRIDE_MARK,
  DEMO_PROFILE_FEATURES,
  EDITION_OVERRIDE_PARAM,
  deriveEdition,
  derivePlanExecutionEntitlement,
  licenseEdition,
  parseEditionOverride,
} from '../src/edition';
import { isEnterpriseOnlyApi } from '../../../screens/src/mrp/editionGate';
import { MRP17_ENTRY } from '../../../screens/src/mrp/MRP17ErpAdapter';
import { MRP18_ENTRY } from '../../../screens/src/mrp/MRP18OpenApi';

const APP_SRC = resolve(import.meta.dirname, '../src/App.tsx');

/** 去注释（加固版，见 docs/56）：只删行首起的块注释 → 丢整行注释 → 截行尾注释并跳过 URL */
function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

describe('① 派生链路：edition 来自许可快照', () => {
  it('AUTH-02 快照里的 verify.edition 就是前端用的值', () => {
    expect(licenseEdition({ verify: { edition: 'enterprise' } } as never)).toBe('enterprise');
    expect(licenseEdition({ verify: { edition: 'personal' } } as never)).toBe('personal');
    // 顶层 edition 兜底（服务端同时返回两处，见 licensing.ts:281）
    expect(licenseEdition({ edition: 'enterprise' } as never)).toBe('enterprise');
  });

  it('deriveEdition 把快照版本原样透出，并标记来源为 license', () => {
    expect(deriveEdition('personal', null)).toEqual({ edition: 'personal', source: 'license', notice: null });
    expect(deriveEdition('enterprise', null)).toEqual({ edition: 'enterprise', source: 'license', notice: null });
  });

  it('快照取不到 → edition=null、来源 unknown（不猜成个人版）', () => {
    expect(deriveEdition(null, null)).toEqual({ edition: null, source: 'unknown', notice: null });
    expect(licenseEdition(null)).toBeNull();
    // null 时门禁不生效（避免把可用功能误关）
    expect(isEnterpriseOnlyApi(MRP17_ENTRY.apiPath, null)).toBe(false);
    expect(isEnterpriseOnlyApi(MRP18_ENTRY.apiPath, null)).toBe(false);
  });

  it('企业版派生结果下，两个企业版入口都不该被门禁', () => {
    const state = deriveEdition(licenseEdition({ verify: { edition: 'enterprise' } } as never), null);
    expect(isEnterpriseOnlyApi(MRP17_ENTRY.apiPath, state.edition)).toBe(false);
    expect(isEnterpriseOnlyApi(MRP18_ENTRY.apiPath, state.edition)).toBe(false);
    // 个人版派生结果则两者都门禁
    const personal = deriveEdition(licenseEdition({ verify: { edition: 'personal' } } as never), null);
    expect(isEnterpriseOnlyApi(MRP17_ENTRY.apiPath, personal.edition)).toBe(true);
    expect(isEnterpriseOnlyApi(MRP18_ENTRY.apiPath, personal.edition)).toBe(true);
  });
});

describe('② 演示覆盖开关', () => {
  it('只接受 personal / enterprise，其它值一律忽略', () => {
    expect(parseEditionOverride(`?${EDITION_OVERRIDE_PARAM}=enterprise`)).toBe('enterprise');
    expect(parseEditionOverride(`?${EDITION_OVERRIDE_PARAM}=personal`)).toBe('personal');
    for (const bad of ['ultimate', '', 'ENTERPRISE', '1', 'true']) {
      expect(parseEditionOverride(`?${EDITION_OVERRIDE_PARAM}=${bad}`), `收到 ${bad}`).toBeNull();
    }
    expect(parseEditionOverride('')).toBeNull();
  });

  it('覆盖时界面标记写出「演示覆盖」并带上真实许可版本（不伪装）', () => {
    const snapshot = { verify: { edition: 'personal' } } as never;
    const real = licenseEdition(snapshot);
    const state = deriveEdition(real, 'enterprise');
    expect(state.source).toBe('override');
    expect(state.edition).toBe('enterprise');
    expect(state.notice).toContain(DEMO_OVERRIDE_MARK);
    expect(state.notice).toContain(EDITION_OVERRIDE_PARAM);
    // 真实快照值仍以业务显示名出现在文案里（不裸出 personal 枚举），且没有被覆盖改掉
    expect(state.notice).toContain('标准版');
    expect(state.notice).not.toContain('personal');
    expect(licenseEdition(snapshot)).toBe(real);
    expect(state.notice ?? '').not.toMatch(/将被锁定|会被删除|数据将被|价格|¥|立即购买/);
  });
});

describe('②b derivePlanExecutionEntitlement：license 诚实判定 vs override 标准档案派生（docs/95 增量）', () => {
  const OLD_ENTERPRISE_VERIFY: Pick<VerifyResult, 'entitlements'> = {
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'erp-adapter', 'multi-org'] }],
  };
  const NEW_ENTERPRISE_VERIFY: Pick<VerifyResult, 'entitlements'> = {
    entitlements: [{ line: 'mrp', enabled: true, features: [...DEMO_PROFILE_FEATURES.enterprise] }],
  };
  const PERSONAL_VERIFY: Pick<VerifyResult, 'entitlements'> = {
    entitlements: [{ line: 'mrp', enabled: true, features: [...DEMO_PROFILE_FEATURES.personal] }],
  };

  it('license 来源：按真实快照 hasFeature 诚实判定（旧企业快照未签 plan-execution → false，与服务端 403 一致）', () => {
    const oldState = deriveEdition('enterprise', null);
    expect(oldState.source).toBe('license');
    expect(derivePlanExecutionEntitlement(oldState, OLD_ENTERPRISE_VERIFY)).toBe(false);
    expect(derivePlanExecutionEntitlement(deriveEdition('enterprise', null), NEW_ENTERPRISE_VERIFY)).toBe(true);
    expect(derivePlanExecutionEntitlement(deriveEdition('personal', null), PERSONAL_VERIFY)).toBe(false);
  });

  it('override 来源：按覆盖档位标准档案派生 —— 实机旧企业快照缺位也不得把 ?demoEdition=enterprise 置灰', () => {
    const demoEnt = deriveEdition('enterprise', 'enterprise');
    expect(demoEnt.source).toBe('override');
    expect(derivePlanExecutionEntitlement(demoEnt, OLD_ENTERPRISE_VERIFY)).toBe(true);
    expect(derivePlanExecutionEntitlement(demoEnt, PERSONAL_VERIFY)).toBe(true);
    expect(derivePlanExecutionEntitlement(demoEnt, null)).toBe(true);

    const demoPersonal = deriveEdition('enterprise', 'personal');
    expect(demoPersonal.source).toBe('override');
    expect(derivePlanExecutionEntitlement(demoPersonal, NEW_ENTERPRISE_VERIFY)).toBe(false);
    expect(derivePlanExecutionEntitlement(demoPersonal, null)).toBe(false);
  });

  it('unknown 来源（无覆盖且快照未取到）→ undefined（不误关）', () => {
    expect(derivePlanExecutionEntitlement(deriveEdition(null, null), null)).toBeUndefined();
    expect(derivePlanExecutionEntitlement(deriveEdition(null, null), undefined)).toBeUndefined();
  });

  it('反向探针：override 误用真实快照 hasFeature 判定 → 企业版演示被旧快照误关，判红', () => {
    // 改造前形态：不看 source，override=enterprise 时仍去查真实快照的 plan-execution
    const buggy = (
      state: ReturnType<typeof deriveEdition>,
      verify: Parameters<typeof hasFeature>[0],
    ): boolean | undefined =>
      state.edition === 'personal' ? false : verify ? hasFeature(verify, 'mrp', 'plan-execution') : undefined;
    expect(buggy(deriveEdition('enterprise', 'enterprise'), OLD_ENTERPRISE_VERIFY)).toBe(false);
    expect(derivePlanExecutionEntitlement(deriveEdition('enterprise', 'enterprise'), OLD_ENTERPRISE_VERIFY)).toBe(true);
  });
});

describe('③ 机检与反向探针（装配不得写死版本）', () => {
  const CODE = stripComments(readFileSync(APP_SRC, 'utf8'));

  /** 写死版本的派生形态：`const EDITION = 'personal'` / `edition: 'personal'` 直接喂给门禁 */
  function hasHardcodedEdition(code: string): boolean {
    return /const\s+EDITION\s*=\s*['"](personal|enterprise)['"]/.test(code);
  }

  /** edition 必须来自派生函数，并被真的传给导航与两屏 */
  function editionDerived(code: string): boolean {
    return (
      code.includes('useEditionState(') &&
      code.includes('deriveEdition(licenseEdition(') &&
      code.includes('licenseApi') &&
      /buildMrpNavItems\(\{\s*edition:\s*editionState\.edition/.test(code) &&
      code.includes('<MRP17ErpAdapter edition={editionState.edition}') &&
      code.includes('<MRP18OpenApi edition={editionState.edition}') &&
      code.includes('editionNotice={editionState.notice}')
    );
  }

  it('正向：没有写死常量，门禁与提示都吃派生值', () => {
    expect(CODE, '装配骨架丢失（stripComments 失效？）').toContain('buildMrpNavItems(');
    // 覆盖值不进任何请求：许可只从既有接口无参读取（不得新造接口语义）
    expect(CODE).toContain('.getStatus()');
    expect(CODE).not.toMatch(/getStatus\([^)]\)/);
    expect(CODE).not.toMatch(/request\([^)]*demoEdition/);
    expect(hasHardcodedEdition(CODE)).toBe(false);
    expect(editionDerived(CODE)).toBe(true);
    // 覆盖值不参与任何请求：它只进 notice / props
    expect(CODE).not.toMatch(/request\([^)]*EDITION_OVERRIDE_PARAM/);
    expect(CODE).not.toMatch(/api\/v1\/[a-z/{}]*\$\{[^}]*edition/i);
  });

  it('正向（docs/90 · O4）：外壳许可徽标吃**真实快照**，且快照只取一次', () => {
    // 改造前 `verify={null}` 写死 → 决策 6 的「许可正常」分支在真实运行里不可达
    expect(CODE).toContain('verify={licenseSnapshot?.verify ?? null}');
    expect(CODE).not.toMatch(/verify=\{null\}/);
    // 唯一取数点：`getStatus()` 全文件只出现一次（版本派生与外壳徽标共用同一份请求）
    expect(CODE.match(/getStatus\(\)/g)).toHaveLength(1);
    expect(CODE).toContain('licenseSnapshotRequest ??=');
    // 取不到时不伪造：失败分支 resolve 成 null，由 `shellStateOf` 归一为「未知」
    expect(CODE).toContain('function useLicenseSnapshot()');
    expect(CODE).toContain('const licenseSnapshot = useLicenseSnapshot();');
  });

  it('反向探针（docs/90 · O4）：把 verify 改回写死 null → 判红', () => {
    const real = readFileSync(APP_SRC, 'utf8');
    const regression = real.replace('verify={licenseSnapshot?.verify ?? null}', 'verify={null}');
    expect(regression).not.toBe(real);
    expect(stripComments(regression)).not.toContain('verify={licenseSnapshot?.verify ?? null}');
    expect(stripComments(regression)).toMatch(/verify=\{null\}/);
  });

  it('反向探针①：改回写死版本常量（const EDITION = personal）→ 判红', () => {
    const real = readFileSync(APP_SRC, 'utf8');
    const regression = real
      .replace(
        'function Shell({ editionState }: { readonly editionState: EditionState }) {',
        "const EDITION = 'personal' as const;\n\nfunction Shell({ editionState: _unused }: { readonly editionState: EditionState }) {\n  void _unused;",
      )
      .replace('edition: editionState.edition,', 'edition: EDITION,');
    expect(regression).not.toBe(real);
    expect(hasHardcodedEdition(stripComments(regression))).toBe(true);
    expect(editionDerived(stripComments(regression))).toBe(false);
  });

  it('反向探针②：派生值不传给两屏（门禁永远拿不到企业版）→ 判红', () => {
    const regression = readFileSync(APP_SRC, 'utf8').replace(
      '<MRP17ErpAdapter edition={editionState.edition}',
      '<MRP17ErpAdapter',
    );
    expect(regression).not.toBe(readFileSync(APP_SRC, 'utf8'));
    expect(editionDerived(stripComments(regression))).toBe(false);
  });

  it('反向探针③：撤掉「演示覆盖」提示 → 判红', () => {
    const regression = readFileSync(APP_SRC, 'utf8').replace(
      'editionNotice={editionState.notice}',
      'editionNotice={null}',
    );
    expect(regression).not.toBe(readFileSync(APP_SRC, 'utf8'));
    expect(editionDerived(stripComments(regression))).toBe(false);
  });

  it('门禁清单与文案仍是上一轮那份（docs/58），本轮没有另写一套', async () => {
    const gate = readFileSync(resolve(import.meta.dirname, '../../../screens/src/mrp/editionGate.tsx'), 'utf8');
    expect(gate).toContain('MRP_ENTERPRISE_ONLY_ENTRIES');
    expect(gate).toContain('企业版');
    expect(gate).toContain('mrp-edition-gate');
    expect(MRP17_ENTRY.apiPath).toBe('/api/v1/integration/erp');
    expect(MRP18_ENTRY.apiPath).toBe('/api/v1/integration/api');
  });
});
