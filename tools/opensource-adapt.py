#!/usr/bin/env python3
"""批9 口径适配固化脚本（doc 106/108）：每次 20-src→staging rsync 后执行一次。
剔除 enterprise/key-portal/rolling 对照断言与内部发布测试，依赖门豁免 17→3。
锚失配即中止（报 FAIL 与文件名），红面收敛以全量 vitest 为准。"""
import pathlib, re, sys

DST = pathlib.Path(__file__).resolve().parent.parent
def edit(rel, *pairs):
    p = DST / rel
    t = p.read_text()
    pending = []
    for old, new in pairs:
        c = t.count(old)
        if c == 1:
            pending.append((old, new))
        elif c == 0 and new in t:
            continue  # 幂等：目标态已在场（脚本重跑）
        else:
            print(f'FAIL {rel} 锚 {c}: {old[:60]!r}')
            sys.exit(1)
    for old, new in pending:
        t = t.replace(old, new)
    p.write_text(t)
    print(f'✔ {rel}（{len(pending)} 处）')

# 剔内部发布门禁两测试
for f in ['packages/core/test/releaseKeys.test.ts', 'packages/server/test/releaseGate.test.ts']:
    fp = DST / f
    if fp.exists():
        fp.unlink()
        print(f'✔ 剔 {f}')

try:
    edit('packages/server/test/wordingGuard.test.ts',
     ("  'apps/enterprise/server',\n  'apps/preview/src',\n  // PRD 源（两线 + 共用片段）：措辞约束覆盖文档，不只覆盖代码\n  '../prd/product/src',\n];",
      "  'apps/preview/src',\n  // doc 86 · 开源子集：PRD 源不在 staging（措辞文档面在开源仓不可达，剔除；产品仓内仍全量生效）\n];"))
    edit('packages/server/test/coarseRateLimit.test.ts',
     ("    for (const file of ['apps/personal/server/main.ts', 'apps/enterprise/server/main.ts']) {",
      "    for (const file of ['apps/personal/server/main.ts']) { // doc 86 · 子集：企业版不在 staging"))
    # licenseFeatureRoutes（批13 后新形状：常量删 + 两处 for 全换 + import 断言换；幂等）
    p = DST / 'apps/personal/test/licenseFeatureRoutes.test.ts'
    t = p.read_text()
    old = "const ENTERPRISE_MAIN = join(REPO, 'apps/enterprise/server/main.ts');\n"
    if t.count(old) == 1:
        t = t.replace(old, '')
    n = t.count("    for (const file of [PERSONAL_MAIN, ENTERPRISE_MAIN]) {")
    if n >= 1:
        t = t.replace("    for (const file of [PERSONAL_MAIN, ENTERPRISE_MAIN]) {", "    for (const file of [PERSONAL_MAIN]) {")
    old2 = '''    expect(stripComments(readFileSync(ENTERPRISE_MAIN, 'utf8'))).toContain(
      "from '../../personal/server/licenseRules'",
    );'''
    if t.count(old2) == 1:
        t = t.replace(old2, '''    // doc 86 · 开源子集：企业版不在 staging，其同源断言剔除（personal 同目录 import 形状）
    expect(stripComments(readFileSync(PERSONAL_MAIN, 'utf8'))).toContain("from './licenseRules';");''')
    p.write_text(t)
    print('✔ licenseFeatureRoutes')
    edit('apps/personal/test/rateLimitBuckets.test.ts',
     ("""    join(REPO, 'apps/enterprise/server/main.ts'),
    join(REPO, '../rolling/packages/rolling-server/src/index.ts'),
""", ''))
    edit('apps/personal/test/sessionTtl.test.ts',
     ("const KEYPORTAL_CONTEXT_SRC = readFileSync(resolve(REPO, 'apps/key-portal/server/context.ts'), 'utf8');\n", ''),
     ("    expect(KEYPORTAL_CONTEXT_SRC).toContain('8 * 60 * 60 * 1000');\n    expect(KEYPORTAL_CONTEXT_SRC).toContain('sessionTtlMs');\n",
      "    // doc 86 · 开源子集：key-portal 对照断言剔除（不在 staging）\n"))
    edit('apps/personal/test/erpAdapterConfig.test.ts',
     ("const KEYPORTAL_LICENSE_SRC = readFileSync(resolve(REPO, 'apps/key-portal/server/license.ts'), 'utf8');\n", ''),
     ("    expect(KEYPORTAL_LICENSE_SRC).toContain(\"'erp-adapter'\");\n", "    // doc 86 · 开源子集：key-portal 对照断言剔除（不在 staging）\n"))
    edit('apps/personal/test/openApiTokens.test.ts',
     ("const KEYPORTAL_LICENSE_SRC = readFileSync(resolve(REPO, 'apps/key-portal/server/license.ts'), 'utf8');\n", ''),
     ("    expect(KEYPORTAL_LICENSE_SRC).toContain(\"'open-api'\");\n", "    // doc 86 · 开源子集：key-portal 对照断言剔除（不在 staging）\n"))
    # 批33 · 任务 1：setupIncomplete.test 改写为「常驻条退役 + 个人进度弹窗接管」机检——
    # 两种形态都合法：旧形状（KPT 对照断言）按下行剔除；新形状（批33 describe 在场）直接跳过。
    _si_t = (DST / 'apps/preview/test/setupIncomplete.test.ts').read_text()
    if "describe('批33 · 任务 1" in _si_t:
        print('✔ apps/preview/test/setupIncomplete.test.ts（批33 新形状，跳过）')
    else:
        edit('apps/preview/test/setupIncomplete.test.ts',
         ("const KPT_APP_SRC = readFileSync(join(REPO, 'apps/key-portal/web/src/App.tsx'), 'utf8');\n", ''),
         ("""  it('KPT 不传 setupIncomplete（缺省 false，不误报）', () => {
    expect(KPT_APP_SRC).not.toContain('setupIncomplete');
    expect(KPT_APP_SRC).toContain('<MrpShell');
  });

""",
          "  // doc 86 · 开源子集：KPT 不在 staging，其对照断言剔除（个人版装配断言保留）\n"))
    edit('apps/preview/test/unauthorizedRedirect.test.ts',
     ("const KPT_APP_SRC = readFileSync(join(REPO, 'apps/key-portal/web/src/App.tsx'), 'utf8');\nconst KPT_API_SRC = readFileSync(join(REPO, 'apps/key-portal/web/src/api.ts'), 'utf8');\n", ''),
     ("""  it('KPT 侧不注册也不调用该钩子（KPT 使用自己的 api.ts，未用 createApiClient）', () => {
    expect(KPT_APP_SRC).not.toContain('installUnauthorizedRedirect');
    expect(KPT_APP_SRC).not.toContain('setUnauthorizedHandler');
    expect(KPT_API_SRC).not.toContain('createApiClient');
    expect(KPT_API_SRC).not.toContain('setUnauthorizedHandler');
  });
""",
      "  // doc 86 · 开源子集：KPT 侧对照断言剔除（key-portal/web 不在 staging）\n"))
    edit('packages/ui/test/editionDisplayName.test.ts',
     ("it('screens / ui / ui-shell / preview / key-portal/web 去注释后均无「个人版」字面量'", "it('screens / ui / ui-shell / preview 去注释后均无「个人版」字面量'"),
     ("      join(REPO, 'apps/key-portal/web/src'),\n", ''))
    edit('packages/ui-shell/test/shellDependencyGate.test.ts',
     ("it('豁免账本条数不增（app→app 17 + 包级 0 = 17，只减不增），且壳包零豁免'", "it('豁免账本条数不增（doc 86 · 子集换挡：app→app 3 + 包级 0 = 3，只减不增），且壳包零豁免'"),
     ("    // 棘轮口径与 `packages/server/test/dependencyGate.test.ts` 一致：精确钉住 app→app 17（item 13 收口", "    // 棘轮口径与 `packages/server/test/dependencyGate.test.ts` 一致：精确钉住 app→app 3（doc 86 子集基线；item 13 收口"),
     ("    // 总豁免精确钉 17，钉住「别偷偷加豁免」。\n    expect(APP_TO_APP_EXEMPTIONS.length).toBe(17);", "    // 总豁免精确钉 3，钉住「别偷偷加豁免」。\n    expect(APP_TO_APP_EXEMPTIONS.length).toBe(3);"),
     ("    expect(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length).toBe(17);", "    expect(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length).toBe(3);"))
    edit('packages/server/test/dependencyGate.test.ts',
     ("""    // item 13（产品大师确认）：accountStore 两条收口后精确钉住 17（棘轮只减不增，新增/异常减少都判红）。
    // item 36（候选 B）：keyFormat 迁 `@mrp/core` 后包级账本清空；包级精确钉 0、总豁免精确钉 17，防止从包级绕过。
    expect(APP_TO_APP_EXEMPTIONS.length).toBe(17);""",
      """    // item 13（产品大师确认）：accountStore 两条收口后棘轮精确钉数（只减不增，新增/异常减少都判红）。
    // doc 86 · 开源子集换挡：企业版 14 条剔除后 staging 账本 = personal→key-portal(rateLimit) 3 条（棘轮基线 3）。
    expect(APP_TO_APP_EXEMPTIONS.length).toBe(3);"""),
     ("    expect(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length).toBe(17);",
      "    expect(APP_TO_APP_EXEMPTIONS.length + PACKAGE_LEVEL_EXEMPTIONS.length).toBe(3);"))
    edit('packages/server/test/auditCoverage.test.ts',
     ("    const enterprise = stripComments(readFileSync(join(REPO, 'apps/enterprise/server/main.ts'), 'utf8'));\n", ''),
     ("""  it('两版 main 必须把 audit 传给每个应用侧路由注册函数（漏传即静默无审计）', () => {""",
      """  it('main 必须把 audit 传给每个应用侧路由注册函数（doc 86 · 子集：企业版对照剔除；漏传即静默无审计）', () => {"""),
     ("""      ['personal', personal],
      ['enterprise', enterprise],
    ] as const) {""",
      """      ['personal', personal],
    ] as const) {"""))
    p = DST / 'packages/server/test/auditCoverage.test.ts'
    t = p.read_text()
    m = re.search(r"  it\('portal 另行处理：管理写路由走 portal_audit_log[\s\S]*?\n  \}\);\n", t)
    if m:
        t = t.replace(m.group(0), "  // doc 86 · 开源子集：portal 审计对照机检剔除（key-portal 不在 staging；MRP 线审计断言保留）\n")
        print('✔ auditCoverage portal')
    else:
        print('↷ auditCoverage portal 已剔除（幂等跳过）')
    p.write_text(t.replace(m.group(0), "  // doc 86 · 开源子集：portal 审计对照机检剔除（key-portal 不在 staging；MRP 线审计断言保留）\n"))
    print('✔ auditCoverage portal')
    edit('packages/server/test/licenseLimits.test.ts',
     ("const ENTERPRISE_MAIN = resolve(REPO, 'apps/enterprise/server/main.ts');\n", ''),
     ("  const ENTERPRISE = stripComments(readFileSync(ENTERPRISE_MAIN, 'utf8'));\n", ''),
     ("    // 现状：两版都挂了同一份实现，且都传了 verify（额度在企业版真实可达）",
      "    // doc 86 · 开源子集：企业版不在 staging，其对照断言与合成回归 A/B 剔除（C 保留）"),
     ("    expect(depsOf(ENTERPRISE)).toContain('verify: currentLicenseSnapshot');\n", ''))
    p = DST / 'packages/server/test/licenseLimits.test.ts'
    t = p.read_text()
    m = re.search(r"    // 合成回归 A：企业版不挂载 → 抓得到[\s\S]*?expect\(enterpriseNoVerify\)\.not\.toContain\('verify:'\);\n", t)
    if m:
        p.write_text(t.replace(m.group(0), ''))
        print('✔ licenseLimits A/B')
    else:
        print('↷ licenseLimits A/B 已剔除（幂等跳过）')
    edit('packages/server/test/publicPathPolicy.test.ts',
     ("    join(REPO, 'apps/enterprise/server'),\n", ''),
     ("""  it('两个入口都接了同一份守卫与规则表（企业版此前根本没接 roleGuard —— P0）', () => {""",
      """  // doc 86 · 开源子集：企业版装配对照断言剔除（personal roleGuard 接线断言保留）
  it('入口接线了同一份守卫与规则表（personal）', () => {"""),
     ("    const enterprise = readFileSync(join(REPO, 'apps/enterprise/server/main.ts'), 'utf8');\n", ''))
    p = DST / 'packages/server/test/publicPathPolicy.test.ts'
    t = p.read_text()
    old = """    expect(enterprise).toContain('roleGuard: createRoleGuard({');
    expect(enterprise).toContain('routes: MRP_ROLE_RULES');
    expect(enterprise).toContain('publicPaths: ENTERPRISE_PUBLIC_PATHS');
    // docs/71：匿名清单与 roleGuard 同源（直接传 publicPathNames(...) 给共享 resolver），无第二份 Set
    expect(enterprise).toContain('publicPaths: publicPathNames(ENTERPRISE_PUBLIC_PATHS)');
    expect(enterprise).toContain('resolveSession: createSessionResolver({');
    expect(enterprise).toContain('findSession: (token) => accounts.findSession(token)');
    expect(enterprise).not.toContain('new Set(publicPathNames(');
"""
    assert t.count(old) == 1
    p.write_text(t.replace(old, ''))
    print('✔ publicPathPolicy 断言')
    edit('apps/personal/test/personalRateLimit.test.ts',
     ("""const ENTERPRISE = readFileSync(join(REPO, 'apps/enterprise/server/main.ts'), 'utf8');
const PORTAL_HTTP = readFileSync(join(REPO, 'apps/key-portal/server/http.ts'), 'utf8');
const PORTAL_CTX = readFileSync(join(REPO, 'apps/key-portal/server/context.ts'), 'utf8');
""", ''),
     ("describe('三个装配的限流接线', { timeout: 20_000 }, () => {", "describe('装配的限流接线（doc 86 · 子集口径）', { timeout: 20_000 }, () => {"),
     ("    expect(hasAlwaysTrueRateLimit(ENTERPRISE)).toBe(false);\n    expect(hasAlwaysTrueRateLimit(PORTAL_HTTP)).toBe(false);\n", ''),
     ("""  it('两个 MRP 装配的限流写法一致（同一实现、同一分桶、都返回判定对象）', () => {
    for (const src of [PERSONAL, ENTERPRISE]) {""",
      """  it('装配的限流写法一致（同一实现、同一分桶、都返回判定对象；doc 86 · 子集剔 enterprise 对照）', () => {
    for (const src of [PERSONAL]) {"""))
    p = DST / 'apps/personal/test/personalRateLimit.test.ts'
    t = p.read_text()
    m = re.search(r"  it\('key-portal 早已接了真限流[\s\S]*?\n  \}\);\n", t)
    if m:
        t = t.replace(m.group(0), "  // doc 86 · 开源子集：key-portal 限流对照断言剔除（portal http/context 不在 staging）\n")
    p.write_text(t)
    print('✔ personalRateLimit portal')
    edit('packages/ui/test/editionGatedNav.test.ts',
     ("""const ROLLING_ROOT = resolve(REPO, '../rolling');
const ROLLING_NAV_SRC = readFileSync(join(ROLLING_ROOT, 'apps/preview/src/nav.ts'), 'utf8');
const ROLLING_SHELL_SRC = readFileSync(join(ROLLING_ROOT, 'apps/preview/src/screens/ROL06Shell.tsx'), 'utf8');
/* B3（item 27）：统一壳后，版本门禁的翻译层落在 shellNav.ts（滚动线外壳不再自己渲染门禁） */
const ROLLING_SHELL_NAV_SRC = readFileSync(join(ROLLING_ROOT, 'apps/preview/src/shellNav.ts'), 'utf8');
""", ''))
    p = DST / 'packages/ui/test/editionGatedNav.test.ts'
    t = p.read_text()
    m = re.search(r"  it\('⑤ 跨线一致：滚动线用\*\*同一个字段名与同一份共享实现\*\*（不再自带 `enterpriseOnly` 声明）', \(\) => \{[\s\S]*?\n  \}\);\n", t)
    if m:
        t = t.replace(m.group(0), "  // doc 86 · 开源子集：滚动线跨线门禁对照用例剔除（rolling 不在 staging）\n")
    p.write_text(t)
    print('✔ editionGatedNav')
    edit('screens/test/errorHandlingFollowups.test.ts',
     ("import { portalApi } from '../../apps/key-portal/web/src/api';\n", ''),
     ("const REPO = resolve(import.meta.dirname, '../../..'); // → 20-src（mrp 与 rolling 的共同父目录）",
      "const REPO = resolve(import.meta.dirname, '../..'); // doc 86 · staging 层级（20-src 版此路径多一层 mrp/）"),
     ("const KPT_APP = strip(readFileSync(join(REPO, 'mrp/apps/key-portal/web/src/App.tsx'), 'utf8'));\n", ''))
    p = DST / 'screens/test/errorHandlingFollowups.test.ts'
    t = p.read_text()
    t = t.replace("join(REPO, 'mrp/", "join(REPO, '")
    m = re.search(r"describe\('docs/84 · 缺陷 1：KPT 会话检查只认 401[\s\S]*?\n\}\);\n", t)
    print('↷ errorHandlingFollowups KPT 套件已剔除或不存在（幂等跳过）') if False else None
    if m:
        t = t.replace(m.group(0), "// doc 86 · 开源子集：KPT 会话检查对照套件整体剔除\n")
    t = t.replace(m.group(0), "// doc 86 · 开源子集：KPT 会话检查对照套件整体剔除（key-portal/web 不在 staging）\n")
    old = """/** `session()` 实际抛出的类型是 ApiError（`request()` 映射），不是 PortalError */
function sessionRejectsWith(status: number): Promise<never> {
  return syncRejectedThenable(new ApiError('/api/v1/admin/auth/session', status, `HTTP_${status}`, `会话检查失败 ${status}`));
}

"""
    assert t.count(old) == 1
    t = t.replace(old, '')
    m = re.search(r"function syncRejectedThenable\(error: unknown\): Promise<never> \{[\s\S]*?\n\}\n\n", t)
    assert m
    p.write_text(t.replace(m.group(0), ''))
    print('✔ errorHandlingFollowups')
    edit('screens/test/mrp01LoginLayout.test.ts',
     ("""const KPT_LOGIN_SRC = readFileSync(
  resolve(import.meta.dirname, '../../apps/key-portal/web/src/screens/KPT01Login.tsx'),
  'utf8',
);
""", ''),
     ("    expect(KPT_LOGIN_SRC).toContain('className=\"kp-login\"');\n    expect(KPT_LOGIN_SRC).not.toContain('auth-login');",
      "    // doc 86 · 开源子集：KPT 登录页对照断言剔除（key-portal/web 不在 staging）"))

    # sessionCredential（正则块）
    p = DST / 'apps/personal/test/sessionCredential.test.ts'
    t = p.read_text()
    old = "const ENTERPRISE_MAIN = readFileSync(resolve(REPO, 'apps/enterprise/server/main.ts'), 'utf8');\n"
    assert t.count(old) == 1
    t = t.replace(old, '')
    m = re.search(r"  it\('反向探针：企业版改回旧写法 → 判红', \(\) => \{[\s\S]*?\n  \}\);\n", t)
    assert m, 'sc probe'
    t = t.replace(m.group(0), '')
    t = t.replace("describe('⑦ 机检 + 反向探针：两版装配不得回退「不读头的隐式当前会话」', { timeout: 20_000 }, () => {",
                  "describe('⑦ 机检 + 反向探针：装配不得回退「不读头的隐式当前会话」（doc 86 · 开源子集：企业版对照剔除）', { timeout: 20_000 }, () => {")
    t = t.replace("  it('正向：两版 main.ts 都接线 createSessionResolver + findSession，旧形态消失', () => {",
                  "  it('正向：main.ts 接线 createSessionResolver + findSession，旧形态消失', () => {")
    t = t.replace("    expect(sessionResolverWired(ENTERPRISE_MAIN)).toBe(true);\n", '')
    p.write_text(t)
    print('✔ sessionCredential')

    # 依赖门账本 17→3（`[] = [` 定位防类型注解误切）
    g = DST / 'tools/dependency-gate.ts'
    t = g.read_text()
    start = t.index('export const APP_TO_APP_EXEMPTIONS')
    arr_open = t.index('[] = [', start)
    arr_start = arr_open + len('[] = [')
    arr_end = t.index('\n];', arr_start)
    body = t[arr_start:arr_end]
    blocks = re.findall(r'\n  \{.*?\n  \}(?:,)?', body, re.S)
    kept = [b for b in blocks if "file: 'apps/enterprise" not in b]
    g.write_text(t[:arr_start] + ''.join(kept) + t[arr_end:])
    print(f'✔ gate 账本 {len(blocks)}→{len(kept)}')
except SystemExit:
    raise
print('=== 批9 口径适配完成 ===')
