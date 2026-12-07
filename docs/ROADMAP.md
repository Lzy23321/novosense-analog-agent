# Novosense Analog Agent — 项目里程碑与推进路线图

> 本文档记录本项目从底座搭建到公司内网落地的分阶段目标、交付物与验收标准，作为后续跨会话持续推进的唯一路线图真相。对外面向团队/管理层的进度汇报见 [docs/PROJECT_PROGRESS.md](PROJECT_PROGRESS.md)。

## 一、项目愿景与核心场景

面向纳芯微模拟电路工程师打造公司内网可落地的 **Agent 工作台**（基于 DeepSeek Harness），服务最核心的模拟电路日常闭环：

```text
工作区绑定 cds.lib（识别设计库/PDK）→ 调 Virtuoso / Spectre 跑仿真与分析波形 → 画/改原理图（Analog Canvas）→ 给出优化建议
```

### 公司内网落地关键特征（设计时必须兜底）
1. **环境约束**：Rocky Linux 8.9（`glibc 2.28`）、无外网、无 npm 源、无 Git、无 `sudo`、NFS 家目录、Firefox ESR（底座已内置绿色中文版 `153.8.0esr` + 便携 IBus/Rime 雾凇拼音）、多用户共享只读底座。
2. **多项目 + 多用户目录结构**：公司 EDA 工程按 `总目录 / 产品线（如隔离驱动、信号链）/ 项目代号 / 工程师个人目录` 组织，工程师在各自项目工作目录下独立维护 `cds.lib` 与 PDK 引用；公共 PDK 根目录为统一路径（待上机后填入配置模板）。
3. **内网大模型接入**：模型请求经公司内网 **HTTP/HTTPS 中转网关** 提供（涵盖 Claude、DeepSeek、GPT 等多模型），所有地址、协议与密钥均外置配置，不写死在代码中。

---

## 二、六大里程碑总览

| 里程碑 | 名称 | 核心目标 | 当前状态 |
|---|---|---|---|
| **M1** | 底座与多用户隔离脚手架 | 跑通零 `sudo` 只读底座：Node 26 + DSH + 侧栏 + 离线商城 + 绿色中文 Firefox + 便携雾凇拼音 + 双用户并发验收 | ✅ 已完成（已打标签 `v0.1.0`） |
| **M2** | 设计库侧边栏与工作区 `cds.lib` 绑定插件 | 工作区可选自动扫描绑定区内 `cds.lib`，右侧 `DSH-better-sidebar` 提供 Library Manager 风格浏览、聊天框电路快捷引用与复制路径 | ✅ 已完成（已打标签 `v0.2.0`） |
| **M3** | Virtuoso / Spectre 仿真闭环与 Skill 分层治理体系 | 配置对接 `virtuoso-bridge-lite`，核查并完善 Virtuoso 专用 Skill 在 DSH 中的有效识别与触发，调研并落地管理员只读共享 Skill 与员工个人自建 Skill 的分层管理机制，打通网表/仿真/波形分析闭环 | 🚧 下一阶段优先实施 |
| **M4** | Analog Canvas 内网适配与 DSH 深度集成 | 落地 Canvas 最小补丁与自研 Cordis 插件，实现侧栏内打开/管理本地原理图工程与每用户独立令牌隔离 | ⏳ 待开始 |
| **M5** | 全离线自包含打包与多用户全量验收 | 产出无外网/无 `sudo` 完整离线交付包，完成多账号并发、断网安装与浏览器 UI/UX 全量验收 | ⏳ 待开始 |
| **M6** | 文档收口与公司内网实机灰度 | 完善管理员与工程师上手手册，补齐公司 Rocky 8.9 服务器实机基线参数并灰度上线 | ⏳ 待开始 |

---

## 三、各里程碑详细拆解

### 里程碑 1（M1）：底座与多用户隔离脚手架（✅ 已完成）

**已交付并通过验收**：
- [x] `config/` 7 份零密钥配置模板（站点、个人、内网 HTTP 网关多协议、多项目工作区、凭证说明、离线商城策略 `userCatalogs: false`、版本锁）
- [x] `scripts/` 零 `sudo` 完整脚本链（`check-env.sh`、`build-ime-runtime.sh`、`build-base.sh`、`deploy-base.sh`、`novosense-dsh`、`novosense-firefox`、`accept-colleagues.sh`、`verify-portable-ime.sh`）
- [x] 默认中文界面（`locale: zh`）与网页内置目录选择器（`directory-picker-browse`）
- [x] 共享只读底座内置独立 Node `26.13.1` + `pnpm 11.16.0` + DSH `0.2.3-alpha.3` + 离线侧栏/商城 `.tgz` + 便携 IBus/Rime 雾凇拼音 + 绿色中文版 `Firefox 153.8.0esr`
- [x] `colleague1` / `colleague2` 双用户并发隔离实测与 `bwrap` 全屏蔽裸机沙箱（连系统 Firefox 与系统输入法全屏蔽）验证通过

---

### 里程碑 2（M2）：设计库侧边栏与工作区 `cds.lib` 绑定插件（✅ 已完成）

**目标**：打造模拟电路 Agent 的最核心地基能力——在 `plugins/novosense-design-library/` 开发独立自包含 Cordis 插件，服务工程师在 Virtuoso 项目中快速浏览/搜索 Library-Cell-View、一键引用到对话上下文并复制绝对路径。

**已对齐的关键设计原则（结合旧版 `dsh-design-library` 复盘改进）**：
1. **工作区可选绑定（仅 2 种清晰状态，不做外部 `cds.lib` 绑定）**：
   - **普通工作区**：不绑定 `cds.lib`，纯代码/文档项目零打扰；
   - **绑定区内 `cds.lib` 的模拟工作区**：选定工作区文件夹后自动浅层扫描该目录（遇到 `.oalib`/`cdsinfo.tag` 自动剪枝），列出找到的 `cds.lib` 供用户勾选绑定；绑定关系按稳定的 `workspaceId` 存入插件自有 `ctx.storageDomain`（个人 `$DSH_HOME/storages/`），绝不写工作区源码或 `cordis.patch.yml`。
2. **挂载到 `DSH-better-sidebar` + 聊天框快捷搜索引用**：
   - 右侧面板通过 `ctx.betterSidebar.registerTab({ id: 'novosense:library-manager', ... })` 注册，支持浏览展开、保留滚动位置、单击选中、点 `＋` 引用、Library/Cell/View 三级行一键复制绝对路径；
   - 聊天框旁通过官方 Slot（`conversation.input.left`）提供「引用电路」按钮 + React `createPortal` 快捷搜索浮层（展示前 8 条并支持“在设计库中查看”一键跳右栏），并接入 `@` 触发器与统一结构化引用。
3. **公司大 PDK + NFS 防卡死**：
   - 首屏仅解析 `cds.lib` 秒级列出 Library；展开时按层分页读 Cell/View；
   - 跨库搜索走**独立扫描隔离 + 本机 `/tmp/novosense-analog-agent-$USER/` 轻量索引缓存**，带文件数/超时上限，绝不阻塞 DSH 主进程。
4. **完整 Cadence `cds.lib` 语义与合理库分类**：
   - 支持 `INCLUDE`、`SOFTINCLUDE`、`DEFINE`、`SOFTDEFINE`、`UNDEFINE`、`ASSIGN <lib> DISPLAY Invisible`、注释、续行、软链接真实路径解析（对照 `cdsLibDebug` 抽样核对）；
   - 按工作区读取配置的 EDA/PDK 环境变量快照展开 `$VAR`（纯静态解析，不执行 shell）；
   - 按**定义来源 + 路径归属**区分「设计库 / 参考库」（不再单靠 `W_OK` 权限误判），并支持置顶常用库。
5. **一处逻辑两方复用 + 离线商城标准打包**：
   - 同一 Host Service `clvCatalog` 同时服务前端 Fetch 路由与 Agent 只读工具 `virtuoso_design_library`；
   - 严格遵守 `frontend.md`（不导 DSH 内部 UI 包、不用 iframe、`ctx.effect()` 统一注入前缀样式、人话报错、剪贴板降级、完整中英文 `locale/*.json`、兼容明暗主题与 390px 窄屏）；
   - `"engines": { "dsh": "^0.2.3-alpha.3" }`、无安装期脚本、接入 `build-base.sh` 直接上架公司只读离线商城。

**已通过验收**：
- [x] `plugins/novosense-design-library` 完整前后端交付：7 个测试文件共 27 项测试全绿，真实 IC26.1 工程 27 个库与 `cdsLibDebug` 100% 对齐，验证 `ASSIGN ... DISPLAY Invisible` 默认隐藏/可切换、`gmid` OA 视图与真实 `storageDomain` 跨重载持久化。
- [x] 接入 `config/versions.lock.yaml`、`scripts/build-base.sh`、`scripts/novosense-dsh`、`scripts/accept-colleagues.sh`，以零外网自包含 `.tgz` 上架公司离线商城并通过空缓存断网安装校验与热挂载验证。
- [x] 通过真实 `Firefox 153.8.0esr` 实机验收（0 控制台报错）：自动扫出并绑定 `virtuoso_workspace/cds.lib`、三级展开/复制路径/置顶、`＋` 与快捷浮层插入 DSH 原生行内芯片、「在设计库中查看 →」带词回跳右栏、明暗主题与 390px 窄屏 0 横向溢出。
- [x] 新增 `novosense-dsh open` 一键启动与自动同步插件，修复便携输入法候选窗 `ibus-ui-gtk3` 与左右 Shift 切换，通过 `bwrap` 沙箱与 `colleague1` / `colleague2` 双人并发隔离验收。

---

### 里程碑 3（M3）：Virtuoso / Spectre 仿真闭环与 Skill 分层治理体系（🚧 下一步优先）

**目标**：优先打通模拟电路 Agent 最核心的实战能力——让 Agent 能在多用户/多项目隔离前提下稳定调用 Virtuoso / Spectre 运行仿真并解析结果，同时建立面向团队的 **Skill（结构化记忆与工程经验）分层治理体系**。

**交付物**：
- [ ] **Virtuoso Bridge 配置与多用户隔离接入**：配置并对接 `/opt/virtuoso-bridge-lite`（不改动 `/eda` 与 Bridge 本体），支持按工作区动态切换 `cds.lib` / PDK、按 UID 隔离 Bridge 端口（不写死 `65476`），具备严格输入校验、超时上限与子进程回收。
- [ ] **Virtuoso Bridge 内置 Skill 核查与专项定制**：
  - 全面盘点 `/opt/virtuoso-bridge-lite/src/skills/` 现有内置 Skill 的覆盖面与适配度；
  - 评估并补充面向纳芯微日常仿真的 `virtuoso-bridge-lite` 专用 Skill（遵循渐进式披露：`SKILL.md` 精简入口 + `references/` 按需加载）；
  - **DSH 实机识别与触发验收**：验证 DSH 原生 `skill` / `skill-filesystem` / `tool-skill` 服务能够准确扫描、识别、展示并在真实对话中稳定命中这些 Skill。
- [ ] **Skill 治理调研与分层管理机制（团队共享记忆 + 个人自建记忆）**：
  - 调研 DSH 生态及业界先进的 Skill 管理插件与治理实践（如发现机制、版本管控、启用/停用、冲突仲裁与审计）；
  - 设计并落地双层 Skill 架构：
    1. **管理员统一预置的只读共享 Skill**：随共享只读底座或团队只读目录分发，全员只读生效、由管理员统一评审升级（沉淀通用仿真流程、网表检查、收敛排错等团队级经验记忆）；
    2. **员工个人自建 Skill**：存放于个人 `$DSH_HOME` / 个人工作区目录，支持工程师沉淀个人电路调试习惯与模块经验，与共享层清晰隔离、互不污染；明确同名冲突时的加载优先级与个人优秀 Skill 提报入库流程。
- [ ] **仿真执行与结果分析闭环**：提供确定性 Agent Tool / MCP / Skill 组合，实现网表导出/回读、Spectre / Virtuoso 仿真触发与有界波形/指标摘要；高风险写库或放宽权限操作保留人工审批，严格区分 **拓扑展示验证** 与 **电气网表/仿真验证**。

**验收标准**：
1. 在真实 `Workspace_IC261/virtuoso_workspace` 工程中，Agent 可基于已绑定设计库调用 `virtuoso-bridge-lite` 完成一次端到端仿真查询/运行并输出结构化指标摘要。
2. DSH 运行态可有效发现并触发管理员共享的 Virtuoso Bridge Skill 与员工个人自建 Skill，二者目录权限与优先级符合设计且互不串扰。
3. 形成 Skill 管理插件调研结论与纳芯微 Skill 分层治理规范，并通过 `colleague1` / `colleague2` 双用户隔离实测。

---

### 里程碑 4（M4）：Analog Canvas 内网适配与 DSH 深度集成（⏳ 待开始）

**目标**：把 `analog-canvas`（0.9.2）适配到公司内网环境，并以独立 Cordis 插件接入 DSH 与 `DSH-better-sidebar`，补齐可视化的原理图编辑与画布交互体验。

**交付物**：
- [ ] `patches/` 下的 Analog Canvas 最小化补丁（本地工程保存、本机 Agent 配对、去除外网依赖、匹配 `glibc 2.28` 的 `workerd` 启动封装）
- [ ] `plugins/` 下的自研插件（如 `novosense-analog-canvas`）：Host Service 统一管理本地工程、会话与每用户独立令牌；前端 React 面板挂入 `DSH-better-sidebar`
- [ ] 单元测试与真实引擎（`edit-engine`）回归验证（严格区分物理连通、逻辑网络、显示几何与持久数据）

---

### 里程碑 5（M5）：全离线自包含打包与多用户全量验收（⏳ 待开始）

**目标**：形成可直接拷入公司内网服务器落地的完整离线交付包，并通过全套隔离与界面验收。

**交付物**：
- [ ] 完整离线构建与校验脚本（所有自研及第三方插件含依赖打包为 `.tgz`，Python 离线 wheel，共享 Skill 包、绿色 Firefox、便携输入法、`workerd` 全部固化）
- [ ] 多用户隔离验收报告与真实浏览器 UI/UX 审查记录（明暗主题、390px 窄屏、Firefox ESR 兼容）

---

### 里程碑 6（M6）：文档收口与公司内网实机灰度（⏳ 待开始）

**目标**：交付给团队和公司管理员，完成实机验证与日常推广。

**交付物**：
- [ ] 管理员离线部署与升级手册（只读共享底座权限设置、端口段规划、内网模型网关对接、共享 Skill 发布流程）
- [ ] 模拟电路工程师 5 分钟上手指南（工作区切换、`cds.lib` 绑定、仿真闭环与个人 Skill 编写）
- [ ] 回填 `docs/engineering/server-baseline.md` 中的公司服务器实机参数并完成至少 2 位模拟工程师实机试用

---

## 四、已拍板的关键架构决策（持续更新）

- **零 `sudo`、任意目录可拷贝的共享底座**：底座脚本全部采用相对路径自定位（绝不写死 `/opt`），全程无需 `sudo`；在公司由普通账号拷到任意有权限的公共/团队目录并通过 `chmod -R a+rX`（及可选 `a-w`）开放只读共享；本机 WSL 验收默认部署到 `/var/tmp/novosense-analog-agent-base`。
- **一站式内置运行时**：底座内置独立 Node `26.13.1` + `pnpm 11.16.0` + DSH `0.2.3-alpha.3` + 离线插件 `.tgz` + 自包含便携 IBus/Rime 雾凇拼音（`runtime/ime/`，仅服务 Firefox、零干扰 Cadence）+ 官方绿色中文版 `Firefox 153.8.0esr`（`runtime/firefox/`，含企业策略禁自动更新与遥测）。
- **插件商城管控模式**：保持 `publicCatalog: false`、`userCatalogs: false`，公司商城「发现」页仅展示管理员审核发布的只读离线插件；个人本地开发的插件通过 DSH 原生添加入口在各自环境试用。
- **Skill 分层治理原则（结构化记忆分层）**：Skill 按“管理员统一预置的只读共享层（沉淀公司/团队通用仿真与排错经验）”与“员工个人自建层（沉淀个人调试习惯与模块记忆）”严格分层，只读共享层随底座/团队只读目录受控发布，个人层存放在各自私有目录互不干扰。
- **内网模型通道与密钥分层**：走公司内网 HTTP/HTTPS 中转网关，复用 DSH 原生自定义模型 API；公共网关与模型清单放站点配置，个人 API Key 仅存各自私有的 `$DSH_HOME/.credentials.yaml`。
- **端口、NFS 与后台常驻**：默认端口 `30000 + (UID % 20000)` 并支持冲突顺延，仅绑 `127.0.0.1`、`--no-open`、关闭遥测；PID/锁/日志/活跃 Rime LevelDB 与设计库搜索索引均放本机 `/tmp/novosense-analog-agent-$USER/`（`0700`）避开 NFS 锁。
- **多项目工作区模式**：每位工程师运行一个个人 DSH 实例，通过多工作区切换不同产品线/项目目录；工作区可按需扫描并绑定目录内的 `cds.lib`（普通工作区不强制绑定，也不提供外部 `cds.lib` 绑定）。
