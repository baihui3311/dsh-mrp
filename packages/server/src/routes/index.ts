/**
 * 路由注册 —— R-12：四条链路通（POST /runs → GET /tasks/{id} → GET /tasks/{id}/stages → GET /runs/{id}/plans）。
 * 接入层只做路由 / 鉴权 / 参数校验，不含业务规则。
 * **组织标识一律取自服务端会话**，不信任前端传入。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { Router, paginate, type RequestContext } from '../http/router';
import { registerLicenseRoutes, type LicensingDeps } from './licensing';
/* M3（docs/96）：AI 建议与 MCP 六工具真实实现 */
import { registerAiSuggestionRoutes } from './aiSuggestions';
import { registerMcpRoutes } from './mcp';
/* item 46 · AI 原生 R1：Agent 会话 / 消息 SSE / 审批 / 能力目录 */
import { registerAgentRoutes } from './agent';
import type { AgentModelConfig } from '../agent/modelProvider';
/* A-15（docs/91 · M2）：主数据 / 需求 / 供应的录入·编辑·删除通道（14 号清单「不能录入/编辑/删除」） */
import { registerBusinessWrites } from './businessWrites';
/* item 10 · M4：Excel 导入（模板 / 预览 / 确认）与按视图 / 期间导出（A-8） */
import { registerExcelImportRoutes } from './excelImport';
import { registerViewExportRoutes } from './viewExport';
/* doc 40 / doc 41：例外队列取数装配（工作台与导出共用一份，避免两种条数） */
import { collectRunExceptions } from './runExceptions';
import { appendAudit, auditTrailOf } from './audit';
import { assertWritable } from '@mrp/core';
import {
  DomainError,
  computePeriodLots,
  gridBucketKey,
  normalizePeriodLotBasis,
  PERIOD_LOT_BASIS_LABELS,
  runMrp,
  weekBucketStart,
  type RunMrpDeps,
} from '@mrp/core';
import {
  completeStep,
  createProgress,
  reopenStep,
  stepsFor,
  type SetupProgressState,
} from '@mrp/core';
import { buildRequirementGrid } from '@mrp/core';
/* M1 · A-2：运算参数值对象的归一 / 校验 / 升版（PRD 5.6.1 / 6.4），接入层不再自己拼参数 */
import {
  changedRunParameterFields,
  nextParameterVersion,
  parseRunParameters,
  RUN_PARAMETER_FIELDS,
  RUN_PARAMETER_LABELS,
  type RawRunParameters,
} from '@mrp/core';
/* docs/91 · M2 · A-4 / A-5 / A-6：计划订单生命周期编排 —— 接入层只做路由 / 鉴权 / 参数校验，
   进入边判定、事务边界、下推数量控制全在应用层与领域层（PRD 2.6） */
import { executePlanAction, lifecycleOf, setPlanOrderLock, type DischargeDocRepo, type PlanLifecycleDeps } from '@mrp/core';
import type { DischargeSplit, PlanOrderAction } from '@mrp/core';
/* M1 · B-8：多路径合并的拆回（PRD 5.6.3 / 7.2 算例 / 10.2「展开可追溯」）—— 纯函数在领域层，这里只做接口透出 */
import { buildWhereUsedIndex, splitMergedContributions } from '@mrp/core';
// R-14 重放：@mrp/core 根入口未导出该用例（本次不改动 core/index.ts），按子路径引入
import { compareRuns, replayRun } from '../../../core/src/application/usecases/replayRun';
// doc 48 · P1-1（A-6）what-if 试算：同样按子路径引入（core 根入口有导出，这里与上行保持一致的引用方式）
import { runWhatIf, type WhatIfParameterOverrides } from '../../../core/src/application/usecases/runWhatIf';
import { getPlanAvailability, type PlanAvailabilityDeps } from '../../../core/src/application/usecases/planAvailability';
import {
  getPlanAllocationSources,
  type PlanAllocationDeps,
} from '../../../core/src/application/usecases/planAllocationSources';
import type {

  AgentApprovalRepo,
  AgentSessionRepo,
  AgentMessageRepo,
  AgentToolCallRepo,
  AiSuggestionRepo,
  AuditRepo,
  BomRepo,
  CalendarRepo,
  CustomerRepo,
  SupplierRepo,
  DemandRepo,
  /* docs/91 · M2 · A-6：下推单据与 ERP 出向回写队列（PRD 6.2 / 3.6） */
  DischargeRepo,
  ErpOutboundRepo,
  IdGenerator,
  MaterialRepo,
  McpCallLogRepo,
  PlanRepo,
  RunParametersRepo,
  RunRepo,
  SetupRepo,
  SnapshotRepo,
  SupplyRepo,
  UnitOfWork,
  VerifyResult,
} from '@mrp/core';


/**
 * 批34 · 任务 1：**运算口径展示字段**（由算法版本派生；任务书口径）——
 * 2026.12.3+ = 净需求 · 含供应时点；2026.12.2 及以前 = 毛需求（旧口径）。
 */
export function algoModeOf(algorithmVersion: string): string {
  // 版本形态守卫：非「YYYY.MM.PP」形态（如演示库预置行 mrp-core-0.1.0）一律旧口径——
  // 字符串字典序对非数字版本会误判（'m' > '2'）
  if (/^\d{4}\.\d+\.\d+$/.test(algorithmVersion) && algorithmVersion >= '2026.12.3') {
    return '净需求 · 含供应时点';
  }
  return '毛需求（旧口径）';
}
export interface ServerDeps {
  readonly materialRepo: MaterialRepo;
  readonly bomRepo: BomRepo;
  readonly calendarRepo: CalendarRepo;
  readonly customerRepo: CustomerRepo;
  readonly supplierRepo: SupplierRepo;
  readonly demandRepo: DemandRepo;
  readonly supplyRepo: SupplyRepo;
  readonly snapshotRepo: SnapshotRepo;
  readonly runRepo: RunRepo;
  readonly planRepo: PlanRepo;
  /**
   * docs/91 · M2 · A-6：下推单据（PRD 6.2 三条下推关系）与 ERP 出向回写队列（PRD 3.6）。
   * 声明为**可选**：缺省时投放只流转状态并在响应 `warnings` 里显式写明「未生成下游单据」，
   * 不假装下推、不假装已回写 ERP。个人版与企业版的组合根都已注入（`adapters.ts`）。
   */
  readonly dischargeRepo?: DischargeRepo;
  /** doc 88 · 投放生成链（个人版单据化）：两新表仓储；未注入 = 企业版形态，不生成单据 */
  readonly docRepo?: DischargeDocRepo;
  readonly erpOutboundRepo?: ErpOutboundRepo;
  readonly paramsRepo: RunParametersRepo;
  readonly setupRepo: SetupRepo;
  readonly auditRepo: AuditRepo;
  readonly unitOfWork: UnitOfWork;
  /** docs/96 · M3：AI 建议仓储（可选；未装配时 AI 路由返回 501，不伪造数据） */
  readonly aiSuggestionRepo?: AiSuggestionRepo;
  /** docs/96 · M3：MCP 调用日志仓储（可选；未装配时 MCP 路由返回 501） */
  readonly mcpCallLogRepo?: McpCallLogRepo;
  /** item 46 · AI 原生 R1：Agent 四类仓储（可选；任一缺省时 agent 路由返回 501，不伪造） */
  readonly agentSessionRepo?: AgentSessionRepo;
  readonly agentMessageRepo?: AgentMessageRepo;
  readonly agentToolCallRepo?: AgentToolCallRepo;
  readonly agentApprovalRepo?: AgentApprovalRepo;
  /** item 46：Agent 运行时覆盖项（模型配置 / 审批过期 / SSE 超时与心跳；生产缺省读环境变量与 .secrets.local） */
  readonly agentRuntimeOptions?: {
    readonly modelConfig?: AgentModelConfig | null;
    readonly approvalTtlMs?: number;
    readonly sseTimeoutMs?: number;
    readonly sseHeartbeatMs?: number;
  };
  /** docs/96 · M3：handler 层功能位判定（ai-suggestion / mcp / plan-execution）的许可态来源 */
  readonly resolveVerify?: () => VerifyResult | Promise<VerifyResult>;
  readonly ids: IdGenerator;
  readonly clock: { now(): Date };
  /** 组织时区来源（PRD 7.7）：静态字符串或按 orgId 取组织表的 resolver；快照日按它解释 */
  readonly orgTimeZone: import('@mrp/core').OrgTimeZoneSource;
  /**
   * doc 60 · 裁决③：快照留存归档目录（每份一个 `<org>/<snapshotNo>.ndjson`）。
   * **未配置就不裁剪**——删数据前必须先有可查归档，装配层没给位置时宁可不清理。
   */
  readonly snapshotArchiveDir?: string;
  readonly hasher: { sha256Hex(input: string): string };
  /** 账号存储（个人版固定 1 账号 1 组织，P-04 占位） */
  readonly accounts: AccountStore;
  /**
   * 批12（doc 102 §2 · doc 103）：DSH SSO 共享密钥（HMAC-SHA256，与插件 host.ts 共享）。
   * **密钥即开关**：未配置（缺省）时 `/api/v1/auth/sso` **不注册**（404 化），SSO 桥关闭，
   * standalone 行为完全不变；值不进日志 / 错误消息（脱敏扫描面口径）。
   */
  readonly ssoSecret?: string;
  /** 载入 / 清除示例数据 */
  readonly sampleData: SampleDataService;
  /** 许可状态（本轮未接入鉴权实现，返回诚实默认） */
  readonly licenseStatus: () => Promise<unknown>;
  /**
   * 许可装配（个人版 / 企业版注入）。传入后 `GET /api/v1/license`、
   * `GET /api/v1/license/events` 与 `POST /api/v1/activation/*` 走真实实现；
   * 缺省时保持本文件此前的行为（`licenseStatus()` 与空事件列表）。
   */
  readonly licensing?: LicensingDeps;
}

export interface AccountStore {
  status(): Promise<{ authenticated: boolean; setupCompleted: boolean; session: unknown }>;
  setup(account: string, password: string, displayName: string): Promise<unknown>;
  /** docs/71：返回体携带 `token`，客户端此后经 `x-session` 头出示 */
  login(account: string, password: string, remember: boolean): Promise<unknown>;
  /** docs/71：按请求令牌登出——删除会话库行（重启后不可复活），不得只清内存 */
  logout(token?: string): Promise<void>;
  /** docs/71：按请求令牌组装会话（多账号并行互不串用） */
  session(token?: string): Promise<unknown>;
  /** 批12（doc 103）：DSH SSO 绑定登录——subject 查/建绑定并签发会话（响应形状同 login） */
  ssoEnsureSession(subject: string): Promise<unknown>;
}

export interface SampleDataService {
  load(orgId: string, operator: string): Promise<{ taskId: string; totalCount: number }>;
  previewPurge(orgId: string): Promise<{ previewCount: number; tables: { table: string; count: number }[] }>;
  purge(orgId: string, operator: string): Promise<{ purgeId: string; previewCount: number; deletedCount: number }>;
}

export function buildRouter(deps: ServerDeps): Router {
  const router = new Router();

  /**
   * B-07（评审）：`assertWritable` 原先**零调用** —— 许可功能位与只读守卫在应用层形同虚设。
   * §5.1 要求「与中间件形成双保险（不信任前端，也不信任接入层）」。
   * 这里在写操作用例入口再做一次判定：只读态一律 403 LICENSE_READ_ONLY。
   */
  const requireWritable = async (): Promise<void> => {
    if (!deps.licensing) return;
    const verify = await deps.licensing.verifier.verify({
      now: deps.clock.now(),
      productLine: 'mrp',
      requiredFeatures: [],
      currentOrgCount: 1,
      currentUserCount: 1,
      currentInstanceCount: 1,
    });
    assertWritable(verify);
  };

  /**
   * docs/97 · M3 · A-11 / B-5：写端点审计落点（`deps` 在类型上必备；测试桩缺件时为 null，
   * 生产装配始终非 null，机检与真实 HTTP 探针钉住）。
   */
  const auditTrail = auditTrailOf({
    auditRepo: deps.auditRepo,
    unitOfWork: deps.unitOfWork,
    ids: deps.ids,
    clock: deps.clock,
  });

  /** 登录 / 初始化 / 登出等应用侧写端点：业务写 + 审计同事务（审计失败回滚） */
  async function auditedApplicationWrite<T>(action: () => Promise<T>): Promise<T> {
    if (!auditTrail) return action();
    return auditTrail.unitOfWork.transaction(action);
  }

  /* ───────────── MRP-01 · 会话 ───────────── */
  router.get('/api/v1/auth/status', () => deps.accounts.status());

  /* ───────────── 批12（doc 102 §2 · doc 103）· DSH SSO 绑定登录 ─────────────
   * **密钥即开关**：`deps.ssoSecret` 未配置时本路由**不注册**（请求 404），SSO 桥关闭，
   * standalone 行为完全不变。请求认证靠共享密钥 HMAC-SHA256（createHmac(secret).update(`${ts}\n${subject}`)）：
   *  - `x-bhmrp-sso: v1` + `x-bhmrp-sso-ts`（Unix 秒，±300 秒时钟窗防重放）+
   *    `x-bhmrp-sso-subject`（必须 `dsh-host`——宿主身份模型只有 owner，见 doc 102 §1.1）+
   *    `x-bhmrp-sso-sign`（hex 签名）；
   *  - 绑定语义见 `accounts.ssoEnsureSession`（首绑唯一启用账号；数 ≠ 1 CONFLICT）；
   *  - 会话铸造 + 审计 `auth-sso` 同事务（auditedApplicationWrite，批5 事务纪律）；
   *  - 密钥/签名不出现在任何日志或错误消息（脱敏扫描面口径）。 */
  if (deps.ssoSecret !== undefined && deps.ssoSecret !== '') {
    const expectedSubject = 'dsh-host';
    const ssoWindowSeconds = 300;
    const timingSafeEqualStr = (a: string, b: string): boolean => {
      const ab = Buffer.from(a);
      const bb = Buffer.from(b);
      return ab.length === bb.length && timingSafeEqual(ab, bb);
    };
    router.post('/api/v1/auth/sso', async (ctx) => {
      const header = (name: string): string => {
        const v = ctx.headers[name];
        return typeof v === 'string' ? v : '';
      };
      const version = header('x-bhmrp-sso');
      const ts = header('x-bhmrp-sso-ts');
      const subject = header('x-bhmrp-sso-subject');
      const sign = header('x-bhmrp-sso-sign');
      if (version !== 'v1' || ts === '' || subject !== expectedSubject || sign === '') {
        throw new DomainError('VALIDATION_FAILED', 'SSO 请求头不完整或 subject 不受支持。');
      }
      const tsNumber = Number(ts);
      if (!Number.isFinite(tsNumber) || Math.abs(Date.now() / 1000 - tsNumber) > ssoWindowSeconds) {
        throw new DomainError('VALIDATION_FAILED', 'SSO 时间戳超出允许窗口。');
      }
      const expectedSign = createHmac('sha256', deps.ssoSecret!).update(`${ts}\n${subject}`).digest('hex');
      if (!timingSafeEqualStr(sign, expectedSign)) {
        throw new DomainError('UNAUTHORIZED', 'SSO 签名校验失败。');
      }
      return auditedApplicationWrite(async () => {
        const session = await deps.accounts.ssoEnsureSession(subject);
        if (auditTrail) {
          const info = (session ?? {}) as { accountId?: string; orgId?: string };
          await appendAudit(auditTrail, {
            orgId: info.orgId ?? ctx.orgId,
            operator: info.accountId ?? subject,
            objectType: 'auth-sso',
            objectId: info.accountId ?? subject,
            beforeValue: null,
            // 密钥与签名永不入审计；只记绑定事实（subject 与落到的账号）
            afterValue: { subject, account: info.accountId ?? null, orgId: info.orgId ?? ctx.orgId },
          });
        }
        return session;
      });
    });
  }

  router.post('/api/v1/auth/login', async (ctx) => {
    const body = ctx.body as { account?: string; password?: string; remember?: boolean } | undefined;
    if (!body?.account || !body.password) {
      throw new DomainError('VALIDATION_FAILED', '账号与密码必填。');
    }
    return auditedApplicationWrite(async () => {
      const session = await deps.accounts.login(body.account!, body.password!, body.remember ?? false);
      if (auditTrail) {
        const info = (session ?? {}) as { accountId?: string; orgId?: string };
        const accountId = info.accountId ?? body.account!;
        await appendAudit(auditTrail, {
          orgId: info.orgId ?? ctx.orgId,
          operator: accountId,
          objectType: 'auth-login',
          objectId: accountId,
          beforeValue: null,
          // 口令永不入审计（PRD 09 全量留痕不等于记录凭据）
          afterValue: { account: body.account, remember: body.remember ?? false, orgId: info.orgId ?? ctx.orgId },
        });
      }
      return session;
    });
  });
  router.post('/api/v1/auth/setup', async (ctx) => {
    const body = ctx.body as { account?: string; password?: string; displayName?: string } | undefined;
    if (!body?.account || !body.password || !body.displayName) {
      throw new DomainError('VALIDATION_FAILED', '账号、密码与显示名称必填。');
    }
    return auditedApplicationWrite(async () => {
      const session = await deps.accounts.setup(body.account!, body.password!, body.displayName!);
      if (auditTrail) {
        const info = (session ?? {}) as { accountId?: string; orgId?: string };
        const accountId = info.accountId ?? body.account!;
        await appendAudit(auditTrail, {
          orgId: info.orgId ?? ctx.orgId,
          operator: accountId,
          objectType: 'auth-setup',
          objectId: accountId,
          beforeValue: null,
          // 口令/哈希永不入审计
          afterValue: { account: body.account, displayName: body.displayName, orgId: info.orgId ?? ctx.orgId },
        });
      }
      return session;
    });
  });
  router.post('/api/v1/auth/logout', async (ctx) => {
    const token = typeof ctx.headers['x-session'] === 'string' ? ctx.headers['x-session'] : undefined;
    return auditedApplicationWrite(async () => {
      // docs/71：登出按**请求令牌**失效（删库行）；与滚动线同口径——不带头的登出无会话可删
      await deps.accounts.logout(token);
      if (auditTrail) {
        await appendAudit(auditTrail, {
          orgId: ctx.orgId,
          operator: ctx.operator,
          objectType: 'auth-logout',
          objectId: ctx.operator,
          beforeValue: { sessionPresent: token !== undefined },
          afterValue: { ok: true, tokenInvalidated: token !== undefined },
        });
      }
      return { ok: true };
    });
  });
  router.get('/api/v1/session', (ctx) => deps.accounts.session(typeof ctx.headers['x-session'] === 'string' ? ctx.headers['x-session'] : undefined));

  /* ───────────── MRP-02 · 引导 ───────────── */
  const ensureProgress = async (orgId: string, operator: string): Promise<SetupProgressState> => {
    const existing = await deps.setupRepo.getProgress(orgId);
    if (existing) return existing;
    const created = createProgress(orgId, 'mrp', deps.clock.now().toISOString(), operator);
    await deps.setupRepo.saveProgress(created);
    return created;
  };

  /**
   * 批32 · 跨端契约：引导**个人进度**（用户 × 组织 × 引导版本；0030 伴表）。
   * 三态：未开始（started:false）/ 进行中 / 已完成（phase=completed）；
   * 只读，不触发示例导入任务（组织就绪状态单独管理在组织级端点）。
   */
  router.get('/api/v1/setup/progress/user', async (ctx) => {
    const userId = ctx.user?.userId ?? ctx.operator;
    if (deps.setupRepo.getUserProgress === undefined) {
      throw new DomainError('INTERNAL', '个人引导进度仓储未装配（旧装配不支持个人进度）。');
    }
    const row = await deps.setupRepo.getUserProgress(ctx.orgId, userId);
    if (row === null) return { started: false };
    return {
      started: true,
      setupVersion: row.setupVersion,
      phase: row.phase,
      currentStep: row.currentStep,
      updatedAt: row.updatedAt,
    };
  });

  /** 批32：个人进度写入（upsert 同主键 ⇒ 重复启动返回同一进行中记录，刷新可恢复）。 */
  router.post('/api/v1/setup/progress/user', async (ctx) => {
    if (deps.setupRepo.saveUserProgress === undefined) {
      throw new DomainError('INTERNAL', '个人引导进度仓储未装配（旧装配不支持个人进度）。');
    }
    const userId = ctx.user?.userId ?? ctx.operator;
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const setupVersion = typeof body['setupVersion'] === 'string' ? (body['setupVersion'] as string) : '';
    const phase = typeof body['phase'] === 'string' ? (body['phase'] as string) : 'phase-1';
    const currentStep = typeof body['currentStep'] === 'string' ? (body['currentStep'] as string) : '';
    if (setupVersion === '' || currentStep === '') {
      throw new DomainError('VALIDATION_FAILED', 'setupVersion 与 currentStep 必填。', { field: 'setupVersion' });
    }
    const record = {
      orgId: ctx.orgId,
      userId,
      setupVersion,
      phase,
      currentStep,
      updatedAt: new Date().toISOString(),
    };
    await deps.setupRepo.saveUserProgress(record);
    // 批32 · 跨端契约：写操作审计留痕（个人进度 upsert 与组织级动作同一审计口径）
    if (deps.auditRepo !== undefined) {
      await deps.auditRepo.append({
        auditId: deps.ids.next('AUD'),
        orgId: ctx.orgId,
        operator: ctx.operator,
        objectType: 'setup-user-progress',
        objectId: `${ctx.orgId}/${userId}`,
        beforeValue: JSON.stringify({ setupVersion: record.setupVersion }),
        afterValue: JSON.stringify({ phase: record.phase, currentStep: record.currentStep }),
        occurredAt: new Date().toISOString(),
      });
    }
    return { started: true, ...record };
  });

  /**
   * 批32 · 跨端契约：**首页聚合**（按组织与授权范围）。
   * 四区块独立错误隔离（一区块挂不拖全页）；统计在分页之前（total / pendingCount 先行）；
   * 空（total=0）/ 未知（state=error）/ 无权限（整页 401 由守卫；区块动作按授权位）三态区分；
   * 会话审批是**用户 × 会话私域**——首页只给口径说明，不聚合全组织待办（不得冒充）；
   * 不依赖 agent 模型位（无模型也能查计划）。
   */
  router.get('/api/v1/home', async (ctx) => {
    type Block<T> = { state: 'ok'; data: T } | { state: 'empty' } | { state: 'error'; message: string };
    const block = async <T>(fn: () => Promise<T>): Promise<Block<T>> => {
      try {
        const data = await fn();
        return { state: 'ok', data };
      } catch (error) {
        return { state: 'error', message: error instanceof DomainError ? error.message : '区块查询失败。' };
      }
    };
    const byStartedDesc = <T extends { startedAt: string }>(rows: readonly T[]): T[] =>
      [...rows].sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    const runs = await block(async () => {
      const all = byStartedDesc(await deps.runRepo.listByOrg(ctx.orgId));
      const latest = all[0];
      if (latest === undefined) return { state: 'empty' } as { total: number; recent: Record<string, unknown> | null } | { state: 'empty' };
      return {
        total: all.length,
        recent: latest
          ? {
              runId: latest.runId,
              // 生命周期态（stage 是执行阶段枚举；首页口径用换算后的生命周期状态）
              status: latest.stage,
              snapshotNo: latest.snapshotNo,
              parameterVersion: latest.parameterVersion,
              startedAt: latest.startedAt,
              // 批34 · 任务 1：**双口径展示字段**——由算法版本派生（任务书口径）
              mode: algoModeOf(latest.algorithmVersion),
              algorithmVersion: latest.algorithmVersion,
            }
          : null,
      };
    });
    const plans = await block(async () => {
      const all = byStartedDesc(await deps.runRepo.listByOrg(ctx.orgId));
      const latest = all[0];
      if (latest === undefined) return { state: 'empty' } as unknown as { total: number; pendingCount: number; items: Record<string, unknown>[] };
      const orders = await deps.planRepo.listOrders(latest.runId);
      const pending = orders.filter((o) => o.status === 'suggested' || o.status === 'pending-review');
      return {
        total: orders.length,
        pendingCount: pending.length,
        items: pending.slice(0, 5).map((o) => ({
          planId: o.planId,
          materialCode: o.materialCode,
          status: o.status,
          suggestedQty: o.suggestedQty,
        })),
      };
    });
    const exceptions = await block(async () => {
      const all = byStartedDesc(await deps.runRepo.listByOrg(ctx.orgId));
      const latest = all[0];
      if (latest === undefined) return { state: 'empty' } as unknown as { total: number; items: Record<string, unknown>[] };
      const issues = await deps.planRepo.listIssues(latest.runId);
      return {
        total: issues.length,
        items: issues.slice(0, 5).map((i) => ({ issueId: i.issueId, severity: i.severity, issueCode: i.issueCode })),
      };
    });
    // 会话审批：审批记录按「用户 × 会话」存取（AgentApprovalRepo.findById/listBySession），
    // 首页无会话上下文 ⇒ 只给口径，不冒充全组织待办。
    const approvals: Record<string, unknown> = {
      state: 'ok',
      scope: 'session',
      pending: 0,
      note: '审批属于具体会话与用户，首页不提供全组织待办聚合。',
    };
    return { orgId: ctx.orgId, operator: ctx.operator, blocks: { runs, plans, exceptions, approvals } };
  });

  router.get('/api/v1/setup/progress', async (ctx) => {
    const progress = await ensureProgress(ctx.orgId, ctx.operator);
    return serializeProgress(progress);
  });

  router.get('/api/v1/setup/steps', async () =>
    stepsFor('mrp').map((step) => ({
      stepId: step.stepId,
      title: step.title,
      description: step.description,
      phase: step.phase,
      productLine: step.productLine,
      prerequisites: step.prerequisites,
      blockingItems: step.blockingItems,
      completionCriteria: step.completionCriteria,
    })),
  );

  router.get('/api/v1/setup/tasks', async (ctx) => {
    const tasks = await deps.setupRepo.listTasks(ctx.orgId);
    return tasks.map((task) => ({
      taskId: task.taskId,
      taskType: task.taskType,
      relatedStep: task.relatedStep,
      status: task.status === 'partially-succeeded' ? 'failed' : task.status,
      progress: task.progress,
      totalCount: task.totalCount,
      doneCount: task.doneCount,
      idempotencyKey: task.idempotencyKey,
      errorCode: task.errorCode,
      errorDetail: task.errorDetail,
    }));
  });

  router.post('/api/v1/setup/steps/{stepId}:complete', async (ctx) => {
    const stepId = ctx.params.stepId!;
    return auditedApplicationWrite(async () => {
      const progress = await ensureProgress(ctx.orgId, ctx.operator);
      const beforeStatus = progress.steps.get(stepId)?.status ?? 'not-started';
      const body = (ctx.body ?? {}) as { criteriaSummary?: string; blockingItems?: string[] };
      const next = completeStep(
        progress,
        'mrp',
        stepId,
        body.criteriaSummary ?? '已完成',
        body.blockingItems ?? [],
        deps.clock.now().toISOString(),
        ctx.operator,
      );
      await deps.setupRepo.saveProgress(next);
      if (auditTrail) {
        await appendAudit(auditTrail, {
          orgId: ctx.orgId,
          operator: ctx.operator,
          objectType: 'setup-step',
          objectId: `${stepId}:complete`,
          beforeValue: { stepId, status: beforeStatus },
          afterValue: {
            stepId,
            status: next.steps.get(stepId)?.status ?? 'completed',
            criteriaSummary: body.criteriaSummary ?? '已完成',
          },
        });
      }
      return serializeProgress(next);
    });
  });

  router.post('/api/v1/setup/steps/{stepId}:reopen', async (ctx) => {
    const stepId = ctx.params.stepId!;
    return auditedApplicationWrite(async () => {
      const progress = await ensureProgress(ctx.orgId, ctx.operator);
      const beforeStatus = progress.steps.get(stepId)?.status ?? 'not-started';
      const next = reopenStep(progress, 'mrp', stepId, deps.clock.now().toISOString(), ctx.operator);
      await deps.setupRepo.saveProgress(next);
      if (auditTrail) {
        await appendAudit(auditTrail, {
          orgId: ctx.orgId,
          operator: ctx.operator,
          objectType: 'setup-step',
          objectId: `${stepId}:reopen`,
          beforeValue: { stepId, status: beforeStatus },
          afterValue: { stepId, status: next.steps.get(stepId)?.status ?? 'not-started' },
        });
      }
      return serializeProgress(next);
    });
  });

  router.post('/api/v1/setup/sample-data:load', async (ctx) => deps.sampleData.load(ctx.orgId, ctx.operator));
  router.get('/api/v1/setup/sample-data/purge-preview', (ctx) => deps.sampleData.previewPurge(ctx.orgId));
  router.post('/api/v1/setup/sample-data:purge', async (ctx) => {
    const preview = await deps.sampleData.previewPurge(ctx.orgId);
    const record = await deps.sampleData.purge(ctx.orgId, ctx.operator);
    return {
      purgeId: record.purgeId,
      previewCount: preview.previewCount,
      deletedCount: record.deletedCount,
      purgedAt: deps.clock.now().toISOString(),
      operatorId: ctx.operator,
    };
  });

  /* ───────────── MRP-03 · 运算 ───────────── */
  const runDeps: RunMrpDeps = {
    materialRepo: deps.materialRepo,
    bomRepo: deps.bomRepo,
    calendarRepo: deps.calendarRepo,
    customerRepo: deps.customerRepo,
    demandRepo: deps.demandRepo,
    supplyRepo: deps.supplyRepo,
    snapshotRepo: deps.snapshotRepo,
    runRepo: deps.runRepo,
    planRepo: deps.planRepo,
    paramsRepo: deps.paramsRepo,
    auditRepo: deps.auditRepo,
    unitOfWork: deps.unitOfWork,
    clock: deps.clock,
    ids: deps.ids,
    hasher: deps.hasher,
    orgTimeZone: deps.orgTimeZone,
    aiSuggestionRepo: deps.aiSuggestionRepo,
    /**
     * doc 60 · 裁决③：留存额度取当前许可（`limits.snapshotRetention`，单位 = 份），
     * 与许可守卫同源（`resolveVerify`），不另读一份配置——两处来源迟早漂移。
     */
    snapshotRetentionOf: async () => {
      if (deps.resolveVerify === undefined) return null;
      const verify = await deps.resolveVerify();
      return verify.limits?.snapshotRetention ?? null;
    },
    snapshotArchiveFileFor:
      deps.snapshotArchiveDir === undefined
        ? undefined
        : (orgId: string, snapshotNo: string) => join(deps.snapshotArchiveDir!, orgId, `${snapshotNo}.ndjson`),
    // doc 90 · 毛需求制分支：个人版 = 纯毛需求（跳过供应侧扣减，BOM 直接展开）；
    // 企业版/未知档位 = 现有净需求路径逐值不变。与许可守卫同源 resolveVerify，不另读配置。
    grossRequirementsOnly: (async () => {
      if (deps.resolveVerify === undefined) return false;
      const verify = await deps.resolveVerify();
      return verify.edition === 'personal';
    })(),
    requirementsSourcingNote:
      '本部署按毛需求运算（BOM 直接展开，不扣库存/在途）；净需求为企业版能力（库存/在途数据由接口对接客户现有系统，接口拉取改造挂账）。',
  };

  /** doc 49 · A-7：可满足性视图的取数依赖（只读，五个仓储 + 时钟 + 组织时区） */
  /** doc 50 · A-8：已分配拆来源单据的取数依赖（计划来源 + 需求单据，全为读） */
  const allocationDeps: PlanAllocationDeps = {
    planRepo: deps.planRepo,
    demandRepo: deps.demandRepo,
  };

  const availabilityDeps: PlanAvailabilityDeps = {
    planRepo: deps.planRepo,
    runRepo: deps.runRepo,
    supplyRepo: deps.supplyRepo,
    paramsRepo: deps.paramsRepo,
    calendarRepo: deps.calendarRepo,
    clock: deps.clock,
    orgTimeZone: deps.orgTimeZone,
  };

  router.get('/api/v1/runs', async (ctx) => {
    const runs = await deps.runRepo.listByOrg(ctx.orgId);
    return runs.map(serializeRun);
  });

  router.get('/api/v1/runs/parameters', (ctx) => deps.paramsRepo.get(ctx.orgId));

  router.put('/api/v1/runs/parameters', async (ctx) => {
    const body = ctx.body as Record<string, unknown> | undefined;
    const current = await deps.paramsRepo.get(ctx.orgId);

    /**
     * A-2（PRD 5.6.1 七项参数 / 6.4 参数变更升版）：参数**校验后**落库，
     * 且六项用户可改字段有实际变更时**升参数版本**，新版本随快照落库（7.4 重放判定第三元素）。
     * 改造前这里是 `{ ...current, ...body }` 直接落库 —— 既不校验也不升版，
     * 与 6.4「运算参数变更 → 参数版本随快照落库」相反。
     *
     * 口径：
     *  - `parameterVersion` 是**系统字段**，不接受前端传入（否则前端可复用旧版本号绕过升版）；
     *  - 库里与示例数据里的 `lot_sizing_rule` / `substitute_strategy` / `plan_level`
     *    可能是历史**展示串**（如「起订量 → 包装倍数 → 固定批量」），先归一成枚举码再校验；
     *    归一不了（非法值）给违规，不静默兜底；
     *  - 无实际变更 → **不升版**，避免每次保存都产生版本噪声；
     *  - 工作日历必须在本组织内已配置（5.6.1）。
     */
    const calendarIds = (await deps.calendarRepo.listCalendars(ctx.orgId)).map((c) => c.calendarId);
    const parsed = parseRunParameters(
      { ...(current as RawRunParameters), ...(body ?? {}), orgId: ctx.orgId, parameterVersion: current.parameterVersion },
      { calendarIds },
    );
    if (parsed.value === null) {
      throw new DomainError('VALIDATION_FAILED', parsed.violations[0]!.message, { issues: parsed.violations });
    }
    const next = parsed.value;

    // 变更判定：当前值本身不合规（历史脏数据）时一律视为变更，强制升出干净版本
    const currentParsed = parseRunParameters(current as RawRunParameters, { calendarIds });
    const changes = currentParsed.value
      ? changedRunParameterFields(currentParsed.value, next)
      : RUN_PARAMETER_FIELDS.map((field) => ({
          field,
          label: RUN_PARAMETER_LABELS[field] ?? field,
          before: null,
          after: next[field],
        }));
    const parameterVersion = nextParameterVersion(current.parameterVersion, changes, deps.clock.now().toISOString());

    const persist = async (): Promise<void> => {
      await deps.paramsRepo.save({ ...next, parameterVersion });
      // 无实际变更的保存不写虚假「变更」审计（不升版；幂等保存）；有变更才留痕
      if (changes.length > 0 && auditTrail) {
        await appendAudit(auditTrail, {
          orgId: ctx.orgId,
          operator: ctx.operator,
          objectType: '运算参数',
          objectId: ctx.orgId,
          beforeValue: `${current.parameterVersion}｜${changes.map((c) => `${c.label}:${String(c.before)}→${String(c.after)}`).join('；')}`,
          afterValue: parameterVersion,
        });
      }
    };
    // 保存与审计同事务：审计写失败 → 参数保存回滚
    if (auditTrail) await auditTrail.unitOfWork.transaction(persist);
    else await persist();

    return deps.paramsRepo.get(ctx.orgId);
  });

  router.post('/api/v1/runs', async (ctx) => {
    await requireWritable();
    const task = await runMrp(runDeps, { orgId: ctx.orgId, operator: ctx.operator });
    return serializeRun(task);
  });

  router.get('/api/v1/runs/{runId}', async (ctx) => {
    const task = await deps.runRepo.findById(ctx.params.runId!);
    if (!task) throw new DomainError('NOT_FOUND', '运算不存在。');
    return serializeRun(task);
  });

  router.post('/api/v1/runs/{runId}:retry', async (ctx) => {
    // ③ 重试产生新快照，不覆盖原快照
    const task = await runMrp(runDeps, {
      orgId: ctx.orgId,
      operator: ctx.operator,
      retryOfRunId: ctx.params.runId,
    });
    return serializeRun(task);
  });

  /* ───────────── R-14 · 重放 ───────────── */
  router.post('/api/v1/runs/{runId}:replay', async (ctx) => {
    const { run, comparison } = await replayRun(runDeps, {
      orgId: ctx.orgId,
      operator: ctx.operator,
      originalRunId: ctx.params.runId!,
    });
    return { run: serializeRun(run), comparison };
  });

  /**
   * doc 48 · P1-1（A-6 / 裁决 C-3）：**what-if 试算** —— 改参数只读推演，零落库。
   *
   *  - 权限位 `trigger-run`（PRD 6.3 计划员持有，与「触发运算」同一位，**不新造位**）；
   *  - **不进许可功能位表**：试算不改任何计划态，标准版同样可算；
   *    「不可下推」由「根本没有落库的计划行」自然导出，本文件不写一行版本分支；
   *  - 与 `:replay` 的分工：重放 = 同参数复现（要落新快照），试算 = 改参数推演（什么都不落）。
   */
  router.post('/api/v1/runs/what-if', async (ctx) => {
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const overrides = body.parameterOverrides;
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new DomainError(
        'VALIDATION_FAILED',
        '请求体 parameterOverrides 必填且必须是对象（要覆盖哪些运算参数；无覆盖就没有试算的意义）。',
        { field: 'parameterOverrides' },
      );
    }
    const baseRunId = body.baseRunId;
    if (baseRunId !== undefined && typeof baseRunId !== 'string') {
      throw new DomainError('VALIDATION_FAILED', '请求体 baseRunId 是字符串；不传即取本组织最近一轮已完成运算。', {
        field: 'baseRunId',
      });
    }
    return runWhatIf(runDeps, {
      orgId: ctx.orgId,
      operator: ctx.operator,
      ...(baseRunId === undefined ? {} : { baseRunId }),
      parameterOverrides: overrides as WhatIfParameterOverrides,
    });
  });

  router.get('/api/v1/runs/{runId}/replay-diff', async (ctx) => {
    // 按需对比：原运算编号取查询参数（审计只允许追加、端口无读取能力）
    const originalRunId = ctx.query.get('originalRunId');
    if (!originalRunId) {
      throw new DomainError('VALIDATION_FAILED', '查询参数 originalRunId 必填。');
    }
    return compareRuns(deps, {
      orgId: ctx.orgId,
      originalRunId,
      replayRunId: ctx.params.runId!,
    });
  });

  router.get('/api/v1/runs/{runId}/stages', async (ctx) => {
    const events = await deps.runRepo.listStageEvents(ctx.params.runId!);
    return events.map((event) => ({
      eventId: event.eventId,
      runId: event.runId,
      stage: event.stage,
      status: event.result,
      progress: 0,
      occurredAt: event.endedAt ?? event.startedAt,
      // doc 40 顺带①：阶段执行明细（0023 之前的历史事件读回 null，界面标「未记录」）
      detail: event.detail ?? null,
    }));
  });

  /* 任务链路：GET /api/v1/tasks/{id} 与 /stages（R-12 四条链路） */
  router.get('/api/v1/tasks/{taskId}', async (ctx) => {
    const task = await deps.runRepo.findById(ctx.params.taskId!);
    if (!task) throw new DomainError('NOT_FOUND', '任务不存在。');
    return serializeRun(task);
  });
  router.get('/api/v1/tasks/{taskId}/stages', async (ctx) => {
    const events = await deps.runRepo.listStageEvents(ctx.params.taskId!);
    return events.map((event) => ({
      eventId: event.eventId,
      runId: event.runId,
      stage: event.stage,
      status: event.result,
      progress: 0,
      occurredAt: event.endedAt ?? event.startedAt,
      // doc 40 顺带①：阶段执行明细（0023 之前的历史事件读回 null，界面标「未记录」）
      detail: event.detail ?? null,
    }));
  });

  /* ───────────── MRP-04 · 计划结果 ───────────── */
  router.get('/api/v1/runs/{runId}/plans', async (ctx) => {
    const planType = ctx.query.get('planType') as
      | 'mps'
      | 'self-made'
      | 'purchase'
      | 'subcontract'
      | null;
    const orders = await deps.planRepo.listOrders(ctx.params.runId!, planType ?? undefined);
    const materials = await deps.materialRepo.listByOrg(ctx.orgId);
    const byId = new Map(materials.map((m) => [m.materialId, m]));
    const enriched = orders.map((order) => {
      const material = byId.get(order.materialId);
      return {
        ...order,
        materialCode: material?.code ?? order.materialId,
        materialName: material?.name ?? order.materialId,
        riskCode: order.riskCode,
      };
    });
    const paged = paginate(enriched, ctx.query);
    return { items: paged.items, total: paged.total, page: paged.page, pageSize: paged.pageSize };
  });

  router.get('/api/v1/plans/{planId}/sources', (ctx) => deps.planRepo.listSources(ctx.params.planId!));
  router.get('/api/v1/plans/{planId}/explosion', async (ctx) => {
    const paths = await deps.planRepo.listPaths(ctx.params.planId!);
    return paths;
  });

  router.get('/api/v1/plans/{planId}/requirement-grid', async (ctx) => {
    const bucket = (ctx.query.get('bucket') ?? 'week') as 'day' | 'week' | 'month';
    const order = await deps.planRepo.findOrder(ctx.params.planId!);
    if (!order) throw new DomainError('NOT_FOUND', '计划行不存在。');
    const sources = await deps.planRepo.listSources(order.planId);
    const grid = buildRequirementGrid(
      sources.map((source) => ({
        date: order.demandDate,
        grossQty: source.contribution,
      })),
      bucket,
    );

    /**
     * doc 33 · A-4（doc 36 §A-4）：需求计算表旁边给出**可见的冲销过程行**（PRD 5.7.2 / 7.1）。
     * 冲销明细本就随快照追加落库（MRP-12 需求池读的就是同一份 `offset_detail`），这里只是按
     * **本次运算 + 本计划行物料**把「哪张订单冲了哪个预测桶、冲了多少、方向向前还是向后、是否跨桶」
     * 摊开——计划员判断「这条缺口是不是冲销窗口没开造成的假缺料」不再需要去需求池里手工对。
     * **纯增量**：网格的列 / 行 / 数值口径一字未改（同上方 `sources[]` 的先例，docs/89 · A-14）。
     */
    const [offsetDetails, orderLines, forecastLines] = await Promise.all([
      deps.demandRepo.listOffsetDetails(ctx.orgId),
      deps.demandRepo.listOrders(ctx.orgId),
      deps.demandRepo.listForecasts(ctx.orgId),
    ]);
    const orderById = new Map(
      orderLines.filter((line) => line.materialId === order.materialId).map((line) => [line.lineId, line]),
    );
    const forecastById = new Map(
      forecastLines.filter((line) => line.materialId === order.materialId).map((line) => [line.lineId, line]),
    );
    const offsetRows = offsetDetails
      // 按运算过滤：冲销明细是按快照追加的，跨运算混列会把上一次窗口口径冒充本次（PRD 6.4）
      .filter((detail) => detail.runId === order.runId)
      .filter((detail) => orderById.has(detail.orderLineId) || forecastById.has(detail.forecastLineId))
      .map((detail) => {
        const so = orderById.get(detail.orderLineId) ?? null;
        const fc = forecastById.get(detail.forecastLineId) ?? null;
        const orderBucket = so === null ? null : weekBucketStart(so.deliveryDate);
        const direction: 'same-bucket' | 'backward' | 'forward' | 'unknown' =
          so === null || fc === null || orderBucket === null
            ? 'unknown'
            : fc.weekBucketStart < orderBucket
              ? 'backward'
              : fc.weekBucketStart > orderBucket
                ? 'forward'
                : 'same-bucket';
        return {
          detailId: detail.detailId,
          orderLineId: detail.orderLineId,
          orderNo: so?.orderNo ?? null,
          deliveryDate: so?.deliveryDate ?? null,
          forecastLineId: detail.forecastLineId,
          forecastBatchId: fc?.batchId ?? null,
          forecastWeekBucketStart: fc?.weekBucketStart ?? null,
          qty: detail.qty,
          direction,
          // 跨桶冲销是本批新开的行为，界面据此标注「本笔靠冲销窗口成立」
          crossBucket: direction === 'backward' || direction === 'forward',
        };
      })
      .sort((a, b) => a.detailId.localeCompare(b.detailId));

    /**
     * doc 37 · A-2（PRD 5.7.2）：**本期合并量**——把期间批量的合并过程摊到需求计算表上。
     * 参数按**本次运算的 `parameterVersion`** 取（6.4 / 7.4：不能用「当前参数」冒充历史运算），
     * 取不到才回落组织当前参数并如实标 `parameterSource`。
     * 归集到网格列用的是 `gridBucketKey` —— 与表格分列同一个函数，不会出现「合并按周、表格对不齐」。
     */
    const runTask = await deps.runRepo.findById(order.runId);
    const historicalParams = runTask?.parameterVersion
      ? ((await deps.paramsRepo.findByVersion?.(ctx.orgId, runTask.parameterVersion)) ?? null)
      : null;
    const effectiveParams = historicalParams ?? (await deps.paramsRepo.get(ctx.orgId));
    const periodLotBasis = normalizePeriodLotBasis(effectiveParams.periodLotBasis ?? 'off') ?? 'off';
    const planMaterial = (await deps.materialRepo.listByOrg(ctx.orgId)).find(
      (m) => m.materialId === order.materialId,
    );
    const upstreamContribution = sources
      .filter((source) => source.sourceType === 'upstream-explosion')
      .reduce((sum, source) => sum + source.contribution, 0);
    const periodLots = computePeriodLots({
      basis: periodLotBasis,
      independent: [
        ...orderLines
          .filter((line) => line.materialId === order.materialId && line.status === 'approved' && line.remainingQty > 0)
          .map((line) => ({ date: line.deliveryDate, qty: line.remainingQty })),
        ...forecastLines
          .filter((line) => line.materialId === order.materialId && line.remainingQty > 0)
          .map((line) => ({ date: line.weekBucketStart, qty: line.remainingQty })),
      ],
      upstream: upstreamContribution > 0 ? [{ date: order.demandDate, qty: upstreamContribution }] : [],
      onHand: order.onHand,
      inTransit: order.inTransit,
      allocated: order.allocated,
      safetyStock: order.safetyStock,
      minOrderQty: planMaterial?.minOrderQty ?? 0,
      packMultiple: planMaterial?.packMultiple ?? 0,
      fixedLot: planMaterial?.fixedLot ?? 0,
      lotSizingRule: null,
    });
    // 组 → 网格列（关闭期间批量时只有一个全期组，落到最早那一列）
    const mergeCells = new Map<string, number>();
    for (const group of periodLots.groups) {
      const column = gridBucketKey(group.periodStart, grid.bucket);
      mergeCells.set(column, (mergeCells.get(column) ?? 0) + group.suggestedQty);
    }
    // 本表列宽由网格来源行决定（现存简化：来源行全部落在计划行需求日那一列）。
    // 期间组落在列宽之外时**不硬塞进某一列**（那是伪造对齐），而是单独给出未落列的量。
    const cellsTotal = grid.columns.reduce((sum, column) => sum + (mergeCells.get(column) ?? 0), 0);
    const periodMerge = {
      basis: periodLots.basis,
      basisLabel: PERIOD_LOT_BASIS_LABELS[periodLots.basis],
      enabled: periodLots.basis !== 'off',
      parameterVersion: effectiveParams.parameterVersion,
      parameterSource: historicalParams ? ('run-parameter' as const) : ('current-parameter' as const),
      cells: grid.columns.map((column) => mergeCells.get(column) ?? 0),
      /** 落在本表列宽之外的合并量（> 0 时界面必须标注，否则用户会把该行的数当成整行建议量） */
      unmappedQty: Number((periodLots.totalSuggestedQty - cellsTotal).toFixed(4)),
      groups: periodLots.groups,
      totalSuggestedQty: periodLots.totalSuggestedQty,
    };
    return {
      materialId: order.materialId,
      bucket: grid.bucket,
      columns: grid.columns,
      rows: grid.rows,
      /**
       * docs/89 · A-14 ④：需求网格本身按「合计」呈现（PRD 5.6.3 的合并口径），
       * 但**两类来源口径不得混装**（PRD 10.3 ④ 登记的演示库缺陷：
       * 「子件来源单据混装『独立需求』与『上游展开』两类口径」）。
       * 因此这里**附带**按来源类型分列的明细：`independent-demand`（独立需求单据）与
       * `upstream-explosion`（上游展开单据）各带自己的单据号与父计划行 ——
       * 消费方（界面 / 导出 / 归因）据此区分两类口径，不必再从「合计」里反推。
       * **纯增量**：网格的列 / 行 / 数值口径一字未改。
       */
      sources: sources.map((source) => ({
        date: order.demandDate,
        grossQty: source.contribution,
        sourceType: source.sourceType,
        sourceDocNo: source.sourceDocNo,
        parentPlanId: source.parentPlanId,
      })),
      offsetRows,
      periodMerge,
    };
  });

  /*
   * doc 49 · P1-2（A-7 / 裁决 C-5）：**可满足性视图**（对外不叫 ATP，只做物料承诺）。
   *
   *  - **纯读 GET**：不落库、不改状态、不新增对象；按既有只读视图口径登记在 `plans` 节
   *    （与 `/sources`、`/explosion`、`/requirement-grid` 同类，GET 不在 `MRP_ROLE_RULES` 里挂规则，
   *    未登记即按「读方法放行」，见 `apps/personal/server/guardRules.ts:207-210` 的注）。
   *  - 组装与判定都不在这里：接入层不含规则（R-12 口径），只透出用例结果。
   *  - 缺口与 5.7.3 **同源**：`kittingSupplyFor` + `computeShortage`（同一份函数），
   *    等值关系由 `availabilityHttp.test.ts` 与已落库的 `kitting_result` 逐条对账。
   */
  router.get('/api/v1/plans/{planId}/availability', (ctx) =>
    getPlanAvailability(availabilityDeps, { orgId: ctx.orgId, planId: ctx.params.planId! }),
  );

  /*
   * doc 50 · P1-3（A-8）：**已分配拆来源单据**（只读摊分视图，PRD 5.7.3 追加段）。
   *
   * 一条必须说清的现状（实测，见 doc 50 §1）：系统只在**物料级**记录已分配量，
   * 没有逐单的占用明细；本视图按写死的顺序规则把已分配摊到候选需求单据上，
   * 摊不掉的余额留在 `unrecordedQty` 里并如实说明——**不是**「真实占用明细」。
   * 合计恒等式（`Σ 摊分量 + 余额 === 已分配`）由领域层保证，且 `已分配` 与可满足性视图
   * 读的是同一个计划行字段，两侧不可能出两个数。
   */
  router.get('/api/v1/plans/{planId}/allocation-sources', (ctx) =>
    getPlanAllocationSources(allocationDeps, { orgId: ctx.orgId, planId: ctx.params.planId! }),
  );

  /**
   * M1 · B-8：多路径合并的**拆回**（PRD 5.6.3 / 7.2 算例二 / 10.2「展开可追溯」）。
   *
   * 缺陷现状：运算把同一物料在多条路径下的贡献量合并成一行（7.2），但合并后**拆不回去** ——
   * 界面只能看到「毛需求 388,400」，看不到它由「大灯驱动板 252,000 + 尾灯控制板 136,400」组成，
   * 于是 10.2 的验收口径「抽查任一子件计划行 → 多路径合并可拆」无法达成。
   *
   * 拆回逻辑是领域层纯函数（`domain/plan/explosionPaths.ts` 的 `splitMergedContributions`），
   * 本路由只做**接口透出**：取本计划行的来源行 + 本运算的展开路径 + 同运算计划行（翻父件物料），
   * 交纯函数算出逐路径贡献清单。接入层不含判定规则（R-12 口径）。
   *
   * 口径：
   *  - 两类来源（`independent-demand` / `upstream-explosion`）**分列**，不混装（10.3 已登记的缺陷口径）；
   *  - `balanced=false`（合计 ≠ 合并后毛需求）与 `unmatchedPaths`（配不到来源行的展开路径）
   *    **如实返回**，不静默丢弃（5.7.4 / 10.3「不得静默返回矛盾数据」）；
   *  - 纯读接口，不改任何数据；`plan_source` 与 `explosion_path` 之间无外键，
   *    按「父计划行 + 用量 + 贡献量」多重集匹配（见领域层注释）。
   */
  router.get('/api/v1/plans/{planId}/contributions', async (ctx) => {
    const order = await deps.planRepo.findOrder(ctx.params.planId!);
    if (!order) throw new DomainError('NOT_FOUND', '计划行不存在。');
    const [sources, paths, runOrders] = await Promise.all([
      deps.planRepo.listSources(order.planId),
      deps.planRepo.listPaths(order.runId),
      deps.planRepo.listOrders(order.runId),
    ]);
    const split = splitMergedContributions({
      plan: {
        planId: order.planId,
        runId: order.runId,
        materialId: order.materialId,
        materialCode: order.materialCode,
        grossRequirement: order.grossRequirement,
      },
      sources,
      paths,
      planByPlanId: new Map(runOrders.map((row) => [row.planId, row])),
    });
    return {
      ...split,
      materialName: order.materialName,
      /** 数据不完整时的显式告警（界面据此提示，不伪装成「拆得干净」） */
      warnings: [
        ...(split.balanced
          ? []
          : [`合并后毛需求 ${split.mergedGrossRequirement} 与逐路径合计 ${split.total} 不一致（差额 ${split.residual}）。`]),
        ...(split.unmatchedPaths.length === 0
          ? []
          : [`有 ${split.unmatchedPaths.length} 条展开路径配不到来源行，已如实列出（未静默丢弃）。`]),
      ],
    };
  });

  router.get('/api/v1/runs/{runId}/kitting', (ctx) => deps.planRepo.listKitting(ctx.params.runId!));
  router.get('/api/v1/runs/{runId}/issues', (ctx) => deps.planRepo.listIssues(ctx.params.runId!));

  /**
   * MRP-04 · 例外工作台（PRD 5.7.6 · doc 40 · 对标 A-3 / G-11）。
   *
   * 5.7.5 的问题诊断是「这一轮算出了什么毛病」，本接口是「计划员今天按码扫一遍、
   * 把能一起处置的行一起处置掉」——同一份 `issue` / `kitting_result` / `plan_order` 数据，
   * 换一种**可筛选、可批量处置**的形态交付，**不新增判定来源**：
   *  ① 九条例外码的触发条件全在 `@mrp/core` 的 `classifyRunExceptions()` 里（一份实现）；
   *  ② 每条行带的处置动作已经与该行**当前状态**求交（`planOrderStatus` 唯一状态机），
   *     并附 6.3 的权限位，界面据此 `can()` 门；
   *  ③ 「提前 / 延后」需要上一轮基准：取本组织**最近一次已完成**的同组织运算，
   *     没有就一码不出，并在 `notes` 里如实写明「无对比基准」（不拿无基准冒充无变化）。
   * 只读接口：`licenseGuard` 对 GET 恒放行（既有不变量），权限走 read 面，不新增权限位。
   */
  router.get('/api/v1/runs/{runId}/exceptions', (ctx) =>
    collectRunExceptions(
      { runRepo: deps.runRepo, planRepo: deps.planRepo, supplierRepo: deps.supplierRepo },
      { orgId: ctx.orgId, runId: ctx.params.runId! },
    ));

  router.get('/api/v1/runs/{runId}/supply-batches', async (ctx) => {
    const materialId = ctx.query.get('materialId') ?? '';
    const order = (await deps.planRepo.listOrders(ctx.params.runId!)).find(
      (o) => o.materialId === materialId,
    );
    const batches = await deps.supplyRepo.listSupplyBatches(ctx.orgId, order?.runId ?? '');
    const filtered = batches.filter((b) => b.materialId === materialId);

    // P-03（PRD 5.7.4）：「批次数量之和必须等于该行预计入库」。
    // 修复前 `inTransit` 只取自计划行——该物料在本运算没有计划行时即为 0，
    // 而批次合计可能是 1800，接口返回**自相矛盾**的数据。
    // 修法：按批次合计**回填** `inTransit`，并在与计划行不一致时**显式告警**。
    const batchTotal = filtered.reduce((sum, b) => sum + b.qty, 0);
    const planInTransit = order?.inTransit ?? 0;
    const consistent = order === undefined ? true : Math.abs(batchTotal - planInTransit) < 1e-6;

    return {
      materialId,
      /** 批次合计（PRD 5.7.4 的权威口径） */
      inTransit: batchTotal,
      /** 计划行上的预计入库；用于对照 */
      planInTransit,
      /** 批次合计与计划行预计入库是否一致 */
      consistent,
      /** 不一致时的明确告警（不得静默返回矛盾数据） */
      warning: consistent
        ? null
        : `批次合计 ${batchTotal} 与计划行预计入库 ${planInTransit} 不一致（PRD 5.7.4）。`,
      batches: filtered.map((b) => ({
        batchId: b.batchId,
        runId: ctx.params.runId!,
        materialId: b.materialId,
        batchNo: b.batchNo,
        supplyType: b.supplyType,
        qty: b.qty,
        expectedDate: b.expectedDate,
        sourceDocNo: b.sourceDocNo,
      })),
    };
  });

  /* ───────────── docs/91 · M2 · A-4 / A-5：计划订单生命周期（PRD 6.1 / 6.4 / 09） ───────────── */

  /**
   * 生命周期动作的统一入口。
   *
   * 接入层只做三件接入层的事（PRD 2.6）：路由、只读守卫、参数取值。
   * **进入边判定 / 事务边界 / 数量控制 / 留痕**全在应用层 `executePlanAction()` 里，
   * 这里不再写任何 `status === 'x'` 的字面量判定（M1 之前 `:confirm` 就是裸写，已收口）。
   */
  const planLifecycle = (): PlanLifecycleDeps => ({
    planRepo: deps.planRepo,
    auditRepo: deps.auditRepo,
    unitOfWork: deps.unitOfWork,
    ids: deps.ids,
    clock: deps.clock,
    // doc 44 · O5 必须修 #2：锁定要核对「是否属于最近一轮已完成运算」，这里必须传
    // （不传 = 用例里能看到 warning 说自己没核对过；生产路径必须两项都核）
    runRepo: deps.runRepo,
    ...(deps.dischargeRepo === undefined ? {} : { dischargeRepo: deps.dischargeRepo }),
    ...(deps.erpOutboundRepo === undefined ? {} : { erpOutboundRepo: deps.erpOutboundRepo }),
    ...(deps.docRepo === undefined ? {} : { docRepo: deps.docRepo }),
  });

  async function runPlanAction(
    ctx: RequestContext,
    action: PlanOrderAction,
    response: 'envelope' | 'order' = 'envelope',
  ): Promise<unknown> {
    await requireWritable();
    const body = ctx.body;
    const raw =
      body === null || body === undefined || typeof body !== 'object' || Array.isArray(body)
        ? {}
        : (body as Record<string, unknown>);
    const result = await executePlanAction(planLifecycle(), {
      orgId: ctx.orgId,
      planId: ctx.params.planId!,
      action,
      operator: ctx.operator,
      reason: typeof raw['reason'] === 'string' ? raw['reason'] : null,
      qty: typeof raw['qty'] === 'number' ? raw['qty'] : null,
      ...(raw['changes'] === undefined
        ? {}
        : { changes: raw['changes'] as Record<string, unknown> }),
      ...(raw['splits'] === undefined ? {} : { splits: raw['splits'] as DischargeSplit[] }),
    });
    // `:force-close` 的既有客户端契约（`PlanOrder`）是直接返回关闭后的计划行，保持响应形状不变
    if (response === 'order') return result.order;
    // 响应里带上换算后的生命周期态（作废是 `voided`，不在五值枚举里）与告警，界面据此渲染
    return { ...result, lifecycle: lifecycleOf(result.order) };
  }

  /**
   * 提交确认（PRD 6.1：建议 → 待审核）。
   *
   * 权限位 `trigger-run`（计划员）：PRD 6.3 逐字把「提交确认」列为计划员关键权限，
   * 但权限词表里没有它的专用位，故取计划员的运算链路位，**不自创权限位**。
   */
  router.post('/api/v1/plans/{planId}:submit', (ctx) => runPlanAction(ctx, 'submit'));

  /**
   * 人工确认 = **审批通过**（PRD 6.1：待审核 → 已确认，这是进入「已确认」的唯一一条边）。
   *
   * 改造前这里是裸 `updateOrderStatus(id, 'confirmed')`：不做任何进入边判定，
   * 建议态也能一步跳到已确认，绕过审批链路。现收成状态机的 `approve` 动作，
   * 确认因此是**两段**：计划员 `:submit`（建议 → 待审核）+ 审批人 `:confirm`（待审核 → 已确认）。
   * 路由与权限位（`confirm-plan`）保持不变，`guardRules` 与 api-client 的既有口径不受影响。
   *
   * 可选 `qty`：PRD 6.2「人工确认 → 计划订单状态：确认数量不超过建议量」；
   * PRD 8.4.13 字段表里没有「确认数量」，故只校验并进审计留痕，**不臆造列**。
   */
  router.post('/api/v1/plans/{planId}:confirm', (ctx) => runPlanAction(ctx, 'approve'));

  /** 驳回（PRD 6.1：待审核 → 建议；原因必填）。落回建议是 M1 登记的解释性口径，见 docs/91。 */
  router.post('/api/v1/plans/{planId}:reject', (ctx) => runPlanAction(ctx, 'reject'));

  /**
   * 作废（PRD 6.4：仅建议与待审核可作废，**不可恢复**；记录原因与操作人）。
   * 落库口 `PlanRepo.voidOrder()`（0013 补列）；仓储侧**不提供撤销方法**。
   */
  router.post('/api/v1/plans/{planId}:void', (ctx) => runPlanAction(ctx, 'void'));

  /**
   * 投放（PRD 6.1：已确认 → 已投放）+ A-6 下推与 ERP 出向（PRD 6.2 / 3.6）。
   *
   * 可选 `splits`：PRD 6.2 的一对多拆分（采购按供应商配额 / 自制按批量规则）；
   * 缺省 = 按建议量整条下达一条。**合计超过建议量一律拒绝**（领域层收口，不截断）。
   * 出向本轮只产生 `pending` 队列行：真实外呼属 M4 适配器，**不创建采购订单**。
   */
  router.post('/api/v1/plans/{planId}:release', (ctx) => runPlanAction(ctx, 'release'));

  /**
   * 变更（PRD 6.4：已确认 → 生成新版本，**保留旧版本**；记录变更字段、原因与操作人）。
   * 请求体 `{ reason, changes: { 字段: 新值 } }`；标识 / 归属 / 版本 / 生命周期留痕不可改。
   */
  router.post('/api/v1/plans/{planId}:change', (ctx) => runPlanAction(ctx, 'change'));

  /** 版本链（PRD 6.4「保留旧版本」的读取口；旧版在前） */
  router.get('/api/v1/plans/{planId}/revisions', async (ctx) => {
    const order = await deps.planRepo.findOrder(ctx.params.planId!);
    if (!order) throw new DomainError('NOT_FOUND', '计划行不存在。');
    return deps.planRepo.listRevisions(order.runId, order.materialId);
  });

  /** 某计划行的下推清单（PRD 6.2 一对多；界面按类型 + 拆单序号渲染） */
  router.get('/api/v1/plans/{planId}/discharges', async (ctx) => {
    if (!deps.dischargeRepo) throw new DomainError('NOT_IMPLEMENTED', '未注入下推仓储（PRD 6.2）。');
    return deps.dischargeRepo.listByPlan(ctx.params.planId!);
  });

  /** 某运算的 ERP 出向回写队列（PRD 3.6；本轮只有 pending，外呼属 M4） */
  router.get('/api/v1/runs/{runId}/erp-outbound', async (ctx) => {
    if (!deps.erpOutboundRepo) throw new DomainError('NOT_IMPLEMENTED', '未注入 ERP 出向仓储（PRD 3.6）。');
    return deps.erpOutboundRepo.listByRun(ctx.params.runId!);
  });

  /** 待回写队列（M4 适配器的取件口） */
  router.get('/api/v1/erp-outbound/pending', async (ctx) => {
    if (!deps.erpOutboundRepo) throw new DomainError('NOT_IMPLEMENTED', '未注入 ERP 出向仓储（PRD 3.6）。');
    return deps.erpOutboundRepo.listPending(ctx.orgId);
  });

  /**
   * 强制关闭已投放的计划（PRD 6.1 支线：已投放 → 已关闭）。
   *
   * - **权限位 `force-close-plan`（归审批人）** 由 `roleGuard` 拦截，前端隐藏不是安全边界；
   * - **原因必填**（写进审计 `afterValue`，与滚动线 `forceClosePlan` 同一落点）；
   * - **只认「已投放」进入边**：建议 / 待审核走作废支线，不留后门（`assertPlanOrderTransition` 唯一判定）。
   *
   * docs/97 · M3（T-2 / A-11）：本条不再手写「进入边 + updateOrderStatus + auditRepo.append」，
   * 统一收进 `executePlanAction()` —— 状态流转 / 版本递增 / 审计 / 事务回滚与其余六条动作
   * 同一实现（`UnitOfWork.changePlanStatus`）。错误码与消息口径不变：缺原因 VALIDATION_FAILED
   * （field=reason）、非 released VALIDATION_FAILED、终态 CONFLICT、不存在 NOT_FOUND。
   * 响应仍直接返回关闭后的计划行（既有 `PlanOrder` 契约）。
   */
  router.post('/api/v1/plans/{planId}:force-close', (ctx) => runPlanAction(ctx, 'force-close', 'order'));

  /* ───────────── doc 41 · A-5：建议锁定 / 解锁（PRD 6.4 / 5.7.1） ───────────── */

  /**
   * 锁定 / 解锁一条计划行（A-5 最小切片）。
   *
   * 三条接入层口径：
   *  1. **不是状态迁移**：走 `setPlanOrderLock()` 的独立落库口，只改 `locked` 布尔，
   *     不改 `status` / 不递增 `version`（裁决 C-1：不新增单据状态）；
   *  2. **权限位 `trigger-run`（计划员）**：锁定保护的是「本轮重算别再冲掉这行」，
   *     与 6.3 逐字列给计划员的「提交确认」同属计划员对建议行的自助动作，
   *     取同一位而**不自创权限位**（词表仍是十三位）。归属依据与选择理由见
   *     `apps/personal/server/guardRules.ts` 的对应注释；
   *  3. **两版都可锁定**：本路由**不进** `MRP_LICENSE_RULES`（`plan-execution` 只 gate
   *     七条会触发执行的动作，锁定不产生任何执行后果）——这是「标准版可锁定」的
   *     唯一实现方式，也不涉及版本分支判定。
   * 原因可选：锁定本身不改数据，但填了就写进审计（`plan-lock` / `plan-unlock`）。
   */
  async function runPlanLock(ctx: RequestContext, locked: boolean): Promise<unknown> {
    await requireWritable();
    const body = ctx.body;
    const raw =
      body === null || body === undefined || typeof body !== 'object' || Array.isArray(body)
        ? {}
        : (body as Record<string, unknown>);
    return setPlanOrderLock(planLifecycle(), {
      orgId: ctx.orgId,
      planId: ctx.params.planId!,
      locked,
      operator: ctx.operator,
      reason: typeof raw['reason'] === 'string' ? raw['reason'] : null,
    });
  }

  router.post('/api/v1/plans/{planId}:lock', (ctx) => runPlanLock(ctx, true));
  router.post('/api/v1/plans/{planId}:unlock', (ctx) => runPlanLock(ctx, false));

  /* ───────────── MRP-06–MRP-11 · 主数据与需求查询 ───────────── */

  /** MRP-06 物料档案 */
  router.get('/api/v1/master/materials', async (ctx) => {
    const items = await deps.materialRepo.listByOrg(ctx.orgId);
    return paginate(items, ctx.query);
  });

  /** MRP-07 BOM 版本与行 */
  router.get('/api/v1/master/bom', async (ctx) => {
    const [versions, lines] = await Promise.all([
      deps.bomRepo.listVersions(ctx.orgId),
      deps.bomRepo.listLines(ctx.orgId),
    ]);
    return {
      versions: paginate(versions, ctx.query),
      lines: paginate(lines, ctx.query),
    };
  });

  /*
   * doc 50 · P1-3（A-9）：**静态 BOM 反查**（where-used，PRD 5.3.2 / 5.7.3 互指）。
   *
   *  - 只读、**不触发运算引擎**：输入就是 BOM 档案两份清单（`bomRepo.listVersions/listLines`），
   *    判定在领域纯函数 `domain/engine/whereUsed.ts`；
   *  - 生效版本口径与运算同源（`selectBomVersion`），未生效引用另列不静默丢；
   *  - `asOfDate` 可选：不传即不按生效期过滤（全部版本都算候选，`effective` 一律为真），
   *    传了就必须是 `YYYY-MM-DD`——日期格式猜错会让「谁在用这颗料」整个答案翻掉。
   */
  router.get('/api/v1/master/bom/where-used', async (ctx) => {
    const materialId = ctx.query.get('materialId');
    if (!materialId) {
      throw new DomainError('VALIDATION_FAILED', '查询参数 materialId 必填（要反查哪颗物料被谁用）。', {
        field: 'materialId',
      });
    }
    const asOfDate = ctx.query.get('asOfDate');
    if (asOfDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) {
      throw new DomainError('VALIDATION_FAILED', '查询参数 asOfDate 需为 YYYY-MM-DD（生效基准日）。', {
        field: 'asOfDate',
      });
    }
    const material = await deps.materialRepo.findById(ctx.orgId, materialId);
    if (!material) {
      throw new DomainError('NOT_FOUND', `物料 ${materialId} 不存在或不属于当前组织。`, { materialId });
    }
    const [versions, lines] = await Promise.all([
      deps.bomRepo.listVersions(ctx.orgId),
      deps.bomRepo.listLines(ctx.orgId),
    ]);
    const result = buildWhereUsedIndex({
      materialId,
      bomVersions: versions,
      bomLines: lines,
      ...(asOfDate === null ? {} : { asOfDate }),
    });
    // 物料名称与编码一并回传：反查结果常被打进工单/邮件，只给编号没法读
    return { ...result, materialCode: material.code, materialName: material.name };
  });

  /** MRP-08 供应商与客户 */
  router.get('/api/v1/master/partners', async (ctx) => {
    const [suppliers, customers] = await Promise.all([
      deps.supplierRepo.listByOrg(ctx.orgId),
      deps.customerRepo.listByOrg(ctx.orgId),
    ]);
    return {
      suppliers: paginate(suppliers, ctx.query),
      customers: paginate(customers, ctx.query),
    };
  });

  /** MRP-09 工作日历与例外 */
  router.get('/api/v1/master/calendar', async (ctx) => {
    const calendars = await deps.calendarRepo.listCalendars(ctx.orgId);
    const exceptions = [];
    for (const cal of calendars) {
      exceptions.push(...(await deps.calendarRepo.listExceptions(cal.calendarId)));
    }
    return {
      calendars: paginate(calendars, ctx.query),
      exceptions: paginate(exceptions, ctx.query),
    };
  });

  /** MRP-10 预测批次与行 */
  router.get('/api/v1/demand/forecasts', async (ctx) => {
    const [batches, lines] = await Promise.all([
      deps.demandRepo.listForecastBatches(ctx.orgId),
      deps.demandRepo.listForecasts(ctx.orgId),
    ]);
    return {
      batches: paginate(batches, ctx.query),
      lines: paginate(lines, ctx.query),
    };
  });

  /** MRP-11 销售订单行 */
  router.get('/api/v1/demand/orders', async (ctx) => {
    const items = await deps.demandRepo.listOrders(ctx.orgId);
    return paginate(items, ctx.query);
  });

  /* ───────────── MRP-12–MRP-17 · 需求池 / 供应 / AI / 集成 ───────────── */

  /** MRP-12 需求池与冲销：冲销明细（只读；快照只追加） */
  router.get('/api/v1/demand/pool', async (ctx) => {
    const [details, orders] = await Promise.all([
      deps.demandRepo.listOffsetDetails(ctx.orgId),
      deps.demandRepo.listOrders(ctx.orgId),
    ]);
    return {
      details: paginate(details, ctx.query),
      orders: paginate(orders, ctx.query),
    };
  });

  /** MRP-13 库存快照与在途（快照落库后不可修改） */
  router.get('/api/v1/supply/inventory', async (ctx) => {
    const [batches, ledger, snapshots] = await Promise.all([
      deps.supplyRepo.listSupplyBatches(ctx.orgId, ''),
      deps.supplyRepo.listInTransit(ctx.orgId),
      deps.snapshotRepo.listByOrg(ctx.orgId),
    ]);
    /**
     * 裁决①（doc 59 · 必须修同源）：**采购在途的权威来源是供应批次**
     * （`supply_type = 'purchase-in-transit'`，A-15 写入口 + 齐套读的都是它）。
     * 改造前这张卡读的是 `in_transit_ledger`——那张表全仓**只有示例数据装载、没有任何写入口**，
     * 于是用户录 / 导入再多在途批次，界面这张卡也一动不动，与「供应维护」的口径自相矛盾。
     * `in_transit_ledger` 降为**只读历史台账**：不再出数，只在 `inTransitLedger` 里给出
     * 「有多少行 / 合计多少 / 为什么不作权威数」，让读的人知道这块数据存在但不可维护。
     */
    const inTransit = batches
      .filter((batch) => batch.supplyType === 'purchase-in-transit')
      .map((batch) => ({
        batchId: batch.batchId,
        batchNo: batch.batchNo,
        materialId: batch.materialId,
        qty: batch.qty,
        expectedDate: batch.expectedDate ?? null,
        sourceDocNo: batch.sourceDocNo ?? null,
        isSample: batch.isSample === true,
      }));
    const ledgerTotal = ledger.reduce((sum, row) => sum + row.qty, 0);
    const batchTotal = inTransit.reduce((sum, row) => sum + row.qty, 0);
    /*
     * item 9 联调：MRP-13 补「快照号 / 快照日期」数据源。
     * 数据层实读：`supply_batch`（现存批次）没有 snapshot_no 外键；`snapshot_header` 才有
     * 本组织真实快照号 / 快照日期（`inventory_snapshot_line` 按快照存物料级存量）。
     * 最小正确口径 = 取本组织**最新快照头**（snapshot_date DESC，同日按 snapshot_no DESC），
     * 作为当前快照上下文透出：顶层 `snapshotNo`/`snapshotDate` + 每条现存批次行附加同值；
     * 无任何快照头时均为 `null`（界面诚实显示「—」，不造假）。
     * **纯增量**：既有 `inTransit` / `onHandBatches` 的结构、条数、数值口径一字未改。
     */
    const latestSnapshot =
      [...snapshots].sort(
        (a, b) =>
          b.snapshotDate.localeCompare(a.snapshotDate) || b.snapshotNo.localeCompare(a.snapshotNo),
      )[0] ?? null;
    const onHandBatches = batches
      .filter((b) => b.supplyType === 'on-hand')
      .map((batch) => ({
        ...batch,
        snapshotNo: latestSnapshot?.snapshotNo ?? null,
        snapshotDate: latestSnapshot?.snapshotDate ?? null,
      }));
    return {
      snapshotNo: latestSnapshot?.snapshotNo ?? null,
      snapshotDate: latestSnapshot?.snapshotDate ?? null,
      // 权威数（同源）：批次级采购在途
      inTransit: paginate(inTransit, ctx.query),
      inTransitTotal: batchTotal,
      onHandBatches: paginate(onHandBatches, ctx.query),
      /** 只读历史台账：无写入口，不参与本屏权威数；与批次合计不等时如实说明 */
      inTransitLedger: {
        rows: ledger.length,
        totalQty: ledgerTotal,
        authoritative: false,
        consistent: ledgerTotal === batchTotal,
        note:
          '在途台账只有示例数据装载、系统未开放写入通道，因此不作为本屏权威数；' +
          '权威数取供应批次中的采购在途（可在「供应批次」页录入 / 导入）。',
        ...(ledgerTotal === batchTotal
          ? {}
          : { warning: `台账合计 ${String(ledgerTotal)} 与供应批次合计 ${String(batchTotal)} 不一致（历史数据差异，不影响权威数）` }),
      },
    };
  });

  /** MRP-14 供应批次与在制（展开到批次级） */
  router.get('/api/v1/supply/batches', async (ctx) => {
    const [batches, wip] = await Promise.all([
      deps.supplyRepo.listSupplyBatches(ctx.orgId, ''),
      deps.supplyRepo.listWip(ctx.orgId),
    ]);
    return {
      batches: paginate(batches, ctx.query),
      wip: paginate(wip, ctx.query),
    };
  });

  /** MRP-18 开放接口与 Webhook —— **本轮不补表（属 P2）**，诚实空态 */
  router.get('/api/v1/integration/api', async () => ({
    items: [],
    total: 0,
    page: 1,
    pageSize: 0,
    notImplementedReason: '接口调用方与 Webhook 订阅表属 P2，本轮未建表；界面据此渲染诚实空态。',
  }));

  /** MRP-17 ERP 适配器 —— **本轮不补表（属 P2）**，诚实空态 */
  router.get('/api/v1/integration/erp', async () => ({
    items: [],
    total: 0,
    page: 1,
    pageSize: 0,
    notImplementedReason: '同步记录 / 接口日志 / 回写结果表属 P2，本轮未建表；界面据此渲染诚实空态。',
  }));

  /*
   * ───────────── A-15（docs/91 · M2）· 录入 / 编辑 / 删除通道 ─────────────
   * 14 号清单指出 `/master/*`、`/demand/*`、`/supply/*` **只有只读端点**，
   * 十个功能页因此「只能看与导出」。这里把物料 / BOM / 伙伴 / 日历 / 预测 / 订单 / 供应批次
   * 的写端点补齐（口径见 `businessWrites.ts` 头注：接入层只做参数校验，业务规则不越层）。
   * 每条写路由都要在 `apps/personal/server/guardRules.ts` 里有对应规则，
   * 否则 fail-closed 的 `roleGuard` 会一律 403 `ROUTE_RULE_MISSING`。
   */
  /*
   * 批30 · B-05：**只读精确路径先于带参通配注册**——路由查找按注册顺序首个命中，
   * `GET lines/{lineId}`（businessWrites，通配段）会把 `GET lines/export`（viewExport，精确路径）
   * 截胡成 404；只读导出全部是精确路径、先行注册不会被写路由反向劫持。
   */
  registerViewExportRoutes(router, {
    materialRepo: deps.materialRepo,
    bomRepo: deps.bomRepo,
    customerRepo: deps.customerRepo, // doc 79 · SO-4：销售订单导出的客户编码映射
    demandRepo: deps.demandRepo,
    supplyRepo: deps.supplyRepo,
    runRepo: deps.runRepo,
    planRepo: deps.planRepo,
    // doc 41 折入②：例外视图需要供应商合作状态（EX-08 判定），与工作端口同一条取数
    supplierRepo: deps.supplierRepo,
    ids: deps.ids,
    clock: deps.clock,
    ...(auditTrail === null ? {} : { audit: auditTrail }),
  });
  registerBusinessWrites(router, {
    materialRepo: deps.materialRepo,
    bomRepo: deps.bomRepo,
    supplierRepo: deps.supplierRepo,
    customerRepo: deps.customerRepo,
    calendarRepo: deps.calendarRepo,
    demandRepo: deps.demandRepo,
    supplyRepo: deps.supplyRepo,
    // doc 54 · O8a：库存快照写通道（只追加 + 整份新快照创建口）
    snapshotRepo: deps.snapshotRepo,
    unitOfWork: deps.unitOfWork,
    hasher: deps.hasher,
    orgTimeZone: deps.orgTimeZone,
    ids: deps.ids,
    clock: deps.clock,
    requireWritable,
    ...(auditTrail === null ? {} : { audit: auditTrail }),
  });

  /* item 10 · M4：Excel 导入（模板 / 预览 / 确认）与 A-8 按视图 / 期间导出 */

  /* ───────────── doc 88 · 投放生成链：采购申请 / 生产订单（四态无回退边） ───────────── */

  /**
   * 四态动作端点族：`:confirm`（open→confirmed，可带 confirmedQty）/ `:close`（confirmed→closed）/
   * `:cancel`（open/confirmed→cancelled，原因必填）。前置状态不符 → 409 点名当前状态（无回退边）；
   * 审计走 appendAudit（before/after status）；权限走 demand/* POST → write-demand（零新权限位）。
   */
  const applyDocAction = async (
    kind: 'requisition' | 'production',
    docId: string,
    orgId: string,
    operator: string,
    action: 'confirm' | 'close' | 'cancel',
    body: Record<string, unknown>,
  ): Promise<{ no: string; status: string; kind: string; id: string }> => {
    const fromMatrix: Record<string, readonly string[]> = {
      confirm: ['open'],
      close: ['confirmed'],
      cancel: ['open', 'confirmed'],
    };
    const toStatus: Record<string, 'confirmed' | 'closed' | 'cancelled'> = {
      confirm: 'confirmed', close: 'closed', cancel: 'cancelled',
    };
    const label: Record<string, string> = { confirm: '确认', close: '关闭', cancel: '作废' };
    const cancelReason = action === 'cancel' && typeof body['reason'] === 'string' ? body['reason'].trim() : '';
    if (kind === 'requisition') {
      const row = deps.docRepo!.requisitions.findById(docId, orgId);
      if (!row) throw new DomainError('NOT_FOUND', `采购申请 ${docId} 不存在或不属于当前组织。`, { field: 'reqId' });
      if (!fromMatrix[action].includes(row.status)) {
        throw new DomainError(
          'CONFLICT',
          `采购申请 ${row.reqNo} 当前状态 ${row.status}，不能执行「${label[action]}」（四态无回退边：open→confirmed→closed；任意非终态可作废）。`,
          { field: 'status', status: row.status },
        );
      }
      if (action === 'cancel' && cancelReason === '') {
        throw new DomainError('VALIDATION_FAILED', `${label[action]}必须给原因（reason 必填）。`, { field: 'reason' });
      }
      let confirmedQty = row.qty;
      if (action === 'confirm') {
        // 批31 · P1-5：数量确认闸——确认数量必须为正且**不超过申请数量**（超额执行拒绝）；
        // 缺省 = 全量确认。部分确认允许（部分执行场景），撤销（cancel）不动 confirmed_qty——实绩保留。
        if (typeof body['confirmedQty'] === 'number') {
          const requested = body['confirmedQty'] as number;
          if (!Number.isFinite(requested) || requested <= 0) {
            throw new DomainError('VALIDATION_FAILED', `确认数量必须为正数（收到 ${String(requested)}）。`, { field: 'confirmedQty' });
          }
          if (requested > row.qty) {
            throw new DomainError(
              'VALIDATION_FAILED',
              `确认数量 ${String(requested)} 超过申请数量 ${String(row.qty)}（超额执行拒绝）。`,
              { field: 'confirmedQty', confirmedQty: requested, qty: row.qty },
            );
          }
          confirmedQty = requested;
        }
      }
      // doc 91-①：取消原因落库（note 列承载用户输入）并进审计 afterValue——用户输入不丢
      const reason = cancelReason;
      // doc 91-①：状态流转 + 审计**同一事务**（审计 append await，rejection 不丢；失败整体回滚）
      await deps.unitOfWork.transaction(async () => {
        const changes = deps.docRepo!.requisitions.updateStatus(docId, orgId, toStatus[action], action === 'confirm' ? confirmedQty : undefined);
        if (changes === 0) throw new DomainError('NOT_FOUND', `采购申请 ${docId} 更新 0 行（可能已被并发变更）。`, { field: 'reqId' });
        if (action === 'cancel' && reason !== '') {
          deps.docRepo!.requisitions.updateNote(docId, orgId, reason);
        }
        if (deps.auditRepo !== undefined) {
          await deps.auditRepo.append({
            auditId: deps.ids.next('AUD'), orgId, operator,
            objectType: 'purchase-requisition', objectId: docId,
            beforeValue: JSON.stringify({ status: row.status }),
            afterValue: JSON.stringify({ status: toStatus[action], action, confirmedQty, ...(reason !== '' ? { reason } : {}) }),
            occurredAt: new Date().toISOString(),
          });
        }
      });
      return { no: row.reqNo, status: toStatus[action], kind, id: docId };
    }
    const row = deps.docRepo!.productionOrders.findById(docId, orgId);
    if (!row) throw new DomainError('NOT_FOUND', `生产订单 ${docId} 不存在或不属于当前组织。`, { field: 'moId' });
    if (!fromMatrix[action].includes(row.status)) {
      throw new DomainError(
        'CONFLICT',
        `生产订单 ${row.moNo} 当前状态 ${row.status}，不能执行「${label[action]}」（四态无回退边）。`,
        { field: 'status', status: row.status },
      );
    }
    let completedQty: number | null = null;
    if (action === 'confirm') {
      // 批31 · P1-5：生产订单「确认」= **完工实绩登记**（completed_qty；与采购的数量确认语义分离）。
      // 缺省 = 全部完工；必须为正且不超过订单数量（超额完工拒绝）。
      // 撤销（cancel）不动 completed_qty——实绩记录保留（撤销不抹历史）。
      if (typeof body['completedQty'] === 'number') {
        const requested = body['completedQty'] as number;
        if (!Number.isFinite(requested) || requested <= 0) {
          throw new DomainError('VALIDATION_FAILED', `完工数量必须为正数（收到 ${String(requested)}）。`, { field: 'completedQty' });
        }
        if (requested > row.qty) {
          throw new DomainError(
            'VALIDATION_FAILED',
            `完工数量 ${String(requested)} 超过订单数量 ${String(row.qty)}（超额完工拒绝）。`,
            { field: 'completedQty', completedQty: requested, qty: row.qty },
          );
        }
        completedQty = requested;
      } else {
        completedQty = row.qty;
      }
    }
    // doc 91-①：状态流转 + 审计同一事务（await，rejection 不丢；失败整体回滚）
    await deps.unitOfWork.transaction(async () => {
      const changes = deps.docRepo!.productionOrders.updateStatus(
        docId,
        orgId,
        toStatus[action],
        action === 'confirm' ? completedQty : undefined,
      );
      if (changes === 0) throw new DomainError('NOT_FOUND', `生产订单 ${docId} 更新 0 行。`, { field: 'moId' });
      if (deps.auditRepo !== undefined) {
        await deps.auditRepo.append({
          auditId: deps.ids.next('AUD'), orgId, operator,
          objectType: 'production-order', objectId: docId,
          beforeValue: JSON.stringify({ status: row.status }),
          afterValue: JSON.stringify({
            status: toStatus[action],
            action,
            ...(completedQty === null ? {} : { completedQty }),
          }),
          occurredAt: new Date().toISOString(),
        });
      }
    });
    return { no: row.moNo, status: toStatus[action], kind, id: docId };
  };

  const readStatusFilter = (ctx: RequestContext): { status?: 'open' | 'confirmed' | 'closed' | 'cancelled' } | undefined => {
    const raw = ctx.query.get('status') ?? '';
    if (raw === '' || !['open', 'confirmed', 'closed', 'cancelled'].includes(raw)) return undefined;
    return { status: raw as 'open' | 'confirmed' | 'closed' | 'cancelled' };
  };

  router.get('/api/v1/demand/requisitions', async (ctx) => {
    const items = deps.docRepo!.requisitions.listByOrg(ctx.orgId, readStatusFilter(ctx));
    return { items, total: items.length };
  });
  router.get('/api/v1/production-orders', async (ctx) => {
    const items = deps.docRepo!.productionOrders.listByOrg(ctx.orgId, readStatusFilter(ctx));
    return { items, total: items.length };
  });
  router.post('/api/v1/demand/requisitions/{docId}:confirm', async (ctx) =>
    await applyDocAction('requisition', ctx.params.docId!, ctx.orgId, ctx.operator, 'confirm', (ctx.body ?? {}) as Record<string, unknown>));
  router.post('/api/v1/demand/requisitions/{docId}:close', async (ctx) =>
    await applyDocAction('requisition', ctx.params.docId!, ctx.orgId, ctx.operator, 'close', (ctx.body ?? {}) as Record<string, unknown>));
  router.post('/api/v1/demand/requisitions/{docId}:cancel', async (ctx) =>
    await applyDocAction('requisition', ctx.params.docId!, ctx.orgId, ctx.operator, 'cancel', (ctx.body ?? {}) as Record<string, unknown>));
  router.post('/api/v1/production-orders/{docId}:confirm', async (ctx) =>
    await applyDocAction('production', ctx.params.docId!, ctx.orgId, ctx.operator, 'confirm', (ctx.body ?? {}) as Record<string, unknown>));
  router.post('/api/v1/production-orders/{docId}:close', async (ctx) =>
    await applyDocAction('production', ctx.params.docId!, ctx.orgId, ctx.operator, 'close', (ctx.body ?? {}) as Record<string, unknown>));
  router.post('/api/v1/production-orders/{docId}:cancel', async (ctx) =>
    await applyDocAction('production', ctx.params.docId!, ctx.orgId, ctx.operator, 'cancel', (ctx.body ?? {}) as Record<string, unknown>));

  registerExcelImportRoutes(router, {
    materialRepo: deps.materialRepo,
    bomRepo: deps.bomRepo,
    supplierRepo: deps.supplierRepo,
    customerRepo: deps.customerRepo, // doc 79 · SO-4：销售订单导入的客户编码映射
    demandRepo: deps.demandRepo,
    ids: deps.ids,
    clock: deps.clock,
    // doc 57 · item 10：库存快照导入与手工录入口共用同一份落库依赖（同一用例、同一事务、同一守卫）
    snapshotRepo: deps.snapshotRepo,
    unitOfWork: deps.unitOfWork,
    hasher: deps.hasher,
    orgTimeZone: deps.orgTimeZone,
    requireWritable,
    ...(auditTrail === null ? {} : { audit: auditTrail }),
  });

  /* ───────────── AUTH-01 / AUTH-02 · 许可状态与激活 ───────────── */
  if (deps.licensing) {
    registerLicenseRoutes(router, {
      ...deps.licensing,
      ...(auditTrail === null ? {} : { audit: auditTrail }),
    });
  } else {
    // 未装配许可实现时的诚实默认（保持既有行为，不伪造「已激活」）
    router.get('/api/v1/license', () => deps.licenseStatus());
    router.get('/api/v1/license/events', async () => []);
  }

  /* ───────────── M3 · AI 建议与 MCP 六工具（docs/96） ───────────── */
  registerAiSuggestionRoutes(router, {
    usecase: deps.aiSuggestionRepo
      ? {
          aiSuggestionRepo: deps.aiSuggestionRepo,
          materialRepo: deps.materialRepo,
          demandRepo: deps.demandRepo,
          paramsRepo: deps.paramsRepo,
          planRepo: deps.planRepo,
          runRepo: deps.runRepo,
          auditRepo: deps.auditRepo,
          unitOfWork: deps.unitOfWork,
          ids: deps.ids,
          clock: deps.clock,
        }
      : null,
    resolveVerify: deps.resolveVerify,
  });
  registerMcpRoutes(router, {
    runDeps,
    mcpCallLogRepo: deps.mcpCallLogRepo,
    ids: deps.ids,
    clock: deps.clock,
    resolveVerify: deps.resolveVerify,
  });
  registerAgentRoutes(router, {
    runDeps,
    agentSessionRepo: deps.agentSessionRepo,
    agentMessageRepo: deps.agentMessageRepo,
    agentToolCallRepo: deps.agentToolCallRepo,
    agentApprovalRepo: deps.agentApprovalRepo,
    ...(deps.dischargeRepo === undefined ? {} : { dischargeRepo: deps.dischargeRepo }),
    ...(deps.erpOutboundRepo === undefined ? {} : { erpOutboundRepo: deps.erpOutboundRepo }),
    resolveVerify: deps.resolveVerify,
    ids: deps.ids,
    clock: deps.clock,
    audit: auditTrail,
    ...(deps.agentRuntimeOptions === undefined ? {} : { agentRuntimeOptions: deps.agentRuntimeOptions }),
  });

  /* ───────────── P-0x 占位 ───────────── */

  return router;
}

function serializeRun(task: {
  runId: string;
  orgId: string;
  snapshotNo: string;
  snapshotDate: string;
  inputHash: string;
  algorithmVersion: string;
  parameterVersion: string;
  stage: string;
  progress: number;
  errorMessage: string | null;
  inputContainsSampleData: boolean;
  startedAt: string;
  endedAt: string | null;
}) {
  return {
    runId: task.runId,
    orgId: task.orgId,
    snapshotNo: task.snapshotNo,
    snapshotDate: task.snapshotDate,
    inputHash: task.inputHash,
    algorithmVersion: task.algorithmVersion,
    parameterVersion: task.parameterVersion,
    stage: task.stage,
    progress: task.progress,
    errorMessage: task.errorMessage,
    inputContainsSampleData: task.inputContainsSampleData,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
  };
}

function serializeProgress(progress: SetupProgressState) {
  const steps: Record<string, { status: string; criteriaSummary: string | null }> = {};
  for (const [stepId, state] of progress.steps) {
    steps[stepId] = { status: state.status, criteriaSummary: state.criteriaSummary };
  }
  const current = progress.steps.get(progress.currentStep);
  return {
    orgId: progress.orgId,
    setupVersion: progress.setupVersion,
    phase: progress.phase === 'phase-1' ? 'phase-1' : 'phase-2',
    currentStep: progress.currentStep,
    stepStatus: current?.status ?? 'not-started',
    completionCriteria: current?.criteriaSummary ?? '',
    sampleDataLoaded: progress.sampleDataLoaded,
    startedAt: progress.startedAt,
    updatedAt: progress.updatedAt,
    completedAt: progress.completedAt,
    operatorId: progress.operator,
    steps,
  };
}

export type { RequestContext };
