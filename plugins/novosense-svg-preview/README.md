# NovaLab SVG 预览

通过 Web Client 的语言围栏插槽接入。根模块仅提供 Cordis 装载入口，不申请 Host 服务或权限。React 与翻译由宿主提供，不附带运行依赖。

在 Node 24 环境执行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm build`、`pnpm typecheck` 和 `pnpm test`，用 `npm pack --ignore-scripts` 打包。[功能和安全边界](docs/DETAIL.md)。
