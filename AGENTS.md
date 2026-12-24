# Novosense Analog Agent 工程总纲

## 1. 按任务必读

| 手头的任务 | 先读 |
|---|---|
| 写前端、改交互或评审界面 | [前端与 UI/UX](docs/engineering/frontend.md) |
| 写 Host、Cordis 插件、配置与凭证、Agent 工具或 MCP | [后端与插件](docs/engineering/backend-and-plugins.md) |
| 做离线部署、NFS 兼容、端口隔离或多同事验收 | [服务器基线](docs/engineering/server-baseline.md)（运维手册见 [部署傻瓜指南](docs/ops/server-deploy-guide.md)） |
| 查速石（fastHub）计费定价接口或公司项目盘目录规则 | [速石与项目盘调研](docs/engineering/fasthub-and-project-dirs.md) |
| 改便携 Firefox、中文输入法或验证裸机运行 | [Firefox 与输入法](docs/engineering/firefox-ime.md) |
| 写仿真工具、分配热盘或读写 `run.json` | [仿真运行记录](docs/engineering/sim-run-records.md) |
| 查 fsched 集群、计算节点版本兼容或 Maestro 作业策略 | [集群仿真环境与接入设计](docs/engineering/cluster-simulation.md) |
| 在 WSL 模拟调度、排队或验证真实 Spectre 网表 | [本地模拟集群验收](docs/engineering/fsched-lab.md) |
| 在 WSL 按决策树测试仿真并核对中间文件 | [仿真测试提示词](docs/engineering/simulation-test-prompts.md) |
| 发版前做真实场景验收、记耗时和 Token | [发版与 Benchmark](docs/engineering/release-benchmark.md) |
| 改红线、查报错对应的检查或评审豁免 | [规则台账](docs/engineering/rules-ledger.md) |
| 设计知识蒸馏、检索或资产治理 | [知识库设计](docs/engineering/knowledge-design.md) [M8 规划中·仅对应里程碑按需读] |

## 2. 读源码猜不到的环境铁律

- 生产机是 Rocky Linux 8.9（`x86_64`）、`glibc 2.28`，无外网、无 npm 源、无 Git、无 `sudo`，交付物必须离线自包含。
- 家目录在 NFS 上，`inotify` 不可靠，监听要有轮询兜底。锁和高频临时文件放本机 `/tmp`。
- `upstream/` 已由 Git 忽略，只用来对照。禁止改动 `/eda/`、`/opt/virtuoso-bridge-lite/` 和 DSH 核心，扩展一律做独立 Cordis Bundle。
- Rocky 8.10 WSL 开发机按需从 `~/.nvm` 加载 Node v24，Python 用 `python3.11`。非 EDA 网络命令和 Node 脚本先执行 `unset LD_LIBRARY_PATH`。
- 管理员统一发布只读共享底座，分发运行时、插件与审核过的公司 Skill。每位同事零 `sudo` 按各自 Linux 账号独立运行个人 DSH 进程，独占端口与私有数据目录，不共用中央 Web 服务。

## 3. 默认验收入口（交卷前必跑）

| 什么时候 | 从仓库根目录运行 | 查什么 |
|---|---|---|
| 提交前（`pre-commit` 自动执行） | `./scripts/verify fast` | 约 2 秒，查语法、架构红线与测试完整性 |
| 日常交卷 | `./scripts/verify quick` | 静态门禁、自研插件构建与单测、脚本测试、文档巡检 |
| 发版 | `MODE=release NOVOSENSE_BASE_DIR=<底座路径> ./scripts/verify full` | 对指定候选底座运行严格验收 |
| 单查文档 | `./scripts/verify docs` | 查入口、路径与版本漂移 |
| 双同事 Firefox 验收 | `./scripts/verify ui --base <底座路径>` | 查共享底座只读、实例与端口隔离 |
| 裸机中文输入法验收 | `./scripts/verify ime --base <底座路径>` | 遮蔽系统 Firefox 与输入法后实测 |

汇报“已通过”须核对本次实际输出与 `.runtime/verify/latest.json`，逐项说明跳过或未验证的内容。

## 4. 协作、纠错与高危复核

- 全程说人话。大改动先对齐，复杂需求可用 [grill-me](.agents/skills/grill-me/SKILL.md)。小步提交，交卷前清理临时文件。
- **相信 AI 自主解决问题的能力。** 设计工具和技能时，抓住主要问题，避免钻进细枝末节。遇到问题，尽早向 AI 反馈具体错误或偏差，告诉它去哪里查证，让它自主判断如何解决。避免为每种情况添加约束或规定操作步骤。
- 同一类错误第二次被纠正，按 [/correct](.agents/skills/correct/SKILL.md) 把规则下沉到接口、类型、检查脚本或测试，不往本总纲堆散文。
- 下列四类改动须由另一厂商或模型家族做只读复核：
  1. 插件 Host、凭证或权限边界。
  2. `scripts/novosense-dsh`、`scripts/novosense-firefox` 启动器与端口隔离。
  3. 下调 `scripts/tests/baseline.json` 或新增豁免白名单。
  4. 改 `docs/engineering/` 核心红线或 `.githooks/` 门禁。
- 多代理调度以本节为准。Token 预算充足，可自主并行拆分文件无冲突的任务，质量优先。默认优先用 `gpt-6.3-astra`（`reasoningEffort` 选 `high` 或 `xhigh`，不用默认 `low`），并与 Gemini 高档模型如 `gemini-4-neon` 搭配。主控负责统筹、交叉核验和说人话汇报。
