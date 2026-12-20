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

每个 DSH 页面通过原生认证 WebSocket `/novosense-analog-canvas/api/ws` 接收 `{type:"open"|"focus",editorInstanceId,sessionId,title,sequence}`。Host 在内存中为最近 128 个实例各保留一条待处理通知，重连时按序重发。侧栏通过 `status` 核对会话、工作区与实例，只有收到 `claimed: true` 的页面才打开或聚焦标签。未挂载该实例的后台页面等到可见时再处理，已有侧栏连接的实例由原面板处理。已在独立浏览器标签页连接的实例收到 `open` 时，可用 `handoff.return` 取回。卸载时关闭连接。独立主页面不接收或发送会话事件。

标签的 `meta` 只保存 `editorInstanceId`。跨工作区打开后，新面板用同一 ID 请求新票据，原票据随之失效。文件查看器使用低优先级的 `fsRead` 适配器识别复合后缀 `.icproj.json`；普通 JSON 交回代码查看器。文件树操作也只匹配工程文件。

交接时保留旧面板。点击时先打开空白标签页，再调 `handoff.start`。Host 等待编辑器刷新数据并确认就绪，直到新页面兑换票据才提交交接。导航失败要立即取消。普通票据有效期为 60 秒；准备和接管阶段分别限时 29 秒。请原样使用启动地址，重定向携带的临时片段用于在共享 Cookie 时识别正确的控制连接。重复接管会收到 4409，接管完成后旧连接关闭。

仅接受来自原画布窗口且来源与画布地址严格匹配的 `novosense-analog-canvas:return-to-sidebar` 消息。交接被拒绝时保留原窗口；若已释放，侧栏通过 `open` 事件恢复，独立主页面按状态取回。刷新或交接后，原配对失效。

## 助手工具

`canvas_status` 和 `canvas_open` 不接受路径。工具仅处理当前真实聊天会话及其工作区的实例，不能接管独立主页面或其他会话。若有多张画布或目标不明确，用 `ask_user_question` 列出「文件名或工程名（位置，器件数）」和「新建一张空白画布」。选择已有项后用 `editorInstanceId` 定位；选择新建时调用 `canvas_open(createNew: true)`，不传旧 ID。未配对时先等待连接，不要反复新建。

- `canvas_read` 和 `canvas_edit` 接受 `operation`、`input` 及可选的 `editorInstanceId`。读取支持 `get_context`、`inspect`、`verify`、只读的 `netlist_code`；编辑支持 `apply_actions` 和 `advanced_transact`。写入结果不确定时先回读，不要重放事务。
- `canvas_describe` 用 `tool` 加可选的 `action` 或 `field` 查询参数，也可以单独指定 `editKind`。
- `canvas_export` 必填 `outputPath`，可选 `format`、`documentId` 和 `editorInstanceId`。目标目录必须已存在且位于当前 DSH 工作区内。默认 `eda-source` 为标量 v2；还支持 `eda-source-v3`、`svg`、`spice` 和 `spectre`。
