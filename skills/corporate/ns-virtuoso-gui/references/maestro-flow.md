# ADE Maestro 会话流与本机连接说明

> 在需要操作 ADE Maestro 读取配置、跑仿真、提结果或排查本机连接时读取本文件。

## 1. 后台会话 vs GUI 会话怎么选

| 场景 | 推荐模式 | 说明 |
|---|---|---|
| 工程师已打开目标 Maestro 窗口 | 先 `client.maestro.find_open_session()` 复用已有会话 | 绝不另开冲突会话，绝不擅自关闭工程师的窗口 |
| 自动化只读快照、改变量、批量跑仿真 | `client.maestro.open_session(lib, cell)`（后台无窗） | 不抢焦点、不易弹 GUI 窗；退出时只关闭自己打开的会话 |
| 工程师明确要求在界面里看结果或调波形 | `open_gui_session` / `open_maestro_gui_with_history` | 受共享屏幕约束，完成后保留给工程师查看 |

## 2. 标准 Maestro 操作闭环

1. **确认会话**：优先 `find_open_session()`；无可用会话时再显式 `open_session(lib, cell)`。
2. **先读快照再改**：调用 `client.maestro.snapshot()` 掌握当前测试名、变量、Corner、启用的分析与未保存标记（`unsaved`）。如 `unsaved=True`，改动前先向工程师确认是否保存或保留现场。
3. **导出网表脱离 GUI 跑（推荐）**：若要做大量参数扫描或复杂后处理，优先用 `create_netlist_for_corner(test, corner, output_dir, session=...)` 导出标准 `input.scs`，再切到 **`ns-spectre-run`** 按双模式目录独立跑，避免长时间占死 CIW 单线程队列。
4. **在 Maestro 内跑仿真**：
   - 调用 `run_and_wait(session=..., timeout=...)` 并记录返回的明确 `history` 名称；
   - 调用 `read_results(session, lib=..., cell=..., history=<刚返回的历史名>)` 严格绑定本次历史读数，避免错读旧历史结果；
   - 导出结果或快照时使用独立输出目录，不覆盖历史产物。
5. **生命周期边界**：`purge_maestro_cellviews`、`close_gui_session` 等清理接口只能用于**本次脚本自己创建的临时会话**，严禁对工程师既有工作会话调用。

## 3. 本机多用户连接与体检要点

- 公司服务器为本机直连模式（`VB_REMOTE_HOST=localhost`），每位工程师使用各自隔离的端口与 `~/.virtuoso-bridge/.env`（权限 `0600`），**不要写死全局端口 `65476`**。
- 常用只读诊断命令：
  ```bash
  virtuoso-bridge status        # 看 daemon / CIW / Spectre 状态
  virtuoso-bridge doctor        # 全面只读体检：配置/鉴权/弹窗/License 提示设置/文档
  virtuoso-bridge windows       # 列出当前 Virtuoso 窗口
  virtuoso-bridge snapshot      # 当前焦点窗口摘要
  ```
- 若 `status` 报 `Connection refused`，说明当前 Virtuoso 进程尚未加载 bridge 的 `virtuoso_setup.il`：先确认 Virtuoso 已启动，再让工程师在 CIW 执行 `virtuoso-bridge start` 给出的 `load("...")` 行（或使用站点配置的自动挂载入口），**切勿在未获确认时盲目用 X11 `bootstrap` 往未知窗口注入按键**。
