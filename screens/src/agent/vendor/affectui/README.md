# affectUI 官方组件（vendor）

- 来源：affectUI 官方 registry（`https://www.affectui.com/r/<slug>.json`），按 registry JSON 的 `files[].content` 原样落盘。
- 安装方式：`node tools/install-affectui.mjs`（不引入 npm 运行时依赖；不改组件内部逻辑/样式/注释）。
- 组件：chat-composer、ai-answer、thinking-state、approval-card、permission-request、prompt-library、cited-answer、tool-call-card、message-actions、thinking-loader。
- 凭据：安装时从 `.secrets.local` 读取，仅内存用于请求头；本目录与 manifest 不含任何 token（已扫描验证）。
- 主题协调：通过外层包装与既有 `--aui-*` 变量，不改组件源码。
