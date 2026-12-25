# Novosense 模拟电路画布（Analog Canvas）

这是 DSH 的离线 Cordis 插件。编辑器按需启动，只监听本机回环地址，复用当前用户的 DSH 进程。前后端接口定义见 `src/shared/types.ts`。

## 选一个入口开始作图

- **独立工作台**：在左侧「上下文洞察」旁点「模拟电路画布」。不需要聊天会话，也不依赖 DSH-better-sidebar。首次进入会自动打开一张空白画布。用「＋ 新建画布」或「打开工程」增加画布，点击顶部标签切换，原画布不会被替换。默认工作目录是 `~/AnalogCanvas`，首次使用时按 `0700` 创建。
- **会话侧栏**：启用 DSH-better-sidebar 后，在右侧栏「＋」菜单选择「模拟电路画布」。需要助手查看或修改电路时用这个入口。侧栏宽度不足 440 像素时，次要操作收在「更多操作」中。未启用该扩展时，插件不会创建另一套聊天侧栏或订阅会话事件。

两处都可打开个人画布目录或已添加的 DSH 工作区中的 `.icproj.json`。会话侧栏还支持文件树和「打开文件 / 跨工作区」：输入绝对路径，勾选「记住此目录」，再点「浏览」即可添加常用目录。打开文件不会切换聊天会话。只读文件请先复制到可写目录。新建工程默认保存在对应工作目录的 `.analog-canvas` 下。

「独立标签页打开」会把当前编辑器移到浏览器新标签页，不会产生第二份可写副本。请允许工作台打开弹窗；需要返回时，在原位置点「切回主页面」或「切回侧栏」。画布跟随 DSH 明暗主题，移到新标签页后仍可接收原面板转发的主题变化。

## 运行与构建

离线画布运行时与本插件分发包分开，必须包含 `dist-novosense/index.html` 和 `runtime/index.mjs`。Host 按以下顺序查找：

1. `NOVOSENSE_ANALOG_CANVAS_DIST` 指定的目录。
2. `NOVOSENSE_BASE_DIR/runtime/analog-canvas`。
3. 开发仓库的 `.runtime/cache/analog-canvas-build/dist`。

启动器显式指定 `--base` 时会清除继承的运行时覆盖配置。Host 会在当前进程内加载模块，不要使用来源不明的运行时。

在 Rocky Linux 的本插件目录执行 `unset LD_LIBRARY_PATH`，将共享底座的 `runtime/node/bin` 和 `runtime/pnpm/bin` 放在 `PATH` 前端。依次运行 `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm run build`、`pnpm test` 和 `pnpm pack`。测试需要底座锁定的 Node 版本、已构建的离线运行时和配套的标准工程样例。Host 产物已打包运行依赖，不需要开发服务器或单独的助手守护进程。

## 工作台接口

只允许 DSH 本人的登录凭据从同源访问。会话接口前缀为 `/novosense-analog-canvas/api/`；独立工作台专用前缀为 `/novosense-analog-canvas/api/standalone/`，只接受保留作用域 `__novosense_standalone__`。两者不能互换。除 WebSocket 升级及同路径的短时认证检查外，均用 `POST` 和 `Content-Type: application/json`，请求体必含 `sessionId`。下表中「目标」还需 `editorInstanceId`。

| 方法 | 除 `sessionId` 外的参数 | 返回数据 |
| --- | --- | --- |
| `open` | 可选 `editorInstanceId`、`newInstance`、`theme`、`requestPairing` | `OpenResult`。默认复用已有实例；单独传 `newInstance:true` 新建。独立主页面不接受配对请求。 |
| `status` | 侧栏可选 `claim`，包含 `editorInstanceId`、`sequence` 和 `mounted` | `workspaceRoot`、兼容旧客户端的 `instances` 和便于选择的 `editors`。 |
| `theme` | 目标和 `theme`（`light` / `dark`） | `InstanceInfo`。 |
| `handoff.start` | 目标 | `OpenResult` 和 `requestId`，用 `url` 导航预先打开的标签页。 |
| `handoff.return` | 目标 | `OpenResult` 和可选 `requestId`，用 `url` 重新载入原面板。 |
| `handoff.cancel` | 目标、`requestId`、可选 `reason:"open-failed"` | `InstanceInfo`。 |
| `roots.list` | 无 | `roots` 中包含 `path` 和 `kind`。主页面仅列出默认目录和已登记工作区；会话另支持个人目录和常用目录。 |
| `roots.browse` | 绝对路径 `path`；会话可传 `remember:true` | `path`、`entries`（名称、路径、是否为目录）、`truncated`，最多 500 项。 |
| `project.openExternal` | 绝对路径 `path`，可选 `theme` | 新实例的 `OpenResult`，编辑器启动后接收一次打开文件请求。 |

成功响应为 `{ok:true,data}`，失败为非 2xx 和 `{ok:false,error:{code,message}}`。**不要保存、记录或向助手传递启动地址或票据。**

`InstanceInfo` 包含 `editorInstanceId`、`sessionId`、`title`、`surface`、`connected`、`pairing`，以及可选的 `workspaceId`、`projectId`、`handoff`。`workspaceId` 和 `projectId` 指获准访问的编辑器工作副本和工程，不是 DSH 工作区。配对状态为 `unpaired`、`pending`、`paired`、`denied` 或 `failed`。原窗口交接协议仍用 `sidebar` 表示内嵌面板、`standalone` 表示独立浏览器标签页。`OpenResult` 可另外包含 `url` 和 `expiresAt`（毫秒时间戳）；没有 `url` 时应聚焦已有窗口，不要替换原画布。

`editors` 把 `surface` 细分为 `sidebar`（右侧栏）、`main`（独立主页面）、`tab`（独立浏览器标签页），并提供 `fileName`、`projectTitle`、`partCount`。没有关联文件或尚无可靠数据时，相应字段为 `null`。文件名只含基名，不包含路径。助手调用 `canvas_status` 时会并行读取在线已配对画布的器件数，单次读取限时 450 毫秒；不可用时回退到最近一次文件记录或未知值。

### 标签与交接

每个 DSH 页面通过原生认证 WebSocket `/novosense-analog-canvas/api/ws` 接收 `{type:"open"|"focus"|"closed",editorInstanceId,sessionId,title,sequence}`（`closed` 仅实时广播给在线页面同步清理已关闭标签，不写入待重放队列）。跨会话或跨网页重复打开同一工程时，`project.openExternal` 的 `FILE_CONFLICT` 响应附带 `owner` 占用信息，同会话直接聚焦、跨会话/跨网页可安全保存并移交；后台已空闲的干净画布受全局 LRU 上限（6 张）自动关闭释放，未保存画布受保护并在后台积压达到 5 张时集中提示批量保存并关闭。Host 在内存中为最近 128 个实例各保留一条待处理通知，重连时按序重发。侧栏通过 `status` 核对会话、工作区与实例，只有收到 `claimed: true` 的页面才打开或聚焦标签。未挂载该实例的后台页面等到可见时再处理，已有侧栏连接的实例由原面板处理。已在独立浏览器标签页连接的实例收到 `open` 时，可用 `handoff.return` 取回。卸载时关闭连接。独立主页面不接收或发送会话事件。

标签的 `meta` 只保存 `editorInstanceId`。跨工作区打开后，新面板用同一 ID 请求新票据，原票据随之失效。文件查看器使用低优先级的 `fsRead` 适配器识别复合后缀 `.icproj.json`；普通 JSON 交回代码查看器。文件树操作也只匹配工程文件。

交接时保留旧面板。点击时先打开空白标签页，再调 `handoff.start`。Host 等待编辑器刷新数据并确认就绪，直到新页面兑换票据才提交交接。导航失败要立即取消。普通票据有效期为 60 秒；准备和接管阶段分别限时 29 秒。请原样使用启动地址，重定向携带的临时片段用于在共享 Cookie 时识别正确的控制连接。重复接管会收到 4409，接管完成后旧连接关闭。

仅接受来自原画布窗口且来源与画布地址严格匹配的 `novosense-analog-canvas:return-to-sidebar` 消息。交接被拒绝时保留原窗口；若已释放，侧栏通过 `open` 事件恢复，独立主页面按状态取回。刷新或交接后，原配对失效。

## 助手工具与子助手并发

`canvas_status` 和 `canvas_open` 不接受路径。工具通过底座 `subagents.rootOf()` 解析权威归属：允许当前真实主会话及其授权子助手（含冷恢复子助手）访问该主会话已配对的画布，严格拒绝旁路聊天（`sidechat`）、普通分支会话、伪造身份、已失效根会话及独立工作台作用域（`__novosense_standalone__`）。

- **主会话独占开图与配对**：新建画布、发起人工配对与 `ask_user_question` 选图均由主会话负责（有多张画布或目标不明时列出「文件名或工程名（位置，器件数）」并附加「新建一张空白画布」）。子助手禁止调用 `canvas_open(createNew: true)`；子助手调用 `canvas_open(editorInstanceId)` 仅静默检查控制连接与配对是否在线，不触发切页、聚焦或配对请求，未就绪时返回 `PAIRING_REQUIRED`。
- **多画布真并行 + 同画布有界排队**：不同 `editorInstanceId` 互不阻塞，支持多模块 1:1 并发读写与导出。同一画布实例上的并发请求进入有界 FIFO 队列（最多 16 个等待者、排队超时 15 秒）有序串行执行；`canvas_status` 器件数探活不进入队列，关闭、撤销配对或窗口交接时自动排空排队请求并阻止新写入插队。
- **端到端防覆盖乐观锁**：`canvas_read`（支持 `get_context`、`inspect`、`verify`、只读 `netlist_code`；其中 `inspect(activity)` 除外）通过前后一致的 `bootstrapSnapshot` 为调用者建立文档/工程结构版本基线；`canvas_edit`（支持 `apply_actions` 和 `advanced_transact`）在入口同步捕获基线并经由离线编辑器补丁（`patches/analog-canvas/runtime-overlay.mjs`）原子校验 `expectedRevision`、`expectedStructureRevision` 与 `expectedDocumentRevisions`（含拆分批次与跨文档结构编辑）。子助手写入前必先 `canvas_read`（否则返回 `BASELINE_REQUIRED`）；主会话仅在初始单写入者且未发生冲突或不确定写入时的单文档编辑中允许直接写入；子助手及多写入者协作模式下禁止工程级 `undo`/`redo`。遇到 `CANVAS_WRITE_CONFLICT` 或写入取消/超时/回执不可用（`REQUEST_RESULT_UNAVAILABLE`）时，FIFO 保持写锁直至底层落定并失效受影响基线，严禁直接重放原事务，必须重新 `canvas_read` 核对。
- **命名保存**：`canvas_save` 复用与界面一致的 `editor-save` 事务并接入同实例 FIFO 队列，支持可选 `projectName`（1–200 字）为未命名画布命名或更新标题并原子保存至 `.analog-canvas`（或已绑定文件），不向模型返回原始磁盘路径。
- **查询与隔离导出**：`canvas_describe` 用 `tool` 加可选的 `action` 或 `field` 查询离线参数契约，也可以单独指定 `editKind`（与 `tool` 互斥）。`canvas_export` 必填 `outputPath`，可选 `format`（默认 `eda-source` 标量 v2，另支持 `eda-source-v3`、`svg`、`spice`、`spectre`）、`documentId` 和 `editorInstanceId`。相对路径解析到调用者自身工作目录，且规范路径（路径解析前后双重检查）必须位于主会话工作区内，禁止覆盖 `.icproj.json` 与 `.analog-canvas`；同一目标文件的并发导出由规范路径锁拦截并返回 `EXPORT_CONFLICT`。
