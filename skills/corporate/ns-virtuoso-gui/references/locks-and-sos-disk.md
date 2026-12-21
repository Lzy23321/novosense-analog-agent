# 锁文件（`.cdslck`）、SOS 磁盘标记与故障速查

## 锁文件

Cadence 以写模式打开文件时会创建 `<primary_file>.cdslck`：

```
sch.oa.cdslck                          # 短格式（hostname:user:pid:session）或 Lock-Stake 文本
sch.oa.cdslck.RHEL30.compute01.212340  # 与上方文件硬链接共享同一 inode
```

这两个文件共享同一个 inode（用 `ls -la` 查看，链接数为 2），实际格式按文件内容区分而非文件名。带有详细标识的 Lock-Stake 文件内容如下：

```
LockStakeVersion               1.1
LoginName                      <user>
HostName                       <host>
ProcessIdentifier              <pid>
ProcessCreationTime_UTC        <unix_epoch_seconds>
ReasonForPlacingEditLock       OpenAccess edit lock
FilePathUsedToEditLock         <absolute path>
TimeEditLocked                 <readable_timestamp>
```

> 注意：`ProcessCreationTime_UTC` 记录的是持锁进程的启动时间（Unix 秒），`TimeEditLocked` 记录的是加锁时间，两者含义不同；发生锁接管后，文件末尾可能保留历史持锁者记录块，只有文件开头第一个活动块代表当前持锁者。

### 沙盒进程可见性与宿主机核验规则

- 在 **`workspace-write`**（使用 `bwrap` 时：`--unshare-pid` 隔离宿主机 PID + `--tmpfs /tmp` 隔离临时目录）和 **`read-only`**（使用 `bwrap` 时：`--unshare-pid` 隔离宿主机 PID、只读根文件系统 `/tmp`）模式下，`bash` 内的 `ps`/`pgrep` **看不到宿主机 Virtuoso 进程**。**严禁在这些模式下用 `ps`/`pgrep` 判断宿主机 Virtuoso 是否存活或 `.cdslck` 是否已失效**。（`auto-review` 和 `full-access` 模式不运行在 `bwrap` 内。）
- 在**所有权限模式**下，统一通过 `virtuoso_list_instances` / `virtuoso_check_connection` 查看 Bridge 实例，通过 **`virtuoso_check_locks`** 在宿主机核验 `.cdslck` 归属与真实 `/proc` 进程存活状态。

### 锁清理策略与宿主机护栏

- **宿主机护栏自动拦截**：Host 侧工具护栏会自动阻止删除、移动、截断或覆写任何 **活动锁（`alive`）**、**远程主机锁（`remote_host`）** 或 **无法核验的锁（`unknown`）**，包括直接 `rm`/`unlink`/`mv`/重定向、`find -delete`、`xargs rm`、内联脚本，以及包含受保护锁的递归目录 `rm -rf`/`mv`。不要尝试换用其他 Shell、Python 或目录删除命令绕过。
- **优先交由 Cadence CLS 自动恢复或用户本人清理**：
  - **活动锁（`alive`）或指向用户桌面 Virtuoso 的锁** — 表示持锁进程仍在运行，**禁止删除**。需要修改已有 CellView 时先调用 `virtuoso_preflight_cellview` 自动创建并排草稿。
  - **远程主机锁（`remote_host`）或状态不明锁（`unknown`）** — NFS 环境下本机无法证明远端主机进程已退出，**禁止删除**；交由 Cadence CLS 自动恢复（或 `clsAdminTool`）或由用户本人核实处理。
  - **`maestro.sdb.cdslck`** — Maestro 会话锁。会话正常关闭时由 `maeCloseSession(?forceClose t)` 清除。关闭后若仍有此锁，先调用 `virtuoso_check_locks` 核验持锁进程是否确实已退出；若仍为活动/远程/不明锁，交由 Cadence CLS 或用户本人处理，禁止盲目 `rm`。
  - **仅已确认 `stale` 的本机遗留锁**：只有在 `virtuoso_check_locks` 在宿主机确认本机进程已退出/僵死或 PID 已复用（`stale`）时，才可由用户确认清理或在隔离副本中清理。

### 多实例日志隔离（自定义脚本）

使用托管池时，平台已按实例目录隔离 `CDS.log`。若因运维或调试编写自定义脚本并发启动多个 Virtuoso 实例，务必按端口隔离日志文件（例如 `logs/CDS_<port>.log`，通过 `-log logs/CDS_<port>.log` 指定），避免多个实例写入同一份 `CDS.log` 引发日志覆盖或文件锁冲突。

### 复制时排除锁文件

使用 `rsync -a --exclude='*.cdslck' --exclude='*.cdslck.*' src/ dst/`，即可避免把其他用户的旧锁带到目标目录。旧锁一旦写到磁盘，Cadence 的 DD 就可能缓存“其他人正在编辑此单元视图”的状态。此后 `dbOpenCellViewByType('a')` 会直接返回 nil，没有报错提示。

## Cliosoft SOS 管理的源库

Cliosoft SOS 管理的库在磁盘上有这些明显特征：

- `master.tag` 是指向 `/.../sos_cache/<LIB>#<CELL>#<view>_<N>_sospack/PACK/master#tag_<N>` 的符号链接。
- 文件名形如 `expand.cfg%`、`sch.oa%`，末尾的 `%` 表示“由 SOS 管理，当前未签出”。
- 文件权限为 `r--r--r--`（SOS 的已签入状态）。
- 文件所有者可能是其他用户。

一条命令即可检查：

```bash
ls -la <cell>/*/master.tag
```

如果任一 `master.tag` 是指向 `sos_cache` 或 `#_sospack/` 的符号链接，说明源库由 SOS 管理。复制时按以下方式处理：

- 克隆时不要保留带 `%` 标记的文件，Cadence 不允许将带此标记的视图设为可编辑。
- 复制 `master.tag` 时要跟随符号链接，将其目标内容保存为普通文件。SOS 缓存可能会被清理，导致链接失效。
- 用 cp 复制后执行 `chmod -R u+w`，因为 SOS 默认设为只读。

## 文件格式汇总

| 文件 | 类型 | 能否安全使用 sed？ | 修改方式 |
|------|------|--------------|---------------|
| `sch.oa`, `symbol.oa`, `layout.oa` | OA 二进制 | 不能 | DFII SKILL API |
| `expand.cfg` | 文本 | 可以 | 使用 `sed` 或直接编辑 |
| `maestro.sdb`, `active.state`, `test_states/*.state` | XML | 简单修改可以；复杂修改用 lxml | 字面文本替换用 `sed`，结构调整用 `lxml` |
| `namedStimuli/*.xml` | XML | 可以 | `sed` |
| `states/*.sdb`, `states/<dir>/active.state` | XML | 可以 | `sed` |
| `data.dm`（单元级或视图级） | DFII 二进制属性包 | **不能** | 用 `cp` 原样复制，或使用 DFII API |
| `master.tag` | 文本（在 SOS 中可能是符号链接） | 可以 | 编辑前先将符号链接解析为普通文件 |
| `*.cdslck`, `*.cdslck.*` | 文本（Lock-Stake / 短格式） | 不要编辑 | 用 `virtuoso_check_locks` 核验；活动/远程/不明锁交由 Cadence CLS 恢复或用户处理（宿主机护栏禁止擅删） |
| `*%`（末尾有 `%`） | SOS 标记 | 不要编辑 | 从 SOS 克隆到外部时用 `rm -f` 删除 |
| `thumbnail_128x128.png` | PNG | 不要编辑 | 由 Cadence 重新生成 |
| `*.log`（位于 results/ 中） | 文本 | 只读 | 不适用 |
| `*.msg.db`, `*.rdb` | SQLite 3 | 不要编辑 | 用 `sqlite3` 查询 |

## 故障排查速查表

| 现象 | 可能原因 | 处理办法 |
|---------|--------------|-----|
| `DB-260009: dbOpenBag: Fail to open prop. bag` | 用 sed 修改过 `data.dm` | 用 `cp` 从源文件恢复 |
| `maeGetEnabledAnalysis` 返回 nil，但 `maeGetSetup` 正常 | `active.state` 中的测试名称与 `maestro.sdb` 不一致 | 用 sed 修改 `active.state` 中的单元名，使两者一致 |
| `dbOpenCellViewByType(... "a")` 返回 nil | 存在 `.cdslck` 编辑锁 | 先调用 `virtuoso_check_locks` 核验归属与存活状态；活动/远程/不明锁交由 Cadence CLS 恢复或用户清理，改已有图先用 `virtuoso_preflight_cellview` 走草稿路径 |
| `maeMakeEditable` 拒绝切换为可编辑 | 仍有 `*%` SOS 标记 | 在独立副本的视图目录内执行 `rm -f -- ./*%` |
| Config 视图变成只读，没有提示 | 同上，或 SOS 文件的权限限制 | 仅在独立副本中执行 `rm -f *%` 和 `chmod -R u+w <cell>` |
| 历史记录选择器显示了其他 TB 的运行记录 | `results/` 是从源目录复制过来的 | 在副本中将旧 results/ 移至备份位置，再重建空目录 |
