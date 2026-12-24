# 批量生成网表（`si -batch`）

> 分工提醒：从零搭电路取单管/若干器件的真实 PDK 寄生网表行，优先用 DSH 工具 `pdk_netlist_gen`；对工程库里已画好的完整原理图不开 Maestro 批量导出整图网表，使用本册 `si -batch`。

使用 `si` 批处理转换器，无需打开 Maestro 即可生成 Spectre/HSPICE 等网表，适合自动化流程和无 GUI 批处理。

### 从 CIW 生成 `si.env`

让 Virtuoso 生成 `si.env`，不必手写：

```python
import os
# 跨进程交接目录必须放在当前工作区或 $VB_REMOTE_SCRATCH_ROOT（勿用 /tmp，受限沙盒下不可见）
run_dir = os.path.join(os.environ["VB_REMOTE_SCRATCH_ROOT"], "si_run")
os.makedirs(run_dir, exist_ok=True)
client.execute_skill(
    f'simInitEnvWithArgs("{run_dir}" "myLib" "myCell" "schematic" "spectre" nil)'
)
# 直接检查或修改共享目录文件：f"{run_dir}/si.env"
```

`simInitEnvWithArgs(runDir libName cellName viewName simulator nil)` 的最后一个参数未使用，传 `nil` 即可。

### `si.env` 字段说明

| 字段 | 含义 | 示例 |
|------|------|------|
| `simLibName` | 库名 | `"2025_FIA"` |
| `simCellName` | 单元名 | `"_TB_INPUT_BUFFER_CASCODE_PSS"` |
| `simViewName` | 视图 | `"schematic"` |
| `simSimulator` | 仿真器类型 | `"spectre"` 或 `"hspice"` |
| `simViewList` | 生成网表时的视图搜索顺序 | `'("spectre cmos_sch schematic veriloga")` |
| `simStopList` | 遇到这些视图时停止向下展开层次 | `'("spectre")` |
| `simNetlistHier` | 生成层次化网表 | `t` |
| `nlDesignVarNameList` | 要纳入网表的设计变量 | `'("VDD" "CL" "f")` |

### 运行 `si -batch` 批量生成网表

```python
# 通过 bridge 在 Virtuoso 进程环境中运行 csh（注意 csh 语法用 ; 而非 &&）
client.run_shell_command(
    f'mkdir -p "{run_dir}" ; '
    f'cd "{run_dir}" ; '
    'si -batch -cdslib /path/to/cds.lib -command nl'
)
# 输出文件直接从共享目录读取：f"{run_dir}/netlist"
```

关键规则：
- **Spectre 使用 `-command nl`**（不要使用 `netlist`，否则会报 `OSSHNL-510` 错误）。
- **HSPICE / auCdl / Verilog 使用 `-command netlist`**。
- 如果当前工作目录或用户主目录下已有 `cds.lib`，可省略 `-cdslib`。
- 可通过 `client.execute_skill('simplifyFilename("./cds.lib")')` 查找当前会话使用的 `cds.lib` 路径。
- `run_shell_command` 在 Virtuoso 进程的环境中运行 csh。`.output` 包含命令的标准输出和标准错误；退出状态非零时，返回错误结果。
- 输出文件为 `<runDir>/netlist`（注意：**这是一个文件，不是目录**）。

在 Virtuoso GUI 中查看生成的网表：

```scheme
view("<run_dir>/netlist")  ; run_dir 位于当前工作区或 $VB_REMOTE_SCRATCH_ROOT
```

### `si` 与 Maestro 生成的网表对比

| 维度 | `si` 网表 | Maestro 网表（`maeCreateNetlistForCorner`） |
|------|-----------|---------------------------------------------|
| **电路结构** | 有 | 有（两者相同） |
| **`parameters` 行** | 无（变量保留为符号） | 有（变量已解析为具体值） |
| **模型 `include` 语句** | 无 | 有 |
| **仿真命令** | 无 | 有（分析及选项） |
| **是否需要 Maestro** | 不需要 | 需要（须打开会话） |

总结：`si` 生成纯电路网表；Maestro 生成可直接运行的完整仿真输入文件。
