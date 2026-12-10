# 锁文件（`.cdslck`）、SOS 磁盘标记与故障速查

## 锁文件

Cadence 以写模式打开文件时会创建 `<primary_file>.cdslck`：

```
sch.oa.cdslck                          # short lock: hostname:user:pid:session
sch.oa.cdslck.RHEL30.compute01.212340  # detailed "Lock-Stake" text, hard-linked to above
```

这两个文件共享同一个 inode（用 `ls -la` 查看，链接数为 2）。带有详细标识的锁文件内容如下：

```
LockStakeVersion               1.1
LoginName                      <user>
HostName                       <host>
ProcessIdentifier              <pid>
ProcessCreationTime_UTC        <timestamp>
ReasonForPlacingEditLock       OpenAccess edit lock
FilePathUsedToEditLock         <absolute path>
TimeEditLocked                 <timestamp>
```

### 如何处理遗留锁

- **指向你自己 Virtuoso PID 的 `.cdslck.<distro>.<host>.<pid>`** — 表示该进程持有编辑权，会一直保留到 Virtuoso 退出。可以不用处理。
- **锁记录属于其他用户或主机** — 先核对锁中主机、PID、进程启动时间及来源。仅对已确认随复制带入且没有活动写入者的目标副本，用 `rm -f` 删除该对遗留锁。
- **`maestro.sdb.cdslck`** — Maestro 会话锁。会话正常关闭时由 `maeCloseSession(?forceClose t)` 清除。关闭后仍有此锁，说明会话没有完全退出；如果 `maeGetSessions()` 显示没有活动会话，就可以安全地用 `rm` 删除。 共享环境还应核实锁记录对应的进程和其他 CIW 会话均已释放编辑权。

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
| `*.cdslck`, `*.cdslck.*` | 文本（Lock-Stake 格式） | 不要编辑 | 用 `rm -f` 删除已失效的锁 |
| `*%`（末尾有 `%`） | SOS 标记 | 不要编辑 | 从 SOS 克隆到外部时用 `rm -f` 删除 |
| `thumbnail_128x128.png` | PNG | 不要编辑 | 由 Cadence 重新生成 |
| `*.log`（位于 results/ 中） | 文本 | 只读 | 不适用 |
| `*.msg.db`, `*.rdb` | SQLite 3 | 不要编辑 | 用 `sqlite3` 查询 |

## 故障排查速查表

| 现象 | 可能原因 | 处理办法 |
|---------|--------------|-----|
| `DB-260009: dbOpenBag: Fail to open prop. bag` | 用 sed 修改过 `data.dm` | 用 `cp` 从源文件恢复 |
| `maeGetEnabledAnalysis` 返回 nil，但 `maeGetSetup` 正常 | `active.state` 中的测试名称与 `maestro.sdb` 不一致 | 用 sed 修改 `active.state` 中的单元名，使两者一致 |
| `dbOpenCellViewByType(... "a")` 返回 nil | 留有其他用户的旧锁 `.cdslck.<user>.<pid>` | 按上文核实锁已失效后，用 `rm -f` 删除遗留锁 |
| `maeMakeEditable` 拒绝切换为可编辑 | 仍有 `*%` SOS 标记 | `在独立副本的视图目录内执行 rm -f -- ./*%` |
| Config 视图变成只读，没有提示 | 同上，或 SOS 文件的权限限制 | 仅在独立副本中执行 `rm -f *%` 和 `chmod -R u+w <cell>` |
| 历史记录选择器显示了其他 TB 的运行记录 | `results/` 是从源目录复制过来的 | 在副本中将旧 results/ 移至备份位置，再重建空目录 |
