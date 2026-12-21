# Novosense Analog Agent — 分阶段里程碑与中长期演进路线图

> 本文档记录本项目从底座搭建、核心仿真闭环到中长期智能化演进的分阶段目标、交付物与验收标准，作为跨会话持续推进的唯一路线图真相。服务器零 `sudo` 部署与日常运维手册见 [docs/ops/server-deploy-guide.md](ops/server-deploy-guide.md)。

## 一、项目愿景与演进主线

面向纳芯微模拟电路工程师打造公司内网可落地的 **Agent 工作台**（基于 DeepSeek Harness），分**两大阶段**持续演进：

- **第一阶段（Phase 1｜近期主攻落地）**：打通零 `sudo` 离线底座、Virtuoso 设计库浏览、**Virtuoso/Spectre 仿真闭环 + Skill 分层记忆治理 + 品牌/账号/Token 用量配套 + Eval Hub v2**；短期后半段聚焦 **Analog Canvas 原理图集成（M5）**，完成后再统一重打全离线底座、集中实机测试与内网灰度。
- **第二阶段（Phase 2｜中长期能力深化）**：引入 **DSH Workflow Canvas 标准化工程报告自动生成（M4，2026-12-13 调至中长期）**、构建模拟电路**企业级知识库（M8）**、完善**电路设计与信息检索双领域 Benchmark（M9）**，并探索结合 **Cadence 工具链 + Agent 代码与 AI 的工艺迁移（Porting）自动化（M10）**。

```text
Phase 1（近期落地闭环）：
  零 sudo 离线底座 (M1) → 设计库侧栏与电路引用 (M2)
  → Virtuoso 仿真闭环 + Skill 分层治理 + 品牌/账号/Token 看板 + Eval Hub v2 (M3)
  → Analog Canvas 原理图集成 (M5·已落地)
  → 全离线整包验收与内网实机灰度上线 (M6/M7·v0.3 已部署 shns186)

Phase 2（中长期战略演进）：
  Workflow Canvas 标准化报告自动生成 (M4·后置) → 企业级知识库 (M8)
  → 电路设计 & 信息检索双 Benchmark (M9) → Cadence + AI Porting 自动化 (M10)
```

### 公司内网落地关键特征（设计时必须兜底）
1. **环境约束**：Rocky Linux 8.9（`glibc 2.28`）、无外网、无 npm 源、无 Git、无 `sudo`、NFS 家目录、Firefox ESR（底座已内置绿色中文版 `153.8.0esr` + 便携 IBus/Rime 雾凇拼音）、多用户共享只读底座。
2. **多项目 + 多用户目录结构**：公司 EDA 工程按 `总目录 / 产品线（如隔离驱动、信号链）/ 项目代号 / 工程师个人目录` 组织，工程师在各自项目工作目录下独立维护 `cds.lib` 与 PDK 引用；公共只读 PDK 根目录已核实为 `/home/libman/pdk/`，多产品线工程位于 `/home/project/<产品线>/<PROJ>/user/<USER>/`。
3. **内网大模型接入与账号/用量管控**：模型请求经公司内网 **速石 fastHub HTTP 中转网关**（`http://192.168.6.44:8080`，支持 OpenAI / Responses / Anthropic 三协议与只读余额接口 `/api/v1/balances/current`，涵盖 DeepSeek、Claude、GPT、Gemini 等多模型）提供，所有地址、协议与密钥外置配置；并结合账号体系将**账号 ↔ 用户 ↔ API Key** 清晰绑定，配合个人 Token 消耗统计看板实现透明可观测。

---

## 二、分阶段里程碑总览

### 第一阶段（Phase 1：近期 1 ～ 1.5 个月｜核心可用闭环与公司内网落地）

| 里程碑 | 名称 | 核心目标 | 当前状态 |
|---|---|---|---|
| **M1** | 底座与多用户隔离脚手架 | 跑通零 `sudo` 只读底座：Node 26 + DSH + 侧栏 + 离线商城 + 绿色中文 Firefox + 便携雾凇拼音 + 双用户并发验收 | ✅ 已完成（`v0.1.0`） |
| **M2** | 设计库侧边栏与工作区 `cds.lib` 绑定插件 | 工作区可选自动扫描绑定区内 `cds.lib`，右侧 `DSH-better-sidebar` 提供 Library Manager 风格浏览、聊天框电路快捷引用与复制路径 | ✅ 已完成（`v0.2.0`） |
| **M3** | Virtuoso 仿真闭环、Skill 分层治理、品牌/账号/Token 配套与 Eval Hub v2 | 已完成多 Virtuoso 自动接入、后台受控 `Xvfb` 池、防撞锁草稿、多 GUI 避忙择优与空目录防串库、实时 CNY 计费与 90 天用量总览、Skill 7 大分类及 Eval Studio | ✅ 已完成（并入 `v0.3.0`） |
| **M5** | Analog Canvas 内网适配与 DSH 深度集成 | 纯 Node 离线编辑器与独立 Cordis 插件，支持独立工作台、多标签页、命名工程与会话配对（配套 `ns-analog-canvas` Skill） | ✅ 已完成（并入 `v0.3.0`） |
| **M6** | 全离线自包含打包与多用户/实机全量验收 | 已打通无外网/无 `sudo` 完整离线交付包（v0.3.0 发布时含 9 个离线插件 / 3 套公司 Skill / 绿色 Firefox + 便携输入法 / 离线画布 / 多版本 Cadence 索引）并通过全量验收 | ✅ 已完成（`v0.3.0` 交付包） |
| **M7** | 文档收口与公司内网实机灰度上线 | 已在公司内网服务器 `shns186` 部署 `v0.3` 灰度版并沉淀运维傻瓜指南与实机基线，持续收集模拟工程师反馈 | 🚧 内网实机灰度中 |

### 第二阶段（Phase 2：中长期演进｜Workflow 报告、知识底座、评测基准与 Porting 自动化）

| 里程碑 | 名称 | 核心目标 | 当前状态 |
|---|---|---|---|
| **M4** | DSH Workflow Canvas 与标准化工程报告自动生成（已后置） | 配置并离线接入 DSH Workflow Canvas，构建模拟研发自定义 Flow，实现 Agent 自主产出固定高质量格式的架构 Review / 前仿最终 / Spec 定义等报告 | 🗺️ 中长期规划（2026-12-13 从近期移入） |
| **M8** | 模拟电路企业级知识库构建 | 沉淀并结构化接入论文、公司内部 IP 库、器件/竞品 Datasheet、工艺设计规则与历史复盘文档，提供可溯源 RAG 检索能力 | 🗺️ 中长期规划 |
| **M9** | 电路设计与信息检索双领域 Benchmark 构建 | 建立可回归的电路设计领域 Benchmark 与信息检索领域 Benchmark，量化评测模型、Skill、Workflow 与知识库效果 | 🗺️ 中长期规划 |
| **M10** | 工艺迁移（Porting）自动化 | 结合 Cadence 原生迁移/脚本工具链与 Agent 确定性代码 + AI 尺寸重算与仿真闭环调优，实现工艺 Porting 自动化 | 🗺️ 中长期规划 |

---

## 三、第一阶段（Phase 1）各里程碑详细拆解

### 里程碑 1（M1）：底座与多用户隔离脚手架（✅ 已完成）

**已交付并通过验收**：
- [x] `config/` 7 份零密钥配置模板（站点、个人、内网 HTTP 网关多协议、多项目工作区、凭证说明、离线商城策略 `userCatalogs: false`、版本锁）
- [x] `scripts/` 零 `sudo` 完整脚本链（`check-env.sh`、`build-ime-runtime.sh`、`build-base.sh`、`deploy-base.sh`、`novosense-dsh`、`novosense-firefox`、`accept-colleagues.sh`、`verify-portable-ime.sh`）
- [x] 默认中文界面（`locale: zh`）与网页内置目录选择器（`directory-picker-browse`）
- [x] 共享只读底座内置独立 Node `26.13.1` + `pnpm 11.16.0` + DSH `0.2.3-alpha.3` + 离线侧栏/商城 `.tgz` + 便携 IBus/Rime 雾凇拼音 + 绿色中文版 `Firefox 153.8.0esr`
- [x] `colleague1` / `colleague2` 双用户并发隔离实测与 `bwrap` 全屏蔽裸机沙箱验证通过

---

### 里程碑 2（M2）：设计库侧边栏与工作区 `cds.lib` 绑定插件（✅ 已完成）

**已交付并通过验收**：
- [x] `plugins/novosense-design-library` 完整前后端交付：7 个测试文件共 27 项测试全绿，真实 IC26.1 工程 27 个库与 `cdsLibDebug` 100% 对齐，验证 `ASSIGN ... DISPLAY Invisible` 默认隐藏/可切换、`gmid` OA 视图与真实 `storageDomain` 跨重载持久化。
- [x] 接入 `config/versions.lock.yaml`、`scripts/build-base.sh`、`scripts/novosense-dsh`、`scripts/accept-colleagues.sh`，以零外网自包含 `.tgz` 上架公司离线商城并通过空缓存断网安装与热挂载验证。
- [x] 通过真实 `Firefox 153.8.0esr` 实机验收（0 控制台报错）：自动扫出并绑定 `virtuoso_workspace/cds.lib`、Library/Cell/View 三级展开/一键复制路径/置顶、`＋` 与「引用电路」浮层及 `@` 触发器统一插入 DSH 原生行内芯片、「在设计库中查看 →」带词回跳右栏、明暗主题与 390px 窄屏 0 横向溢出。
- [x] 新增 `novosense-dsh open` 一键启动与自动同步插件，修复便携输入法候选窗 `ibus-ui-gtk3` 与左右 Shift 切换，通过 `bwrap` 沙箱与 `colleague1` / `colleague2` 双人并发隔离验收。

---

### 里程碑 3（M3）：Virtuoso 仿真闭环、Skill 分层治理与品牌/账号/Token 配套（🚧 M3a 已验收，M3b 收尾中）

**目标**：优先攻克模拟电路 Agent 最核心的实战闭环（调 Virtuoso 跑仿真 + 沉淀团队/个人分层 Skill 记忆），同步补齐面向公司团队试运行的品牌化、账号/API Key 绑定与个人 Token 消耗可观测能力。

**交付物**：
- [x] **1. Virtuoso Bridge 配置与多用户仿真闭环（核心代码已落地，收尾加固中）**：
  - *已落地*：`plugins/novosense-sim`（`spectre_run`、`pdk_netlist_gen`、`virtuoso_check_connection` + `turnTail` 断连引导卡 + Bash 拦截钩子）、统一离线 Python `3.11.18`（`build-python-runtime.sh`）、离线 Cadence SQLite FTS5 文档索引（`build-cadence-index.sh`）与 `26000–29999` Bridge 隔离端口；*待收尾*：合并 CDF 回调与离线 Bridge 打包修正、补齐逐点验收与安全护栏、完成 `colleague1`/`colleague2` 仿真验收。
  - 配置并对接 `/opt/virtuoso-bridge-lite`（严禁改动 `/eda` 与 Bridge 本体），打通 M2 工作区绑定的 `cds.lib` / PDK，支持按 UID 隔离 Bridge 端口（不写死 `65476`）；
  - 提供确定性 Agent Tool / MCP / Skill 组合，支持网表导出/回读、Spectre / Virtuoso 仿真触发与有界波形/指标摘要；具备严格参数校验、超时控制与子进程回收；高风险写库/放宽权限操作保留人工审批，严格区分 **拓扑展示验证** 与 **电气网表/仿真验证**。
- [x] **2. Virtuoso Bridge Skill 盘点、定制与 DSH 实测验证（3 套公司级 Skill 已入库打包，待默认开箱种子化与 B3/B4 全量验收）**：
  - *已落地*：`skills/corporate/{ns-spectre-run,ns-virtuoso-gui,ns-analog-canvas}` 与 `scripts/pack-corporate-skills.mjs`、`docs/engineering/release-benchmark.md` 及 `scripts/bench-session-report.mjs`。
  - 盘点 `/opt/virtuoso-bridge-lite/src/skills/` 现有内置 Skill 的覆盖范围与质量；
  - 评估并补充面向纳芯微常用仿真场景的 Virtuoso Bridge 专用 Skill（渐进式披露：`SKILL.md` + `references/`）；
  - 在真实 DSH 运行态实测验证原生 `skill` / `skill-filesystem` / `tool-skill` 服务能否有效扫描、识别、展示并在对话中稳定触发这些 Skill。
- [x] **3. Skill 管理插件调研与分层治理体系（`novosense-skill-hub` 已交付验收）**：
  - 调研 DSH 生态及业界先进的 Skill 管理插件与治理办法（可见性、启停开关、版本管控、冲突仲裁与审计）；
  - 设计并落地双层 Skill 架构：
    - **管理员统一预置层（只读共享 Skill）**：放进只读共享底座或团队只读目录，由管理员统一审核发布，面向全员只读生效；
    - **员工个人自建层（私有 Skill）**：存放于各自 `$DSH_HOME` / 个人工作区，互不干扰、支持明确同名优先级与“个人优秀 Skill 提报转正为团队共享 Skill”的流转机制。
- [x] **4. 公司品牌化 UI 改造与账号-用户-API Key 绑定体系（M3a 已验收）**：
  - 将 DSH 界面中的核心 Logo / 品牌标识替换为纳芯微公司相关视觉元素（优先通过独立 Cordis 插件/主题皮肤覆写或最小化可重放补丁实现，遵循升级可维护原则）；
  - 构建清晰的账号绑定机制：将 **公司账号 ↔ Linux 用户 ↔ 个人 API Key / 模型配额** 建立受控绑定（密钥仍严格隔离在个人凭证服务 `$DSH_HOME/.credentials.yaml`，零明文入库/日志，支持管理员统一配置内网网关与用户级凭证绑定）。
- [x] **5. 全员 Token 消耗统计插件配置（M3a 已验收，`dsh-context@0.90.1` 离线净化 + 速石余额融合）**：
  - 调研选型 DSH 社区高 Star 的 Token 消耗统计插件，验证与 DSH `0.2.3-alpha.3` 及离线环境兼容性；
  - 打包为自包含离线 `.tgz` 上架公司离线商城并纳入底座默认预配清单，使每位工程师开箱即可查看个人会话与累计 Token 消耗量及成本估算。

**验收标准**：
1. 在真实 `Workspace_IC261/virtuoso_workspace` 工程中，Agent 可基于已绑定设计库调用 `virtuoso-bridge-lite` 完成端到端仿真查询/运行并输出结构化指标摘要。
2. DSH 运行态可有效发现并触发管理员只读共享的 Virtuoso Bridge Skill 与员工个人自建 Skill，二者目录权限、优先级清晰且互不串扰；沉淀 Skill 管理插件调研与治理规范文档。
3. DSH 页面展示公司品牌视觉标识；账号、Linux 用户与个人 API Key 绑定关系清晰且安全隔离；全员默认具备 Token 消耗统计看板。
4. 通过 `colleague1` / `colleague2` 双用户并发隔离与真实 Firefox 明暗/390px 界面验收。

---

### 里程碑 4（M4）：DSH Workflow Canvas 配置与模拟研发标准化报告自动生成（🗺️ 已调至 Phase 2 中长期规划）

**目标**：引入并离线配置 **DSH Workflow Canvas** 插件，将模拟电路研发中最耗时的评审与总结文档沉淀为可复用、可编排的标准化工作流，让 Agent 按固定工程模板自动产出高质量报告。

**交付物**：
- [ ] 调研、验证并离线打包配置 **DSH Workflow Canvas** 插件（兼容 DSH `0.2.3-alpha.3` 与只读离线商城，纳入全员标配或团队精选目录）。
- [ ] 设计并固化面向模拟电路研发的**自定义 Workflow（Flow）**，串联设计库读取、Virtuoso/Spectre 仿真数据提取、指标核对与固定格式报告生成步骤：
  - **电路架构 Review 报告 Flow**（Architecture Review Report）
  - **前仿最终报告 Flow**（Pre-Layout Simulation Final Report）
  - **Spec 定义报告 Flow**（Specification Definition Report）
- [ ] 建立固定格式的 Markdown/文档报告模板与自动化结构校验清单（确保必填章节、关键仿真表格、PVT/Corner 覆盖、数据溯源引用不缺失）。

**验收标准**：
1. 工程师可在工作台内直接打开并使用预置自定义 Flow（亦支持个人基于模板复制微调）。
2. 在真实工程上下文中运行自定义 Flow，Agent 能端到端自主生成**格式规范统一、数据有据可查、可直接用于组内评审**的电路架构 Review 报告、前仿最终报告与 Spec 定义报告。

---

### 里程碑 5（M5）：Analog Canvas 内网适配与 DSH 深度集成（✅ 已完成）

**目标**：把 `analog-canvas`（0.9.2）适配到公司内网环境，并以独立 Cordis 插件接入 DSH 与 `DSH-better-sidebar`，补齐可视化原理图绘制与编辑体验。

**交付物**：
- [x] `patches/analog-canvas/` 对 `0.9.2 @ 660e36cb` 应用离线补丁，构建静态编辑器与纯 Node 模块，复用底座 Node `26.13.1`。
- [x] `novosense-analog-canvas` Host 管理本地工程、会话配对和进程内回环监听，不引入 `workerd` 或第二套 Node。
- [x] 完成 `DSH-better-sidebar` 面板与离线底座联调，双账号验收明暗主题、390px 窄屏和会话隔离。
- [x] 单元测试与真实引擎（`edit-engine`）回归验证（严格区分物理连通、逻辑网络、显示几何与持久数据）

---

### 里程碑 6（M6）：全离线自包含打包与多用户全量验收（✅ 已完成）

**目标**：形成可直接拷入公司内网服务器落地的完整离线交付包，并通过全套隔离与界面验收。

**交付物**：
- [x] 完整离线构建与校验脚本（所有自研及第三方插件 `.tgz`：侧栏、商城、设计库、Token 统计、Virtuoso 联动、Analog Canvas；Python 离线 wheel；管理员只读共享 Skill 包；绿色 Firefox、便携输入法与离线画布运行时全部固化）
- [x] 多用户隔离验收与真实浏览器 UI/UX 审查（明暗主题、390px 窄屏、Firefox ESR 兼容）

---

### 里程碑 7（M7）：文档收口与公司内网实机灰度上线（🚧 内网实机灰度中）

**目标**：交付给团队和公司管理员，完成实机验证与日常推广（对应 Phase 1 1 ～ 1.5 个月周期收官）。

**交付物**：
- [ ] 管理员离线部署与升级手册（只读共享底座权限设置、端口段规划、账号/API Key 绑定、内网模型网关对接、共享 Skill 与 Workflow 发布流程）
- [ ] 模拟电路工程师 5 分钟上手指南（工作区切换、`cds.lib` 绑定、仿真闭环、标准化报告生成与个人 Skill 编写）
- [ ] 回填 `docs/engineering/server-baseline.md` 中的公司服务器实机参数并完成至少 2 位模拟工程师实机试用

---

## 四、第二阶段（Phase 2：中长期演进规划）

### 里程碑 8（M8）：模拟电路企业级知识库构建（🗺️ 规划中）
- **目标**：建设公司内网私有、可溯源的模拟电路知识底座，为电路设计、问题排查、Spec 制定与报告生成提供权威上下文。
- **核心范围**：
  - 多源知识入库与结构化解析：包括但不限于 **IEEE/ISSCC/JSSC 等经典与前沿论文、公司内部 IP 库文档、器件与竞品 Datasheet、工艺 PDK 设计规则、历史项目 Review 与量产问题复盘**；
  - 支持面向模拟电路专业术语、公式、图表与参数表格的高精度检索增强（RAG）与原文引用溯源；
  - 结合权限边界做好公司核心 IP 文档的分级访问控制。

### 里程碑 9（M9）：电路设计与信息检索双领域 Benchmark 构建（🗺️ 规划中）
- **目标**：建立客观、可重复回归的评测基准体系，用数据驱动模型选型、Skill 优化、知识库调优与 Workflow 迭代。
- **核心范围**：
  - **电路设计领域 Benchmark**：覆盖典型模拟模块（如运放、带隙基准、LDO、比较器、隔离驱动/信号链关键子电路）的架构分析、参数 Sizing、网表/仿真闭环达标率与标准化报告质量评分；
  - **信息检索领域 Benchmark**：覆盖论文、IP 库与 Datasheet 问答的检索召回率、精确率、关键参数提取准确率与引用忠实度（抑制幻觉）；
  - 支持多款内网候选大模型横向自动化跑分与版本回归对比。

### 里程碑 10（M10）：工艺迁移（Porting）自动化（🗺️ 规划中）
- **目标**：探索并落地“**Cadence 工具链确定性能力 + Agent 代码生成与 AI 智能调优**”相结合的工艺迁移（Porting）自动化流水线，显著缩短跨工艺节点移植周期。
- **核心范围**：
  - 充分利用 Cadence 自身迁移与脚本能力（SKILL / Ocean / ADE / 器件映射与规则检查）完成确定性的网表与器件映射；
  - 由 Agent 结合知识库、设计库与 Virtuoso/Spectre 仿真闭环，自主完成初始尺寸估算、Corner/PVT 批仿真脚本生成、指标偏差分析与迭代尺寸调优，并自动输出 Porting 差异对比与验收报告；
  - 关键写库与最终签核环节保留工程师人工确认门禁。

---

## 五、已拍板的关键架构决策（持续更新）

- **零 `sudo`、任意目录可拷贝的共享底座**：底座脚本全部采用相对路径自定位（绝不写死 `/opt`），全程无需 `sudo`；在公司由普通账号拷到任意有权限的公共/团队目录并通过 `chmod -R a+rX`（及可选 `a-w`）开放只读共享；本机 WSL 验收默认部署到 `/var/tmp/novosense-analog-agent-base`。
- **一站式内置运行时**：底座内置独立 Node `26.13.1` + `pnpm 11.16.0` + DSH `0.2.3-alpha.3` + 离线插件 `.tgz` + 自包含便携 IBus/Rime 雾凇拼音（`runtime/ime/`，仅服务 Firefox、零干扰 Cadence）+ 官方绿色中文版 `Firefox 153.8.0esr`（`runtime/firefox/`，含企业策略禁自动更新与遥测）。
- **当前插件清单**。底座预装 12 个插件，含 8 个自研插件。商城展示 9 个工程工具，包括增强侧栏、设计库、技能中心、仿真与 PDK 网表引擎、Analog Canvas、上下文洞察、动态图表与 3D 视图（`dsh-genui`）、SVG 预览和提问润色。插件市场、品牌和账号管理随底座启用。
- **插件商城管控模式**：保持 `publicCatalog: false`、`userCatalogs: false`，公司商城「发现」页仅展示管理员审核发布的只读离线插件；个人本地开发的插件通过 DSH 原生添加入口在各自环境试用。
- **Skill 分层治理原则（结构化记忆分层）**：Skill 按“管理员统一预置的只读共享层（沉淀公司/团队通用仿真与排错经验）”与“员工个人自建层（沉淀个人调试习惯与模块记忆）”严格分层，只读共享层随底座/团队只读目录受控发布，个人层存放在各自私有目录互不干扰。
- **品牌化、账号绑定与用量可观测**：公司品牌 Logo 改造遵循插件/皮肤/最小补丁原则不破坏上游可升级性；通过账号体系清晰绑定「账号 ↔ Linux 用户 ↔ 个人 API Key」，并全员标配 Token 消耗统计插件。
- **内网模型通道与密钥分层**：走公司内网 HTTP/HTTPS 中转网关，复用 DSH 原生自定义模型 API；公共网关与模型清单放站点配置，个人 API Key 仅存各自私有的 `$DSH_HOME/.credentials.yaml`。
- **端口、NFS 与后台常驻**：避开生产机 `32768–60999` 系统临时端口段，按用户号（或 UID）派生 DSH `16000–21999`、Canvas `22000–25999`、Bridge `26000–31999` 候选端口，仅绑 `127.0.0.1`、`--no-open`、关闭遥测；PID/锁/日志/活跃 Rime LevelDB 与设计库搜索索引均放本机 `/tmp/novosense-analog-agent-$USER/`（`0700`）避开 NFS 锁。
- **多项目工作区模式**：每位工程师运行一个个人 DSH 实例，通过多工作区切换不同产品线/项目目录；工作区可按需扫描并绑定目录内的 `cds.lib`（普通工作区不强制绑定，也不提供外部 `cds.lib` 绑定）。
