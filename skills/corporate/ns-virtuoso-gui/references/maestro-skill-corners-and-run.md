# Maestro 底层 SKILL：Corner、运行与结果读取

### Corner

#### 创建空的 corner

```scheme
maeSetCorner("tt_25" ?enabled t)
```

**注意：** `maeSetCorner` 只接受 `?enabled` 和 `?disableTests`。`?temperature`、`?model`、`?modelFile`、`?modelSection` 等关键字在此均无效。

#### 创建带模型和温度的 corner（纯 SKILL API）

只用 SKILL 即可设置完整的 corner，包括模型文件、变量和温度。配合使用 `maeSetVar`（传入 `?typeName "corner"`）和操作设置数据库的 `axl*` 函数，无需编辑 XML：

```scheme
; 1. Open maestro session
sess = maeOpenSetup(libName cellName "maestro" ?mode "a")

; 2. Create or select the corner
maeSetCorner("tt_25" ?session sess)

; 3. Set corner-specific variables (temperature, voltages, etc.)
maeSetVar("temperature" "25" ?typeName "corner" ?typeValue '("tt_25") ?session sess)
maeSetVar("vdd" "1.2" ?typeName "corner" ?typeValue '("tt_25") ?session sess)

; 4. Set model file + section via axl* setup-DB API
sdb  = axlGetMainSetupDB(sess)
corn = axlGetCorner(sdb "tt_25")
model = axlPutModel(corn "mypdk.scs")
axlSetModelFile(model "/path/to/model/mypdk.scs")
axlSetModelSection(model "tt")

; 5. Save and close
maeSaveSetup(?lib libName ?cell cellName ?view "maestro" ?session sess)
maeCloseSession(?session sess)
```

要点如下：
- `maeSetVar` 配合 `?typeName "corner"` 和 `?typeValue '("corner_name")`，可将变量绑定到特定 corner。
- `axlGetMainSetupDB` / `axlGetCorner` / `axlPutModel` 可直接访问 corner 的模型配置。
- 采用这种方法时，会话可始终保持打开，无需关闭会话、编辑 XML 后再重新打开。

#### 备用方法：编辑 XML（旧版做法）

如果 `axl*` 函数不可用（例如使用较旧的 Virtuoso 版本），也可直接编辑 `maestro.sdb` 的 XML 来配置 corner。先关闭 maestro 会话，再在 `</corners>` 前插入一个 corner XML 块：

```xml
<corner enabled="1">tt_25
    <vars>
        <var>temperature
            <value>25</value>
        </var>
    </vars>
    <models>
        <model enabled="1">toplevel_modified.scs
            <modeltest>All</modeltest>
            <modelblock>Global</modelblock>
            <modelfile>/path/to/pdk/toplevel_modified.scs</modelfile>
            <modelsection>"top_tt"</modelsection>
        </model>
    </models>
</corner>
```

```python
# 1. Close maestro session
client.execute_skill('MaestroClose("myLib" "myCell")')

# 2. Edit the local sdb file
# Insert new corner XML blocks before first </corners> tag

# 3. Reopen maestro to load changes
client.execute_skill('MaestroOpen("myLib" "myCell")')
```

#### 读取 corner

```scheme
maeGetSetup(?session sess ?typeName "corners")
```

corner 也保存在 `maestro.sdb` 的 XML 中，可以直接解析：

```python
client.download_file(f'{maestro_dir}/maestro.sdb', '/tmp/maestro.sdb')
# Parse <corner enabled="1">name ... </corner> blocks
```

#### 启用或禁用 corner

```scheme
maeSetCorner("tt_25" ?enabled t)    ; enable
maeSetCorner("tt_25" ?enabled nil)  ; disable
```

#### 删除 corner

```scheme
maeDeleteCorner("tt_25")
maeSaveSetup()  ; persist deletion
```

### 环境选项（模型文件）

```scheme
; Get current env options
maeGetEnvOption("TRAN")
maeGetEnvOption("TRAN" ?option "modelFiles")

; Set model files
maeSetEnvOption("TRAN" ?options
  `(("modelFiles" (("/path/to/model.scs" "tt")))))
```

### 保存设置

```scheme
maeSaveSetup(?lib "myLib" ?cell "myCell" ?view "maestro" ?session "fnxSession4")
```

### 运行仿真

```scheme
; Async — returns immediately with "Interactive.N"
; GUI stays responsive, results appear automatically in Maestro window
maeRunSimulation()
maeRunSimulation(?session "fnxSession4")
```

#### 仿真完成回调（推荐）

使用 `?callback` 注册一个过程，仿真结束后自动调用。该方式不阻塞，SKILL 通道和 GUI 都能继续响应：

```scheme
; Define callback — receives session handle and run ID
procedure(RunFinishedCallback(session runID)
  printf("Run ID %L has finished\n" runID)
)

; Run with callback — returns immediately, callback fires on completion
maeRunSimulation(?callback "RunFinishedCallback")
```

回调接收两个参数：`session`（maestro 会话）和 `runID`（例如 `"Interactive.3"`）。要在仿真结束后依次读取结果、导出数据或进入下一轮优化，使用回调最直接，也不会阻塞。

#### 阻塞等待（慎用）

```scheme
; Blocks the SKILL channel until all simulations finish
maeWaitUntilDone('All)
```

**重要：** `maeRunSimulation(?waitUntilDone t)` 会阻塞 Virtuoso 的整个事件循环，导致 GUI 无法刷新，还可能中断桥接连接。若必须同步等待，请改用 `maeRunSimulation()` + `maeWaitUntilDone('All)`。这仍会阻塞 SKILL 通道，但不会冻结 GUI。要实现完全非阻塞的流程，优先使用 `?callback`。

**重要：** 只有在运行仿真**之前**通过 `deOpenCellView` 打开 maestro 窗口，结果才会自动出现在 Maestro GUI 中。如果仅通过 `maeOpenSetup` 打开后台会话，GUI 不会显示结果。

### 通过程序读取结果

```scheme
; Open specific history run (sets result pointer for programmatic access)
maeOpenResults(?history "Interactive.2")

; Query results
maeGetResultTests()                    ; => ("AC" "TRAN")
maeGetResultOutputs(?testName "AC")    ; => ("Vout")

; Get output value for a specific corner
maeGetOutputValue("maxOut" "TRAN2" ?cornerName "myCorner_2")
; => 0.6259399

; Check spec status
maeGetSpecStatus("maxOut" "TRAN2")
; => "fail"

; Export all results to CSV
maeExportOutputView(?fileName "/tmp/results.csv" ?view "Detail")

; Close results when done
maeCloseResults()
```

### 打开 Maestro 并显示历史仿真结果

检查结果时，优先使用 `client.maestro.read_results(..., history=history)`，传入已经确认的确切历史记录名，并核实库、单元和会话。检查结果无需关闭所有会话，也无需将历史设置恢复到当前设置中。

如需按要求在 GUI 中恢复历史设置，请先检查目标窗口和会话。`maeRestoreHistory` 会改变当前设置，因此应先核实已安装版本的调用签名，并就更改设置以及之后可能进行的保存操作取得授权。重命名后的历史记录不一定采用 `Interactive.N` 格式，按名称的字典顺序排序也无法可靠选出最新一次仿真。

同一 cellview 的编辑模式是独占的。如果编辑权在另一个会话中，请与会话所有者协调，不要强制关闭无关会话或无条件调用 `maeMakeEditable()`。如果访问模式不明或无法确定是否有未保存的更改，应停止改变会话生命周期状态的操作。专用会话与共享会话的操作流程见 [simulation-flow.md](simulation-flow.md)。

<a id="maestro-skill-utilities"></a>

### 实用函数

```scheme
; Export entire setup as reproducible SKILL script
maeWriteScript("mySetupScript.il")

; Create standalone netlist for a specific corner
maeCreateNetlistForCorner("TRAN2" "myCorner_2" "./myNetlistDir")

; Migrate from ADE L / ADE XL to Maestro
maeMigrateADELStateToMaestro("myLib" "myCell" "spectre_state1")
maeMigrateADEXLToMaestro("myLib" "myCell" "adexl" ?maestroView "maestro_convert")
```

<a id="known-blockers"></a>
