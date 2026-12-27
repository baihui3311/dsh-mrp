# dsh-plugin-bhmrp-personal（AI MRP · DeepSeek Harness 插件 · 个人版）

BHMRP（MRP 线）的 **DeepSeek Harness 插件**：把 BHMRP personal server **原样作为子进程**拉起
（宿主 `ctx.subprocess`），并向 Harness 注册：

- **健康透传路由** `/api/v1/auth/status`（公开端点，免会话）；
- **只读工具 `bhmrp_demand_pool`**：读取需求池（MRP-12：冲销明细 + 需求订单）并渲染简表；
- **浏览器半侧边栏项**：宿主左栏「BHMRP」入口，点开满幅内嵌 MRP 界面（`/bhmrp/` 投影：
  静态托管 + `/bhmrp/api/*` 反代 + SPA 深链 fallback）。

BHMRP 本体零改动；插件零 npm 依赖（宿主服务按 Cordis 结构性类型消费）。

## 安装

```bash
dsh plugin --profile web add @bhmrp/dsh-plugin
```

（或本地路径：`dsh plugin --profile web add file:/path/to/bhmrp-opensource/tools/dsh-plugin`；
开发期 --patch 形态见下方「本地开发」。）

## 配置（patch/config）

| 键 | 缺省 | 说明 |
|---|---|---|
| `serverCommand` | 宿主 Node（直跑 TS 源，Node ≥22.6） | **绝对路径**（seam 的 resolveExecutable 拒绝含分隔符的相对路径）；如 `/…/node_modules/.bin/tsx` |
| `serverArgs` | `['apps/personal/server/main.ts']` | server 入口参数 |
| `baseUrl` | `http://127.0.0.1:5089` | server 基址（健康透传 + 工具出站 + `/bhmrp/api` 反代目标） |
| `token` | 无 | 可选：BHMRP 会话令牌（只进出站请求头 `x-session`） |
| `env` / `envFile` | 无 | 传给 server 子进程的环境变量（文件每行 `KEY=VALUE`）；**宿主剥除 KEY 形态父环境变量 ⇒ 必需 env 必须经此显式给** |
| `previewDist` | 插件内 `dist/preview` | MRP 界面静态托管目录（`MRP_API_BASE_URL=/bhmrp/api` 构建版） |

## ⚠️ 安全声明（D-A4）

- **DeepSeek Harness 是开发者预览且官方明示未接受安全审计**（SAFETY.zh.md 原文）；
- **BHMRP server 含 ERP 内网外呼与许可校验/机器指纹逻辑**；
- 宿主子进程环境剥除 `KEY|PASSWORD|SECRET|TOKEN` 形态的环境变量 ⇒
  `MRP_ERP_CREDENTIAL_KEY` 默认到不了 server，**ERP 适配器按 fail-closed 拒装配**
  （显式放行需在 `env` 选择性给出，责任在使用者）；
- ⇒ 建议**运行于沙箱外**，或使用者知悉上述风险后再开启。

## 发布前检查

`npm run gate:typecheck && npm test`（在本包所属仓根执行）。

## License

MIT
