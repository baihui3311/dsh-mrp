AI-MRP （DeepseekHarness插件）

中文为主（附英文短节）。AI MRP 是面向中小制造的**物料需求计划（MRP）**本地应用：
把一次运算算准——需求归集与冲销 → BOM 逐层展开 → 供需匹配 → 净需求与批量 → 计划订单与例外处置。
标准版（本仓形态）按**纯毛需求**口径运算：BOM 直接展开、不扣库存/在途；净需求为企业版能力
（库存/在途由接口对接客户现有系统拉取，本产品不内置库存模块）。

本仓是其 **DeepSeek Harness 插件（个人版）**（MIT 许可，`tools/dsh-plugin/`，整体子进程路线）：
本地 SQLite 存储、断网可算（ERP 适配器缺凭据时按 fail-closed 拒装配，核心运算离线可跑）、
单组织完整可运行——含 React 前端、Node HTTP 服务端与测试。
AI MRP 亦可脱离 Harness 独立运行（`npm run start` + `npm run dev`），两种形态同一套代码。

## English (short)

AI MRP is a local-first Material Requirements Planning (MRP) application for small
manufacturing. This repository ships its **DeepSeek Harness plugin (personal
edition)** (MIT licensed, `tools/dsh-plugin/`): local-first MRP on local SQLite,
offline-ready, single-org — plus the runnable app itself (React frontend, Node
HTTP server, local SQLite storage, and tests). See `ARCHITECTURE.md` for the
design overview.

## 能力一览

- **运算**：多级 BOM 展开与冲销、供需匹配、净需求与批量、计划订单生成
- **计划结果**：行动中心、五张详表、确认/下达、例外工作台、what-if 试算（零落库）
- **投放生成链**：已投放计划一键生成采购申请/生产订单（CGSQ/MO 自动编号、四态台账、双向追溯、`:close` 关单）
- **可满足性**：按需求行的可承诺量与最早可满足日（只读视图，同源同值）
- **逐单占用登记**：只追加台账，按快照重放可复算（先归档后清理，被引用快照永不清理）
- **库存快照**：手工录入与 Excel 导入（幂等键）、生成后不可修改、按额度归档清理（供应与库存模块属企业版能力，标准版导航不列该组、运算不读供应侧）
- **AI 助手**：规则助手与工具（确定性意图 MVP），写操作先经会话内审批
- **许可与多语言**：本地许可校验（只读降级）、简/繁/英三语、组织时区

## 范围（本仓是子集）

| 内容 | 状态 |
|---|---|
| `apps/personal`（服务端）、`apps/preview`（Web 装配）、`packages/*`、`screens` | ✅ 进仓 |
| 企业版应用、key 发放门户（key-portal）、滚动计划线 | ❌ 不在本仓（内部仓库） |
| PRD 文档、过程报告、验收证据 | ❌ 不在本仓 |

子集是**不完整的 BHMRP**：企业版能力（多组织、ERP 集成、开放接口等）的代码与
文档不在仓内；`packages/core` 里的许可判定仍按两版共用实现保留。此取舍经维护者确认。

## 快速开始

```bash
npm install
npm run typecheck   # 类型检查
npm test            # 全量测试（vitest）
npm run gate:deps   # 依赖方向门禁
npm run start       # 启动本地服务（默认 5089，首次运行自动初始化本地库）
npm run dev         # Web 前端（4318，开发模式）
```

首次使用：打开 `http://127.0.0.1:4318` 完成首账号创建与初始化引导。
数据保存在本机（本地 SQLite），可随时导出与备份。

## 目录结构

```
apps/personal/     # Node HTTP 服务端（会话/许可/业务路由/AI 助手）
apps/preview/      # Web 装配（路由、统一壳、各屏挂载）
packages/core/     # 领域模型与用例（纯函数优先）
packages/data/     # SQLite 仓储层与迁移
packages/server/   # 共享 HTTP 接入层（路由/守卫/审计/脱敏）
packages/ui/       # 界面基础组件与 i18n
packages/ui-shell/ # 统一应用壳（rail/顶栏/门禁）
packages/api-client/ # 类型化 API 客户端（SSE 支持）
screens/           # 业务屏（纯呈现层优先）
tools/             # 依赖方向门禁
```

## 许可与第三方

MIT —— 见 `LICENSE`。自有 vendor 组件库与传递依赖归属见根 `NOTICE`
（历史上一度引入的 affectUI Pro 付费组件已于 doc 69b 替换为**自研 MIT 组件**，
例外不再适用，登记保留供审计）。

## 已知安全限制

- **Excel 解析（xlsx 0.18.5）**：上游已知 Prototype Pollution 与 ReDoS 两项 high，
  **无上游修复版本**（官方已迁出 npm 发布渠道）；升级路径与风险由使用者评估，
  或替换解析库后重编。
- **react-router**：当前锁 6.x，audit 报 high（6.0.0–7.18.2 区间）；修复版 7.18.8
  存在但为 **breaking 升级**，需另批评估迁移。

## 配置与本地密钥

- 模型接入的可选密钥文件：仓库根 `.secrets.local`（`*.local` 已被 `.gitignore`
  覆盖，永不提交）；未配置时模型能力按服务端返回如实显示（不伪造可用）。
- ERP 凭据：环境变量 `MRP_ERP_CREDENTIAL_KEY`（32 字节 hex/base64），缺省**拒绝装配**。

## 发布前检查（四闸）

```bash
npm run gate:typecheck   # 类型检查（必须 exit 0）
npm test                 # 全量测试（必须 exit 0）
npx vite build --config apps/preview/vite.config.ts   # 构建（必须 exit 0）
npm run gate:deps        # 依赖方向门禁（必须 exit 0，豁免账本只减不增）
npm audit --omit=dev     # 已知漏洞概览（见「已知安全限制」）
```

## DeepSeek Harness 集成（`tools/dsh-plugin`）

把本仓 server 原样作为子进程接入 DeepSeek Harness（一切皆插件）：

- **agent 工具**：`bhmrp_demand_pool`（需求池冲销明细与需求订单，只读）；
- **健康透传**：`/api/v1/auth/status`；
- **webApp 入口**：`/bhmrp/`（MRP 界面静态投影，`/bhmrp/api` 反代插件子进程）；
- **本地装载**（三条命令）：

```bash
cd bhmrp-opensource
npx @deepseek-ai/dsh web --patch ./tools/dsh-plugin/cordis.patch.yml
# 浏览器打开 http://127.0.0.1:3080/bhmrp/
```

远端主机部署与远端仓名见 `REMOTE_SETUP.md`；插件 config 键与数据落位见
`tools/dsh-plugin/README.md`。

> ⚠️ **安全声明**：DeepSeek Harness 为开发者预览、官方明示未接受安全审计；
> BHMRP server 含 ERP 内网外呼与许可校验逻辑，且宿主子进程环境会剥除
> `KEY|PASSWORD|SECRET|TOKEN` 形态环境变量（ERP 凭据默认不可达，按 fail-closed
> 拒装配）。建议运行于沙箱外，或知悉风险后开启。数据落位维持 BHMRP 现路径
> （不随 Harness profile 迁移）。

## 分发提示

对外发布请用 `git archive`（或全新 `git clone`）从**提交内容**生成压缩包，
不要直接拷贝工作目录 —— 工作目录可能存在被 gitignore 的本地文件（如
`.secrets.local`、运行时数据库）。
