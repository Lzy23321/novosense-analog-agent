# 纳芯微模拟电路 Agent 工作台（Novosense Analog Agent）— 内部开发进度报告

| 项目属性 | 当前信息 |
|---|---|
| **项目名称** | **纳芯智研 · NovaLab**（`NOVOSENSE Advanced Lab` 开发运维，`novosense-analog-agent`） |
| **面向群体** | 模拟电路设计工程师、EDA / IT 运维支持团队、研发管理层 |
| **整体健康度** | 🟢 **正常推进（On Track）** |
| **当前阶段与目标周期** | **第一阶段（Phase 1｜目标周期：1 ～ 1.5 个月）**：核心闭环落地与内网灰度 |
| **第一阶段里程碑进度** | **M1、M2、M3a 已验收 + M3b 核心代码已落地（约 85%–90%）**（已完成 `NovaLab` 品牌、速石绑定/全员用量、离线 `dsh-context`、`novosense-skill-hub`、`novosense-sim`、统一离线 Python 3.11、离线 Cadence 索引与 3 套公司级 Skill；当前正在推进 CDF 修正、安全护栏与 M3b 全量 UAT 收尾） |
| **当前可部署基线** | `v0.3.0-m3a`（支持随时回退至 `v0.1.0` / `v0.2.0` / `v0.3.0-m3a`） |
| **报告更新日期** | 2026-12-11 |

---

## 一、执行摘要（Executive Summary）

### 1. 项目定位与两阶段演进路线
基于 DeepSeek Harness（DSH）构建一套**可落地于公司内网 Rocky Linux 8.9 离线环境**的纳芯微模拟电路 AI 工作台，按**两个大阶段**推进：

- **第一阶段（Phase 1｜近期 1 ～ 1.5 个月核心交付）**：夯实离线底座与设计库基础，优先打通 **Virtuoso / Spectre 仿真闭环 + Skill 分层记忆治理 + 公司品牌/账号/Token 用量配套**，继而通过 **DSH Workflow Canvas** 实现架构 Review / 前仿最终 / Spec 定义等固定格式高质量工程报告自动生成，并集成 Analog Canvas 完成全离线整包与内网实机灰度。
- **第二阶段（Phase 2｜中长期能力深化）**：构建模拟电路**企业级知识库**（论文 / IP 库 / Datasheet）、**电路设计与信息检索双领域 Benchmark**，并探索结合 **Cadence 工具链 + Agent 代码与 AI 的工艺迁移（Porting）自动化**。

### 2. 当前已达到的“开箱可用”状态
目前 **M1、M2、M3a 已验收封版，M3b 核心模块已合入 `main` 进入收尾加固**，满足公司内网严苛的生产红线（**无外网、无 npm 源、无 Git、无 `sudo`、NFS 家目录、不干扰 Cadence/EDA 环境**）：
- **一键零配置启动与品牌/账号闭环**：工程师敲 `novosense-dsh open` 即可在隔离端口拉起 `NovaLab / 纳芯智研` 工作台及底座绿色中文 Firefox（含便携雾凇拼音）；首次打开自动引导绑定个人速石 API Key、实时展示额度余额，管理员可查看全公司脱敏用量总览；
- **Virtuoso 设计库 + 分层 Skill + 受控仿真骨架齐备**：右侧栏同时承载「设计库（`@clv[...]` 引用）」与「技能中心（4 层 Skill 启停与审核发布）」；底座已集成统一离线 Python 3.11、离线 Cadence 文档 SQLite 索引、`novosense-sim`（Spectre / PDK 网表 / Virtuoso 断连护栏卡片）及 3 套公司级 Skill。

### 3. 本期进展与近期规划重点
- **已完成（M1 + M2 + M3a）**：零 `sudo` 只读共享底座、设计库侧栏、NovaLab 品牌与底座插件隐藏、速石 Key 绑定与全公司用量看板、离线 `dsh-context` 余额融合，已打标签 `v0.3.0-m3a`。
- **M3b 核心已落地、正在收尾**：交付了 `novosense-skill-hub` + NFS 轮询补丁、`novosense-sim`、离线 Python/Cadence 索引、3 套公司级 Skill 与 UAT Benchmark 规范/统计脚本；当前正集中完成 CDF 回调与离线 Bridge 打包修正、Code Review 查出的安全/可靠性加固项与双账号仿真验收，完成后封版 `v0.3.0`。
- **近期主攻（M3b 封版 → M4）**：封版 `v0.3.0` 后紧接推进 M4（DSH Workflow Canvas 自定义 Flow 自动产出固定格式工程报告）。

---

## 二、分阶段里程碑总览（Milestone Tracker）

### 第一阶段（Phase 1｜近期 1 ～ 1.5 个月：平台落地与仿真/报告闭环）

| 里程碑 | 阶段名称 | 状态 | 基线版本 | 核心目标与交付物 | 验收状态 |
|---|---|---|---|---|---|
| **M1** | 底座与多用户隔离脚手架 | 🟢 **已完成** | `v0.1.0` (`b979ea4`) | 零 `sudo` 只读共享底座：Node 26 + DSH 0.2.3 + 侧栏/离线商城 + 绿色中文 Firefox 153.8.0esr + 便携雾凇拼音 | ✅ 双同事并发隔离 + `bwrap` 裸机沙箱通过 |
| **M2** | Virtuoso 设计库侧栏与电路快捷引用插件 | 🟢 **已完成** | `v0.2.0` (`4ced1d1`) | 自研 `novosense-design-library` 插件：工作区扫描绑定 `cds.lib`、右侧栏三级浏览与复制路径、聊天框快捷引用、只读 Agent 工具、`novosense-dsh open` | ✅ 27 项单测全绿、27 库与 `cdsLibDebug` 100% 一致、真实 Firefox + 双同事通过 |
| **M3** | **Virtuoso 仿真闭环、Skill 分层治理与品牌/账号/Token 配套** | 🟡 **M3a 已验收 / M3b 收尾中（~90%）** | `v0.3.0-m3a`（封版目标 `v0.3.0`） | **M3a 已验收**：品牌、速石绑定/全员用量、离线 `dsh-context`；**M3b 核心已落地**：`novosense-skill-hub` 4 层治理、`novosense-sim`、离线 Python 3.11 与 Cadence 索引、3 套公司级 Skill、UAT 基准工具 | ✅ M3a & Skill Hub 双人验收通过；⏳ M3b 仿真加固与全量 UAT 收尾中 |
| **M4** | **DSH Workflow Canvas 与标准化工程报告自动生成** | ⚪ **待开始** | 规划 `v0.4.0` | 配置并离线接入 DSH Workflow Canvas 插件；构建模拟研发自定义 Flow；验证 Agent 自主产出高质量固定格式的电路架构 Review 报告、前仿最终报告、Spec 定义报告等 | ⏳ 待启动 |
| **M5** | Analog Canvas 内网适配与 DSH 深度集成 | ⚪ **待开始** | 规划 `v0.5.0` | Analog Canvas 0.9.2 离线/内网最小化补丁（`patches/`）、匹配 `glibc 2.28` 的 `workerd` 封装、侧栏原理图工程管理与每用户令牌隔离 | ⏳ 待启动 |
| **M6** | 全离线自包含交付包与多用户全量验收 | ⚪ **待开始** | 规划 `v0.6.0` | 汇总全部插件 `.tgz`、共享 Skill/Workflow、Python 离线 wheel、浏览器/输入法/`workerd` 的整包离线构建与断网全量回归 | ⏳ 待启动 |
| **M7** | 文档收口与公司内网实机灰度上线 | ⚪ **待开始** | 规划 `v1.0.0` | 管理员离线部署/升级与共享 Skill/Workflow 发布手册、工程师 5 分钟上手指南、回填 Rocky 8.9 实机基线、≥2 位模拟工程师实机灰度 | ⏳ 待启动 |

### 第二阶段（Phase 2｜中长期战略演进：知识库、评测基准与 Porting 自动化）

| 里程碑 | 阶段名称 | 状态 | 核心目标与远期价值 |
|---|---|---|---|
| **M8** | **模拟电路企业级知识库构建** | 🗺️ **中长期规划** | 结构化沉淀论文、公司内部 IP 库、器件/竞品 Datasheet、工艺规则与历史复盘文档，形成可溯源的领域知识检索底座（RAG） |
| **M9** | **电路设计与信息检索双领域 Benchmark** | 🗺️ **中长期规划** | 构建可回归的电路设计领域评测集与信息检索领域评测集，为内网多模型选型、Skill/Workflow 与知识库调优提供量化依据 |
| **M10** | **工艺迁移（Porting）自动化** | 🗺️ **中长期规划** | 结合 Cadence 原生工具链（SKILL / Ocean / 迁移工具）与 Agent 确定性代码 + AI 尺寸重算及仿真闭环调优，实现跨工艺 Porting 自动化 |

---

## 三、已完成里程碑详情与验收证据

### 里程碑 1（M1）：零 `sudo` 只读共享底座与多用户隔离（✅ `v0.1.0`）
- **交付内容**：相对路径自定位只读共享底座（`build-base.sh`、`deploy-base.sh`），内置 Node `26.13.1` + pnpm `11.16.0` + DSH `0.2.3-alpha.3` + 增强侧栏/离线商城 + 绿色中文 `Firefox 153.8.0esr` + 便携 IBus/Rime 雾凇拼音；UID 独立端口仅绑 `127.0.0.1`、`/tmp` 避开 NFS 锁、零修改系统桌面、零密钥模板。
- **验收证据**：`colleague1` / `colleague2` 无 `sudo` 并发隔离与只读底座哈希零变更通过；`bwrap` 全屏蔽裸机沙箱验证通过。

### 里程碑 2（M2）：Virtuoso 设计库侧栏与电路快捷引用插件（✅ `v0.2.0`）
- **交付内容**：自研 `plugins/novosense-design-library`（完整 `cds.lib` 静态解析、工作区可选自动扫描绑定、大 PDK 分页与 `/tmp` 隔离索引、右侧栏分组置顶与 Library/Cell/View 三级一键复制路径、聊天框「引用电路」浮层 + `@` 行内芯片、只读 Agent 工具 `virtuoso_design_library` + 精简库级摘要）；新增 `novosense-dsh open` 一键入口、修复便携雾凇拼音候选窗 `ibus-ui-gtk3` 与左右 Shift 切换、离线商城热挂载与启动自动同步插件。
- **验收证据**：7 个测试文件共 **27 项单测全绿**；真实 IC26.1 工程 **27 个库路径与 Cadence 官方 `cdsLibDebug` 100% 一致**；真实 `Firefox 153.8.0esr` 明暗主题/390px 窄屏 0 报错 0 溢出；`bwrap` 沙箱候选窗存活与 `colleague1` / `colleague2` 双人隔离（54,809 路径只读零变更）全通过。

### 里程碑 3a（M3a）：NovaLab 品牌、速石账号绑定与离线用量融合（✅ `v0.3.0-m3a`）
- **交付内容**：自研 `novosense-brand` 与 `novosense-account-admin`，完成 DSH 0.2.3-alpha.3 与离线商城品牌补丁、核心平台插件三层隐藏保护、`dsh-context@0.90.1` 离线净化与速石实时余额融合、本地模拟网关 `novosense-mock-fasthub`（`/balance` 与 `/admin`）及 `shns186` 生产端口规范。
- **验收证据**：完成 `scripts/acceptance/account.mjs`、`colleague1` / `colleague2` 双账号绑定与遥测 ACL 隔离验收，并打版 `v0.3.0-m3a`。

### 里程碑 3b（M3b）：分层 Skill 治理、受控仿真引擎与离线 EDA 工具链（🚧 核心已落地，收尾中）
- **已落地内容**：自研 `novosense-skill-hub`（4 层目录、审核发布与 `.prev` 回滚、双内置 Skill 创作器）与 `patches/dsh-nfs-skill-watch` NFS 轮询补丁；自研 `novosense-sim`（`spectre_run`、`pdk_netlist_gen`、`virtuoso_check_connection` + `turnTail` 引导卡 + Bash 拦截）；统一离线 Python `3.11.18` 与离线 Cadence FTS5 文档索引；首批 3 套公司级 Skill（`ns-spectre-run`、`ns-virtuoso-gui`、`ns-circuit-optimize`）及发版 UAT Benchmark 规范与统计脚本。
- **待收尾项**：合并 CDF 回调与离线 Bridge 打包修正、修复全仓多代理 Code Review 查出的安全/逐点状态/开箱配置 P1-P2 问题、补齐 `novosense-sim` 双人验收后封版 `v0.3.0`。

---

## 四、近期主攻详细拆解（M3 & M4）

### 里程碑 3（M3）：Virtuoso 仿真闭环、Skill 分层治理与品牌/账号/Token 配套
1. **Virtuoso Bridge 多用户隔离接入**：对接 `/opt/virtuoso-bridge-lite`（不改动 `/eda` 与 Bridge 本体），联动 M2 工作区 `cds.lib` / PDK 上下文，按 UID 隔离端口，跑通网表/仿真触发与有界波形摘要，严格区分“拓扑展示验证”与“电气网表/仿真验证”。
2. **Virtuoso Bridge Skill 核查、定制与 DSH 实测**：盘点 `/opt/virtuoso-bridge-lite/src/skills/` 现有 Skill，补充面向纳芯微常用仿真流程的专用 Skill，并在真实 DSH 运行态验证 `skill` 服务有效发现与稳定触发。
3. **Skill 管理插件调研与双层治理（结构化记忆分层）**：调研 DSH 生态及业界先进的 Skill 管理插件与治理办法，落地「**管理员统一预置只读共享 Skill**（团队级通用经验记忆）」与「**员工个人自建 Skill**（个人习惯与模块记忆）」的目录隔离、加载优先级与审核沉淀流程。
4. **公司品牌化 UI 改造与账号-用户-API Key 绑定**：将 DSH 界面 Logo 等视觉元素替换为公司品牌内容（保持上游可升级性）；构建清晰的账号绑定机制，关联 **公司账号 ↔ Linux 用户 ↔ 个人 API Key** 并严守凭证隐私隔离。
5. **全员 Token 消耗统计插件**：调研引入 DSH 社区高 Star 的 Token 消耗统计插件，离线打包上架并默认预配给每位工程师，提供个人 Token 用量与成本自查看板。

### 里程碑 4（M4）：DSH Workflow Canvas 与标准化工程报告自动生成
1. **插件接入与离线化**：调研验证并离线打包配置 **DSH Workflow Canvas**，纳入共享只读底座。
2. **模拟研发自定义 Flow 建设**：构建可复用、固定格式输出的自定义工作流，打通设计库上下文与 Virtuoso/Spectre 仿真数据读取。
3. **核心交付与验收**：在自定义 Flow 下，验证 Agent 自主产出**高质量、固定规范格式**的工程交付报告，覆盖：
   - **电路架构 Review 报告**
   - **前仿最终报告**
   - **Spec 定义报告**

---

## 五、技术基线与架构关键决策（已固化）

| 维度 | 固化基线 / 决策 | 面向公司内网的保障价值 |
|---|---|---|
| 目标操作系统 | Rocky Linux 8.9（`x86_64` / `glibc 2.28`） | 所有内置二进制、浏览器、输入法及后续 `workerd` 均以 `glibc 2.28` 为兼容底线 |
| 内置运行时 | Node `26.13.1` / pnpm `11.16.0` / DSH `0.2.3-alpha.3` | 零依赖公司服务器全局 Node，不污染系统 EDA 环境 |
| 浏览器与输入法 | 绿色中文 `Firefox 153.8.0esr` + 便携 IBus/Rime 雾凇拼音 | 彻底解决内网旧版浏览器不兼容与无中文输入法痛点，零干扰 Cadence |
| 插件、Skill 与 Workflow 治理 | 独立 Cordis 插件离线 `.tgz`；Skill 双层只读/私有隔离；标准化报告走 Workflow Canvas | 严禁魔改 DSH 核心，团队经验与报告规范统一可控、个人资产互不串扰 |
| 安全、品牌与用量可控 | 仅绑 `127.0.0.1`、UID 独立端口、账号-用户-API Key 绑定、全员 Token 看板 | 多工程师同机并发零冲突、防越权访问、模型成本透明可统计 |

---

## 六、风险管理与需公司侧协同事项（Risks & Asks）

### 1. 已通过架构设计提前化解的风险
- **无外网 / 无 `sudo` / NFS 家目录**：自包含离线构建、`a+rX/a-w` 任意目录只读部署、本机 `/tmp` 锁与索引目录彻底规避。
- **超大规模 PDK 扫描卡顿**：设计库采用首屏秒级解析 + 展开按层分页 + 隔离索引与文件数/超时护栏。
- **AI 误改电路或输出“假通过”**：高风险写库操作保留人工审批；坚持“拓扑展示”与“电气网表/仿真结论”双轨分开验收；后续通过 M9 双 Benchmark 持续量化护栏。

### 2. 需要公司侧补充 / 协同的 6 项关键输入（Asks）

| 序号 | 需协同事项 | 对应配合方 | 当前状态 | 影响的里程碑 |
|---|---|---|---|---|
| **1** | 提供公司内网大模型 **HTTP/HTTPS 中转网关地址**、可用模型清单及账号/API Key 发放与绑定规范 | IT / AI 平台团队 | 🟢 已获取速石 `fastHub` 实测基线（余 `billing_account_id` 归属待确认） | **M3 账号绑定与 Token 看板** / M7 |
| **2** | 明确公司 **公共 PDK 根目录**、多产品线目录规范，以及公司侧 Virtuoso / IC / Spectre / Bridge 版本与端口规范 | EDA 支持 / 模拟设计团队 | 🟢 已获取 `/home/libman/pdk/` 与多产品线规范（默认 Virtuoso 版本待 `module avail` 确认） | **M3 仿真闭环** / M7 |
| **3** | 提供纳芯微官方 **品牌 Logo 矢量图（SVG/PNG）与品牌视觉规范**（明暗底色适用版） | 品牌 / 内部团队 | 🟢 已按官网双折带蓝标 `#0459C1` 落地 `NovaLab / 纳芯智研` 全套矢量 SVG | **M3 品牌化 UI 改造** |
| **4** | 提供组内现行的 **电路架构 Review / 前仿最终报告 / Spec 定义报告** 模板样例 | 模拟设计团队 | 🟡 待获取 | **M4 Workflow Canvas 报告验收** |
| **5** | 确认公司 **Rocky Linux 8.9 生产服务器实机参数**（内核/GCC/Python、公共共享目录路径、本地端口段） | IT / EDA 运维 | 🟢 已完成 `shns186` 实机基线收录（共享发布目录 `/apps/ai_studio/dsh/` 权限待申请） | M3 / M5 / M6 / M7 |
| **6** | 确定首批参与灰度的 **≥2 位模拟电路工程师**（同步征集团队共享 Skill 与后续 Phase 2 知识库素材清单） | 模拟设计团队 | ⚪ 计划中 | M3 / M7 / Phase 2 |

---

## 七、版本发布与回退锚点（Release Log）

| 版本标签 | 对应提交 | 发布定位 | 快速检出 / 回退命令 |
|---|---|---|---|
| `v0.1.0` | `b979ea4` | M1 基线版：零 `sudo` 只读共享底座、绿色中文 Firefox、便携雾凇拼音、双人隔离 | `git checkout v0.1.0` |
| `v0.2.0` | `4ced1d1` | M2 基线版：新增 Virtuoso 设计库侧栏与电路快捷引用、`novosense-dsh open`、候选窗修复 | `git checkout v0.2.0` |
| `v0.3.0-m3a` | `bb77abe` | M3a 基线版：NovaLab 品牌化、速石账号绑定与全员用量、离线 `dsh-context` 余额融合、`shns186` 基线 | `git checkout v0.3.0-m3a` |
| `main`（最新） | 持续更新 | 已合入 M3b 核心模块（Skill Hub、受控仿真、离线 Python/Cadence 索引、3 套公司级 Skill、UAT 基准工具），正在收尾封版 `v0.3.0` | `git checkout main` |

> 本文档随每个里程碑交付同步更新，详细工程红线与技术路线参见仓库内 [docs/ROADMAP.md](ROADMAP.md) 及 `docs/engineering/` 目录。
