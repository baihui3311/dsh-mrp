/**
 * MRP 线界面预览入口（4318）。
 *
 * **docs/89 · C-11：头注释订正**（此前称服务端与数据表「尚未建成」，与实盘矛盾，会误导后续成员）：
 *  - 服务端**已建立**：`packages/server` 有 30 条真实路由（真实仓储读写），
 *    `packages/data` 有 11 个迁移（21 张 PRD 业务表 + 9 张补充表 + 许可表），
 *    `packages/core` 有运算引擎 6 个算法文件（netRequirement / lotSizing / backwardSchedule /
 *    explode / kitting / requirementGrid）与 `runMrp` 六阶段编排；
 *  - 因此本入口**不再**假定「所有接口调用都会以 `ApiUnavailableError` 失败」：
 *    服务可达时读到的是真实数据，服务不可达时仍按 `ApiUnavailableError` 渲染**诚实空态**；
 *  - 这里**不注入任何假数据**（界面阶段的口径不变）。
 */
import { useEffect, useMemo, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  createActivationApi,
  createApiClient,
  apiBaseUrlFromEnv,
  downloadWithSession,
  createAuthApi,
  createLicenseApi,
  createLicenseFileApi,
  createPlansApi,
  createRunsApi,
  createSetupApi,
  /* docs/91 · M2 · 决策 4：组织清单与「切换当前组织」（服务端 orgs.ts:91 / :212 已就位） */
  createOrgsApi,
  createAgentApi,
  type LicenseStatusResponse,
  type OrgRow,
  type PlanTabKey,
  type SessionInfo,
} from '@mrp/api-client';
import { AlertDialog, businessErrorMessage } from '@mrp/ui';
import { OnboardingWizardDialog } from './OnboardingWizardDialog';
import { useHomeSummary } from './useHomeSummary';
// prop-omitted-ok: MrpShell.onOpenSetup 批33 · 任务 1：独立引导页退役——App 不传该 prop，
// 壳上的引导入口按钮恒 disabled（个人引导改走总览弹窗向导 OnboardingWizardDialog）。
import { buildOrgContext } from './orgContext';
import { CurrentPlansRoute, PlansOrgIdContext } from './CurrentPlansRoute';
import {
  applyTheme,
  installUnauthorizedRedirect,
  logoutAndRedirect,
  nextTheme,
  purgeSampleAfterConfirm,
  readTheme,
  type ThemeName,
} from './routeActions';
import { AGENT_ENTRY_PATH, agentSessionIdFromPath, agentSessionPath } from './agentRouting';
// 版本口径从许可快照派生（docs/60），不再用写死常量
import {
  deriveEdition,
  derivePlanExecutionEntitlement,
  licenseEdition,
  parseEditionOverride,
  type EditionState,
} from './edition';
import {
  AUTH01Activate,
  AUTH02LicenseStatus,
  AUTH03Transfer,
  AUTH04LicenseImport,
  MRP01Login,
  MRP01Setup,

  MRP03Runs,
  MRP04Plans,
  MRP06Materials,
  MRP07Bom,
  MRP08Partners,
  MRP09Calendar,
  MRP10Forecasts,
  MRP11OrderEntry,
  MRP11SalesOrders,
  MRP12DemandPool,
  MRP15bRequisitions,
  MRP16ProductionOrders,
  MRP13Inventory,
  MRP14SupplyBatch,
  MRP15AISuggestions,
  MRP16Mcp,
  MRP17ErpAdapter,
  MRP18OpenApi,
  MRP19Organization,
  MRP20Locale,
  MRP21Users,
  MRP22Audit,
  MRP23License,
  LicenseReadOnlyProvider,
  buildMrpNavItems,
  AgentWorkspace,
} from '@mrp/screens';
/*
 * S02 统一壳（21-S02统一壳迁移方案.md 第 1 批装配、第 2 批收口）：本入口是 `@mrp/ui-shell` 的装配点。
 * 导航数据仍由 `buildMrpNavItems()` 产出（壳只换渲染形态，不换数据源）。
 *
 * **旧壳已退出装配路径（2026-12-16 收口批）**：本入口**只有 `MrpShell` 一档，不存在回退分支**——
 * 既没有 `MRP05AppShell`（`screens/src/mrp/`）也没有 `AppShell`（`packages/ui/src/components/`）的
 * import / JSX / 懒加载。两份旧壳源码按 docs/88「代码与样式不删」条款**保留在仓内**（该条款已加
 * 追加标注，见 `30-output/plan/mrp-dual-edition/21-S02统一壳迁移方案.md` §旧壳收口），
 * 但不再被任何装配点引用；要回退顶栏形态请走用户裁决，不要顺手把旧壳接回来。
 */
import { MrpShell } from '@mrp/ui-shell';

// docs/71：下载走 `downloadWithSession`（默认 baseUrl 即 5089，且带会话头），不再需要裸 API_BASE
// docs/89 · C-3/C-12：接口地址可由环境变量注入（`MRP_API_BASE_URL`；浏览器侧由 vite 的 `envPrefix`
// 暴露到 `import.meta.env`，Node 侧读真实 env）；**缺省仍是 5089，当前运行行为不变**。
const client = createApiClient({ baseUrl: apiBaseUrlFromEnv() });
const authApi = createAuthApi(client);
const licenseApi = createLicenseApi(client);
const activationApi = createActivationApi(client);
const licenseFileApi = createLicenseFileApi(client);
const setupApi = createSetupApi(client);
const runsApi = createRunsApi(client);
const plansApi = createPlansApi(client);
const orgsApi = createOrgsApi(client);
const agentApi = createAgentApi(client);

/* item 27 · X-01：未登录访问业务屏时，api-client 的所有 401 走同一处跳 /login（不逐屏重复实现；
 * 登录页/公开激活页不跳，避免循环；KPT 与滚动线不注册该处理器，不受影响）。 */
installUnauthorizedRedirect();

/** AUTH 四屏不进主导航（IA 规范 §2.1），由装配层给壳提供面包屑静态标题，避免顶栏裸显 URL（docs/95 增量） */
const AUTH_ROUTE_TITLES: Readonly<Record<string, string>> = {
  '/activate': 'key 激活与续期',
  '/license/status': '许可状态',
  '/license/transfer': '换机申请',
  '/license/import': '许可文件导入与校验',
};

/*
 * **docs/91 · M2 · 决策 4（用户已裁决采纳）：`const ORG_ID = 'default'` 已删除。**
 *
 * 此前外壳把组织标识写死成常量 `'default'`，并把它喂给 `MRP02Setup` / `MRP03Runs` /
 * 引导进度 / 清除示例数据四处 —— 与「组织切换」直接冲突：
 * 服务端 `ctx.orgId` 一律取自会话（`sessionResolver`），前端常量既切不动数据范围，
 * 又会让界面显示的组织与库里实际读的组织对不上。
 *
 * 现在的口径：组织标识**由会话派生**（`Shell` 里的 `orgId`，见 `buildOrgContext`），
 * 切换入口在外壳（`orgContext` → `@mrp/ui` 的 `OrgContextBadge` 下拉），
 * 切换动作打 `POST /api/v1/session/org`（闸门：越界 403 / 不存在 404 / 停用 409）。
 * **不得再引入任何前端组织常量**（机检 `orgSwitchWiring.test.ts` 钉住）。
 */

/**
 * 版本口径**从许可快照派生**（docs/60），不再是写死的常量。
 *
 * 来源：`GET /api/v1/license` 的 `verify.edition`（服务端 `licensing.ts:281` 已经暴露，
 * 与 AUTH-02 屏显示版本用的同一个字段）。取不到（未登录 / 服务不可达 / 未激活）时
 * `edition=null`，按 `editionGate` 的既定口径**不门禁**——宁可让人看到一次诚实空态，
 * 也不要把可用功能误关；真正能不能用由服务端说了算。
 *
 * 演示覆盖：`?demoEdition=personal|enterprise`，仅影响界面，且界面上必须写明「演示覆盖」，
 * 不会给任何服务端权限（覆盖值不参与任何请求）。
 */
/**
 * 许可快照的**唯一取数点**（docs/90 · O4）。
 *
 * 改造前 `Shell` 的 `verify` 写死 `null`，决策 6 的三态里外壳永远只有「未知」，
 * 「许可正常」分支在真实运行里**不可达**；而 `useEditionState` 自己又取了一次
 * `/api/v1/license`，直接复用同一 hook 会变成两次请求。
 *
 * 这里把请求收进模块级 Promise：
 *  - 同一进程内只发**一次** `GET /api/v1/license`（版本派生与外壳徽标共用同一份快照）；
 *  - 取不到（未登录 / 服务不可达 / 尚未激活）时 resolve 成 `null`，**不伪造**许可，
 *    外壳按决策 6 的「未知」渲染（既不渲染门禁、也不渲染「正常」徽标）。
 */
let licenseSnapshotRequest: Promise<LicenseStatusResponse | null> | null = null;

function loadLicenseSnapshot(): Promise<LicenseStatusResponse | null> {
  licenseSnapshotRequest ??= licenseApi
    .getStatus()
    .then(
      (status) => status,
      () => null,
    );
  return licenseSnapshotRequest;
}

/** 订阅唯一快照（多个消费点各挂各的 effect，请求仍只有一份） */
function useLicenseSnapshot(): LicenseStatusResponse | null {
  const [snapshot, setSnapshot] = useState<LicenseStatusResponse | null>(null);
  useEffect(() => {
    let alive = true;
    void loadLicenseSnapshot().then((status) => {
      if (alive) setSnapshot(status);
    });
    return () => {
      alive = false;
    };
  }, []);
  return snapshot;
}

function useEditionState(): EditionState {
  const [searchParams] = useSearchParams();
  const snapshot = useLicenseSnapshot();
  return deriveEdition(licenseEdition(snapshot), parseEditionOverride(`?${searchParams.toString()}`));
}

/**
 * 会话权限位（MRP-04 的动作显隐用）。
 *
 * **取 `/api/v1/session` 返回的 `permissions`，界面不从角色名自算** ——
 * 角色→权限的矩阵只在 `@mrp/core` 有一份，前后端同口径；
 * 会话读不到（未登录 / 服务不可达）时按「无权限」处理：动作按钮不渲染，
 * 页内保留说明文案，不把入口摆出来再让人吃 403。
 */
function useSessionPermissions(): readonly string[] {
  const [permissions, setPermissions] = useState<readonly string[]>([]);
  useEffect(() => {
    let alive = true;
    authApi
      .session()
      .then((s) => {
        if (alive) setPermissions((s as unknown as SessionInfo).permissions ?? []);
      })
      .catch(() => {
        if (alive) setPermissions([]);
      });
    return () => {
      alive = false;
    };
  }, []);
  return permissions;
}

function RunPlansRoute({
  editionState,
  runId,
}: {
  readonly editionState: EditionState;
  /** 真实运算编号（非 `current` 字面量；由 PlansRoute 分支后传入） */
  readonly runId: string;
}) {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as PlanTabKey | null) ?? undefined;
  const permissions = useSessionPermissions();
  const verify = useLicenseSnapshot()?.verify ?? null;
  // docs/95 增量：override 按覆盖档位标准档案派生；license 按真实快照 hasFeature 诚实判定；unknown 不误关
  const hasPlanExecution = derivePlanExecutionEntitlement(editionState, verify);
  return (
    <MRP04Plans
      runId={runId}
      plansApi={plansApi}
      isApprover={permissions.includes('confirm-plan')}
      permissions={permissions}
      hasPlanExecution={hasPlanExecution}
      tab={tab}
      onTabChange={(next) => setParams({ tab: next })}
    />
  );
}

function PlansRoute({ editionState }: { readonly editionState: EditionState }) {
  const { runId = 'current' } = useParams();
  /*
   * item 34：`/runs/current/plans` 不再把字面 `current` 喂给 `MRP04Plans`（服务端按 run_id 精确查，
   * `current` 解析不到任何计划）。先经 CurrentPlansRoute 解析「最新已完成运算」并 replace 重定向；
   * 非 `current` 的真实 runId 深链行为不变：直接渲染计划结果，不额外发 run 列表请求。
   */
  if (runId === 'current') {
    return <CurrentPlansRoute runsApi={runsApi} />;
  }
  return <RunPlansRoute editionState={editionState} runId={runId} />;
}

/**
 * 批30 · B-05：录入页路由壳——从查询串取原行标识传给录入页（刷新编辑链接仍显原行）。
 * `?lineId=` 缺省 = 新建；装配层负责解析查询串，屏组件保持 prop 契约（不直接碰路由 hook 之外的东西）。
 */
function OrderEntryRoute({ permissions }: { readonly permissions?: readonly string[] }) {
  const [searchParams] = useSearchParams();
  const lineId = searchParams.get('lineId');
  return <MRP11OrderEntry permissions={permissions} lineId={lineId} />;
}

function Shell({ editionState }: { readonly editionState: EditionState }) {
  const [orgSession, setOrgSession] = useState<SessionInfo | null>(null);
  // docs/80：主题持久化（<html data-theme> + localStorage['mrp.theme']）与示例数据标记
  const [theme, setTheme] = useState<ThemeName>(() => readTheme());
  const [sampleDataLoaded, setSampleDataLoaded] = useState(false);
  /* item 27 · E：引导未完成常驻条（由 setupApi.getProgress() 派生；取不到不误报，缺省 false） */
  /* item 27 · F：清除示例数据改为统一 AlertDialog（不再使用原生 window.confirm） */
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);
  /* ── 决策 4：组织上下文（会话派生 + 可见组织清单 + 切换动作） ── */
  // 可见组织清单（切换下拉的选项来源）；取不到 → 空数组 → 外壳降级为只读展示，**不伪造选项**
  const [orgRows, setOrgRows] = useState<readonly OrgRow[]>([]);
  const [orgSwitchBusy, setOrgSwitchBusy] = useState(false);
  const [orgSwitchError, setOrgSwitchError] = useState<string | null>(null);

  /**
   * 切换当前组织（决策 4）。
   * **以服务端回包为准**：`POST /api/v1/session/org` 返回的 `currentOrgId` 才是真的切过去了；
   * 失败（越界 403 / 不存在 404 / 停用 409 / 网络不可达）时**不把本地状态改成目标组织**，
   * 只把服务端提示诚实回显到外壳，避免「下拉显示已切换、数据还是旧组织」的错位。
   */
  const handleOrgSwitch = (next: string): void => {
    if (orgSwitchBusy) return;
    setOrgSwitchBusy(true);
    setOrgSwitchError(null);
    void orgsApi
      .switchOrg(next)
      .then((r) => {
        setOrgSession((s) => (s ? { ...s, orgId: r.currentOrgId } : s));
      })
      .catch((err: unknown) => {
        setOrgSwitchError(businessErrorMessage(err, '组织切换失败，请稍后重试；若持续失败请联系管理员。'));
      })
      .then(() => {
        setOrgSwitchBusy(false);
      });
  };

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // P-02：拉真实会话，拿到当前组织与组织时区；失败保持诚实空态
  useEffect(() => {
    authApi
      .session()
      .then((s) => setOrgSession(s as unknown as SessionInfo))
      .catch(() => setOrgSession(null));
  }, []);

  /*
   * 当前组织**只从会话派生**（决策 4）。会话未到达 / 不可达时为 `null`：
   * 此时**不发**任何带组织标识的请求，也不回落成写死的常量 ——
   * 宁可让界面显示「组织未知」，也不要让人以为在读某个默认组织的数据。
   */
  const { orgId, view: orgContext } = useMemo(
    () =>
      buildOrgContext({
        session: orgSession ? { orgId: orgSession.orgId } : null,
        orgs: orgRows,
        busy: orgSwitchBusy,
        error: orgSwitchError,
        onChange: handleOrgSwitch,
      }),
    /*
     * `handleOrgSwitch` 本身不入依赖（每次渲染都是新函数，入依赖会让 memo 恒失效）；
     * 它闭包捕获的四个值（`orgSession` / `orgRows` / `orgSwitchBusy` / `orgSwitchError`）
     * **全在下面的依赖里**，因此 memo 重算时拿到的一定是最新闭包，不会拿着旧 busy 去重入。
     */
    [orgSession, orgRows, orgSwitchBusy, orgSwitchError],
  );

  // 引导进度按**当前组织**取；组织变了要重取（决策 4「切换后查询与运算重新绑定」）
  useEffect(() => {
    if (orgId === null) {
      setSampleDataLoaded(false);
      return;
    }
    let alive = true;
    setupApi
      .getProgress(orgId)
      .then((p) => {
        if (!alive) return;
        setSampleDataLoaded(p.sampleDataLoaded === true);
        // 批33 · 任务 1：独立引导页退役——引导常驻横幅随之撤除（组织就绪仍由本取数驱动
        // sampleDataLoaded；个人引导改走 /setup/progress/user 弹窗向导，底层校验/清理保护不删）
      })
      .catch(() => {
        if (alive) {
          setSampleDataLoaded(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [orgId]);

  // 可见组织清单：会话组织变化后重取，保证「当前项」在选项里能对上号
  useEffect(() => {
    let alive = true;
    orgsApi
      .listOrgs()
      .then((r) => {
        if (alive) setOrgRows(r.items);
      })
      .catch(() => {
        if (alive) setOrgRows([]);
      });
    return () => {
      alive = false;
    };
  }, [orgSession?.orgId]);

  const location = useLocation();
  const navigate = useNavigate();
  // docs/98 · item 28：展示层时区统一取会话 `timeZone`（组织清单同组织 `timezone` 兜底，取不到传 null 由 `@mrp/ui` 回退）
  const activeOrgTimeZone =
    orgSession?.timeZone ?? orgRows.find((o) => o.organizationId === orgId)?.timezone ?? null;
  // docs/90 · O4：外壳许可徽标吃**真实快照**（与版本派生共用同一份请求）。
  // 取不到时传 `null` → `shellStateOf` 归一为「未知」，不伪造「正常」（决策 6）
  const licenseSnapshot = useLicenseSnapshot();
  // 版本口径来自许可快照（docs/60）：个人版会把 5.9 两屏置灰，企业版正常可用
  const navItems = useMemo(
    () => buildMrpNavItems({ edition: editionState.edition, currentPath: location.pathname, permissions: orgSession?.permissions }),
    [location.pathname, editionState.edition],
  );
  const routeSessionId = agentSessionIdFromPath(location.pathname);
  /** 登出：先请服务端（删会话行 + api-client 清本地令牌），再跳登录页（docs/80；doc 68 起壳与助手页共用这一份） */
  const handleLogout = (): void => {
    void logoutAndRedirect(authApi, (to) => window.location.assign(to)).then(() => setOrgSession(null));
  };

  /**
   * doc 68 · Agent 页 S02 对齐批：**助手路由不再绕过统一壳**。
   *
   * 改造前这里是「`isAgentRoute` 为真就直接渲染助手页、否则才挂壳」的两档分支：
   * 助手页由 `screens/src/agent/AgentShell.tsx` 自成一档壳（文字侧栏 + 自有顶栏），
   * 于是与其余 27 屏、与 S02 参照（图标 rail + 顶栏搜索/组织/时区/主题/账号 + 居中 composer + chips + 四卡）
   * 完全不同形 —— 这正是用户双截图投诉「一点也不像」的根因。
   * 现在只有一档 `MrpShell`，助手页作为**路由内容**挂在壳里（`/` 与 `/agent/sessions/:sessionId`），
   * `AgentShell` 退出装配路径（`apps/preview/test/sideWiring.test.ts` 机检 0 绕过）。
   */
  const homeSummary = useHomeSummary();
  const agentElement = (
    <AgentWorkspace
      agentApi={agentApi}
      runsApi={runsApi}
      plansApi={plansApi}
      sessionId={routeSessionId}
      orgId={orgId}
      orgContext={orgContext}
      orgName={orgContext?.orgName ?? null}
      sessionInfo={orgSession}
      licenseVerify={licenseSnapshot?.verify ?? null}
      timeZone={activeOrgTimeZone}
      onNavigate={(to) => navigate(to)}
      homeSummary={homeSummary}
      onOpenSession={(sessionId) => navigate(agentSessionPath(sessionId))}
      onNewSession={() => navigate(AGENT_ENTRY_PATH)}
    />
  );

  return (
    <>
    <MrpShell
      navItems={navItems}
      session={orgSession}
      /* 决策 4：外壳「组织」位置 = 会话派生的组织 + 切换下拉（单组织自动降级为只读徽标） */
      orgContext={orgContext}
      verify={licenseSnapshot?.verify ?? null}
      editionNotice={editionState.notice}
      runContext={null}
      health={null}
      /*
       * docs/88（2026-12-10 用户撤销胶囊顶栏）：MRP 线形态 = 左侧栏（264 常驻 + PRD 分组）。
       * 旧壳用 `layout="side"` 表达（漏传会静默回顶栏，故有机检钉住）；
       * 新壳 `@mrp/ui-shell` **只有侧栏一档、不提供 layout prop**，「默认侧栏」由类型保证 ——
       * 「漏传 layout → 静默回顶栏」这个缺陷类在新壳上**结构上不存在**（sideWiring.test.ts 钉住）。
       * 顶栏胶囊模式随壳迁移**退出装配路径**（2026-12-16 收口批；旧壳源码按 docs/88 追加标注保留、不再接线）。
       * 主题状态此前没传进壳（图标恒显「切换到暗色主题」）→ 这里接上，图标随实际主题走。
       */
      currentPath={location.pathname}
      routeTitles={AUTH_ROUTE_TITLES}
      /*
       * doc 71 · 用户裁决：时区位**全线化**（S02 照搬；此前 doc 68 只在助手路由传值是过渡形态）。
       * 值仍是同一份单权威 `activeOrgTimeZone`（会话 timeZone → 组织 timezone 兜底），不新造状态；
       * 读不到传 null ⇒ 壳整位不渲染，不写「时区 未知」占位。业务屏顶栏因此多一枚只读徽标，
       * 属本轮预期变化，已随附录 D 助手节同批升 V2.25 登记（`apps/preview/test/railNarrowWiring.test.ts` 钉住全线在场）。
       */
      timezoneLabel={activeOrgTimeZone}
      onOpenLocale={() => navigate('/settings/locale')}
      theme={theme}
      onNavigate={(to) => navigate(to)}
      onOpenLicense={() => navigate('/license/status')}
      onRequestTransfer={() => navigate('/license/transfer')}
      onToggleTheme={() => setTheme((t) => nextTheme(t))}
      onLogout={handleLogout}
      onPurgeSample={() => {
        // 组织未知（会话还没到 / 不可达）时**不发**清除请求：宁可什么都不做，也不要清错组织
        if (orgId === null) return;
        // docs/80 + item 27：破坏性动作走统一 AlertDialog（危险确认），不再使用原生 window.confirm
        setPurgeError(null);
        setPurgeConfirmOpen(true);
      }}
      sampleDataLoaded={sampleDataLoaded}
    >
      {/*
        决策 4「切换后查询与运算重新绑定」：`key={orgId}` 让组织一变就**重挂整棵子树**，
        各屏的 `useResource` 依赖里都带 `orgId`，重挂即重取 —— 不会出现
        「外壳显示已切到 B 组织、页面里还是 A 组织的旧数据」这种看不出来的错位。
        组织切换是低频动作，重挂代价可接受；`orgId` 为 `null`（会话未到达）时用固定占位键，
        会话到达后自然重挂一次。
      */}
      <LicenseReadOnlyProvider value={licenseSnapshot?.verify?.readOnly === true}>
      <PlansOrgIdContext.Provider value={orgId ?? ''}>
      <Routes key={orgId ?? 'org-unknown'}>
        {/*
          屏上的 `orgId` 只用于**展示与查询串**；服务端一律以会话里的组织为准
          （`ctx.orgId` 由 `sessionResolver` 派生，不信任前端传值），因此会话未到达时传空串
          不会读到别的组织数据 —— 但界面也不会再假装自己知道组织是哪个。
        */}
        {/* doc 68：默认入口与会话中都在壳内（rail 的「AI 助手」项由 buildMrpNavItems 提供） */}
        <Route path="/" element={agentElement} />
        <Route path="/agent/sessions/:sessionId" element={agentElement} />
        {/* 批33 · 任务 1：独立引导页退役——旧书签回 AI 总览（向导在总览弹；首账号创建走 /setup-account 保留） */}
        <Route path="/setup" element={<Navigate to="/" replace />} />
        <Route
          path="/runs"
          element={<MRP03Runs orgId={orgId ?? ''} runsApi={runsApi} canSaveParameters={false} />}
        />
        {/* item 26 主数据维护面 9 屏：按会话权限位渲染写入口（write-masterdata / write-demand / write-supply） */}
        <Route path="/master/materials" element={<MRP06Materials permissions={orgSession?.permissions} />} />
        <Route path="/master/bom" element={<MRP07Bom permissions={orgSession?.permissions} />} />
        <Route path="/master/partners" element={<MRP08Partners permissions={orgSession?.permissions} />} />
        <Route path="/master/calendar" element={<MRP09Calendar permissions={orgSession?.permissions} />} />
        <Route path="/demand/forecasts" element={<MRP10Forecasts permissions={orgSession?.permissions} />} />
        {/* 批30 · B-05：列表接 onNavigate（宿主统一走 App 的 navigate 兜底）；录入页从查询串取 lineId */}
        <Route
          path="/demand/orders"
          element={
            <MRP11SalesOrders
              permissions={orgSession?.permissions}
              onNavigate={(to) => navigate(to)}
              orgName={orgContext?.orgName ?? null}
            />
          }
        />
        <Route path="/demand/orders/new" element={<OrderEntryRoute permissions={orgSession?.permissions} />} />
        <Route path="/demand/pool" element={<MRP12DemandPool timeZone={activeOrgTimeZone} permissions={orgSession?.permissions} onNavigate={(to) => navigate(to)} />} />
        <Route path="/demand/requisitions" element={<MRP15bRequisitions permissions={orgSession?.permissions} onNavigate={(to) => navigate(to)} />} />
        <Route path="/production-orders" element={<MRP16ProductionOrders permissions={orgSession?.permissions} onNavigate={(to) => navigate(to)} />} />
        {/* 批8（doc 98）：供应与库存两屏标准版（personal 档）菜单撤入口，路由保留（直链不 404）；personal 时屏头口径提示（文案与 PRD V2.29 同源） */}
        <Route
          path="/supply/inventory"
          element={
            <MRP13Inventory
              permissions={orgSession?.permissions}
              timeZone={activeOrgTimeZone}
              edition={editionState.edition}
            />
          }
        />
        <Route
          path="/supply/batches"
          element={
            <MRP14SupplyBatch
              permissions={orgSession?.permissions}
              timeZone={activeOrgTimeZone}
              edition={editionState.edition}
            />
          }
        />
        {/* docs/98 · item 28：MRP-15 接会话权限位、plan-execution 功能位三态、许可只读态与组织时区 */}
        <Route
          path="/ai/suggestions"
          element={
            <MRP15AISuggestions
              permissions={orgSession?.permissions}
              hasPlanExecution={derivePlanExecutionEntitlement(editionState, licenseSnapshot?.verify ?? null)}
              readOnly={licenseSnapshot?.verify?.readOnly === true}
              timeZone={activeOrgTimeZone}
              onNavigate={(to) => navigate(to)}
            />
          }
        />
        {/* docs/98 · item 28：MRP-16 接版本（标准版边界提示）、会话权限位（manage-orgs 清理入口）、只读态与时区 */}
        <Route
          path="/ai/mcp"
          element={
            <MRP16Mcp
              edition={editionState.edition}
              permissions={orgSession?.permissions}
              readOnly={licenseSnapshot?.verify?.readOnly === true}
              timeZone={activeOrgTimeZone}
            />
          }
        />
        {/* 5.9 集成两屏属企业版：个人版由屏内版本门禁置灰并停止取数（docs/58） */}
        {/* docs/83：MRP-17 的写入口按 `manage-integration` 权限位判定，必须把 permissions 传下去；
            此前只传 edition → `permissions?.includes(...) === true` 恒 false → 企业版写表单永不渲染 */}
        <Route
          path="/integration/erp"
          element={<MRP17ErpAdapter edition={editionState.edition} permissions={orgSession?.permissions} />}
        />
        <Route path="/integration/api" element={<MRP18OpenApi edition={editionState.edition} />} />
        <Route path="/settings/organizations" element={<MRP19Organization permissions={orgSession?.permissions} />} />
        <Route path="/settings/locale" element={<MRP20Locale />} />
        <Route path="/settings/users" element={<MRP21Users permissions={orgSession?.permissions} />} />
        <Route path="/settings/audit" element={<MRP22Audit />} />
        <Route path="/settings/license" element={<MRP23License timeZone={activeOrgTimeZone} />} />
        <Route path="/runs/:runId/plans" element={<PlansRoute editionState={editionState} />} />
        <Route
          path="/activate"
          element={
            /* docs/83：换机入口按钮的渲染条件同时要求「码是 MACHINE_LIMIT_EXCEEDED」且「传了回调」，
               此前未传 → PRD §1.4.1 要求的换机入口永不出现（换机是降级后自助恢复通道之一） */
            <AUTH01Activate
              activationApi={activationApi}
              licenseApi={licenseApi}
              edition={editionState.edition}
              onRequestTransfer={() => navigate('/license/transfer')}
            />
          }
        />
        <Route
          path="/license/status"
          element={
            <AUTH02LicenseStatus
              licenseApi={licenseApi}
              edition={editionState.edition}
              timeZone={activeOrgTimeZone}
              /* 鉴权四屏不进顶栏主导航（IA 规范 §2.1）：由徽标进本页，再从本页下钻 */
              drillDown={[
                { label: 'key 激活与续期', to: '/activate' },
                { label: '换机申请', to: '/license/transfer' },
                { label: '许可文件导入与校验', to: '/license/import' },
              ]}
              onNavigate={(to) => navigate(to)}
              onExport={() => {
                // P1-1：真实下载导出文件（只读降级态下同样可用）
                // docs/71：服务端只认 `x-session` 头后，window.open（带不了自定义头）必 401；
                // 改走 fetch + Blob——令牌不进 URL，不落浏览器历史 / 服务端日志
                void downloadWithSession('/api/v1/export?table=plan_order&format=csv', 'plan_order.csv');
              }}
              onBackup={() => {
                void downloadWithSession('/api/v1/backup', 'mrp-backup.db');
              }}
            />
          }
        />
        <Route
          path="/license/transfer"
          element={
            <AUTH03Transfer
              activationApi={activationApi}
              licenseApi={licenseApi}
              edition={editionState.edition}
            />
          }
        />
        <Route
          path="/license/import"
          element={
            <AUTH04LicenseImport
              licenseFileApi={licenseFileApi}
              loadedByAccountId="preview"
              edition={editionState.edition}
            />
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </PlansOrgIdContext.Provider>
      </LicenseReadOnlyProvider>
    </MrpShell>

    {/*
      item 27 · F：清除示例数据确认弹窗（统一 AlertDialog danger）。确认后才发请求；
      失败保持弹窗打开并显示真实错误（不吞错）；取消/Esc 关闭。
    */}
    <AlertDialog
      open={purgeConfirmOpen}
      onOpenChange={(next) => {
        if (!next) {
          setPurgeConfirmOpen(false);
          setPurgeError(null);
        }
      }}
      title="确认清除示例数据？"
      description="示例行会被删除且不可恢复；依赖示例数据的运算结果会标注「输入含示例数据」。"
      confirmLabel="确认清除"
      cancelLabel="取消"
      danger
      onCancel={() => {
        setPurgeConfirmOpen(false);
        setPurgeError(null);
      }}
      onConfirm={async () => {
        if (orgId === null) return;
        setPurgeError(null);
        try {
          const purged = await purgeSampleAfterConfirm(setupApi, orgId, () => true);
          if (purged) setSampleDataLoaded(false);
        } catch (error) {
          // 保持弹窗打开并显示失败原因（AlertDialog：onConfirm 抛错不会自动关闭）
          setPurgeError(businessErrorMessage(error, '清除示例数据失败，请稍后重试。'));
          throw error;
        }
      }}
    >
      {purgeError ? (
        <p role="alert" style={{ margin: 0, color: 'var(--aui-danger)' }}>
          {purgeError}
        </p>
      ) : null}
    </AlertDialog>
      {/* 批33 · 任务 2：首页插画弹窗向导（未开始才弹；关闭后不再打扰；组织就绪由组织级接口单独管） */}
      <OnboardingWizardDialog onClose={() => undefined} />
    </>
  );
}

export function App() {
  // 只取一次许可快照，Shell 与登录页共用同一份派生结果（避免重复请求 /api/v1/license）
  const editionState = useEditionState();
  return (
    <Routes>
      {/* MRP-01 登录页不套外壳 */}
      <Route
        path="/login"
        element={
          <MRP01Login
            authApi={authApi}
            edition={editionState.edition ?? undefined}
            onAuthenticated={() => {
              window.location.assign('/');
            }}
            onRequireActivation={() => {
              window.location.assign('/activate');
            }}
            onGoSetup={() => {
              window.location.assign('/setup');
            }}
          />
        }
      />
      <Route path="/setup-account" element={<MRP01Setup authApi={authApi} />} />
      <Route path="/*" element={<Shell editionState={editionState} />} />
    </Routes>
  );
}
