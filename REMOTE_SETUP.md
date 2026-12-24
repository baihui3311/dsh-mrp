# 远端仓库设置（由仓库所有者执行）

本仓已完成本地 `git init` 与首个提交。推送由你执行（本准备批不接触任何凭据）：

```bash
cd bhmrp-opensource
git remote add origin git@github.com:baihui3311/dsh-mrp.git
git push -u origin main
```

若用 HTTPS：

```bash
git remote set-url origin https://github.com/baihui3311/dsh-mrp.git
git push -u origin main
```

## push 前检查（发布门禁）

```bash
npm run gate:typecheck && npm test
```

两条命令都 `exit 0` 再 push（详见 README「发布前检查（四闸）」）。
