# BHMRP · DeepSeek Harness 插件（路线 A · 整体子进程）

把 **BHMRP personal server 原样作为子进程**拉起（宿主 `ctx.subprocess`），
并向 Harness 注册：健康透传路由 `/api/v1/auth/status` + 只读工具
`bhmrp_demand_pool`（需求池冲销明细与需求订单）。BHMRP 本体零改动。

## 用法（本地开发）

```bash
cd bhmrp-opensource
npx @deepseek-ai/dsh web --patch ./tools/dsh-plugin/cordis.patch.yml
```

`cordis.patch.yml` 的 `config`：

| 键 | 缺省 | 说明 |
|---|---|---|
| `serverCommand` | 宿主 Node（直跑 TS 源，Node ≥22.6） | **绝对路径**（seam 的 resolveExecutable 拒绝含分隔符的相对路径）；如 `/…/node_modules/.bin/tsx` |
| `serverArgs` | `['apps/personal/server/main.ts']` | server 入口参数 |
| `baseUrl` | `http://127.0.0.1:5089` | server 基址（健康透传 + 工具出站目标） |
| `token` | 无 | 可选：使用者的 BHMRP 会话令牌（只进出站请求头） |

## ⚠️ 安全声明（D-A4）

- **DeepSeek Harness 是开发者预览且官方明示未接受安全审计**（SAFETY.zh.md 原文）；
- **BHMRP server 含 ERP 内网外呼与许可校验/机器指纹逻辑**；
- 宿主子进程环境会剥除 `KEY|PASSWORD|SECRET|TOKEN` 形态的环境变量 ⇒
  `MRP_ERP_CREDENTIAL_KEY` 默认到不了 server，**ERP 适配器按 fail-closed 拒装配**
  （离线复算验证；显式放行需在 spawn `env` 选择性给出，责任在使用者）；
- ⇒ 建议**运行于沙箱外**，或使用者知悉上述风险后再开启。

## 数据落位（D-A5）

SQLite 双库维持 BHMRP 现路径（**不随 Harness profile 迁移**）；
卸载/停用插件不会删除数据，但 Harness 的 profile 备份也不覆盖它。

## 单测

```bash
npx tsx --test tools/dsh-plugin/test/host.test.ts
```
