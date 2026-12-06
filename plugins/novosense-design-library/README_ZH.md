# Novosense 设计库

在 DSH 的「设计库」面板绑定当前 Virtuoso 工程的 `cds.lib`，即可浏览设计库、参考库、Cell 和 View。用 `@clv[库/Cell/View]` 可以在对话中引用电路，Agent 可用 `virtuoso_design_library` 查看引用对应的目录。

插件面向 DSH `0.2.3-alpha.3` 及后续兼容版本。侧栏面板使用 Better Sidebar。发布包的 Host 端支持 Node.js 20 及以上版本，开发使用仓库配置的 Node.js 24 和 pnpm。

## 构建和打包

```sh
pnpm install
pnpm run typecheck:host
pnpm test
pnpm run build
npm pack --dry-run
npm pack
```

生成的 tarball 可以通过 DSH 配置档案的插件管理器安装。绑定和偏好按工作区保存，搜索索引放在 `/tmp` 下的用户私有目录中。插件只读取电路工程文件。

[插件详情](docs/DETAIL.md)
