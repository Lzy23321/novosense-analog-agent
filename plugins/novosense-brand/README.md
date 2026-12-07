# NovaLab 品牌插件

纳芯智研 · NovaLab

NOVOSENSE Advanced Lab

此 Cordis Bundle 为 DSH 0.2.3-alpha.3 提供侧栏标志、会话首页徽标、标签页标题和网站图标。所有矢量图随包提供。浏览器使用宿主的 React 和主题服务。

## 构建与验收

在此目录用 Node 24 和 pnpm 执行：

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
npm pack --dry-run
npm pack
```

将生成的 tgz 通过 DSH 插件管理器离线安装并启用。启动页、欢迎页、连接页与运行图标的上游补丁位于仓库的 patches/dsh-branding 目录。
