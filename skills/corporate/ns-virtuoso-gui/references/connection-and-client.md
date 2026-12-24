# 本机连接、多用户端口与客户端基础

本机环境已预装离线统一 `python3`（内置 `virtuoso_bridge`）与 `virtuoso-bridge` CLI 包装命令，**无需联网安装、无需新建虚拟环境，也不需要 SSH 跳板机**。文档编辑、只读查库（优先用 DSH 工具 `virtuoso_design_library`）或常规离线 Spectre 仿真（走 `ns-spectre-run`）均无需连接 Virtuoso。

## 1. 本机直连与多用户端口隔离

在公司服务器与本机 Rocky Linux 环境下，Virtuoso 与 DSH 运行在同一台主机上：

- **本机直连**：默认 `VB_REMOTE_HOST=localhost`，所有请求走本机回环地址 `127.0.0.1:<port>`，不经由 SSH 隧道，也无需跨主机传输文件。
- **多用户端口隔离**：`novalab` 按 `ns<数字>` 的数字部分或其他账号的 UID 派生 Bridge 端口（默认基准 `26000`，跨度 `6000`），并自动导出 `NOVOSENSE_BRIDGE_PORT`、`RB_PORT` 与 `RB_PORT_OVERRIDE`。
  - 如果你已在当前终端显式设置了 `RB_PORT` 或 `RB_PORT_OVERRIDE`，启动器会尊重你的绑定，不会强行覆盖正在使用的 Virtuoso 端口。
  - **严禁写死默认端口（如 `65476`）**，避免多位同事同机并发时互相抢占端口。
- **配置优先级**：CLI 的 `--env FILE` 优先级最高；未指定时向上逐级查找 `.env`，最后回退到 `~/.virtuoso-bridge/.env`。已有正常工作的配置直接复用即可。

## 2. 启动检查与加载 Daemon

**默认走后台静默托管 Xvfb**：只要用户未明确要求操作已打开的桌面 Virtuoso GUI，直接调一次 `virtuoso_ensure_session`（按需传 `cds_lib_path`、`eda_profile`）启动或复用本会话独占实例，沿用返回的 `instance_id` 和端口，**不要主动探测或打扰桌面 GUI**。

**仅用户明确要求操作已打开的桌面 GUI 时**：`novalab init/start/open` 默认自动在 `~/.cdsinit` 配置桥接钩子（若用户显式执行过 `novalab virtuoso-hook uninstall` 则保持关闭，可用 `novalab virtuoso-hook install` 恢复），后续正常启动桌面 Virtuoso 会自动连接并注册实例。首次操作前调用一次 `virtuoso_check_connection`（约 2 秒内完成带认证握手与 CIW `1+1` 探活；后续同实例持续正常时无需重查）；若返回未连接，按工具卡片二选一指引让用户启动 Virtuoso 或在已打开的 CIW 中执行一行 `load("...novosense_bridge_autoload.il")`（老环境或未装钩子时按卡片提示补装或手动连接），严禁用 `virtuoso -nograph` 绕路。以下 CLI 命令仅在宿主机非沙盒终端手工排查时使用：

执行 SKILL 前，先确认目标 Virtuoso 进程正在运行，再检查本机 Bridge 状态：

```bash
virtuoso-bridge status
virtuoso-bridge eval '1+2'
```

- 如果目标 Virtuoso 此前已打开且尚未加载 daemon，优先在对应 CIW 中执行 `virtuoso_check_connection` 卡片给出的 `load("...novosense_bridge_autoload.il")` 语句立即连接（无须重启）；未安装自动钩子时再按 `virtuoso-bridge status` 提示执行 `load("...virtuoso_setup.il")` 或运行 `novalab virtuoso-hook install`。
- 切勿为了切换配置而强行重载或停止正在忙碌的共享 daemon；如遇到窗口卡顿，先排查弹窗再决定是否干预。
- 客户端使用本机令牌向 daemon 鉴权（缓存于属主可读写目录 `~/.virtuoso-bridge/`）。如果 daemon 重启过，客户端会自动重新校验身份。
- 排查底层连接细节时，可给 CLI 加上 `--verbose`（或设置 `VB_VERBOSE=1`）。

## 3. CLI 与 Python SDK 基础用法

单步体检、看状态、查文档或执行简短表达式时用 CLI；做结构化读写、循环遍历和多步自动化流程时，用底座默认 `python3` 调用 Python SDK：

```bash
# 单条 SKILL 表达式
virtuoso-bridge eval '1+2'

# 加载本机 SKILL 脚本文件
virtuoso-bridge load my_script.il

# 多行 SKILL 用 --stdin，避免 Shell / Python / SKILL 多层引号转义
virtuoso-bridge eval --stdin <<'EOF'
let((cv)
  cv = geGetEditCellView()
  list(cv~>libName cv~>cellName cv~>viewName))
EOF
```

CLI 会自动将多条表达式包裹在 `progn` 中并返回最后一条的值。Python 侧标准写法：

```python
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 沙盒读不到注册表时改用 VirtuosoClient.local(port=port)
result = client.execute_skill("1+2")
print(result.status, result.output)
```

### SKILL 源码的字符限制

- 发送到 Bridge 的 SKILL 只允许可打印 ASCII（U+0020–U+007E）和 TAB、CR、LF。注释、字符串、嵌入源码的路径也适用。中文说明放在 Python 或会话中。截图消息在 Python 端翻译，不需要把中文传给 CIW。
- `SKILL_INVALID_CHAR: U+FF0C at line 2, column 5 (code)` 表示第 2 行第 5 列有全角逗号。行列从 1 开始，CRLF 算一次换行。检查英文半角标点、BOM、零宽字符和其他控制符。系统只报首处错误，不自动替换或重试。
- SDK 本地拒绝时，`result.metadata` 包含 `request_sent=False`、`outcome="not_started"` 和定位信息。批量命令另有 `operation_index`。只有原始请求未发出时才按未执行处理。
- `client.load_il()` 和 `run_il_file()` 会检查本地文件。手写 `load(...)`、远端已有文件及 PDK 动态回调只检查实际经过 Bridge 的源码文本，不递归读取引用内容。更新离线包后，已启动的 Daemon 须重启才会加载新检查。

### 返回值与 CIW 输出的区别

- `execute_skill()` 返回的是 SKILL 表达式的**求值结果**，**不是** `printf` 打印到 CIW 里的文本。
- 在把 `result.output` 当作有效数据使用前，**务必先检查 `result.status`**。
- 如果想在 CIW 里给工程师留提示，用 `printf`；如果 Python 侧需要拿数据，直接返回结构化列表或字符串（详见 [troubleshooting.md](troubleshooting.md)）。
- 加载本机长脚本可用 `client.load_il("/path/to/script.il")`；因为 Python 与 Virtuoso 共用本机文件系统，SKILL 写出的网表、日志或截图文件可直接在本地读取，并发流程请为产物使用唯一路径。

## 4. 批量读取对象属性（`fetch` / `fetch_one`）

类似 `db:0x...` 的不透明句柄（opaque handle）不是 Python 对象。读取对象属性时，用 `fetch()` / `fetch_one()` 在一次往返内批量取回，不要为每个字段单独发一次 SKILL 调用：

```python
instances = client.fetch(
    "geGetEditCellView()~>instances",
    ["name", "cellName", "libName", "viewName"],
)
cellview = client.fetch_one(
    "geGetEditCellView()",
    ["libName", "cellName", "viewName"],
)
```

注意事项：
- `geGetEditCellView()` 这类“当前视图”表达式只适合作为便捷的只读探针；**执行任何修改操作前，必须显式绑定目标 `lib / cell / view` 或窗口 ID**。
- 自动类型解码规则：字符串会自动去引号，`nil` 转为 `None`，`t` 转为 `True`，嵌套列表会转为 Python `list`。裸数字或符号原子可能仍为字符串，转换前请先检查结构。

## 5. 状态快照与截图

单次捕获 Maestro 状态可使用 CLI：

```bash
virtuoso-bridge snapshot -o output
```

- 执行前先确认当前选中的 Maestro 会话确实属于目标设计；如果快照是长脚本的一部分，直接使用 Python snapshot API 复用同一连接。
- 依赖 SKILL 的截图操作在 CIW 被模态弹窗阻塞时同样会被卡住；遇到无响应时优先使用带外 X11 检查（`virtuoso-bridge inspect-dialogs` / `list-windows`），切勿盲目重试。

## 6. 只读环境体检（`doctor`）

当连接或执行异常而 `status` 看不出根因，或准备启动长耗时自动化前，先跑一次 `doctor`：

```bash
virtuoso-bridge doctor
virtuoso-bridge doctor --json   # [{"name", "status", "detail", "fix"}, ...]
```

每项检查输出 `OK`、`WARN`、`FAIL` 或 `SKIP` 及一行修复建议，仅在存在 `FAIL` 时返回退出码 1。检查覆盖：
- 当前加载的 `.env` 与目标本机端口、带签名的 daemon 握手、daemon 属主及 IPC 通道（lane）状态；
- daemon 是否仅监听 `127.0.0.1`、本机工作/临时目录属主与权限（`0700`、无符号链接）；
- 通过本机 X11 带外检测到的未关闭弹窗与 PDK 首次使用表单；
- `<X>_UseNextLicense` 配置项检查（见下文）；
- 本机 Spectre 可用性与 Cadence 本地文档根目录状态。

**`doctor` 严格只读**：绝不启动/停止/重启 daemon，不写文件，不调用 `envSetVal`，也不关闭任何弹窗；当通道繁忙或有弹窗阻塞 CIW 时，它不会发送 SKILL 请求。发现问题后由工程师核实再按建议修复。

## 7. 两个必避的 CIW 阻塞深坑

### 坑一：`<X>_UseNextLicense` 默认 `"prompt"` 阻塞 CIW

在 Cadence Virtuoso 中，`<X>_UseNextLicense`（配置项清单见安装目录 `tools/dfII/etc/tools/license/.cdsenv`，IC 6.1.8 包括 `VSEL`、`VLSL`、`VLSXL`、`VLSAdvOpt`、`VIVA`、`ADEL`、`ADEXL`、`ADE`、`Explorer`）默认值均为 `"prompt"`。

一旦首选 License 被占满，首次打开原理图、版图或 ADE 时，CIW 会弹出 **"Next License" 确认模态窗**，导致后续所有 Bridge 请求全部挂起。

- **排查**：运行 `virtuoso-bridge doctor` 会自动标出仍为 `"prompt"` 的项。
- **修复**：由工程师确认后，在个人 `.cdsinit` 中将对应工具的 license tier 显式设为 `"always"`（如 `envSetVal("license" "VSEL_UseNextLicense" 'string "always")`），不要在自动化脚本里静默修改用户 `.cdsinit`。

### 坑二：PDK 首次使用表单阻塞首个请求

某些工艺 PDK 在当前 Virtuoso 会话中**首次触及工艺库**时，会弹出初始化确认表单（如版本提示或环境变量向导），直接卡住触发它的第一条 Bridge 请求。

- **交互式会话**：首次打开目标 PDK 的原理图/版图时，由工程师先确认完成初始弹窗，再交给 Bridge 接管。
- **无头（headless）或启动即自动化会话**：在 `.cdsinit` 或 `-restore` 启动脚本中预先初始化工艺库，例如：
  ```scheme
  techGetTechFile(ddGetObj("<pdkLib>"))
  ```

## 8. 延伸阅读

- 遇到连接超时、CIW 无响应或报错排查：查阅 [troubleshooting.md](troubleshooting.md)。
- 怀疑存在模态弹窗阻塞或请求结果待确认：查阅 [shared-ciw-dialogs.md](shared-ciw-dialogs.md)。