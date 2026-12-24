# 故障排查 —— 常见坑点与本机排障速查

遇到非预期报错、超时或卡顿时，先按症状或报错关键词检索本分册，再决定是否从头排查。

---

## 1. 本机连接、多用户端口与环境隔离

### `Connection refused to 127.0.0.1:<port>`
- **常见根因**：目标 Virtuoso 尚未启动；Virtuoso 是在配置 `novalab` 之前打开的（或本地 `.cdsinit` 跳过了 `~/.cdsinit` 自动钩子，尚未加载桥接脚本）；或当前终端的端口环境变量与 Virtuoso daemon 实际监听端口不一致。
- **排查与处理**：
  1. AI 会话内优先调宿主机工具 `virtuoso_list_instances` / `virtuoso_check_connection` 核对实例与端口（受限沙盒下 `bash` 里的 CLI 看不到宿主机进程）。
  2. 宿主机终端人工排查时，核对隔离端口变量 `NOVOSENSE_BRIDGE_PORT`/`RB_PORT`（严禁写死 `65476`），再运行 `virtuoso-bridge status` 与 `virtuoso-bridge doctor`。
  3. 若 daemon 未加载，请工程师按 `virtuoso_check_connection` 卡片提示在目标 CIW 中粘贴执行精确的 `load("...")` 语句（已装自动钩子时直接加载 `novosense_bridge_autoload.il`，未装时可运行 `novalab virtuoso-hook install` 或加载 `virtuoso_setup.il`）。

### 30 秒 Socket 超时或 `eval` 长期无响应
- **常见根因**：CIW 正在执行另一条长耗时 SKILL（底层单线程串行排队），或被模态弹窗（如 "Next License"、PDK 首次初始化窗、Maestro 报错框）阻塞。
- **正确处置**：优先调用宿主机工具 `virtuoso_check_connection`（或带外 X11 命令 `virtuoso-bridge inspect-dialogs --pid <PID> --json` 与 `virtuoso-bridge list-windows --top-level --json`）排查；绝不盲目重试或自动敲回车，详见 [shared-ciw-dialogs.md](shared-ciw-dialogs.md)。

### 并发客户端过多被拒
- Bridge daemon 并发连接上限为 8，且底层 SKILL 单线程串行。脚本中应复用单个 `VirtuosoClient` 实例，不要在多线程里狂开短连接。

### 非 EDA 工具（`python3` / `node` / `curl`）报 `libcurl` 或动态库冲突
- **常见根因**：在加载了 Cadence 环境的 Shell 里，`LD_LIBRARY_PATH` 中混入了 Cadence 自带的旧版共享库（如旧 `libcurl` / `libssl`），导致非 EDA 命令或网络/Python 扩展崩溃。
- **正确处置**：非 EDA 命令执行时注意清理或隔离 Cadence 的 `LD_LIBRARY_PATH`（仅在调用 Virtuoso/Spectre/EDA 二进制时保留 EDA 环境）。

### `.il line 16` SKILL 探针失败
- RAMIC daemon 启动脚本加载失败。先调用 `virtuoso_check_connection`（或在宿主机终端运行 `virtuoso-bridge status`），将输出的精确 `load("...")` 语句粘贴到 CIW 执行。

### 打开 cellview 写模式静默返回 `nil` 或报 `OPEN_FAILED`
- 该 cellview 不存在，或目录残留 `.cdslck` 锁文件，或已被另一进程以写模式打开。打开前先用 `ddGetObj(lib cell view)` 核实，并确认无活跃编辑会话后再处理孤儿锁（跨目录复制库时记得排除 `*.cdslck*`）。

---

## 2. SKILL / CIW 常见坑点

### `csh()` / `sh()` 返回的是 `t`/`nil`，不是命令输出
切勿用 `csh()` 或 `sh()` 读取文件内容或命令输出，它们只返回是否执行成功。Python 与 Virtuoso 运行在同一台主机上，直接用 Python 读写本地文件或 `subprocess` 即可。

### 对编译后的函数调用 `procedurep()` 返回 `nil`
像 `maeCreateNetlistForCorner` 这类编译进 `.cxt` 的函数可以正常调用，但 `procedurep()` 仍返回 `nil`。请结合本机文档与 `fboundp` 判断；不要故意传错参数去试探函数是否存在。

### `foreach` 内部的 `printf` 不会传回 Python
`execute_skill()` 返回的是表达式的**求值结果**，而不是 `printf` 打印到 CIW 的文本：
```scheme
foreach(lyr ddGetLibList() printf("%s\n" lyr~>name))  ; Python 只收到 dd 对象列表
```
三种正确取回数据的写法：
1. **返回结构化列表**（最推荐，方便 Python 解析或配合 `client.fetch()`）：
   ```scheme
   let((out)
     out = nil
     foreach(lyr layers
       out = cons(list(lyr lyr~>foo lyr~>bar) out))
     reverse(out))
   ```
2. **用 `sprintf(nil ...)` + `strcat` 拼接为单个字符串返回**；
3. **写共享临时文件再由 Python 直接读取**（路径放在当前工作区或 `$VB_REMOTE_SCRATCH_ROOT`，勿用 `/tmp`）：
   ```scheme
   let((p)
     p = outfile("<VB_REMOTE_SCRATCH_ROOT>/probe_<uid>.log")
     foreach(lyr layers fprintf(p "%s\n" lyr))
     close(p))
   ```

### SKILL 整数 32 位静默溢出
**SKILL 整数为 32 位有符号整数**（超过 `2147483647` 会静默回绕成负数且不报错）。绝不在 SKILL 里做大整数累加、乘法或高精度统计，应把原始列表取回 Python 用 `int`/`numpy` 计算。

### 读取 PDK 器件 `inst~>prop` 返回 `nil` 或改参后仿真无变化
- MOS 管参数（W、L、nf、fingers、m）存放在 CDF 中，读取请用 `cdfGetInstCDF(inst)`（`inst~>prop` 仅适用于手动附加的非 CDF 属性）。
- 改完宽度/指节数后如果仿真结果毫无变化，通常是因为只改了原始属性而**未触发 PDK 的 CDF 回调函数**，或混淆了 `nf` 与 `fingers`。务必使用高层 SDK 的参数/回调接口（或显式触发对应 CDF 回调），再 `check_and_save` 并回读验证。

---

## 3. GUI 弹窗阻塞

### `simInitEnvWithArgs` 触发模态弹窗
若运行目录已存在，Virtuoso 会弹出 `"Run Directory exists but has not been used in SE. Initialize?"` 卡死 CIW 事件循环。规避方法：每次使用全新唯一目录名，或在自动化中避免 `simInitEnvWithArgs`。

### Maestro 弹窗阻塞 SKILL 通道
`"Specify history name"`、`"No analyses enabled"` 等模态框会卡死 CIW。启用 `client.dialogs.enable_guard(local_gui=True, protect_inflight=True)` 时，客户端会停止等待并保留 `request_handle`；待工程师人工处理弹窗后用 `client.requests.receipt(handle)` 取回结果，绝不盲目重试。排查命令：
```bash
virtuoso-bridge inspect-dialogs --pid <PID> --json
virtuoso-bridge list-windows --top-level --json
# 仅在针对该窗口和动作获得明确人工授权后使用：
virtuoso-bridge dismiss-window <WINDOW_ID> --pid <PID> --action escape
```

### `ASSEMBLER-8127`：cellview 已在编辑模式下打开
当同一 cellview 已在另一会话以可编辑模式打开时，调用 `maeMakeEditable()` 会弹出模态报错窗并彻底锁死 SKILL 通道（连 `hiFormDone` 也无法触达）。**切勿无条件调用 `maeMakeEditable()`**，调用前必须先检查是否已有其他编辑会话；一旦卡死，通过本机 X11 检查并交由工程师处理。

---

## 4. 窗口与视图管理

### 反复开关窗口后 `hiGetCurrentWindow()` 漂移
执行 `hiCloseWindow` + `open_window` 后，“当前窗口”可能漂移到无关面板（`winName=nil`、`isLayoutMode=nil`），导致 `hiZoom` / `hiRedraw` 静默落空。多步自动化切勿依赖 `hiGetCurrentWindow()`，应按窗口内容查出整数 `wid` 并用 `window(N)` 显式驱动：
```python
wid = next(
    w["num"] for w in client.list_windows()
    if "MY_CELL" in (w.get("name") or "") and "layout" in (w.get("name") or "")
)
client.execute_skill(f"hiZoom(window({wid}) list(0:0 700:700))")
client.execute_skill(f"hiRedraw(window({wid}))")
```

### Virtuoso 截图（`capture_screenshot` 与 `client.screenshot`）
- **优先使用工具 `capture_screenshot(source="virtuoso", target=...)`**：对 `layout`/`schematic`/`symbol` 等设计窗口默认走 Cadence `hiExportImage` 离屏导出完整设计（`entire_design`，不受 X11 分辨率、Palette 面板或遮挡影响，不改窗口状态）；按需传 `region="visible_area"` 仅导出当前缩放视野，或 `region="window"` 截取含菜单与工具栏的完整窗口。若旧版 Cadence 不支持或离屏导出失败，默认自动模式会降级为纯画布/窗口截图并在返回结果中标注 `captureMode`（`*_degraded`）与 `degraded: true`，交付前须核对这两个字段。
- **在 Python 中直接调 `client.screenshot(target=...)`**：`target` 按类型分发（`"ciw"`、`"current"`、`int` 窗口号、其余 `str` 按视图名查找），传 `str(wid)` 会报错，务必传 `int(wid)`；当同名视图开有多个窗口且均非当前激活窗口时，会 fail-closed 列出 `#N(lib/cell/view)` 要求传整数窗口号。Python API 默认保持 `region="window"` 兼容，如需离屏导出完整设计请显式传 `region="entire_design"`（或 `region="auto"`）。若报 `hiWindowSaveImage: no permission to open file`，请确认个人 `~/.virtuoso-bridge/` 下的截图目录已创建且本人可写。

### 删除并重建 cell 后旧窗口仍持有过期 `~>cellView`
`ddDeleteObj` 后重建同名 cell，原已打开窗口仍指向旧句柄（画布全黑、`cv~>shapes` 为空，但重新 `dbOpenCellViewByType(... "r")` 能看到新图形）。修复：先 `hiCloseWindow(window(N))` 关闭旧窗口，再 `client.open_window(LIB, CELL, view="layout")`。

### `rexMatchp` 遇到 `nil` 直接中止外层 `let`
辅助面板的 `hiGetWindowName(w)` 会返回 `nil`，直接喂给 `rexMatchp` 会令整个 `let` 静默返回空串。务必加非空判断 `when(nm && rexMatchp(...) ...)`，或直接用 `client.list_windows()` 在 Python 侧过滤。

---

## 5. 网表导出与批处理工具（`si` / `strmin` / `ihdl`）

### `si -batch` 报 `OSSHNL-510` 或产出空网表
- 导出 Spectre 网表必须用 `-command nl`，误用 `-command netlist` 会报 `OSSHNL-510`。
- `si -batch -command nl` 输出在 `<runDir>/netlist`；若中途被弹窗或配置错误打断，产出文件可能几乎为空，导出后务必检查文件大小与关键内容。

### `createNetlist` 覆盖默认 `~/simulation`
OCEAN 的 `simulator()` → `design()` → `createNetlist()` 默认写入 `asimenv.startup` 的 `projectDir`（通常为 `~/simulation`），可能覆盖工程师自己的 ADE 配置。使用 `client.schematic.export_netlist()` 已内置临时切换并在结束后用 `unwindProtect` 恢复目录（如需保留打包目录传 `run_dir=`）；注意 `simulator()` 会关闭该 CIW 中已打开的 OCEAN 会话。

### 批处理工具（`strmin` / `ihdl`）异步 fork 静默失败
`strmin` 和 `ihdl` 可能自行 fork 并只在自身日志里写错，`system()` 返回 0 不代表转换成功。每次请用唯一运行目录，先将输入文件暂存到工作目录，有界轮询产物时同步检查日志末尾是否出现 `Translation failed`、`XSTRM-273`、`OPEN_FAILED` 等终态失败标记，一旦命中立即报错退出。

---

## 6. Maestro 与设计变量

- **`mae*` 未定义（`*Error* undefined function`）**：较老 Virtuoso 版本可能缺少部分 `mae*` 接口，核对实际 IC、ISR 和[对应接口](maestro-skill-setup.md)。缺少运行能力时停止，不回退到 `asi*` 投递。
- **`maeGetSetup(?typeName "globalVar")` 报错**：IC23.1 中 `"globalVar"` 非法，发现设计变量请用 `asiGetDesignVarList(asiGetCurrentSession())`，读写单变量用 `maeGetVar` / `maeSetVar`；`maeGetSetup` 合法类型包括 `"tests"`、`"corners"`、`"variables"`、`"parameters"`。
- **全局变量 vs Test 级变量**：`maeSetVar("f" "1G")` 改的是全局变量；改 test 级变量需加 `?typeName "test" ?typeValue '("TEST_NAME")`，同名局部变量会覆盖全局变量。
- **仿真参数不符** 时核实具体 Editing 会话与 Test 覆盖。用 [`maestro_run`](maestro-run-and-export.md) 运行，不自动保存。回执不明只查原 `run_id`，禁止重投或取消。