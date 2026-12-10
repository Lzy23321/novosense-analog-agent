# 共享 CIW 弹窗守则、磁盘锁避坑与 `si` 批量出网表

> 在执行易弹框操作、排查锁文件或无需 Maestro 批量导出纯电路网表时读取本文件。

## 1. 共享 CIW 弹窗安全红线

工程师的 Virtuoso 图形会话往往同时开着多个设计窗口，必须把 CIW 视为**用户主导环境**：

1. **只读先探**：怀疑 SKILL 被弹窗卡住时，用带外只读命令检查（不发 SKILL）：
   ```bash
   virtuoso-bridge list-windows
   virtuoso-bridge inspect-dialogs
   ```
2. **绝不盲关不明弹窗**：来源不明的对话框（例如保存提示、License 询问、PDK 首次初始化窗、工程师正在填的表单）一律暂停并交由工程师决定；**严禁自动模拟回车/取消或调用批量关闭**。
3. **仅在显式授权且核对窗口 ID 后操作**：若工程师明确要求关闭某个特定信息弹窗，仅可针对核实后的窗口 ID 使用 `dismiss-window`，严禁无差别清窗。
4. **超时恢复纪律**：如果一次 SKILL 或仿真请求超时，不代表它在 Virtuoso 内部失败——先核对当前 CIW 日志、窗口列表和既有历史名，**禁止立刻重复提交写操作或重启 daemon**。

## 2. 磁盘 Cellview 结构与 `.cdslck` 锁文件避坑

OpenAccess 设计库在磁盘上按 `<lib>/<cell>/<view>/` 三级组织，内含二进制 `*.oa`、元数据 `master.tag` 及运行期锁文件 `*.cdslck`：

- **禁止直接改写 `.oa` 二进制文件**：任何原理图/版图修改必须通过 Virtuoso SKILL 或高层封装完成。
- **复制设计库/Cell 时务必排除锁文件**：
  ```bash
  rsync -a --exclude='*.cdslck' --exclude='*.cdslck.*' src/ dst/
  ```
  一旦把他人残留的 `.cdslck` 拷进目标目录，Cadence DD 会缓存“正被他人编辑”，导致写模式打开静默返回 `nil`。
- **仅在确认无活会话时清理孤儿锁**：确认 `maeGetSessions()` 和对应 Virtuoso 进程不再持有该视图后，才允许手工清理残留锁文件。
- **只读与写后回读**：磁盘上看到的文件反映的是“已保存状态”，可能落后于 Virtuoso 内存中未保存的修改；出网表或导出前先确认内存已保存。

## 3. 无需 Virtuoso GUI 批量出纯电路网表（`si -batch`）

当只需从 OA 原理图导出带真实 CDF 参数的纯净电路结构网表（不含模型 `include` 与仿真分析语句）时，**无需启动 Virtuoso GUI**，可直接用 Cadence `si` 批处理（需加载 IC 环境并能签出 `Virtuoso Framework (111)` License）：

1. 在临时目录写入标准 `si.env`（按目标库/单元名替换前 3 行）：
   ```skill
   simLibName = "myLib"
   simCellName = "myCell"
   simViewName = "schematic"
   simSimulator = "spectre"
   simNotIncremental = 't
   simReNetlistAll = nil
   simViewList = '("spectre" "cmos_sch" "cmos.sch" "schematic" "veriloga")
   simStopList = '("spectre")
   simNetlistHier = 't
   nlFormatterClass = 'spectreFormatter
   nlCreateAmap = 't
   nlDesignVarNameList = nil
   ```
   *(若已有打开中的 Virtuoso 会话，也可用 `simInitEnvWithArgs("/tmp/si_run" "myLib" "myCell" "schematic" "spectre" nil)` 自动生成。)*

2. 执行批量翻译（注意 csh 语法用 `;` 不用 `&&`）：
   ```bash
   cd /tmp/si_run ; si -batch -cdslib /path/to/cds.lib -command nl
   ```

3. **关键避坑与二阶参数边界**：
   - 导出 **Spectre** 网表必须用 **`-command nl`**；误写 `-command netlist` 会直接报 `OSSHNL-510` 错误；导出 HSPICE / auCdl / Verilog 才用 `-command netlist`。
   - **二阶参数说明**：设 `simSimulator = "spectre"` 时，`si` 会加载 PDK `libInit.il` 并原样导出 OA 原理图器件上已保存的 CDF 二阶参数（如 `as/ad/ps/pd/m`），与 Maestro 导出的器件行一致；**但它不会动态重算 CDF 回调**——若事后手工修改导出网表中的 `w`/`l`，旧的 `as/ad/ps/pd` 不会自动更新。
   - 产出文件位于 `<runDir>/netlist`（单文件，纯结构，需另行补齐模型 `include`、激励与分析语句后才可跑 Spectre）。

| 对比项 | `si -batch`（`spectre`） | Maestro 导出网表（`create_netlist_for_corner`） |
|---|---|---|
| 纯电路拓扑与 OA 已存 CDF 二阶参数 | 有 | 有 |
| `parameters` / 模型 `include` / 分析语句 | 无（纯结构） | 有（可直接跑 Spectre） |
| 是否需启动 Virtuoso GUI / Maestro | 否（仅需 IC 环境与 111 License） | 是 |
