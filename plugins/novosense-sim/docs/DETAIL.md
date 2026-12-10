# Novosense 仿真与 PDK 网表引擎 (`novosense-sim`)

纯 Host 侧仿真执行与无 UI PDK 器件网表生成插件（启动零预启进程、零 License 占用）：

- **外置热盘放行**：按会话自动解析外部仿真热盘目录（`$NOVOSENSE_SIM_SCRATCH` → `/simulation/$USER/ai_sim` → `0700` `/var/tmp/novosense-analog-agent-$USER/sim`）并通过 `sandboxPolicy.registerWritableRoot` 放行，彻底避免沙盒 `/tmp` 跨命令清空问题。
- **`spectre_run`**：支持 `scratch`（零工作区写入）与 `experiment`（原子 `run.json` + `.active` 标记 + `retry_of`）双模式；自带基于 `spectre.out` 与 `spectre.raw` 的无输出假死看门狗、切断对话三路联动进程组强杀，以及报错/PDK 越界警告扫描。
- **`pdk_netlist_gen`**：通过按 `cds.lib` 隔离的空闲热池（默认 1 小时自动退出归还 111 License）调用无 UI `ocean -nograph` 建临时原理图壳、执行 `formInitProc` + 参数 CDF 回调 + `doneProc`、检测 PDK 尺寸钳位，再通过 `si -batch -command nl` 导出带真实 `as/ad/ps/pd` 的 Spectre 网表。
