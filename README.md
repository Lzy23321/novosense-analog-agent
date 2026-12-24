# Novosense Analog Agent（纳芯微模拟电路 Agent 平台）

Novosense 是基于 **DeepSeek Harness（DSH）** 的公司内网模拟电路工作台。管理员统一发布只读共享底座，分发运行时、插件与审核过的公司 Skill。每位同事零 `sudo` 按各自 Linux 账号独立运行个人 DSH 实例，独占端口，配置、工程和凭证保存在自己的目录。当前工作台已完整集成增强侧栏、离线插件市场、Virtuoso 设计库、技能中心、受控仿真与 PDK 网表引擎及离线 Analog Canvas 原理图画布，并在公司内网服务器（`shns186`）完成 `v0.3` 首批灰度部署。

> **开发前必读**：所有开发者与 AI 请先阅读根目录 [AGENTS.md](AGENTS.md)，并按任务查阅 [docs/engineering/](docs/engineering/) 下的完整专项规范。

## 目录地图

| 路径 | 放什么 | 是否进 GitHub |
|---|---|---|
| `AGENTS.md`（及 `CLAUDE.md`） | AI 与团队共同遵守的开发总纲（自动加载） | 是 |
| `docs/feature-map.yaml` | 核心功能对应的源码、自动化测试、文档与验收命令 | 是 |
| `docs/engineering/frontend.md` | 完整前端、视觉、响应式与 UI/UX 评审规范 | 是 |
| `docs/engineering/backend-and-plugins.md` | 完整后端、Cordis 插件、创造模式、工具与市场规范 | 是 |
| `docs/engineering/server-baseline.md` | 公司内网服务器版本基线与多同事验收规范 | 是 |
| `docs/engineering/fasthub-and-project-dirs.md` | 速石（fastHub）计费定价接口与公司项目盘目录结构调研规范 | 是 |
| `docs/engineering/firefox-ime.md` | 便携 Firefox、中文输入法与裸机沙箱验收 | 是 |
| `docs/engineering/sim-run-records.md` | 仿真目录、热盘分配与 `run.json` 运行记录 | 是 |
| `docs/engineering/cluster-simulation.md` | 生产集群实测、版本兼容、Maestro 策略与动态资源发现设计 | 是 |
| `docs/engineering/fsched-lab.md` | WSL 本地模拟集群、作业故障和真实 Spectre 验收 | 是 |
| `docs/engineering/simulation-test-prompts.md` | WSL 仿真决策树、测试提示词与中间文件定位 | 是 |
| `docs/engineering/release-benchmark.md` | 发版实机验收与 Token、耗时基准 | 是 |
| `docs/engineering/rules-ledger.md` | 红线 ID、执行器、错误码与人工评审项 | 是 |
| `docs/engineering/knowledge-design.md` | M8 规划中的知识蒸馏、检索与资产治理 | 是 |
| `docs/ops/server-deploy-guide.md` | 公司内网服务器零 `sudo` 部署、升级、回滚与运维傻瓜指南 | 是 |
| `docs/ROADMAP.md` | 两阶段（Phase 1 M1～M7 + Phase 2 M8～M10）技术路线图与架构决策 | 是 |
| `.agents/skills/` | 项目级 AI 技能：需求访谈 `grill-me` / `grilling`，重复错误下沉 `correct` | 是 |
| `plugins/` | 7 个自研 DSH 插件（设计库、NovaLab 品牌、账号与用量、技能中心、受控仿真与 PDK 引擎、离线 Analog Canvas、SVG 预览） | 是 |
| `apps/eval-studio/` | 内部研发 Agent 评测工作台（Eval Studio 前端应用） | 是 |
| `patches/` | 对开源软件做的最小化改动与离线适配脚本 | 是 |
| `scripts/` | 一键环境准备、构建、启动与多用户验收脚本 | 是 |
| `scripts/verify` | 开发、文档、发版和桌面验收的统一入口 | 是 |
| `.githooks/` | 提交前自动运行静态门禁的 Git 钩子 | 是 |
| `config/` | 服务器与个人配置模板（内网 API、模型补丁、PDK/EDA 路径、端口等） | 是 |
| `upstream/` | 5 个开源对照仓库（含 `deepseek-harness`、`DSH-better-sidebar`、`dsh-market`、`analog-canvas`、`dsh-context-cache`） | 否（已忽略） |
| `.runtime/` | 本地运行态数据、缓存与日志（运行后自动生成） | 否（已忽略） |

## 依赖的开源与外部底座

DSH、底座运行时和离线插件的发布版本统一取自 [config/versions.lock.yaml](config/versions.lock.yaml)。

- `upstream/deepseek-harness`：https://github.com/deepseek-ai/deepseek-harness
- `upstream/DSH-better-sidebar`：https://github.com/omdsh-dev/DSH-better-sidebar
- `upstream/dsh-market`：https://github.com/dsh-market/dsh-market
- `upstream/analog-canvas`（0.9.2）：https://github.com/cascode-ai/analog-canvas
- [GenUI 离线适配与缓存准备](patches/dsh-genui/README.md)（`@changfenhuang/dsh-genui`）：https://github.com/omdsh-dev/dsh-genui
- 外部系统组件 `virtuoso-bridge-lite`（装于 `/opt/virtuoso-bridge-lite`）：https://github.com/Arcadia-1/virtuoso-bridge-lite

## 本地模拟同事测试账号（Rocky 8.10 WSL）

- `colleague1`（普通用户，无 `sudo`）
- `colleague2`（普通用户，无 `sudo`）

## 快速上手（零 `sudo` 共享只读底座，M1–M3）

详细里程碑规划见 [docs/ROADMAP.md](docs/ROADMAP.md)，服务器零 `sudo` 部署与运维操作见 [docs/ops/server-deploy-guide.md](docs/ops/server-deploy-guide.md)。

### 1. 构建与部署只读共享底座（管理员发布，零 `sudo`）

```bash
# 环境体检
./scripts/check-env.sh

# 构建自包含底座（运行时与插件默认版本见 config/versions.lock.yaml）
./scripts/build-base.sh

# 部署到任意共享目录并锁定只读（本机验收默认 /var/tmp/novosense-analog-agent-base）
./scripts/deploy-base.sh --prefix /var/tmp/novosense-analog-agent-base --readonly --check
```

> 公司内网由管理员用有发布目录写权限的账号部署底座并设为共享只读。员工直接从共享目录启动自己的实例，无需 `sudo`。

### 2. 用户日常使用（零 `sudo`，开箱即用）

```bash
BASE=/var/tmp/novosense-analog-agent-base   # 生产发布目录示例：/nashome/ns503/novalab/current

# 一键启动（任意目录均可执行：自动同步十一个标配离线插件、拉起个人 DSH，并用内置绿色中文 Firefox + 雾凇拼音打开）
"$BASE/bin/novalab" open

# 手动同步十一个标配离线插件（兼容旧软链 "$BASE/bin/novosense-dsh"）
"$BASE/bin/novalab" sync-plugins

# 其他常用运维命令（后台启动 / 重启 / 停止 / 状态 / 登录地址 / 日志）
"$BASE/bin/novalab" start
"$BASE/bin/novalab" restart
"$BASE/bin/novalab" stop
"$BASE/bin/novalab" status
"$BASE/bin/novalab" url
"$BASE/bin/novalab" logs
```

共享底座自带官方绿色简体中文版 **Firefox ESR**（版本见 `config/versions.lock.yaml`，位于 `runtime/firefox/`，企业离线策略禁自动更新与遥测），以及自包含的 **IBus + Rime 雾凇拼音**（`runtime/ime/`）。用户无需安装系统 Firefox 或中文输入法；系统仍需 X11 桌面及 GTK 等基础库。默认优先使用底座浏览器，`--firefox BIN` / `NOVOSENSE_FIREFOX_BIN` 可显式指定，`--system-firefox` 可跳过底座浏览器；`--dry-run` 会打印 `FIREFOX_SOURCE`。详见 [Firefox 与中文输入法说明](docs/engineering/firefox-ime.md)。

底座默认启用 11 个插件，其中市场「发现」展示 8 个工程工具，包括增强侧栏、设计库、技能中心、仿真与 PDK 网表引擎（`novosense-sim`）、Analog Canvas、上下文洞察、动态图表与表单（`dsh-genui`）、[SVG 预览](plugins/novosense-svg-preview/README.md)。其余 3 个为插件市场、NovaLab 品牌与账号管理。

底座内置独立可重定位 Python 3.11 运行时（`runtime/python`），启动器自动前置入 DSH 进程 `PATH` 并按用户派生 `26000–31999` 段 Virtuoso Bridge 隔离端口。启动器默认加载 `config/site-models.patch.yml.example`，新会话使用 fastHub Chat 的 `deepseek/deepseek-v4-pro`。

普通账号的首选端口为 `16000 + UID % 6000`（`16000–21999` 段，例如 `colleague1` 使用 `17001`），`ns503` 等生产账号按工号数字对 `6000` 取模分配（`16503`），若端口冲突则在段内自动递增顺延。`--port` 指定的是 DSH 端口。Virtuoso Bridge 自动分配在 `26000–31999` 段；本机显式指定值须在 `1024–32767`，请自行避开其他服务，详见[端口优先级](docs/engineering/server-baseline.md#bridge-port)。

### 3. 多用户与裸机沙箱验收

```bash
# 由可切换测试账号的操作者执行，登录、插件安装与浏览器均以普通员工身份运行
./scripts/accept-colleagues.sh --firefox

# 单账号自测
./scripts/accept-colleagues.sh --base /var/tmp/novosense-analog-agent-base --mode single-user

# 遮蔽系统 Firefox 和 IBus/Rime，验证只读底座独立运行、中文输入与退出清理
./scripts/verify-portable-ime.sh --base /var/tmp/novosense-analog-agent-base
```

裸机验收会同时遮蔽系统 Firefox（`/usr/bin/firefox`、`/usr/lib64/firefox`）与系统输入法，检查运行中 Firefox 本体及输入法库均来自搬迁后的只读底座，并验证实际输入 `你好abc你好` 和退出清理。

### 4. 开发与交付前测试（源码仓库内）

开发机需要 Node 24、pnpm、Python 3.11、Git 和七个自研插件的开发依赖。统一入口是 `./scripts/verify`。新检出仓库用 `git config core.hooksPath .githooks` 启用提交钩子。

```bash
# 提交前静态门禁（pre-commit 自动调用）
./scripts/verify fast

# 日常交卷：静态门禁、七个插件的类型检查/构建/单测、脚本测试和文档巡检
./scripts/verify quick

# 单查文档入口、路径与版本漂移
./scripts/verify docs

# 发版严格验收：将路径改为本次候选底座
MODE=release NOVOSENSE_BASE_DIR="$PWD/.runtime/base-dist" ./scripts/verify full
```

`quick` 允许缺少离线底座时跳过对应测试。`full` 需要完整候选底座、上游缓存与真实设计库样例，缺项或发现旧产物即失败。可用 `NOVOSENSE_TEST_WORKSPACE` 指定符合测试约定的工作区绝对路径。每次执行后从 `.runtime/verify/latest.json` 核对各项结果与跳过原因。

`./scripts/test-all.sh` 继续保留兼容，直接运行七个插件与脚本的测试套件。红线与校验规则台账见 [docs/engineering/rules-ledger.md](docs/engineering/rules-ledger.md)。
