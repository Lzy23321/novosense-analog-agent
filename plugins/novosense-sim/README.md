# novosense-sim

DSH 宿主机使用站点 EDA 环境运行 `spectre_run` 和 `pdk_netlist_gen`。用 `NOVOSENSE_EDA_ENV_SCRIPT` 指定环境初始化脚本。

会话可写入当前项目的仿真目录、同一用户各会话共享的 `scratch` 目录和 Virtuoso Bridge 缓存。OCEAN 与 si 在独立的宿主机私有目录中运行。PDK 任务成功后，`netlist.scs` 和 `cdf_report.tsv` 会发布到项目仿真目录。

## Spectre 仿真

默认最多并发 8 个任务，可用 `NOVOSENSE_SPECTRE_MAX_CONCURRENCY` 调整。默认不限制总运行时间；将 `NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC` 设为正数可设置站点时限。求解期间预计长时间没有输出时，传入 `stall_timeout_sec: 0` 可关闭无活动看门狗。

仿真成功必须有非空波形输出。多点任务的 `point_states` 保持为 `unverified`，直到工程师或后处理程序逐点核对波形和测量结果。

文件形式的 Spectre 网表最大为 512 MiB，相对 `include` 路径以源网表所在目录为基准。`run.json` 记录 Spectre 参数、站点环境脚本和最多两层 `include` 文件的静态指纹。最多抽查 64 个引用，每个文件最多读取 1 MiB；超限依赖标记为 `unreadable`，哈希值为 `null`。诊断计数包含重复日志，另附去重样例和完整日志路径。

## PDK 网表

每次调用 `pdk_netlist_gen` 最多请求 50 个器件。器件或钳位摘要被截断时，从 `netlist_path` 查看完整实例行，从 `report_path` 查看 CDF 参数回读值。

## 离线截图

`capture_screenshot` 可将 Analog Canvas 导出的本地 SVG 渲染为 PNG，也能截取 Virtuoso、ViVA、指定 X11 窗口或整个桌面。默认写入个人仿真热盘的 `screenshots/`，返回文件路径、像素尺寸和字节数。模型支持图片时自动附图；纯文本模型也能保存截图。参数与示例见[功能说明](docs/DETAIL.md)。
