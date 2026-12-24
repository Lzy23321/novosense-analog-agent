# 工程规则台账

每条红线只领一个稳定 ID。改规则时同步更新落地层级、实际执行者、错误码与规范位置。标“已机械化”表示已有执行器，本次是否通过请查验收回执。

| 规则 ID | 一句话红线 | 载体层级 | 执行者 / 错误码 | 对应规范 | 状态 |
|---|---|---|---|---|---|
| FE-01 | 插件只用公开接口，禁止导入 DSH 内部 Client 包。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_CLIENT_IMPORT` | [前端 §1.3](frontend.md) | ✅ 已机械化 |
| FE-02 | 插件界面禁止引入外部 UI 组件库或 Tailwind。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_UI_LIB` | [前端 §1.3](frontend.md) | ✅ 已机械化 |
| FE-03 | 插件页挂到宿主 Slot，禁止向宿主 DOM 另挂应用。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_DOM_MOUNT` | [前端 §1.1–1.2](frontend.md) | ✅ 已机械化 |
| FE-04 | 功能样式用主题色变量，`:hover` 受 `@media (hover: hover)` 保护。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_UI_CSS` | [前端 §2.1、§3.2](frontend.md) | ✅ 已机械化 |
| FE-05 | Cordis 客户端服务须显式声明 `inject` 或改用 `ctx.get()`，禁止直接读取未注入属性。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_CLIENT_INJECT` | [前端 §1.6](frontend.md) | ✅ 已机械化 |
| BE-01 | Bundle 须有包内补丁、文件白名单、预发布版兼容声明及中英文键，依赖和安装钩子须符合市场约束。 | 清单静态检查 | `scripts/check-architecture.mjs` · `E_MANIFEST` | [后端 §1](backend-and-plugins.md) | ✅ 已机械化 |
| BE-02 | 改插件配置走 `configEditor.edit()`，禁止直接读写用户的 `cordis.patch.yml`。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_CONFIG_IO` | [后端 §3.1](backend-and-plugins.md) | ✅ 已机械化 |
| BE-03 | 通过事件与投影获取会话状态，禁止轮询 `agent/status`。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_SESSION_POLL` | [后端 §2.2](backend-and-plugins.md) | ✅ 已机械化 |
| BE-04 | 捕获异常要处理或上报，预期降级须写明理由。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_SILENT_CATCH` | [后端 §6.2](backend-and-plugins.md) | ✅ 已机械化 |
| BE-05 | 禁止用类型断言或压制注释掩盖输入、接口错误，必要例外须写明理由。 | 类型用法静态检查 | `scripts/check-architecture.mjs` · `E_TYPE_ESCAPE` | [后端 §6.2](backend-and-plugins.md) | ✅ 已机械化 |
| BE-06 | 各文件的行内豁免注释数量受基线锁定，只降不升。 | 架构静态检查 | `scripts/check-architecture.mjs` · `E_ALLOWANCE_GROWTH` | [后端 §6.2](backend-and-plugins.md)、[豁免基线](../../scripts/tests/allowances-baseline.json) | ✅ 已机械化 |
| ENV-01 | 在 NFS 上监听文件必须能回退到轮询。 | 环境静态检查 | `scripts/check-architecture.mjs` · `E_NFS_WATCH` | [服务器 §4.3](server-baseline.md) | ✅ 已机械化 |
| ENV-02 | 非 EDA 工具启动前清除 Cadence 的 `LD_LIBRARY_PATH`。 | Shell 静态检查 | `scripts/check-architecture.mjs` · `E_LD_ISOLATION` | [服务器 §4.6](server-baseline.md) | ✅ 已机械化 |
| TEST-01 | `allowedSkips` 按文件登记源码中的跳过点位数，每处须写明具体环境原因；`full` 模式实测须零跳过。 | 测试完整性检查 | `scripts/check-test-integrity.mjs` · `E_TEST_SKIP` | [测试基线](../../scripts/tests/baseline.json) | ✅ 已机械化 |
| TEST-02 | 禁止用 `only` 等写法把测试范围缩到少数用例。 | 测试完整性检查 | `scripts/check-test-integrity.mjs` · `E_TEST_ONLY` | [开发验收 §4](../../README.md) | ✅ 已机械化 |
| TEST-03 | 已登记测试文件必须保留，每个文件的用例数和断言数不得低于基线。 | 测试完整性检查 | `scripts/check-test-integrity.mjs` · `E_TEST_BASELINE_DROP` | [测试基线](../../scripts/tests/baseline.json) | ✅ 已机械化 |
| CONTRACT-01 | 启动器与仿真插件读取同一组 18 个 Bridge 端口样例，优先级、合法范围和拒绝结果必须一致。 | 双端契约测试 | 启动器与仿真插件测试 · `E_PORT_CONTRACT` · [共享样例](../../scripts/tests/bridge-ports.json) | [Bridge 端口](server-baseline.md#bridge-port) | ✅ 已机械化 |
| CONTRACT-02 | 默认版本只认 `config/versions.lock.yaml`，发版时核对候选底座清单、启动器与重建插件。 | 读取器与发版契约测试 | `scripts/version-lock.sh`、`scripts/tests/versions.test.mjs` · `E_VERSION_LOCK` / `E_STALE_BASE` | [底座版本](server-baseline.md#bridge-port) | ✅ 已机械化 |
| CONTRACT-03 | Maestro 启动凭据只能消费一次。回执不明时仅对账，临时设置恢复及活跃索引异常按作业隔离。 | 原子改名、私有索引校验与回归测试 | [作业恢复](../../plugins/novosense-sim/tests/maestro-jobs.spec.ts)、[Bridge](../../plugins/novosense-sim/tests/maestro-bridge.spec.ts) | [运行记录 §6.5](sim-run-records.md) | ✅ 已机械化 |
| CONTRACT-04 | 托管 Virtuoso 不继承注册表树下的临时路径，已有 LSCS 实例拒绝自定义 TMPDIR 提交。 | 启动环境与提交前实测 | [托管池](../../plugins/novosense-sim/tests/virtuoso-pool.spec.ts)、[提交检查](../../plugins/novosense-sim/tests/maestro-bridge.spec.ts) | [集群仿真 §6.1](cluster-simulation.md) | ✅ 已机械化 |
| CONTRACT-05 | 集群环境查询和独立 Spectre 回执须经 DSH 无损 JSON 快照、输出 Schema 和渲染。可选字段无值时省略，保留零和布尔值。 | 工具返回边界与真实 DSH 工具管线测试 | [调用入口](../../plugins/novosense-sim/tests/tool-pipeline.ts)、[资源与预检](../../plugins/novosense-sim/tests/sim-environment.spec.ts)、[同步与后台回执](../../plugins/novosense-sim/tests/sim-jobs.spec.ts) | [集群仿真 §4–5](cluster-simulation.md) | ✅ 已机械化 |
| DOCS-01 | 总纲应精简，两份入口须收录全部工程规范，路径、版本与台账须对得上仓库。 | 文档静态检查 | `scripts/verify-docs.mjs`（`./scripts/verify docs`） | [总纲 §1、§3](../../AGENTS.md) | ✅ 已机械化 |
| DOCS-02 | 功能 ID 唯一，源码、测试与文档路径须在仓库内真实存在，每个 `active` 功能至少绑定一个自动化测试文件。 | 文档静态检查 | `scripts/verify-docs.mjs` · `E_FEATURE_MAP` | [功能地图](../feature-map.yaml) | ✅ 已机械化 |
| DOCS-03 | 自研工具、参数与企业 Skill 变更须同步对应 Skill/手册及 Eval Studio 全景清单，禁止残留废弃旧口径与幽灵工具，并校验企业 Skill、运维手册与插件文档路径有效。 | 文档静态检查 | `scripts/verify-docs.mjs` · `E_TOOL_SKILL_SYNC` | [工具文档契约](../../config/tool-doc-contract.json) · [Eval 清单](../../scripts/lib/eval-schema.mjs) · [企业技能检查](../../plugins/novosense-skill-hub/tests/corporate-skills.spec.ts) | ✅ 已机械化 |
| REL-01 | 两位同事隔离并发运行 Firefox 后，共享底座清单及文件 SHA-256 必须零变更。 | 双账号交付验收 | `scripts/accept-colleagues.sh --firefox` | [发版 B6](release-benchmark.md)、[服务器 §6](server-baseline.md) | ✅ 已机械化 |
| REL-02 | 遮蔽系统 Firefox 与输入法，在裸机沙箱核对便携程序来源、中文按键与退出清理。 | 桌面交付验收 | `scripts/verify-portable-ime.sh` | [便携输入法验收](firefox-ime.md) | ✅ 已机械化 |
| EDA-01 | 用真实 SMIC18 PDK 和 Spectre 核对反相器 CDF 联动、收敛记录、直流阈值与瞬态摆幅和延时。 | `./scripts/verify eda`（仅缺环境时可显式 `--allow-skip`） | `scripts/verify-eda.mjs` · `E_EDA_VERIFY` / `E_EDA_UNAVAILABLE` | [发版 B3](release-benchmark.md) | ✅ 已机械化 |
| UI-01 | 以底座内置 Firefox 153.8.0esr 执行真机验收并留存截图，覆盖圆角聚焦、深色 390px 与普通同事权限隔离。 | 浏览器真机验收 | `scripts/accept-colleagues.sh --firefox`、`scripts/acceptance/firefox.mjs` | [前端 §2.4、§4](frontend.md) | ✅ 已机械化 |
| UX-01 | 在 390px 窄屏先重排或换行，实走主流程确认关键动作仍可达。 | 人工体验评审 | UI/UX 评审人 | [前端 §3.1、§4](frontend.md) | 📝 人工判断 |
| UX-02 | 报错用 1 句人话说清出了什么问题、下一步怎么做。 | 人工体验评审 | 界面评审人 | [前端 §3.4](frontend.md) | 📝 人工判断 |
| ARCH-01 | UI 与 Agent 复用同一份 Host 逻辑，审批、授权与放宽策略只留给人。 | 架构评审 | 插件评审人 | [后端 §3.3](backend-and-plugins.md) | 📝 人工判断 |
| GOV-01 | 总纲所列四类高危改动须由不同厂商或模型家族做只读复核。 | 交付评审 | 主控安排，独立模型复核 | [总纲 §4](../../AGENTS.md) | 📝 人工判断 |

文档检查按问题返回 `E_DOC_UNREGISTERED`（入口缺文档）、`E_DOC_DEAD_PATH`（引用失效）、`E_DOC_VERSION_DRIFT`（锁定版本漂移）、`E_LEDGER_DRIFT`（检查器错误码漏登记、台账错误码无脚本或测试出处、检查入口失效）、`E_FEATURE_MAP`（功能地图格式、路径或测试绑定无效）`E_TOOL_SKILL_SYNC`（自研工具/参数漏同步 Skill、契约过期或残留废弃旧口径）或 `E_AGENTS_BLOAT`（总纲超长）。

测试完整性检查另有两种运行诊断。`E_TEST_PARSE` 表示测试源码语法错误，`E_TEST_CONFIG` 表示检查器未能完成初始化或执行，先按报错核对参数、基线和本地依赖。

## 仿真示例回归记录

SIM-DOC-01 · [测试任务](simulation-test-prompts.md)保留电路或既有对象、仿真条件和目标。工具选择与验收说明留在测试者一侧。[示例回归测试](../../scripts/tests/simulation-prompts.test.mjs)核对典型任务的必要信息、内部提示泄漏及两份文档的一致性。工程条件是否合理仍需人工判断。

同一项 SIM-DOC-01 的[决策图](simulation-decisions.html)回归还检查判断出口、调用顺序、节点的文件线索与可见回执。在 scripts/tests/simulation-prompts.test.mjs 中，按本机、集群准备耗时 15 秒和 19 秒验证是否重新预检，并检查登记前拒绝、单项错误、回执不明、节点启动失败、版本不符与批次暂停各自的终点和提交状态。用本机 RC、集群批次通过与拒绝、Maestro 混合策略及只读查询对照。版式、文字和分支含义由实际浏览器复核。
