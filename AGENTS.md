# Novosense Analog Agent — AI 开发与工程总规范

> 本文件位于项目根目录，所有 AI（Antigravity、Codex/GPT、DeepSeek Harness、Claude 等）开工前自动加载并必须严格遵守。

## 0. 按任务必读专项规范（先读再写代码）

| 任务类型 | 必读文档（已完整收录 DSH 官方与创造模式规范） |
|---|---|
| 前端界面、样式、侧栏、交互、评审 | `docs/engineering/frontend.md` |
| 后端服务、Cordis 插件、配置/凭证、MCP、Agent 工具、市场打包 | `docs/engineering/backend-and-plugins.md` |
| 公司服务器兼容、离线部署、端口/NFS 隔离、多同事验收 | `docs/engineering/server-baseline.md` |
| 仿真目录与 `run.json`、知识蒸馏、Skill / RAG / TB 与 PDK 资产治理 | `docs/engineering/knowledge-and-sim-assets.md` |
| 发版前人工验收 Check List、实机 Benchmark 与 Token 效率追踪 | `docs/engineering/release-benchmark.md` |

## 1. 沟通与协作原则（最高优先级）

1. **全程说人话**：汇报方案、改动与验收结果时用直白大白话讲清“做什么、为什么、改了哪、怎么验收”，不堆黑话。
2. **先对齐，再大改**：新增模块、改目录、加依赖或改架构前，先给简明方案让用户点头再动手。
3. **小步提交、随时可退**：每完成一个可验收的小里程碑做一次清晰提交；严禁残留临时测试脚本或调试垃圾。
4. **基于事实，不靠记忆猜测**：查 DSH 运行态能力时，优先以 `cordis_inspect` 或 `upstream/` 对应版本源码/文档为准；未验证项必须明说，禁止假装通过。
5. **多代理并行调度与主控管理模式**：
   - Token 预算非常充足，接到任务时可自主拆解并并行调用多个子代理——**以交付质量为第一目标，不必为省 Token 降档**；调用多代理时可放心选用 Codex 的 **`gpt-6.2-astra`（6.2 Astra）1.5 倍模式**（若当前调度接口暴露了 1.5 倍/加速开关如 `fastMode`/`serviceTier` 直接开启；按任务难度可直接拉高 `reasoningEffort` 至 `high`/`xhigh`/`max`/`ultra`，不要停留在默认的 `low`），并按任务特长与 Gemini 系列高档模型（如 `gemini-4-neon`）灵活混用。
   - 主控 AI 既可以直接参与关键开发，更主要承担**管理与统筹职责**：拆任务、派工、交叉核验与统计各子代理结果，并以通俗易懂的大白话向用户汇报。

## 2. 仓库边界与不可破坏的红线

- **目录职责隔离**：`plugins/`（自研插件）、`patches/`（上游最小补丁）、`scripts/`（统一脚本）、`config/`（配置模板，禁含真实密钥）、`docs/`（规范与手册）、`upstream/`（第三方源码，已 `.gitignore`，禁复制进主仓库）。
- **禁止魔改 DSH 核心源码**：扩展一律做独立 Cordis Bundle，通过 `cordis.patch.yml` 挂载。
- **不破坏系统 EDA 底座**：禁止修改 `/eda/` 与 `/opt/virtuoso-bridge-lite/`。

## 3. 公司内网目标环境硬红线（摘要，详见 `server-baseline.md`）

1. **Rocky Linux 8.9（`x86_64`）+ `glibc 2.28`**：二进制与 `workerd` 必须兼容 glibc 2.28。
2. **无外网、无 npm 源、无 Git、无 `sudo`**：交付物必须为自包含离线包/离线 `.tgz`，普通用户权限可装可用。
3. **NFS 家目录**：`inotify` 不可靠，文件监听必须带轮询兜底；锁文件与高频临时态避免踩 NFS 锁。
4. **多同事只读底座 + 端口与数据隔离**：共享安装目录只读；个人配置/工程/Token 放各自目录；**严禁写死端口**（DSH 3080、Virtuoso Bridge 65476 必须支持按 UID 分配或配置覆盖）。
5. **浏览器与安全**：兼容 **Firefox ESR 140**；本机监听 `127.0.0.1`；Canvas 宿主走 DSH 登录态，本地工程 API 走每用户独立令牌。
6. **开发机环境隔离（Rocky 8.10 WSL）**：Node 用 `~/.nvm` v24（按需加载）、Python 用 `python3.11`；非 EDA 网络/Node 脚本需隔离 Cadence 的 `LD_LIBRARY_PATH`。

## 4. 前后端与插件核心红线（摘要，详见 `frontend.md` 与 `backend-and-plugins.md`）

- **前端禁导内部包与外部 UI 库**：**严禁 `require('@deepseek-ai/dsh-client-ui-primitives')` 或导入任何 DSH Client 内部包**（防升级崩槽）；**严禁引入第三方 UI 组件库或 Tailwind**；统一样式用 `--dsw-alias-*` + `light-dark()` + 插件前缀 CSS，兼容明暗主题与 390px 窄屏。
- **前端禁 iframe 包装普通插件页**：普通插件页面必须写成 React 组件挂到 Slot（`ctx.slots.inject` + `ctx.slots.register`），新侧栏面板优先挂到 `DSH-better-sidebar`；严禁向 `document.body` 挂第二应用或偷读别的插件 DOM。
- **配置与密钥分离**：插件改自己配置必须走 `configEditor.edit()`，**严禁直接读写用户的 `cordis.patch.yml`**；密钥/Token 必须走宿主凭证服务（环境变量型 `CredentialRef` 如 `NOVOSENSE_GATEWAY_KEY` 用 `ctx.credentials.set/unset()`，插件结构化 `<scope>/<id>` 记录用 `ctx.credentials.modifyRecord()`）。
- **一处逻辑两方复用**：数据与配置操作在 Host Service 只写一遍，前端按钮和 Agent 工具共同调用；审批/授权/放宽策略类敏感操作只留给用户，不暴露给 Agent。
- **事件驱动、可逆副作用与市场兼容**：用生命周期事件和 `ctx.sessionProjections`（禁轮询 `agent/status`，禁往 Session 写自定义新 `type` 事件）；`engines.dsh` 必须带预发布后缀（如 `^0.2.3-alpha.3`）；上架 `dshmarket` 的插件禁声明 `cordis` 依赖、禁含 `postinstall` 等安装脚本。

## 5. 交付与验收门禁

1. **代码与构建**：类型检查、语法/Lint、单元测试、构建与打包文件白名单校验通过。
2. **真实界面与 UI/UX 评审**：涉及界面的改动必须在真实运行页面检查明暗主题、窄屏和交互态，并做一次 UI/UX 审查（无浏览器控制时必须明说未做视觉验证，不拿假页面顶替）。
3. **多同事隔离验收**：在普通无 `sudo` 账号 `colleague1` 与 `colleague2` 下实测单人初始化与双人并发运行无冲突。
4. **文档同步**：改动目录、配置、接口或启动方式时，同步更新 `README.md` 与 `docs/`。

## 6. 需求对齐与扩展技能

- 仓库内置 `.agents/skills/grill-me/`（及核心引擎 `grilling`）：当用户提出新需求或希望先对齐需求边界时，可按 `grill-me` / `grilling` 流程逐轮把决策树盘清楚后再动工。
- 涉及 Analog Canvas 改造时，必须遵守 `docs/engineering/backend-and-plugins.md` 第 5 节（公开契约优先、本体改动放 `patches/`、物理连通与显示几何严格分离、拓扑与电气分开验收）。
