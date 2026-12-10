# Cadence DFII 单元视图的磁盘目录结构

本文说明库、单元、视图各级目录中有哪些文件，哪些是文本、哪些是二进制，以及应使用什么工具安全修改。

本文针对 IC6.1.8 编写。这些格式在各小版本之间保持稳定。

## 三级目录结构

```
<Project>/
└── <LIB>/                        # library (entry in cds.lib)
    ├── cdsinfo.tag               # library-level metadata
    └── <CELL>/                   # cell
        ├── data.dm               # (optional) cell-level prop bag
        ├── schematic/            # view
        ├── symbol/               # view
        ├── config/               # view (may not exist)
        ├── maestro/              # view (only when ADE Assembler is used)
        ├── layout/               # view
        └── ...                   # other views
```

## 单元根目录

### `<CELL>/data.dm`（可选）

DFII 单元级属性包，保存视图清单、CDF 参数及其他单元级元数据。二进制格式与视图级 `data.dm` 相同（见“data.dm 二进制格式”一节）。**这个文件不一定存在**；缺失时，Cadence 通过扫描目录重建视图清单。

## 原理图视图

```
schematic/
├── sch.oa                                # OpenAccess DB (binary)
├── data.dm                               # view-level prop bag
├── master.tag                            # view identity tag
├── thumbnail_128x128.png                 # auto-generated preview
├── sch.oa.cdslck                         # (edit-only) write lock
└── sch.oa.cdslck.<distro>.<host>.<pid>   # (edit-only) lock detail, hard-link to above
```

- `sch.oa` — OA 二进制文件。**只能通过 DFII SKILL API 修改**（例如 `dbCreateInst`、`dbCopyCellView`）。使用文本工具修改会损坏文件。
- `thumbnail_128x128.png` — 可安全删除，下次保存时会重新生成。

## 符号视图

```
symbol/
├── symbol.oa
├── data.dm
├── master.tag
└── symbol.oa.cdslck{,.<...>}   # same lock family
```

格式与 `schematic/` 相同，区别仅在于 OA 单元视图类型。

## Config 视图

```
config/
├── expand.cfg          # text — design binding + sub-cell binding rules
├── master.tag
└── expand.cfg%         # (SOS sources only) "not checked out" marker
```

`expand.cfg`（文本）：

```
config <top_cell>;
design <LIB>.<CELL>:<view>;
liblist <libs>;
viewlist <views>;
stoplist <views>;
cell <LIB>.<SUB_CELL> binding :<view>;     # per-subcell overrides
endconfig
```

可用 `sed` 编辑。顶层绑定以 `design` 行为准；跨库重命名单元时，要相应修改这一行。

### 没有 config 的测试平台

有些测试平台（TB）没有 `config/` 视图。Maestro 可以直接绑定到 `schematic`，具体查看 `maestro.sdb` 中的 `<option>view`。

## Maestro 视图

```
maestro/
├── maestro.sdb                # text XML — setup (tests, corners, history)
├── active.state               # text XML — current test details (analyses, outputs, vars)
├── data.dm                    # view-level prop bag
├── master.tag
├── maestro.sdb.cdslck         # (edit-only) write lock
├── namedStimuli/              # XML stimulus definitions (often empty)
├── test_states/               # saved test snapshots (XML, same schema as active.state)
├── states/                    # (rare) saved setup checkpoints
├── documents/                 # (rare) user notes
└── results/maestro/           # (only after runs) per-run artifacts
    ├── Interactive.N.log      # text run summary
    ├── Interactive.N.msg.db   # SQLite (table `logs`: level/tool/message)
    ├── Interactive.N.rdb      # SQLite (scalar outputs)
    └── Interactive.N/         # (optional) netlist + psf + sharedData
```

### `maestro.sdb`

XML 的基本结构：

```xml
<setupdb version="6">maestro
  <active>
    <tests><test enabled="1">TestName
      <tooloptions>
        <option>cell  <value>...</value></option>
        <option>lib   <value>...</value></option>
        <option>view  <value>config|schematic</value></option>
      </tooloptions>
    </test></tests>
    <vars>...</vars>
  </active>
  <history>
    <historyentry>Interactive.N<timestamp>...</timestamp>...</historyentry>
  </history>
</setupdb>
```

DUT 的实际绑定以 `<active>/<tests>/<test>/<tooloptions>` 为准。`<history>` 是运行日志，可以安全裁剪；Cadence 在打开时会重新扫描 `results/maestro/`。

### `active.state`

这里记录各项测试的详细配置。每个测试对应一个 `<Test Name="...">` 块，其中包含：

- `<component Name="adeInfo">/<field Name="designInfo">` — `(LIB CELL VIEW spectre)` 元组
- `<analyses>` — 由 `<analysis Name="ac|dc|tran|pss|pnoise|pac|noise">` 块组成，每块含一个表示是否启用的 `<field Name="enable">` 符号
- `<outputs>` — 由连续编号的 `<field Name="outputList_N">` 结构组成，每项均含 `uniqueName`、`expression`、`plot`、`save` 和 `index`

精简输出项或分析项时，要为 `outputList_N` 重新连续编号，并同步更新 `<field Name="index">`。

### 配套目录

| 目录 | 内容 | 能否安全清空？ |
|-----|----------|---------------|
| `test_states/` | 每次运行自动保存的状态（`Interactive.N.state`）及用户手动命名保存的状态 | Interactive.* 可清理；用户命名的状态应保留 |
| `namedStimuli/` | 保存数字比特流配置的 `stimuli.xml` | 不要改动 |
| `states/` | 以 URL 编码命名的目录，用于“自动起始点” | 可以 |
| `documents/` | 用户笔记 | 可以 |
| `results/maestro/` | 运行产物 | 可以（Cadence 扫描后会分配新的 `Interactive.N`） |

## `data.dm` 二进制格式

以下是 IC6.1.8 中实测的一个文件布局示例，其他文件可能有所不同：

```
+0x000  magic      67 45 23 01        # 0x01234567 LE
        version    05 00 03 00        # LE16 major.minor = 5.3
+0x008  reserved (8 bytes, zero)
+0x010  descriptor table: 8-byte LE words, mix of
          - small ints (property tag / type IDs)
          - in-file byte offsets (pointing into the string pools)
          - sentinel -1 (= 0xFF..FF) marking section boundaries
+0x170  zero padding (slack space, grows/shrinks across edits)
+0x540  env/tool string pool (tool version, build platform, timestamps)
          "2.2-p001 or above\0"              min-compat version
          "22.60.077\0" "22.60.077\0"        writer / file version
          "linux_rhel60_64 gcc_6.3.0\0"      build platform
          <LE64 unix ctime> <LE64 unix mtime>
+0x770  user property pool (per-view hints, NOT load-bearing)
          "viewSubType\0" "maestro\0"
          "testName\0"    "<last active test>\0"
          ...                                # tightly packed, not 8-aligned
+0x800  secondary descriptor block (enum/type registry for supported tags)
```

池中的各个字符串**紧密排列，以 NUL 结尾，不会逐个填充到 8 字节边界**。字符串池的*起点*按 8 字节对齐，但相邻字符串首尾相接，一个字符串的 NUL 结束符后紧跟下一个字符串。例如，一个 9 字符值之后，下一个字符串位于 +9 处。因此，描述符表的偏移量指向绝对字节位置，并非对齐的槽位。

**描述符表保存的是绝对字节位置。** 改变任一字符串的字节长度，都会使其后所有字节的位置发生偏移，导致表中后续偏移量全部失效。下次打开时会报 `DB-260009: dbOpenBag: Fail to open prop. bag`。

**不要用 sed 修改 `data.dm`。** 应按用途处理：
- 克隆单元：用 `cp` 原样复制文件。内嵌字符串仅提供元数据提示，Cadence 以文件系统路径为准。
- 通过程序修改：使用 DFII，依次调用 `dbOpenBag("a")`、`dbCreateProp` 或 `dbReplaceProp`，再调用 `dbSavePropBag`。Cadence 保存时会重建偏移量表。

关于 `.cdslck` 锁文件、Cliosoft SOS 磁盘标记、全文件可否 `sed` 汇总表与故障排查速查，请读 [locks-and-sos-disk.md](locks-and-sos-disk.md)。
