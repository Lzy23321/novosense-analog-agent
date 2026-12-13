# 纳芯智研设计库（Novosense Design Library）

在 DSH 的「设计库」侧栏面板中绑定 Virtuoso 工作区的 `cds.lib`，分层浏览设计库与参考库、展开 Cell 与 View，并在对话中一键插入 `@clv[lib/cell/view]` 电路引用。

本插件面向 DeepSeek Harness `0.2.3-alpha.3` 及兼容版本，侧栏基于 Better Sidebar 承载；运行态兼容 Node.js 20+，本地开发使用仓库锁定的 Node.js 24 与 pnpm 环境。

## 构建与打包

```sh
pnpm install
pnpm run typecheck:host
pnpm test
pnpm run build
npm pack --dry-run
npm pack
```

将生成的 `.tgz` 安装到 DSH profile 即可使用（需同时启用 Better Sidebar）。工作区绑定关系存储在插件的 DSH 存储域中，派生检索索引存放在本机 `/tmp` 下的个人私有目录。

[插件详情](docs/DETAIL.md) · [详细中文说明](README_ZH.md)
