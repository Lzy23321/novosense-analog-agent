# 多画布与子助手协作规范

当主会话需要同时绘制多个独立电路模块，或让多个子助手共同读写同一张 Analog Canvas 画布时，遵循以下规则。

## 1. 归属与打开配对（主会话独占）

- **由主会话负责开画布与配对**：主会话调用 `canvas_open`（或 `canvas_open(createNew: true)`）打开并完成编辑器配对，再把明确的 `editorInstanceId` 传给子助手。
- **子助手禁止弹窗提问与新建画布**：子助手严禁调用 `ask_user_question`，也禁止调用 `canvas_open(createNew: true)`。
- **静默就绪检查**：子助手调用 `canvas_open(editorInstanceId)` 仅在只读模式下检查实例是否已在线且配对就绪，不会触发切页、弹窗或重新请求配对；若返回 `PAIRING_REQUIRED`，由主会话先完成配对后再派发任务。

## 2. 多画布 1:1 并行（推荐）

- 并行设计 2–4 个独立子模块时，主会话为每个模块各创建一张独立画布并分配不同 `editorInstanceId`。
- 不同画布实例互不阻塞，多个子助手可真正并行执行 `canvas_read`、`canvas_edit`、`canvas_save` 与 `canvas_export`；每个子模块校验通过后，建议以模块名调用 `canvas_save(editorInstanceId, projectName="<模块名>")` 落盘保存。

## 3. 同画布多助手协作与并发保护

- **同实例自动排队**：多个助手操作同一 `editorInstanceId` 时，底层按有界 FIFO 队列串行执行，避免 `TAB_NOT_ACTIVE` 冲突（等待队列上限 16、超时 15 秒）。
- **先读后写基线（Optimistic Concurrency）**：
  - 子助手在调用 `canvas_edit` 前必须先调用 `canvas_read` 建立当前版本基线；未读取直接写入会返回 `BASELINE_REQUIRED`。
  - 主会话仅在初始单写入者且未发生冲突或不确定写入时的单文档编辑中允许直接写入；一旦有子助手提交、发生冲突或不确定写入，主会话后续也必须先 `canvas_read` 再编辑。
  - `canvas_status`、`inspect(activity)`、导出与干跑不会建立写入基线。
- **跨文档操作与撤销限制**：
  - 涉及跨文档修改或删除（如 `transact_document`、`remove_document`、`delete-cell`、`rename-cell`、`set-top-cell`）前，必须先用 `canvas_read` 读取所有受影响的文档。
  - 子助手及多写入者协作模式下，禁止使用工程级 `undo` / `redo`，请改用显式编辑指令。
- **冲突与不确定结果恢复**：
  - 若期间被其他助手或人工修改，写入会被乐观锁拦截并返回 `CANVAS_WRITE_CONFLICT`。此时**严禁直接重放原修改**，必须重新调用 `canvas_read` 获取最新电路状态、重新评估后再提交。
  - 若 `canvas_edit` 因取消、超时、断连或回执不可用返回不确定结果，切勿盲目重试，应先 `canvas_read` 确认实际状态。

## 4. 导出路径隔离与防覆盖

- `canvas_export` 的相对 `outputPath` 解析到调用者自身工作目录，且最终规范路径必须位于主会话工作区内（禁止逃逸或覆盖 `.icproj.json` / `.analog-canvas`）。
- 同一规范目标路径并发导出会被锁拦截并返回 `EXPORT_CONFLICT`；需要导出到共享目录时，请按子助手或模块名称区分文件名。
