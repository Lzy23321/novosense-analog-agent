# 本机 Cadence 文档、SKILL Finder 与离线统一检索

## 按版本查手册与 SDK

只读工具 `eda_api` 通过 `product` 区分 Virtuoso、独立 Spectre 和底座实际交付的 Python Bridge。用 `action` 列版本、按 `symbol` 精确查签名或标题、按 `query` 搜关键词。可用 `limit` 控制条数（1～8，默认 4）。

```json
{"product":"virtuoso","action":"versions"}
```
```json
{"product":"virtuoso","action":"describe","symbol":"maeSetAnalysis","version":"IC261"}
```
```json
{"product":"virtuoso","action":"search","query":"AC Analysis Points Per Decade","instance_id":"已有实例编号"}
```
```json
{"product":"spectre","action":"search","query":"AC Analysis","version":"SPECTRE261","limit":2}
```
```json
{"product":"bridge","action":"describe","symbol":"client.maestro.inspect_analysis"}
```

`eda_api` 多版本时用精确 `version`。仅 Virtuoso 支持 `instance_id`，会只读探测已有实例的实际安装。普通查询不启动 GUI。结果带来源、版本和索引代次或 SDK 摘要。缺库、版本冲突和 `no_match` 分开报告，不自动换版。文档命中无法证明当前配置生效或分区兼容。

## 离线命令行补充检索

底座已对本机 Cadence 安装目录预建只读 SQLite 全文索引（含 1 万+ SKILL 函数与 4 万+ 官方手册页面，通过 `NOVOSENSE_CADENCE_INDEX_DIR` 自动指向，无需连 Virtuoso、无写锁冲突），普通 CLI 检索可能回退版本。示例如下。

```bash
ns-cadence-search status
ns-cadence-search search "dbOpenCellViewByType" --kinds skill
ns-cadence-search search "maeSetCorner" --kinds doc topic --limit 10
```


> **纯查文档边界**：查询函数签名与用法时只读离线索引、`.fnd` 与本地手册即可，**不要私自启动 `virtuoso -nograph` 或建临时库去实测签名**（若 `.fnd` 与 HTML 手册存在新旧重载差异，直接把两个签名如实汇报给工程师）。若确需运行一次性无头 SKILL 脚本，必须用 `errset(...)` 包住主体并在末尾确保 `exit()` 与 `timeout`，防止报错中断后进程死等输入。

如需针对当前个人工程临时自建可写索引（如 `file` 类别），再使用下方 `python3 -m virtuoso_bridge.unified_search`。只读查设计库与 Cell 列表请直接用 DSH 工具 `virtuoso_design_library`。

陌生 API 的参数顺序可查本机手册与 Finder，注意 IC618 和 IC231 等版本间的差异。

## 0. 查什么用什么（先选最短路径）

- **查库列表、查 Cell、找 cellview 磁盘路径**：优先直接调用 DSH 原生工具 **`virtuoso_design_library`**（零 Virtuoso 启动、零 License、无需建索引）。
- **查 SKILL 函数语法、参数说明、Cadence 手册**：使用下方 `virtuoso-bridge` 文档命令、`VirtuosoClient` Python API，或底座预建的只读离线统一索引（`VB_INDEX_DIR`）。

---

## 1. 四个核心核验命令（CLI）

所有命令均在本机直接运行，全部支持 `--json` 便于脚本解析：

### ① `doc-info` —— 锁定本机版本与文档结构（每会话跑一次）

```bash
virtuoso-bridge doc-info
virtuoso-bridge doc-info --json
virtuoso-bridge doc-info --doc-root /path/to/local/doc   # 纯本地指定目录，无需连接 daemon
```

输出字段包括：`doc_root` / `install_root`、`virtuoso_version` 与 `version_source`（优先解析根目录 `*.sdp` 标记文件，回退解析 `IC###` 目录名）、`doc_set_count`、`skill_finder`（`.fnd` 路径与数量）、`api_more_info`（`api_more_info.tgf` 路径与大小）以及 `skdfref` 风格（`chapter` 按章节 或 `per-function` 按函数）。

> 注意：`doc-info` 识别的是磁盘上 Cadence 文档安装目录的版本，关键场景下仍应与当前运行中 CIW 版本核对一致。

### ② `skill-find` —— 查 SKILL 函数名与精确语法签名

```bash
virtuoso-bridge skill-find dbOpenCellViewByType
virtuoso-bridge skill-find dbOpen --mode prefix
virtuoso-bridge skill-find "^db.*" --mode regex --limit 20 --json
virtuoso-bridge skill-find "open.*cellview" --mode regex --include-desc
```

数据源为本机 `doc/finder/SKILL/*.fnd`。精确名查不到时，在断定函数不存在前先试 `fuzzy` / `prefix` 或相关词干。

### ③ `skill-info` —— 读单个函数的完整手册页

```bash
virtuoso-bridge skill-info dbOpenCellViewByType
virtuoso-bridge skill-info maeRunSimulation --json
```

通过 `doc/api_more_info/api_more_info.tgf` 定位对应 HTML 页并渲染为纯文本（含 Description / Arguments / Returns / Example），透明兼容 IC618 按章节（锚点截取）和 IC231 按函数（整页读取）两种风格。

### ④ `doc-search` —— 全文检索所有已安装文档集

```bash
virtuoso-bridge doc-search "net expression label"
virtuoso-bridge doc-search "maeGetOutputValue" -n 20 --json
virtuoso-bridge doc-search --list-roots          # 查看自动发现的文档根目录
virtuoso-bridge doc-search --rebuild-index ...   # 文档升级后强制重建索引
virtuoso-bridge doc-search --cache-dir "$VB_CACHE_DIR" ...
```

### 标准核验顺序

```bash
virtuoso-bridge doc-info                                      # 0. 确认版本与布局
virtuoso-bridge skill-find dbOpenCellViewByType               # 1. 查精确拼写与语法
virtuoso-bridge skill-info dbOpenCellViewByType               # 2. 参数语义关键时查详情
virtuoso-bridge doc-search "create inherited net expression"  # 3. 概念级检索
```

---

## 2. Python API（`VirtuosoClient`）

在自动化脚本里可以直接通过 `VirtuosoClient` 调用上述能力：

```python
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 沙盒读不到注册表时用 VirtuosoClient.local(port=port)

# 1) 搜索 SKILL 函数（mode: fuzzy / exact / prefix / suffix / regex）
entries = client.find_skill("dbOpenCellView", mode="fuzzy", limit=20, include_desc=False)
for e in entries:
    print(e.name, e.syntax, e.description, e.source)

# 2) 读取单个函数完整文档（未编入 tgf 索引时返回 None）
info = client.get_skill_more_info("dbOpenCellViewByType")
if info:
    print(info["plain_text"])   # 另有 func_name / file_path / topic / raw_html

# 3) 全文搜索已安装 Cadence 文档
hits = client.search_docs("maeGetOutputValue", limit=10, doc_roots=None, cache_dir=None, rebuild_index=False)
```

**SKILL 语法签名读法（Lisp 风格）**：
- `{ a | b }`：必填二选一（如 `{ gt_lib | nil }`）
- `[ arg ]`：可选参数（如 `[ t_mode ]`）
- `=> ret / nil`：返回值及失败返回

---

## 3. 离线 SQLite 统一索引（`unified_search`）

底座自带离线统一索引模块 `python3 -m virtuoso_bridge.unified_search`，可在**不启动 Virtuoso、不占 License** 的情况下毫秒级检索 Cadence 文档与 SKILL 条目：

```bash
# 查看当前索引状态（默认优先复用底座预建的只读 VB_INDEX_DIR 索引）
python3 -m virtuoso_bridge.unified_search status

# 直接检索 SKILL / 文档
python3 -m virtuoso_bridge.unified_search search dbOpenCellViewByType
python3 -m virtuoso_bridge.unified_search search "corner sweep" --kinds doc topic
```

使用守则：
- **优先复用底座预建只读索引（`VB_INDEX_DIR`）**：公司底座已预建好共享只读索引，日常直接 `status` / `search` 即可，**不要每次在个人目录全盘重建 Cadence 文档索引**（耗时且占磁盘）。
- **查设计库/Cell 仍优先用 `virtuoso_design_library`**：虽然 `unified_search` 支持 `skill`、`doc`、`topic`、`lib`、`cell`、`file` 六类索引，但查当前工程的库与 Cell 用 DSH 原生工具 `virtuoso_design_library` 实时准确，无需维护 `lib`/`cell` 索引。
- **仅在需要为个人补充目录建索引或刷新过期私有缓存时才运行 `build`**：
  ```bash
  python3 -m virtuoso_bridge.unified_search build --kinds skill doc
  python3 -m virtuoso_bridge.unified_search build --rebuild --kinds skill doc
  ```
  刷新与重建在单个 SQLite 事务内原子提交，中断不会破坏旧索引；检索结果为空不代表该 API 在安装环境中不存在，可回退 `doc-search` 或检查文档根目录。

---

## 4. 文档目录结构、自动发现与排障

标准 Cadence 安装目录 `<install>/doc/` 包含：
- `finder/SKILL/*.fnd`：按 API 域划分的 SKILL Finder 数据库；
- `api_more_info/api_more_info.tgf`：函数名 → `(HTML 文件, 锚点或 NULL)` 映射；
- `skdfref/`、`sklayoutref/`、`skcompref/` 等各参考手册集（IC618 多为按章节大 HTML + 锚点，IC231 多为按函数单页 HTML）。

自动发现顺序：① 从 `which virtuoso` 向上查找 `doc/finder/SKILL`；② 读取 `CADENCE_DOC_ROOT`、`CADENCE_DOC_ROOTS`、`CDS_INST_DIR`、`CDSHOME`、`CDS_HOME`；③ 若有运行中的 bridge，再向 CIW 查询 `cdsGetInstPath()`。

| 常见问题 | 根因与处理 |
|---|---|
| `no Cadence documentation found` | 当前 Shell 未加载 Cadence 环境（找不到 `virtuoso` 也无 `CDSHOME`/`CADENCE_DOC_ROOT`），或需用 `--doc-root` 显式指向本机文档目录。 |
| `skill-find` 搜不到已知函数 | 本机 `.fnd` 未收录该函数，改用 `doc-search` 或 `unified_search search` 按函数名全文查。 |
| `skill-info` 提示 `No More Info found` | 老函数或 OCEAN 内部函数未进 `api_more_info.tgf`，改用 `skill-find` 看签名或 `doc-search` 查手册。 |
| `doc-search` 漏页或缓存写入失败 | 索引过期加 `--rebuild-index`；个人缓存目录只读时用 `--cache-dir` 或设置环境变量 `VB_CACHE_DIR`。 |