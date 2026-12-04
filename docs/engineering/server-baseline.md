# 公司内网服务器环境基线与多同事验收规范

> 记录公司生产服务器的已知版本基线、部署红线与本地模拟同事验收流程。所有开发与打包默认以“公司服务器基线”为最低兼容底线。

## 1. 公司内网服务器 vs 本机 WSL 开发机对照表

来源：2026-12-03 公司交接资料（`HANDOFF.md` 及对照记录）。

| 类别 | 项目 | 公司内网服务器基线 | 本机 WSL（Rocky 8.10） | 开发兼容要点 |
|---|---|---|---|---|
| 操作系统 | Linux 发行版 | Rocky Linux **8.9**（`x86_64`） | Rocky Linux 8.10（`x86_64`） | 同属 RHEL 8 系 |
| 底层库 | `glibc` | **2.28** | 2.28 | 所有原生二进制与 `workerd` 必须兼容 glibc 2.28 |
| 底层库 | 内核 / GCC / `libstdc++` | *未记录（待上机补充）* | GCC 8.5.0 | 尽量不依赖高版本 `libstdc++` 符号 |
| 运行时 | DSH 用 Node.js | **26.13.1** | 24.19.0（`~/.nvm` 按需加载） | 仅使用稳定标准 JS/Node API |
| 运行时 | Canvas 配套栈 | Node **24.22.3** / pnpm **11.16.0** / Vite **8.2.1** / Wrangler **4.131.1** / workerd **1.20260911.1** | Node 24.19.0 | Canvas 必须通过 `start.sh` 加载匹配 `workerd` 和 glibc，否则 `/api/agent/sessions` 超时 |
| 运行时 | Python / npm | *未记录* | Python 3.11.13 / npm 11.17.0 | Python 虚拟环境用 `python3.11`；交付需打包离线 wheel |
| 权限与网络 | 外网 / npm 源 / Git / `sudo` | **全部无** | 有外网、有 Git | 交付物必须自包含离线包，普通用户可装可用 |
| 客户端 | 浏览器 | **Firefox ESR 140**（DSH 门槛 ≥125） | — | 前端需完全兼容 Firefox ESR 140 |
| DSH 生态 | DSH / Cordis / Schemastery | **0.2.3-alpha.3** / 4.2.0-alpha.2 / 3.20.0-alpha.2 | `upstream/` 0.2.3-alpha.3 | `engines.dsh` 写 `^0.2.3-alpha.3` |
| 插件 | `dshmarket` | **1.85.2** | `upstream/` 1.86.0 | 旧版曾遇 `undici ^7.30.2` 需 `7.29.0` 离线打包降级 |
| 插件 | `DSH-better-sidebar` | **0.34.0-alpha.2**（可选） | `upstream/` 0.34.0-alpha.3 | 完整版，作为主侧栏扩展载体 |
| 画布 | `analog-canvas` | **0.9.2**（提交 `edfcf1f`，MCP `0.17.135`，`overlayVersion: 3`） | `upstream/` 0.9.2 | 本地工程 API 需每用户独立令牌 |
| 文件与网络 | 家目录 / 监听 / 端口 | **NFS 家目录**；监听 `127.0.0.1`；按 UID 分端口 | ext4 本地盘 | NFS 上 `inotify` 不可靠须轮询兜底；禁写死 3080 |
| EDA | Virtuoso / IC / Spectre / PDK / Bridge | *公司侧未记录（待补充）* | IC26.1 / Spectre 26.1 / `virtuoso-bridge-lite` v1.0.0+ | 路径、端口（如 Bridge 65476）、PDK 映射全部外置配置 |
| 模型接入 | 公司内网大模型 API | *地址/鉴权/限额未记录* | — | 放个人/站点配置，严禁写死在代码中 |

## 2. 六条公司落地硬约束

1. **只读共享底座 + 个人独立目录**：公共软件/Canvas 底座安装后设为只读，每个同事的配置、工程、会话、日志、Token 只写各自家目录。
2. **端口按用户隔离**：DSH 默认 `3080`、Virtuoso Bridge 默认 `65476` 等均不可写死，必须提供按 UID 派生或配置文件指定端口的机制。
3. **NFS 家目录适配**：文件监控必须支持轮询兜底；锁文件、Socket 与高频缓存支持放到本机临时目录（如 `/tmp/novosense-analog-agent-$USER/`）。
4. **鉴权边界清晰**：本机服务默认仅监听 `127.0.0.1`；Canvas 宿主接口要求 DSH 登录态，本地工程接口校验每用户独立令牌。
5. **离线自包含**：插件以含运行依赖的 `.tgz` 交付并支持 `offline=true` 验证；不依赖外网 CDN、在线图标或实时云端注册表。
6. **开发机 Cadence 环境变量隔离**：在 Rocky 8.10 WSL 中运行非 EDA 的网络/Node/curl 命令时，隔离 Cadence 注入的 `LD_LIBRARY_PATH`（避免命中旧版 `libcurl`）。

## 3. 多同事模拟验收流程（本机 Rocky 8.10）

本机已创建两个无 `sudo` 权限的普通测试账号：
- `colleague1`（家目录 `/home/colleague1`）
- `colleague2`（家目录 `/home/colleague2`）

每个里程碑交付前必须完成以下 3 项验收：
1. **干净账号初始化**：以 `colleague1` 执行同事安装/初始化流程，确认不需 `sudo`、不写公共目录、启动正常。
2. **双人并发运行**：同时以 `colleague1` 和 `colleague2` 启动服务，确认端口无冲突、界面均可访问、各自工程与令牌互相隔离。
3. **重启与清理**：停止服务并重新启动，确认无残留锁文件、无僵尸进程、状态完整恢复。
