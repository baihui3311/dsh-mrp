# PUBLISH · @bhmrp/dsh-plugin 发布就绪（用户自执行；本准备批不 publish、不碰凭据）

> **doc 85b · 公司规则对齐补注（2026-12-27）**：按公司发布规则（命名模板 `dsh-plugin-<域>-<名>`，
> 仓库根=产品非插件包 ⇒ npm/marketplace 路作废），本插件发布形态改为 **GitHub-only tarball**
> （`40-archive/发布物/bhmrp-dsh-plugin.tar.gz`，包名 `dsh-plugin-bhmrp-personal`，绝对路径已占位化）。
> 本文件的 npm 发布路径仅作历史参考；PANEL_ID 四处同值铁律已落地（`bhmrp.main`）。

## 候选名查重结论（2026-12-24 registry 只读 view）

| 候选 | 查重 | 结论 |
|---|---|---|
| `@bhmrp/dsh-plugin` | `npm view` = **E404（未占用）** | ✅ 可注册，**需 npm org `bhmrp` 存在**（org 名 bhmrp 未被占即可在 npm 网站免费创建；scoped 包默认 private，发布须 `--access public`） |
| `bhmrp-dsh-plugin`（非 scoped 备选） | `npm view` = **E404（未占用）** | ✅ 备选（无 org 依赖；若 bhmrp org 不想建则用此名，package.json name/repository 同步改） |
| `dsh-plugin` | **已被占**（v2.6.0 community marketplace） | ❌ 不可用 |
| 生态撞名 | search dsh-plugin 现有 `dsh-plugin-trim/-upgrader/-share/-debugging` 等工具类插件 | 无与 BHMRP 同名/同义者 |

**建议**：`@bhmrp/dsh-plugin`（当前 package.json 已按此名）；org 未就绪时降级 `bhmrp-dsh-plugin`。

## 发布路径（两种，凭据均不经成员/对话）

### A · 一次性 npm login（推荐）

```bash
cd tools/dsh-plugin
npm login                # 浏览器授权一次
npm publish --access public
```

（scoped 包发布必须 `--access public`；首次发布即建 @bhmrp 作用域归属你的账号。）

### B · 自动化 token（CI/重复发布）

1. npmjs.com → Access Tokens → Generate New Token（**Publish** 类型）；
2. 写入**本机** `~/.npmrc`：`//registry.npmjs.org/:_authToken=<token>`（文件 0600；**不提交、不进对话**）；
3. `cd tools/dsh-plugin && npm publish --access public`。

## 发布前自查（已就绪 ✅）

- `npm pack --dry-run`：6 文件 / unpacked 28.5 kB / 包 11.8 kB——`files` 白名单只含
  `LICENSE / README.md / cordis.patch.yml / src/host.ts / client/client.js`；
  **`test/` 与 `dsh-erp-key.txt` 不在清单** ✔；
- `cordis.patch.yml` 为本仓**本地开发示例**（含本机绝对路径与端口），npm 消费者经
  `dsh plugin add` 安装后自配 config，不消费该文件——随包发布无敏感物；
- 版本 0.1.0 / License MIT / repository 指向 `baihui3311/dsh-mrp`；
- engines.dsh 锁 `>=0.4.0-alpha.1 <0.5.0-0`（宿主 loader 兼容声明）。

## 发布后（另批，本批不做）

npm 包页核对（README 渲染 / files / keywords）；`dsh plugin add @bhmrp/dsh-plugin`
实测装载（替代 --patch 形态的真机验证）。
