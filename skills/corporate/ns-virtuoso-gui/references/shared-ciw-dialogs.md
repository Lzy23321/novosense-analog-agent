# 共享 CIW 弹窗保护与超时对账恢复

以下保护能力需要兼容版本的客户端与运行中的 daemon 共同支持。AI 会话内排查弹窗与连接优先使用宿主机工具 `virtuoso_check_connection` 与 `virtuoso_dismiss_dialog`；在宿主机非沙盒终端人工核实时可用 `virtuoso-bridge status` / `doctor`。仅仅更新脚本或文档不会升级已在 CIW 内运行的 daemon。

**第一铁律**：人类工程师与 Bridge 可能同时操作同一个 Virtuoso 进程。进程中冒出的弹窗无法可靠判断是由哪一方触发的——哪怕它紧跟在某次 Bridge 请求之后出现。**严禁为了解除自动化阻塞而自动敲 Enter、按 Cancel 或关闭未知弹窗！**

## 1. 本机 X11 带外只读检查

> **DSH 沙箱自愈闭环**：在 DSH 内执行 `bash` 启用了 `--unshare-pid`，沙箱内无法看到宿主机 Virtuoso PID。遇到 `IPC lane is busy` 或模态弹窗阻塞时，直接走两步宿主机闭环：① 调用 **`virtuoso_check_connection`** 获取宿主机侧弹窗 `window_id`、标题与最近 `~/CDS.log` 报错上下文；② 确认原因后调用 **`virtuoso_dismiss_dialog(window_id, expected_title, action)`** 精准关闭该弹窗并确认 CIW 恢复，随后修改触发原因继续。以下命令行仅在宿主机非沙箱终端使用：

当怀疑 CIW 被模态弹窗卡住时，不要再往 SKILL 通道里塞命令，而是直接走本机 X11 带外只读检查：

```bash
virtuoso-bridge inspect-dialogs --pid <VIRTUOSO_PID> --json
virtuoso-bridge inspect-dialogs --pid <VIRTUOSO_PID> --display :0 --ciw-window 0x100 --json
```

上述 `--pid` 为本机目标 Virtuoso 进程号。该命令仅通过本机 X11 接口只读查询，**不构造 SKILL 客户端，也不会启动或重启 Bridge**（可能会在个人 scratch 目录缓存一个按内容寻址的小型本地检查辅助程序并复用）。

检查报告包含 `status`、`target`、`dialogs` 和 `diagnostics` 四个部分：

- `clear`（退出码 `0`）：已确认存在唯一的 CIW，且未发现候选阻塞弹窗。
- `blocked`（退出码 `2`）：检测到归属于目标进程的模态窗口或候选阻塞窗口。
- `indeterminate`（退出码 `1`）：无法确认进程、display、窗口归属或 X11 访问权限。**`indeterminate` 绝不等同于 CIW 空闲！**

判断原则：
- 窗口归属严格依据 X11 的 PID / transient / client-leader 元数据，而非仅靠标题或尺寸；标题与几何信息只用于辅助识别候选窗口。
- 所有弹窗的来源标记恒为 `unknown`；遇到缺失元数据时采用保守策略，只要存在无法验证归属的窗口就不会返回 `clear`。
- 该机制检测的是可见的弹窗壳层（dialog-shell），通过只读 Xlib 过滤 unmapped 窗口与不可绘制的 `InputOnly` 节点（位于根层级、override-redirect、1x1 且完全在根绘制区域之外且无已知属性的窗口也会被排除），但不能覆盖所有不可见输入抓取（input grab）或纯计算导致的 CIW 繁忙。因此返回 `clear` 仅表示未发现阻塞弹窗，不等于 CIW 处于空闲状态。

## 2. 按需启用的单客户端守卫（Per-client Guard）

在共享 CIW 中执行关键脚本时，可为当前 `VirtuosoClient` 开启弹窗守卫（本机无 SSH 场景建议显式传入 `local_gui=True`）：

```python
report = client.dialogs.enable_guard(local_gui=True, timeout=15)
print(report.model_dump())

result = client.execute_skill("1+2", timeout=30)
if result.metadata.get("request_sent") is False:
    print("被弹窗守卫拦截，未发送请求：", result.metadata["dialog_guard"])

# 等工程师手动处理完弹窗后，再次只读检查确认再继续
report = client.dialogs.inspect()
```

工作机制与边界：
- **绑定与握手**：启用守卫时，客户端先通过经鉴权的 daemon 能力握手（不发 SKILL）绑定目标 Virtuoso PID，再检查该进程 CIW；若显式传入了 `pid`、`display` 或 `ciw_window`，必须与实际完全匹配。即使初始检查返回 `blocked` 或 `indeterminate`，守卫依然会保持开启，防止后续调用绕过保护。
- **发送前预检（Preflight）**：开启守卫后，每次 SKILL 请求发出前都会并行执行只读 X11 预检与新的鉴权 PID 握手。任一环节未返回 `clear`，立即返回 `VirtuosoResult(status=ERROR)`，并在 `metadata` 中标明 `request_sent=False`、`outcome="not_started"` 和 `dialog_guard` 详情，期间**不发送任何 SKILL**。
- **禁用盲目重试**：共享守卫模式下会强制禁用旧版连接重试（即便传入 `retry_connect=True`），防止连接重置时重复提交已发出的修改。
- **发出后故障处理（In-flight）**：若请求已发出后发生超时或故障，守卫在剩余时间允许时会补做一次检查并报告 `outcome="unknown"`（时间耗尽则记为 `indeterminate`）。**守卫绝不会自动重试**；即便事后检查变为 `clear`，也不证明原操作未执行——重试前必须先对账核实保存、仿真或 SOS 的真实状态。
- **Maestro 配合**：Maestro 写入报错会在 `DialogBlockedError.result`、`.inspection` 和 `.outcome` 中保留守卫证据。NovaLab 用 `maestro_run` 提交后遇到弹窗，保留原 `run_id`，由工程师处理弹窗后用 `sim_job` 对账。History 不明时禁止重投或取消。旧版 SDK 的 `run_and_wait` 等待仿真期间每 10 秒做一次带外检查（单次上限 5 秒），若发现弹窗只会中止 Python 侧等待，**不会中止正在运行的仿真**，并保留已确认的 `history`、`session`、`phase="completion_wait"` 与完成标记。待工程师处理弹窗后直接查看该 history，**切勿再次调用 `run_and_wait`**。
- **单客户端作用范围**：守卫仅约束当前客户端，不是进程级独占锁；可随时调用 `client.dialogs.inspect(pid=...)` 或 `client.dialogs.disable_guard()`（解除保护，不关任何窗口）。

## 3. 会自行触发弹窗的请求：可恢复执行与回执查询

发送前预检防不住“命令执行到一半自己弹出窗口”的情况。配合支持 `recoverable_requests=1` 的 daemon，可显式开启 `protect_inflight=True`：

```python
client.dialogs.enable_guard(local_gui=True, protect_inflight=True, timeout=15)
result = client.execute_skill("1+2", timeout=30)

handle = result.metadata.get("request_handle")
if handle and result.metadata.get("outcome") == "unknown":
    # 保留此 handle，通知工程师处理弹窗，绝不重复提交
    print(result.metadata)
    # 稍后只查原始请求的回执（即使 CIW 仍被阻塞也能查）
    original = client.requests.receipt(handle, timeout=10)
    print(original.model_dump())
```

核心机制与对账规则：
- **不中断 Virtuoso**：daemon 收到请求后立即确认，由单一工作线程独占 IPC 通道等待完整响应（无进程级 SIGINT 看门狗）。通道被占用期间，其他 SKILL 提交会被拒绝，但 `hello` 握手和回执查询仍可用。关闭客户端或停止等待不会取消 Virtuoso 内正在执行的操作。
- **低频带外监测**：请求处于 `pending` 期间，客户端每 5 秒对本机 X11 做一次检查（单次上限 5 秒）。一旦检测到 `blocked` 或 `indeterminate`，立即停止等待并返回 `handle`。`phase="awaiting_user"` 且 `waiting_for_user=True` 表示已识别出候选弹窗待人工处理。
- **回执句柄（Handle）使用注意**：
  - 句柄仅含 `request ID`、daemon 实例 ID 与 Virtuoso PID，不含凭据或 SKILL 源码，可序列化后由同一 daemon 鉴权过的客户端查询。
  - **CIW 阻塞期间切勿用 `VirtuosoClient.from_env()` 重建客户端来查回执**（工厂方法可能触发基于 SKILL 的身份探测而一起卡住）；应尽量复用现有客户端，或直接用已有本机 TCP 端点 `127.0.0.1:<port>` 与凭据构造只查回执的客户端，且绝不把凭据打印到日志。
  - 回执中 `request_state="completed"` 仅代表 SKILL 调用结束并返回了原始结果，不代表设计或仿真已达标；`running` 或 `unknown` **绝不意味着可以重新提交**。未收到提交确认同样是 `unknown`（`request_sent=None`），只有经鉴权的明确拒绝才是 `outcome="not_started"`。
  - Maestro 写入报错会在 `RequestRecoveryError.handle` 中保留句柄。恢复出的 run-history 响应必须先与原标记/history 对账，绝不拿去触发二次仿真；查询回执也不会自动续跑后续步骤。
- **内存回执上限与通道污染（Poisoned）自愈**：
  - 已完成回执在内存中最多保留 1 小时、上限 4096 条（单条最大 8 MiB，总量最大 32 MiB），并非持久化数据库。**绝不要为了“解除阻塞”而重启仍有挂起请求的 daemon**。
  - 若发生畸形响应或旧版请求超时，IPC 通道会进入 `poisoned` 状态（报错 `BusyError: IPC lane is poisoned …`），防止迟到的旧响应串台到新请求。随后 daemon 会自动发重同步（resync）探针丢弃残留数据，收到探针回复即自动恢复，无需重载 bridge。可用 `virtuoso-bridge status` 无侵入查看通道状态（`busy`、`resyncing`、`poisoned`）。
- **防重放时间窗**：Request ID 含毫秒时间戳与随机后缀，相对 daemon 时钟需在 `[-5 分钟, +30 秒]` 内（客户端优先采用 `hello` 返回的服务器时间）；回执查询不要求新鲜时间戳。

## 4. 经审核的信息类弹窗关闭与显式窗口操作

### 两步式审核关闭（仅限纯信息类弹窗）

对于已经独立核实过“关闭（Close）”无副作用的信息类弹窗，SDK 提供两步式单次关闭机制。**这不是通用自动点弹窗工具**——涉及保存/放弃/覆盖、SOS 签入签出、仿真启停及任何未知流程的弹窗严禁使用：

```python
client.dialogs.enable_guard(local_gui=True, pid=verified_pid)
ticket = client.dialogs.prepare_close(
    inspected_window_id,
    expected_title="Exact reviewed informational title",
)
# 必须先人工审核 ticket.preview_png_b64 与该弹窗的 Close 行为
# 注意：预览图可能包含敏感电路信息
result = client.dialogs.close(
    ticket,
    authorized=True,
    expected_content_sha256=approved_content_hash,
)
```

安全约束：
- `prepare_close` 只读抓取信息与预览图；`close` 默认未授权，在发指令前即消费票据（票据 120 秒过期、最多 16 张未消费、不可重放，且绑定 PID、进程启动时间与 daemon 实例 ID）。
- 执行关闭前，本机辅助程序在短暂 X-server 抓取保护下复核：仅此一个归属模态窗、窗口 ID/标题/几何/WM 元数据与 `TrueColor` 可见像素完全匹配、无遮挡/无异形裁剪/无越界，且支持 `WM_DELETE_WINDOW` 协议（只发一次 `WM_DELETE_WINDOW`，绝不发全局键盘按键、不抢焦点、不强杀进程）。
- 返回状态区分 `not_started`（`action_sent=false`）、`requested`、`closed` 和 `unknown`：`requested` 不等于已关闭，仅在后续独立查询确认窗口已销毁（`BadWindow`）或 unmapped 时才返回 `closed`。即使已关闭，也不证明底层保存/仿真成功，仍需查回执或对账。

### 显式窗口操作与禁用旧版批量关闭

- 来源不明的弹窗一律交由工程师处理。仅在针对特定窗口与动作获得明确人工授权后，才使用 `virtuoso-bridge dismiss-window WINDOW_ID --pid PID`（或配合精确 `target.display` 传 `--display DISPLAY`，两者必选其一，自动携带该 Virtuoso 进程的 Xauthority cookie，不跨 display）。
- **严禁在共享 CIW 中使用旧版批量关闭**：`virtuoso-bridge dismiss-dialog --legacy-bulk` 与 `client.dismiss_dialog(allow_legacy_bulk=True)` 默认禁用，容易误伤工程师自己的窗口；开启共享守卫时客户端会直接拒绝批量关闭。

## 5. 机制局限性

- 依赖 Linux/X11 进程元数据、`libX11` 及本机 X11 工具集；缺少依赖、权限不足或纯 Wayland 环境均会返回 `indeterminate`。
- 预检与用户鼠标键盘操作之间并非原子操作：预检刚通过仍可能弹出新窗口。
- 无法检测不可见的输入抓取（input grab），也不承诺能阻止人工操作或其他未开守卫的客户端同时操作同一 CIW。
- 无论是旧版还是可恢复模式，都不会向 Virtuoso 发送中断信号；遇到任何 `unknown` 状态，先查回执并对账，再决定下一步。