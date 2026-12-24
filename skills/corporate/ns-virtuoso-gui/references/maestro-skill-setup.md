# Maestro SKILL API 参考

当 Python API 尚未覆盖所需操作时，可通过本册的 `mae*` 和 `axl*` 接口直接操作 Maestro。

## 两种会话模式

| | 后台（`maeOpenSetup`） | GUI（`deOpenCellView`） |
|---|---|---|
| 锁文件 | 创建 `.cdslck` | 创建 `.cdslck` |
| 读取配置 | 支持 | 支持 |
| 写入配置 | 支持 | 支持（需要 `maeMakeEditable`） |
| 运行仿真 | 可以启动，但 `maeCloseSession` 会取消仿真 | 支持 |
| `maeWaitUntilDone` | 立即返回，不等待 | 阻塞直到完成 |
| 关闭 | `maeCloseSession` → 移除锁 | `hiCloseWindow` → 可能弹出对话框 |
| 崩溃后遗留的状态 | 锁文件保留 | 锁文件保留 |

**经验做法：读写配置用后台会话，运行仿真用 GUI 会话。**

清理残留锁是一项有明确范围的维护操作。只关闭属于本流程且已证实失效的会话。必须先确认锁未被任何活动的 Virtuoso 进程、会话或仿真占用，并取得明确授权，方可删除锁文件。窗口标题难以辨认或请求超时，都不足以证明锁已失效。

---

## 目录

1. [支持的 ADE 类型](#supported-ade-types)
2. [设计变量](#design-variables)
3. [Maestro mae* API](#maestro-mae-api-ic618--ic231) — 会话管理、读取设置、创建测试、配置分析、输出、变量、corner、环境选项、保存、运行、读取结果、显示历史记录及实用函数
4. [已知阻塞问题](#known-blockers) — GUI 对话框、原理图检查、编辑锁
5. [Pnoise 抖动事件的自动化限制](#pnoise-jitter-event--automation-limitation)
6. [通过 OCEAN API 读取结果](#reading-results--ocean-api)
7. [OCEAN 速查表](#ocean-quick-reference)
8. [完整的 Maestro 工作流程（Python）](#complete-maestro-workflow-python)
9. [Maestro SKILL 实用函数](#maestro-skill-utilities)
10. [示例](#examples)

---

<a id="supported-ade-types"></a>

## 支持的 ADE 类型

下表用于识别旧脚本。NovaLab 的 Maestro 提交只走 [`maestro_run`](maestro-run-and-export.md)，不以 `asi*`、`sevRun` 或裸 SKILL 绕过版本、会话或策略检查。

| 类型 | 运行函数 | 会话访问方式 |
|------|-------------|----------------|
| **ADE Assembler (Maestro)** | `maeRunSimulation()` | `maeOpenSetup(lib cell "maestro")` |
| **ADE Explorer** | `sevRun(sevSession(win))` | `sevSession(win)` |

**务必注意：** `sevRun` 不适用于 ADE Assembler。在 Assembler 窗口上调用 `sevSession()` 会返回 nil。

## 旧版 Virtuoso 环境的备用接口 asi\*

在较旧的 Virtuoso 版本（早于 IC6.1.8，或某些高校安装环境）中，`mae*` 函数可能不可用（`*Error* undefined function`）。`asi*` API 可完成同类操作，适用于所有 ADE 类型：

| mae\*（IC618+） | 对应的 asi\* 接口 | 说明 |
|----------------|-----------------|-------|
| `maeOpenSetup(lib cell "maestro")` | `asiOpenSetup(lib cell "maestro")` | 返回会话句柄 |
| `maeGetSessions()` | `asiGetSessionList()` | 列出打开的会话 |
| `maeGetVar("VDD")` | `asiGetDesignVarList(asiGetCurrentSession())` | 以列表形式返回所有变量 |
| `maeSetVar("VDD" "0.9")` | `asiSetDesignVarValue(asiGetCurrentSession() "VDD" "0.9")` | |
| `maeRunSimulation()` | `asiRunSimulation()` | |
| `maeWaitUntilDone('All)` | — | 无直接对应函数，可用 `asiGetStatus()` 轮询 |
| `maeGetOutputValue(...)` | 使用 OCEAN（`openResults` / `evalOutput`） | 参见下文 OCEAN 小节 |
| `maeCloseSession(session)` | `asiCloseSession(asiGetCurrentSession())` | |

`fboundp` 只证明函数存在，不能证明参数兼容。若实际 IC 或控制模式缺乏能力证据，停止提交。上表中的旧脚本对应关系只用于诊断。

使用 `asi*` 时，通过 OCEAN（`openResults` / `selectResult` / `getData`）读取仿真结果，参见 [OCEAN 速查表](#ocean-quick-reference)。

<a id="design-variables"></a>

## 设计变量

```python
# List design variables reliably, including in IC23.1.
client.execute_skill('asiGetDesignVarList(asiGetCurrentSession())')

# Get / Set
client.execute_skill('maeGetVar("VDD")')
client.execute_skill('maeSetVar("VDD" "0.85")')

# Parametric sweep (comma-separated)
client.execute_skill('maeSetVar("VDD" "0.8,0.9,1.0")')
```

<a id="maestro-mae-api-ic618--ic231"></a>

## Maestro mae* API（IC618 / IC231）

所有 `mae*` 函数的操作范围都是**整个 maestro cellview**，并不限于可见窗口。单会话示例可以省略 `?session`，共享环境或多会话自动化必须显式指定目标会话。

### 会话管理

```scheme
; Open existing maestro (returns session string, e.g. "fnxSession4")
session = maeOpenSetup("myLib" "myCell" "maestro")

; Open in append mode (for editing existing setup)
session = maeOpenSetup("myLib" "myCell" "maestro" ?mode "a")
```

**`?session` 的值是字符串。** 应写为 `?session "fnxSession4"`，不要把会话名写成不带引号的变量。

### 读取现有设置

读取已打开 Maestro 会话的完整配置时，**必须先用 `deOpenCellView` 打开 GUI**，再调用不带 `?typeName` 的 `maeGetSetup()` 获取测试列表。

```scheme
; Test list
maeGetSetup()                              ; => ("tb_cmp_SA")

; Enabled analyses for a test
maeGetEnabledAnalysis("tb_cmp_SA")         ; => ("pss" "pnoise")

; Analysis parameters (returns all option key-value pairs)
maeGetAnalysis("tb_cmp_SA" "pss")
; => (("fund" "1G") ("harms" "10") ("errpreset" "conservative") ...)

maeGetAnalysis("tb_cmp_SA" "pnoise")
; => (("fund" "1G") ("start" "0") ("stop" "500M") ...)

; Design variables (use asi* API, not maeGetSetup)
asiGetDesignVarList(asiGetCurrentSession())
; => (("VDD" "0.81:0.09:0.99") ("Vcm" "0.475") ...)

; Outputs — returns sevOutputStruct list, iterate with nth/~>name
maeGetTestOutputs("tb_cmp_SA")
; Access: nth(0 outputs)~>name, ~>outputType, ~>signalName, ~>expr

; Simulator name
maeGetEnvOption("tb_cmp_SA" ?option "simExecName")  ; => "spectre"

; Model files
maeGetEnvOption("tb_cmp_SA" ?option "modelFiles")
; => (("/path/to/model.scs" "tt") ("/path/to/model.scs" "ss") ...)

; Run mode
maeGetCurrentRunMode()  ; => "Single Run, Sweeps and Corners"
```

**版本兼容性：** 不要使用 `maeGetSetup(?typeName "globalVar")`。IC23.1 ISR16 不支持此类型；该版本的 `maeGetSetup` 接受 `"tests"`、`"corners"`、`"variables"` 和 `"parameters"`。读取设计变量列表时，统一使用 `asiGetDesignVarList(asiGetCurrentSession())`。读写单个变量仍可使用 `maeGetVar` 和 `maeSetVar`。

### 创建测试

```scheme
; Create a new test (session optional if maestro is open in GUI)
maeCreateTest("AC" ?lib "myLib" ?cell "myCell"
  ?view "schematic" ?simulator "spectre" ?session "fnxSession4")

; Copy from existing test
maeCreateTest("TRAN2" ?sourceTest "TRAN" ?session "fnxSession4")
```

### 配置分析

分析选项采用**反引号引用**的 SKILL 列表语法：

```scheme
; AC analysis
maeSetAnalysis("AC" "ac" ?enable t ?options
  `(("start" "1") ("stop" "10G") ("incrType" "Logarithmic")
    ("stepTypeLog" "Points Per Decade") ("dec" "20")))

; Transient
maeSetAnalysis("TRAN" "tran" ?enable t ?options
  `(("stop" "60n") ("errpreset" "conservative")))

; DC operating point
maeSetAnalysis("TRAN" "dc" ?enable t ?options `(("saveOppoint" t)))

; Disable an analysis
maeSetAnalysis("AC" "tran" ?enable nil)

; Inspect analysis setup
maeGetAnalysis("AC" "ac")
; => (("anaName" "ac") ("sweep" "Frequency") ("start" "1") ("stop" "10G") ...)
```

### 输出

```scheme
; Signal output (waveform)
maeAddOutput("OutPlot" "TRAN" ?outputType "net" ?signalName "/OUT")

; Expression output (scalar)
maeAddOutput("maxOut" "TRAN" ?outputType "point" ?expr "ymax(VT(\"/OUT\"))")

; Bandwidth measurement (-3 dB)
; NOTE: use VF() (frequency-domain voltage) not v() in Maestro output expressions
maeAddOutput("BW" "AC" ?outputType "point" ?expr "bandwidth(mag(VF(\"/OUT\")) 3 \"low\")")

; Add spec (pass/fail check)
maeSetSpec("maxOut" "TRAN" ?lt "400m")   ; < 400mV
maeSetSpec("BW" "AC" ?gt "1G")           ; > 1 GHz
; Spec operators: ?lt (<), ?gt (>), ?minimum, ?maximum, ?tolerence
```

### 设计变量

```scheme
; Set global variable
maeSetVar("vdd" "1.3")
maeSetVar("vdd" "1.3" ?session "fnxSession4")

; Get global variable
maeGetVar("vdd")    ; => "1.3"

; Parametric sweep — comma-separated values
maeSetVar("c_val" "1p,100f" ?session "fnxSession4")
```

> 另请参阅：[maestro-skill-corners-and-run.md](maestro-skill-corners-and-run.md)（Corner、运行与读结果）、[maestro-skill-pitfalls-and-ocean.md](maestro-skill-pitfalls-and-ocean.md)（阻塞坑点、Pnoise 与 OCEAN）。
