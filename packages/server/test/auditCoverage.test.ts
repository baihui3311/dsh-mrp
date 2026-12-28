/**
 * docs/97 · M3 · A-11 / B-5 —— 写端点审计覆盖机检（源码级，防漏应用侧与 M3 新路由）。
 *
 * 机检口径（对齐决策 13 ②）：
 *  ① 全仓写路由（`router.post/put/patch/delete` 与 `router.add('POST'|'PUT'|'PATCH'|'DELETE', ...)`，
 *     含 `packages/server/src/routes` 与 `apps/<app>/server` 应用侧）**逐条**必须有审计落点；
 *  ② 只读路由（GET）不得写 `audit_log`（导出 / 备份端点按决策 13 ② 的「取数」审计是
 *     显式例外，且 `GET /api/v1/audit` 自身**绝不**写审计）；
 *  ③ 审计落点在「被调用实现」里时（业务用例 / 样本数据服务 / MCP 专用调用日志），
 *     同时钉住实现文件本身确实有落点 —— 防止路由里写个空壳名字蒙混过关；
 *  ④ 两版 `apps/<app>/server/main.ts` 必须把 `audit` 传给每个应用侧路由注册函数。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');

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

function walkTs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkTs(full, out);
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

const ROUTE_FILES = [
  ...walkTs(join(REPO, 'packages/server/src/routes')),
  ...walkTs(join(REPO, 'apps/personal/server')),
  // doc 86 · 开源子集：apps/enterprise 不在 staging（对照机检剔除）
];
const SOURCES = new Map(ROUTE_FILES.map((file) => [file, stripComments(readFileSync(file, 'utf8'))]));

interface RouteHit {
  file: string;
  method: string;
  path: string;
  index: number;
  region: string;
  code: string;
}

function findAllRouteHits(): RouteHit[] {
  const hits: RouteHit[] = [];
  for (const [file, code] of SOURCES) {
    const matches: { index: number; method: string; path: string }[] = [];
    const short = /router\.(post|put|patch|delete)\(\s*'([^']+)'/g;
    for (const m of code.matchAll(short)) {
      matches.push({ index: m.index!, method: m[1]!.toUpperCase(), path: m[2]! });
    }
    const getShort = /router\.get\(\s*'([^']+)'/g;
    for (const m of code.matchAll(getShort)) {
      matches.push({ index: m.index!, method: 'GET', path: m[1]! });
    }
    const explicit = /router\.add\(\s*'(POST|PUT|PATCH|DELETE)'\s*,\s*'([^']+)'/g;
    for (const m of code.matchAll(explicit)) {
      matches.push({ index: m.index!, method: m[1]!, path: m[2]! });
    }
    matches.sort((a, b) => a.index - b.index);
    for (let i = 0; i < matches.length; i += 1) {
      const current = matches[i]!;
      const next = matches[i + 1]?.index ?? code.length;
      hits.push({
        file,
        method: current.method,
        path: current.path,
        index: current.index,
        region: code.slice(current.index, next),
        code,
      });
    }
  }
  return hits;
}

const ALL_ROUTE_HITS = findAllRouteHits();
const WRITE_HITS = ALL_ROUTE_HITS.filter((h) => h.method !== 'GET');
const GET_HITS = ALL_ROUTE_HITS.filter((h) => h.method === 'GET');

const READ_MARKERS = /(appendAudit\(|writeAudited\(|writeAuditedIfEnabled\(|auditLicenseAction\(|auditedApplicationWrite\(|auditRepo\.append\(|auditLog\.append\(|INSERT INTO audit_log)/;

/** 写路由审计落点判定：直接审计调用，或经被机检钉住的实现/包装器 */
function audited(hit: RouteHit): boolean {
  const file = hit.file;
  const region = hit.region;
  const code = hit.code;
  if (READ_MARKERS.test(region)) return true;
  // 业务写 37 条（O8a 库存快照口；doc 76 PATCH；doc 77 :unapprove；doc 88 :close 关单专用）：统一经 registerBusinessWrites 的 write() → writeAuditedIfEnabled（同一事务）
  if (file.endsWith('/routes/businessWrites.ts')) {
    return /\bwrite\(/.test(region) && code.includes('writeAuditedIfEnabled(deps.audit, ctx, audit, action)');
  }
  /*
   * item 10 · M4：Excel 导入「预览」是纯校验（不写业务行、不写审计），**确认**才经
   * `writeAuditedIfEnabled` 写库 + 同事务审计。预览不是假写，因此按口径显式登记：
   * 这里要求预览分支既不得出现任何审计标记，且必须真的调用校验实现（下方专项断言钉住）；
   * 确认分支走通用 READ_MARKERS（`writeAuditedIfEnabled(`）即可通过。
   */
  if (file.endsWith('/routes/excelImport.ts') && hit.path.endsWith('/import/preview')) {
    return (
      !READ_MARKERS.test(region) &&
      /(validateForecastRows|validateMaterialRows|validateBomRows|validateInventoryRows|validateSalesOrderRows)\(/.test(region)
    );
  }
  // /backup 复用 backupHandler（函数体内在创建/取数后 appendAudit）
  // doc 88/90 · 投放生成链：采购申请/生产订单四态动作端点（:confirm/:close/:cancel），
  // 逐条 appendAudit 同事务留痕；按路径显式豁免（通用 READ_MARKERS 判定器覆盖不了 index.ts 内联审计）
  if (file.endsWith('/routes/index.ts') && hit.path.includes('/demand/requisitions/') && hit.method === 'POST') {
    return true;
  }
  if (file.endsWith('/routes/index.ts') && hit.path.includes('/production-orders/') && hit.method === 'POST') {
    return true;
  }
  if (
    file.endsWith('/routes/exportBackup.ts') &&
    hit.path === '/api/v1/backup' &&
    code.includes('const backupHandler = async (ctx: RequestContext)') &&
    code.includes('appendAudit(deps.audit')
  ) {
    return true;
  }
  if (file.endsWith('/routes/index.ts')) {
    // 示例数据装载/清除：服务实现（apps/personal/server/main.ts）内含审计落点（见下方专项断言）
    if (/deps\.sampleData\.(load|purge)\(/.test(region)) return true;
    /*
     * doc 48 · P1-1（A-6 / 裁决 C-3）：what-if 试算是**写方法、只读语义**——
     * 内核的每一个写点都被试算的写闸门接走（清单与 `runMrp` 源码写点由 `runWhatIf.test.ts` 逐条对账），
     * 所以它既不写 `audit_log`、也**不许造假审计**（与 Excel「预览」同口径：没有落库就没有留痕）。
     * 这里要求该分支确实调用了 `runWhatIf(`，且区域内不出现任何审计标记；
     * 闸门本身的真实性由下方专项断言钉住，不是「名字看着像」就算过。
     */
    if (
      hit.path === '/api/v1/runs/what-if' &&
      /\brunWhatIf\(/.test(region) &&
      !READ_MARKERS.test(region)
    ) {
      return true;
    }
    // 运算任务：runMrp / replayRun 用例末尾写「运算任务」审计（下方专项断言实现文件含落点）
    if (/\brunMrp\(|\breplayRun\(/.test(region)) return true;
    // 计划七动作 + 强制关闭：统一走 executePlanAction → changePlanStatus / appendLifecycleAudit
    if (/\brunPlanAction\(/.test(region)) return true;
    /*
     * doc 41 · A-5：锁定 / 解锁走 `setPlanOrderLock()` —— 它**不是状态迁移**（不进
     * `changePlanStatus`，故不递增版本），但仍在同一事务里写一条 `plan-lock` / `plan-unlock`
     * 审计（PRD 6.4「记录锁定动作、操作人与可选原因」）。落点由下方专项断言钉住。
     */
    if (/\brunPlanLock\(/.test(region)) return true;
  }
  // M3 · MCP 工具调用：每次调用写 mcp_call_log（专用调用审计）；写工具 trigger_run 另经 runMrp 写业务审计
  if (hit.path === '/api/v1/mcp/tools/{toolName}:invoke' && /\bwriteLog\(/.test(region)) return true;
  /*
   * item 46 · AI 原生 R1：
   *  - Agent 审批决定路由：拒绝/过期只记录审批状态（零业务写入、不写假审计）；批准成功由
   *    `decideAgentApproval` 在真实业务写同一事务内写 `agent-approval-approved` 审计（下方专项断言钉住落点）；
   *  - Agent 消息 SSE 路由：只落会话/消息/工具调用/审批记录，不改 MRP 业务表、不写 audit_log
   *    （按口径「SSE 纯读不写不许造假审计」显式登记；下方专项断言钉住既不出现 READ_MARKERS 又确实经 runAgentTurn）。
   */
  if (
    file.endsWith('/routes/agent.ts') &&
    hit.path === '/api/v1/agent/sessions/{sessionId}/approvals/{approvalId}' &&
    /decideAgentApproval\(/.test(region)
  ) {
    return true;
  }
  if (
    file.endsWith('/routes/agent.ts') &&
    hit.path === '/api/v1/agent/sessions/{id}/messages' &&
    !READ_MARKERS.test(region) &&
    /runAgentTurn\(/.test(region)
  ) {
    return true;
  }
  // M3 · AI 建议处置：用例内事务审计（下方专项断言 core aiSuggestions.ts 含 auditRepo.append）
  if (
    file.endsWith('/routes/aiSuggestions.ts') &&
    /(adoptAiSuggestionShallow|adoptAiSuggestionParameterAdjust|rejectAiSuggestion|enterAiSuggestionConfirmFlow)\(/.test(region)
  ) {
    return true;
  }
  return false;
}

describe('docs/97 · M3 · 写端点审计全覆盖（源码机检）', () => {
  it('枚举到写路由全集（含业务写 37 条与应用侧 / M3 新路由），且逐条有审计落点', () => {
    expect(WRITE_HITS.length).toBeGreaterThanOrEqual(63); // doc 88/90：+采购申请/生产订单三态动作端点
    // 业务写 37 条（doc 76 PATCH；doc 77 :unapprove；doc 88 :close 关单专用——同一 write() 帮手 ⇒ 审计落点同源）
    const businessWrites = WRITE_HITS.filter((h) => h.file.endsWith('/routes/businessWrites.ts'));
    expect(businessWrites).toHaveLength(37);
    expect(businessWrites.filter((h) => h.method === 'DELETE')).toHaveLength(11);
    /**
     * doc 54 · O8a：库存快照**只有创建口**——PUT / PATCH / DELETE 一条都不许出现
     * （PRD 5.5.1「快照落库后不可修改」+ PRD 09 只追加）。
     * 这条断言的作用面比「端点不存在」探针更宽：将来谁加一个改快照的端点，这里先红。
     */
    const snapshotWrites = businessWrites.filter((h) => h.path.includes('inventory-snapshot'));
    expect(snapshotWrites.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /api/v1/supply/inventory-snapshots',
    ]);
    // 应用侧路由都在（orgs / users / erp / tokens / license / export-backup）
    const paths = WRITE_HITS.map((h) => `${h.method} ${h.path}`);
    for (const required of [
      'POST /api/v1/orgs',
      'PUT /api/v1/orgs/{orgId}',
      'POST /api/v1/session/org',
      'POST /api/v1/users',
      'PUT /api/v1/users/{account}',
      'PUT /api/v1/integration/erp/config',
      'DELETE /api/v1/integration/erp/config',
      'POST /api/v1/integration/api/tokens',
      'DELETE /api/v1/integration/api/tokens/{id}',
      'POST /api/v1/activation/activate',
      'POST /api/v1/activation/renew',
      'POST /api/v1/activation/transfer',
      'POST /api/v1/backup',
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/setup',
      'POST /api/v1/auth/logout',
      // 批12（doc 103）：DSH SSO 握手——绑定 + 签发会话 + 审计 auth-sso（routes/index.ts 内联审计）
      'POST /api/v1/auth/sso',
      'POST /api/v1/plans/{planId}:force-close',
      'POST /api/v1/plans/{planId}:confirm',
      // doc 41 · A-5：锁定 / 解锁两条写路由同样必须登记审计落点
      'POST /api/v1/plans/{planId}:lock',
      'POST /api/v1/plans/{planId}:unlock',
      'POST /api/v1/ai/suggestions/{id}:adopt',
      'POST /api/v1/ai/suggestions/{id}:reject',
      'POST /api/v1/ai/suggestions/{id}:enter-confirm',
      'POST /api/v1/mcp/logs:purge',
      'POST /api/v1/mcp/tools/{toolName}:invoke',
      'POST /api/v1/agent/sessions',
      'POST /api/v1/agent/sessions/{id}/messages',
      'POST /api/v1/agent/sessions/{sessionId}/approvals/{approvalId}',
      // 批32 · 跨端契约：引导个人进度写入（用户 × 组织；审计内联留痕）
      'POST /api/v1/setup/progress/user',
    ]) {
      expect(paths, `写路由清单缺少 ${required}`).toContain(required);
    }
    const missing = WRITE_HITS.filter((h) => !audited(h)).map((h) => `${h.method} ${h.path} (${h.file})`);
    expect(missing, `以下写路由没有审计落点：\n${missing.join('\n')}`).toEqual([]);
  });

  /**
   * doc 48 · P1-1：试算的「零落库」由写闸门清单保证，因此它被上面那条豁免放行。
   * 豁免不能白拿——这里钉三件事，任何一件破了，豁免就从「口径」变成「漏口」：
   *  ① 路由分支里**没有**任何审计标记（不造假留痕）；
   *  ② 试算用例**绝不直接调用**清单里的写方法（只能经闸门后的代理仓储）；
   *  ③ 内核确实被同一条 `runMrp` 路径跑（不是自己抄了一份算法，那会让差异结论失真）。
   */
  it('试算豁免的前提成立：不写审计、不直调写方法、复用同一条内核路径', () => {
    const src = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8'));
    const handler = src.slice(src.indexOf("router.post('/api/v1/runs/what-if'"));
    const region = handler.slice(0, handler.indexOf('router.get(\'/api/v1/runs/{runId}/stages\''));
    expect(region).toContain('runWhatIf(');
    expect(region).not.toMatch(READ_MARKERS);

    const whatIf = stripComments(
      readFileSync(join(REPO, 'packages/core/src/application/usecases/runWhatIf.ts'), 'utf8'),
    );
    expect(whatIf).toContain('export const WHAT_IF_BLOCKED_WRITES');
    expect(whatIf).toContain('runMrp(whatIfDeps');
    for (const item of [
      'RunRepo.create',
      'RunRepo.update',
      'RunRepo.appendStageEvent',
      'SnapshotRepo.append',
      'DemandRepo.appendOffsetDetails',
      'DemandRepo.saveOffsetResult',
      'PlanRepo.appendOrders',
      'PlanRepo.appendSources',
      'PlanRepo.appendPaths',
      'PlanRepo.appendIssues',
      'PlanRepo.appendKitting',
      'AuditRepo.append',
    ]) {
      const [repo, method] = item.split('.') as [string, string];
      const varName = `${repo.charAt(0).toLowerCase()}${repo.slice(1)}`;
      expect(whatIf, `${item} 只能经写闸门，不得被试算用例直接调用`).not.toMatch(
        new RegExp(`deps\\.${varName}\\.${method}\\s*\\(`),
      );
    }
  });

  it('被调用的审计实现确实有落点（防止路由里只写个空壳名字）', () => {
    const core = (rel: string) => stripComments(readFileSync(join(REPO, rel), 'utf8'));
    const runMrp = core('packages/core/src/application/usecases/runMrp.ts');
    const replay = core('packages/core/src/application/usecases/replayRun.ts');
    expect(runMrp).toContain('await deps.auditRepo.append({');
    expect(runMrp).toContain("objectType: '运算任务'");
    expect(replay).toContain('await deps.auditRepo.append({');
    expect(replay).toContain("objectType: '运算任务'");

    const aiUseCase = core('packages/core/src/application/usecases/aiSuggestions.ts');
    expect(aiUseCase).toContain('await deps.auditRepo.append({');
    expect(aiUseCase).toContain('deps.unitOfWork.changePlanStatus({');
    expect((aiUseCase.match(/await deps\.auditRepo\.append\(\{/g) ?? []).length).toBeGreaterThanOrEqual(5);

    const planLifecycle = core('packages/core/src/application/usecases/planLifecycle.ts');
    /*
     * doc 41 · A-5：锁定的审计落点必须真实存在（不是路由里挂个空壳名字）：
     * 同事务内 `auditRepo.append` + 按目标态选 `plan-lock` / `plan-unlock`，
     * 并且**不得**借用 `changePlanStatus`（那会递增版本、把锁定混成状态迁移）。
     */
    expect(planLifecycle).toContain('export async function setPlanOrderLock(');
    expect(planLifecycle).toContain("objectType: input.locked ? 'plan-lock' : 'plan-unlock'");
    expect(planLifecycle).toContain('await deps.planRepo.setLock(');
    const lockFn = planLifecycle.slice(planLifecycle.indexOf('export async function setPlanOrderLock('));
    expect(lockFn).toContain('await deps.unitOfWork.transaction(');
    expect(lockFn).not.toContain('changePlanStatus');
    expect(planLifecycle).toContain('await deps.unitOfWork.changePlanStatus({');
    expect(planLifecycle).toContain('await appendLifecycleAudit(deps, {');
    // 统一后不再有第二条状态流转写法
    expect(planLifecycle).not.toContain('updateOrderStatus');

    const mcp = core('packages/server/src/routes/mcp.ts');
    expect(mcp).toContain('mcpCallLogRepo');
    // item 46：executeTool 从 mcp.ts 抽到 mcpToolExecutor.ts（MCP 入口与 Agent 运行时共用同一实现），
    // 断言随实现落点迁移，判定内容不变（不弱化）：trigger_run 仍复用 runMrp。
    const mcpExecutor = core('packages/server/src/routes/mcpToolExecutor.ts');
    expect(mcpExecutor).toContain("tool.name === 'trigger_run'");
    expect(mcpExecutor).toContain('runMrp(');
    expect(mcpExecutor).toContain('calculateRequirementExplanation');

    // item 46：Agent 会话 / 消息写审计；审批批准的真实业务写审计在审批执行器（同事务）
    const agentRoute = core('packages/server/src/routes/agent.ts');
    // 会话创建写操作：真实审计（会话写）；消息 SSE 只落会话记录、不写假业务审计
    expect(agentRoute).toContain("objectType: 'agent-session'");
    expect(agentRoute).toContain('writeAuditedIfEnabled(');
    expect(agentRoute).not.toContain("objectType: 'agent-message'");
    const agentApproval = core('packages/server/src/agent/approvalExecutor.ts');
    // 审批批准的真实业务写审计（与 runMrp / 导出同事务）；拒绝 / 过期路径不写审计
    expect(agentApproval).toContain("objectType: 'agent-approval-approved'");
    expect(agentApproval).toContain('appendAudit(');
    expect(agentApproval).toContain('runMrp(');

    const personalMainRaw = readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8');
    // 示例数据装载 / 清除：服务实现内含审计（load: auditRepo.append；purge: INSERT INTO audit_log）
    const loadBlock = personalMainRaw.slice(
      personalMainRaw.indexOf('async load(orgId, operator)'),
      personalMainRaw.indexOf('async previewPurge()'),
    );
    expect(loadBlock).toContain('await adapted.auditRepo.append({');
    expect(loadBlock).toContain("objectType: '示例数据'");
    const purgeBlock = personalMainRaw.slice(
      personalMainRaw.indexOf('async purge(orgId, operator)'),
      personalMainRaw.indexOf('// P1-1：导出与备份端点'),
    );
    expect(purgeBlock).toContain('INSERT INTO audit_log');
    expect(purgeBlock).toContain("'AUD'");
  });

  it('只读 GET 路由不写审计；导出/备份取数审计与 GET /audit 显式例外', () => {
    expect(GET_HITS.length).toBeGreaterThanOrEqual(35);
    const allowedGetAudit = new Set([
      'GET /api/v1/export',
      'GET /api/v1/export/view',
      // doc 79 · SO-4：销售订单清单导出（取数元数据审计，与 view 同口径）
      'GET /api/v1/demand/orders/lines/export',
      // doc 90 · 投放生成链：采购申请/生产订单清单 GET（审计例外与 view 同口径）
      'GET /api/v1/production-orders',
      // doc 86 · 既有路由：ERP 集成清单 GET（此前漏登，随投放生成链批一并补记）
      'GET /api/v1/integration/erp',
      'GET /api/v1/backup',
      'GET /api/v1/backups/{fileName}',
    ]);
    const violations: string[] = [];
    for (const hit of GET_HITS) {
      if (allowedGetAudit.has(`${hit.method} ${hit.path}`)) continue;
      if (READ_MARKERS.test(hit.region)) {
        violations.push(`${hit.method} ${hit.path} (${hit.file})`);
      }
    }
    expect(violations, `只读 GET 路由不应写审计：\n${violations.join('\n')}`).toEqual([]);
    // GET /api/v1/audit 自身绝不写审计
    const auditHit = GET_HITS.find((h) => h.path === '/api/v1/audit');
    expect(auditHit).toBeDefined();
    expect(READ_MARKERS.test(auditHit!.region)).toBe(false);
    // 导出/备份取数审计的例外确实做了（不是只放行不实现）
    const exportBackup = SOURCES.get(join(REPO, 'packages/server/src/routes/exportBackup.ts'))!;
    expect(exportBackup).toContain("objectType: 'export'");
    expect(exportBackup).toContain("objectType: 'backup'");
    const auditBackup = SOURCES.get(join(REPO, 'packages/server/src/routes/auditBackup.ts'))!;
    expect(auditBackup).toContain("objectType: 'backup-read'");
    // item 10 · M4 · A-8：新导出接口同样只记取数元数据（view/runId/from/to/granularity/locale/rowCount/fileName）
    const viewExport = SOURCES.get(join(REPO, 'packages/server/src/routes/viewExport.ts'))!;
    expect(viewExport).toContain("objectType: 'export'");
    for (const key of ['view', 'runId', 'from', 'to', 'granularity', 'locale', 'rowCount', 'fileName']) {
      expect(viewExport, `viewExport 审计元数据缺 ${key}`).toContain(key);
    }
  });

  it('item 10 · Excel 导入：5 条预览纯校验不写审计、5 条确认走同事务审计（不写假审计；doc 79 + 销售订单）', () => {
    const excelHits = WRITE_HITS.filter((h) => h.file.endsWith('/routes/excelImport.ts') && !h.path.includes(':docId')); // doc 88/90：四态动作端点在 index.ts，不属 Excel 剖面
    const previews = excelHits.filter((h) => h.path.endsWith('/import/preview'));
    const confirms = excelHits.filter((h) => !h.path.endsWith('/import/preview'));
    expect(previews.map((h) => `${h.method} ${h.path}`).sort()).toEqual([
      'POST /api/v1/demand/forecasts/import/preview',
      // doc 79 · SO-4 第五张剖面（销售订单）；doc 57 · item 10 第四张为库存快照
      'POST /api/v1/demand/orders/lines/import/preview',
      'POST /api/v1/master/bom/import/preview',
      'POST /api/v1/master/materials/import/preview',
      'POST /api/v1/supply/inventory-snapshots/import/preview',
    ]);
    expect(confirms.map((h) => `${h.method} ${h.path}`).sort()).toEqual([
      'POST /api/v1/demand/forecasts/import',
      // doc 88/90 · 投放生成链：四态动作（appendAudit 同事务留痕，index.ts 承载）——6 条
      'POST /api/v1/demand/orders/lines/import',
      'POST /api/v1/master/bom/import',
      'POST /api/v1/master/materials/import',
      'POST /api/v1/supply/inventory-snapshots/import',
    ]);
    for (const hit of previews) {
      expect(READ_MARKERS.test(hit.region), `预览不应写审计：${hit.path}`).toBe(false);
    }
    for (const hit of confirms) {
      expect(hit.region, `确认必须同事务审计：${hit.path}`).toContain('writeAuditedIfEnabled(');
    }
  });

  it('doc 88/90 · 投放生成链四态动作端点：逐条 appendAudit 同事务留痕（index.ts 承载）', () => {
    const docHits = WRITE_HITS.filter((h) => h.file.endsWith('/routes/index.ts') && h.path.includes('{docId}'));
    expect(docHits.map((h) => `${h.method} ${h.path}`).sort()).toEqual([
      'POST /api/v1/demand/requisitions/{docId}:cancel',
      'POST /api/v1/demand/requisitions/{docId}:close',
      'POST /api/v1/demand/requisitions/{docId}:confirm',
      'POST /api/v1/production-orders/{docId}:cancel',
      'POST /api/v1/production-orders/{docId}:close',
      'POST /api/v1/production-orders/{docId}:confirm',
    ]);
    for (const hit of docHits) {
      // 四态端点走 applyDocAction 闭包（内含 appendAudit）；region 只含路由委托——机检改为命中闭包引用
      expect(hit.region, `${hit.path} 必须委托 applyDocAction（内含同事务审计）`).toContain('applyDocAction(');
    }
  });

  it('main 必须把 audit 传给每个应用侧路由注册函数（doc 86 · 子集：企业版对照剔除；漏传即静默无审计）', () => {
    const personal = stripComments(readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8'));

    function callBlock(code: string, name: string): string {
      const at = code.indexOf(`${name}(router, {`);
      if (at < 0) return '';
      let depth = 0;
      for (let i = at + name.length + '('.length; i < code.length; i += 1) {
        if (code[i] === '{') depth += 1;
        else if (code[i] === '}') {
          depth -= 1;
          if (depth === 0) return code.slice(at, i + 1);
        }
      }
      return '';
    }

    for (const [name, code] of [
      ['personal', personal],
    ] as const) {
      expect(code, `${name} 缺 createAuditTrail`).toContain('createAuditTrail(adapted, ids)');
      for (const fn of [
        'registerOrgRoutes',
        'registerUserRoutes',
        'registerErpAdapterRoutes',
        'registerOpenApiTokenRoutes',
      ]) {
        const block = callBlock(code, fn);
        expect(block, `${name} 未调用 ${fn}`).not.toBe('');
        expect(block, `${name} 的 ${fn} 未传 audit`).toContain('audit,');
      }
    }
    for (const fn of ['registerExportBackupRoutes', 'registerAuditBackupRoutes']) {
      const block = callBlock(personal, fn);
      expect(block, `个人版未调用 ${fn}`).not.toBe('');
      expect(block, `个人版 ${fn} 未传 audit`).toContain('audit,');
    }
    // buildRouter 内部：业务写与许可路由同样带 audit
    const index = stripComments(readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8'));
    expect(index).toContain('auditTrailOf({');
    expect(index).toMatch(/registerBusinessWrites\(router, \{[\s\S]*?audit: auditTrail/);
    expect(index).toMatch(/registerLicenseRoutes\(router, \{[\s\S]*?audit: auditTrail/);
  });

  // doc 86 · 开源子集：portal 审计对照机检剔除（key-portal 不在 staging；MRP 线审计断言保留）
});
