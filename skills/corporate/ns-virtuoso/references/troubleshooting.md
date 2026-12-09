# Virtuoso Bridge 高频排障速查

> 当 `eval`、高层封装、截图、改参或 Maestro 仿真出现异常或卡顿时读取本文件。

| 症状 / 报错 | 常见根因 | 正确处置 |
|---|---|---|
| `Connection refused to 127.0.0.1:<port>` | Virtuoso 未启动，或新开 Virtuoso 后尚未加载 `virtuoso_setup.il`，或端口配置与当前进程不一致 | 先 `virtuoso-bridge status` 与 `doctor` 核对端口和进程；让工程师在目标 CIW 执行 `load("...virtuoso_setup.il")` |
| `eval` / 高层调用长时间无响应或变慢 | 1) CIW 正在执行另一个长耗时 SKILL（单线程串行排队）；<br>2) CIW 被模态弹窗阻塞（如 "Next License" 或 PDK 首次初始化窗） | 先用带外 `virtuoso-bridge list-windows` 与 `inspect-dialogs` 排查；长任务等待或由工程师在 CIW 按 Ctrl-C 中断；弹窗交由工程师处理 |
| `doctor` 提示 `<X>_UseNextLicense` 为 `"prompt"` | 首次打开原理图/版图/ADE 时会弹 "Next License" 确认窗卡死自动化 | 按 `doctor` 提示在个人 `.cdsinit` 中显式配置对应 license tier 为 `"always"`（由工程师确认修改） |
| 改完器件宽度/指节数，但仿真结果毫无变化 | 只改了原始属性，**未触发 PDK 的 CDF 回调函数**；或混淆了 `nf` 与 `fingers` | 使用 `SchematicOps.modify` 提供的参数/回调辅助接口，或查明该 PDK 真实可编辑字段名与回调函数后显式触发，再 `check_and_save` 并回读验证 |
| SKILL 数值统计结果突然变成负数或明显错值 | **SKILL 整数为 32 位有符号整数**（超过 `2147483647` 静默溢出，无报错） | 绝不在 SKILL 里做大整数累加、乘法或高精度统计；把原始列表取回 Python 计算 |
| `screenshot` 报 `hiWindowSaveImage: no permission to open file` | 目标 `screenshots/` 缓存目录尚未预建，或无写权限 | 确认个人 `~/.virtuoso-bridge/scratch/.../screenshots/` 目录存在且本人可写 |
| 打开 cellview 写模式静默返回 `nil` | 目录下残留他人的 `.cdslck` 锁文件，或已被另一进程以写模式打开 | 核实无活跃编辑会话后清理孤儿锁，或改用只读模式检查 |
| `si -batch` 报 `OSSHNL-510` | 导出 Spectre 网表时误用了 `-command netlist` | 改为 `-command nl` |
| 并发客户端过多被拒 | Bridge daemon 并发连接上限为 8，且底层 SKILL 单线程串行 | 复用单个 `VirtuosoClient` 上下文连接，避免多线程狂开短连接 |
