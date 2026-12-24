# 后端、Cordis 插件、工具与市场规范

> 完整整合自 DeepSeek Harness 官方文档（`cordis-primer.zh.md`、`docs/core-guidelines/backend.zh.md`、`general.zh.md`）、创造模式官方技能（`dsh-doc/references/host-plugin.md`、`plugin-development.md`、`practices.md`、`configuration.md`、`user-actions.md`、`tool-design.md`、`mcp-bundle.md`、`dsh-version.md`）以及 `dshmarket` 打包上架约束。

## 1. Bundle 清单、元数据与版本声明

1. **标准 Bundle 结构**
   - `package.json` 必须声明 `"type": "module"`、`"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`、完整的 `exports`（含 `"."`、`"./locale/*.json"`、`"./icon"`）以及准确的 `files` 白名单。
   - 本地目录联调时 `files` 不会过滤，因此**打包发布（`npm pack`）前必须核验 `.tgz` 内实际文件清单**，避免漏掉运行时文件、locale、icon 或文档。
2. **展示元数据与图标**
   - 至少提供 `locale/en.json` 与 `locale/zh.json`，包含准确的 `meta.title`、`meta.description`（以及可选的 `meta.detail`，例如 `docs/DETAIL.md`，大小 ≤1 MiB 且不得用原始 HTML）。
   - 图标支持 SVG/PNG/JPEG/WebP，大小 ≤256 KiB，必须位于包内（禁止绝对路径、外链 URL 或越界软链接）。
3. **版本约束（`engines.dsh`）**
   - 必须以目标运行态 DSH 版本为下限并**保留预发布后缀**：例如面向 `0.2.3-alpha.4` 时写 `"engines": { "dsh": "^0.2.3-alpha.4" }`（写 `^0.2.3` 会直接被预发布版拒绝加载）。
   - 禁止在 `engines.dsh` 写空值、非法表达式或 `workspace:`。
4. **`dshmarket` 插件市场硬约束**
   - `dependencies` / `peerDependencies` / `optionalDependencies` 中**严禁声明 `cordis`**。
   - `package.json` 的 `scripts` 中**严禁包含 `preinstall` / `install` / `postinstall` / `prepare`** 等安装期脚本。
   - 面向公司离线分发时，打包为包含运行依赖的自包含 `.tgz`，并确保离线模式可安装启用。

## 2. Cordis 插件架构与生命周期红线

1. **只通过服务与事件解耦**
   - 通过 `inject` 声明必需服务；可选服务放 `ctx.inject([...], ...)`，避免在不含该服务的 profile 中启动崩溃。
   - 所有副作用（事件监听、定时器、路由、工具、提示词段）必须通过 `ctx.effect()` / `ctx.on()` 注册并正确释放，禁止在模块顶层累积无法清理的全局单例状态。
   - 给单个 Agent 挂钩子时，在 `agent/created` 中注册到 `agent.ctx.effect()`，同时把 disposer 按 agent 记在插件自己的 effect 中，防止插件卸载时泄漏。
2. **事件驱动 + 投影状态，禁止轮询与污染会话日志**
   - 使用生命周期事件（如 `turn/end`、`assistant/message`、`tool/result`、`agent/assistant-stream`）驱动逻辑，**严禁写循环轮询 `agent/status`**。
   - 独立条目通过对应注册表注册，不要把多类扩展硬塞进单一插件的静态配置数组里。
   - 从会话派生状态必须使用 `ctx.sessionProjections`（纯同步 `apply(state, event)`，忽略无关事件返回原引用，状态为纯 JSON 并维护 `stateVersion`），需要给前端看的值通过 `wire.view` 下发。
   - **严禁往 Session 写入自定义新 `type` 的事件**（会导致历史会话无法重新打开）。插件自有业务数据存独立存储服务或用户个人数据目录。
   - 定时触发 Agent 工作用 `agent.followup()`（会唤醒 Agent）；`agent.inject()` 仅追加上下文不唤醒，且定时器必须在所属 effect 清理。
   - 扩展提示词用 `ctx.systemPrompt.section()`，修改工具结果用 `tools/post-execute`，不要拦截 `system-prompt/assemble` 增删工具。
3. **公共接口设计**
   - 公共方法参数尽量避免传入回调（优先返回对象/Promise/事件），降低耦合。

## 3. 配置持久化、密钥安全与“一处逻辑两方复用”

1. **插件配置持久化红线**
   - **严禁插件自己去查找、解析或改写用户的 `cordis.patch.yml`**（那是用户的配置文件，含其他插件、注释和 `!!js` 表达式）。
   - 必须使用宿主提供的 `configEditor`：
     ```js
     const entry = ctx.fiber.entry
     const editor = ctx.get('configEditor')
     if (!entry || !editor) throw new Error('Configuration cannot be saved in this profile')
     await editor.edit(entry, current => ({ ...current, field: value }))
     ```
   - 需就地热更新不重启插件的配置项声明 `.volatile()`；保存被上层配置拒绝时必须明确报错，不得假装保存成功。
2. **密钥与凭证隔离**
   - API Key、登录令牌、本地工程 Token 等敏感信息**严禁写入插件 Config、日志或 Git**，必须通过宿主凭证服务存储：环境变量型 `CredentialRef`（如对接 `apiKeyEnv: NOVOSENSE_GATEWAY_KEY`）使用 `ctx.credentials.set()` / `unset()`；插件自有结构化 `<scope>/<id>` 凭证记录使用 `ctx.credentials.modifyRecord()`。
3. **一个操作，两个调用方（UI 与 Agent 共享逻辑）**
   - 插件 UI 上能做的数据/配置修改操作，在 Host Service 中**只实现一遍**：
     - 前端按钮通过远端命令（如 `ctx.remote.commands.execute()`）调用并展示错误；
     - Agent 工具（`defineTool`）调用同一份 Host Service 方法并返回结构化结果。
   - **授权红线**：审批工具调用、回答 Agent 提问、放宽安全策略等涉及人类授权的操作，**永远只允许用户操作，禁止暴露给 Agent 工具**。

## 4. Agent 工具（Tool）、Skill 与 MCP 接入规范

1. **Tool 设计原则**
   - 描述行为与返回值，不泄露出内部实现细节；参数默认值、取值范围和搭配条件写在参数 schema 上，不在系统提示词里重复复述工具定义。
   - 返回结果**必须有界精简**：返回摘要 + 标识符/文件路径供按需拉取详情，严禁把整份几万行仿真日志或大文件直接塞回上下文。
   - 破坏性操作前显式展示关键约束与前置校验。
2. **Skill 设计与分层治理原则**
   - 遵循渐进式披露：`SKILL.md` 保持精简（入口流程 + 索引表，控制在单次读取不会被截断的大小内），详细参考拆分到 `references/` 按需读取。
   - **双层隔离治理（团队共享记忆 vs 个人经验记忆）**：管理员统一审核发布的共享 Skill 随只读底座或团队只读目录分发，面向全员只读生效；员工个人自建 Skill 存放于各自私有目录（个人 `$DSH_HOME` 或个人工作区），严禁普通员工反向修改共享层，且须明确同名冲突时的加载优先级与审校沉淀流程。
   - 每次新增或引入外部 Skill（如 `virtuoso-bridge-lite` 内置或定制 Skill）后，必须在真实 DSH 运行态验证其能否被 `skill` 服务有效发现、展示与触发。
3. **MCP 接入规范**
   - 优先通过纯配置型 Bundle 挂载 `@deepseek-ai/dsh-mcp-client`（支持 `streamable-http` 或 `stdio`，设置 `failOnStartupError: true`），不重复造 MCP 传输层。
   - 密钥通过 Loader `!!js` 从凭证引用，不把明文写死在配置或对话中；排错时修复同一个 Bundle，不制造重复 Bundle。
   - 涉及外部子进程或临时目录的测试/工具，必须使用独占临时目录、设置超时上限并等待清理完成。

## 5. Analog Canvas 改造与集成规范（源自 `upstream/analog-canvas`）

> [!NOTE]
> [离线构建器](../../patches/analog-canvas/build-offline-analog-canvas.mjs) 对锁定的 `analog-canvas 0.9.2 @ 660e36cb` 应用补丁，生成静态编辑器与纯 Node 运行模块。[独立 Cordis 插件](../../plugins/novosense-analog-canvas/README.md) 复用个人 DSH 的 Node 26.13.1 进程，按需在 `127.0.0.1` 启动 HTTP/WebSocket 监听（默认 `22000–25999`），不启动 `workerd` 或第二个 Node 进程。
>
> 侧栏由 `DSH-better-sidebar` 承载，编辑器通过一次性票据打开。Host 按用户、会话和编辑器实例隔离工程与授权；助手访问工程前须获人工配对许可，不能把启动地址或票据写入会话、日志或工具结果。

1. **外部插件优先，本体改动走最小补丁（Overlay）**
   - 与 Analog Canvas 集成时，优先作为外部插件只通过 Canvas 的 4 个公开稳定契约交互：`project-file`（`.icproj.json`）、`rnl`、`agent-api`、`eda-source`（版本统一登记在 `interfaces.json`）。
   - 若因公司内网需求必须改造 Canvas 本体（如本地工程保存、本机 Agent 配对、去除外链），改动必须以可重放的最小补丁形式维护在主仓库 `patches/` 下，不直接把上游源码改乱。
2. **写入必须走唯一权威**
   - 修改电路或工程数据必须通过 Canvas 的模型与事务权威（`edit-engine` / `model` / `project-protocol`）；`derived` 等派生层保持只读职责，禁止绕过事务手改底层结构。
3. **四层语义严格分离（模拟电路红线）**
   - 严格区分 **物理连通（physical connectivity）**、**逻辑网络身份（logical net）**、**显示几何（display geometry）** 与 **持久数据（persisted data）**，禁止把画图几何与电气连通混为一谈。
4. **拓扑展示与电气结论分开验收**
   - 界面/SVG 看起来正确 ≠ 电气网表正确；涉及真实电路行为的结论必须提供网表回读或仿真证据，并在验收记录中分别标注“拓扑展示”与“电气验证”。
5. **用真实引擎测试，不弱化断言**
   - 能通过真实 `edit-engine` 或公开接口验证的行为，不用手写假替身替代证据；未解决问题如实保留记录，严禁通过删除旧边界用例或降低断言标准假装通过。
6. **子助手复用、并发排队与乐观锁红线**
   - 子助手访问画布须通过底座权威 `subagents.rootOf()` 校验归属，开画布与人工配对由主会话独占，子助手 `canvas_open` 严格只读静默。
   - 多画布按 `editorInstanceId` 独立并行，同画布走有界 FIFO 排队（关闭/交接排空防饿死）；写入须经入口同步基线快照与离线补丁 [runtime-overlay.mjs](../../patches/analog-canvas/runtime-overlay.mjs) 的原子版本校验（`expectedRevision`、`expectedStructureRevision`、`expectedDocumentRevisions`，覆盖拆分批次与跨文档结构编辑），写入取消或回执不确定时须保持写锁至落定并失效基线，禁止静默重放。

## 6. 通用后端防翻车铁律（5 条）

1. **最小改动原则**：只改当前任务明确涉及的范围，不顺手“重构”无关文件或逻辑。
2. **外部边界全部设防**：调用外部进程（Spectre / Virtuoso / Bridge / `workerd`）或执行文件/网络 I/O 时，必须做输入参数校验、设明确超时上限、退出清理子进程，并返回清晰结构化错误原因，**严禁 `catch {}` 静默吞错**。
3. **确定性优先于 AI 猜测**：凡是能靠脚本、Schema 校验或自动化测试把关的约束，必须写成确定性代码，不靠提示词赌模型自觉。
4. **单点真相（Single Source of Truth）**：同一份版本、配置或接口契约只在仓库中定义一处，其余位置引用它，禁止复制多份导致改漏。
5. **中文提示词与多模态默认契约**：面向工程师的系统提示词、工具描述与公司 Skill 统一使用中文（品牌身份与 `deployment:persona-prefix` 由 `novosense-brand` 统一本地化）；站点模型模板默认开启 `defaultInput: [text, image]` 与 `maxTokens: 65536`。
