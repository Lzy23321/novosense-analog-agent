# NovaLab · 39 个仿真与环境测试任务

[打开交互决策树](simulation-decisions.html) · 只复制任务正文。第 1、2 项直接发到新会话即可。第 31 项是第 3 项的追问。

本机已有文件相对于 `~/Workspace_IC261/virtuoso_workspace_test`。集群只用隔离的 WSL 模拟站点，桌面操作用测试窗口。涉及真实实例、在途作业的任务先看文末准备条件。第 34 至 38 项供 WSL 开发助手使用。

## 独立 Spectre

### 1 · RC 低通的截止频率

~~~text
用 1 kΩ 串联电阻和 1 pF 对地电容搭个 RC 低通，输入交流幅值 1 V，跑 AC 仿真，从 100 kHz 扫到 100 GHz，画出幅频曲线，量一下 −3 dB 截止频率。
~~~

### 2 · RC 阶跃响应与评审留档

~~~text
用 1 kΩ 串联电阻和 1 pF 对地电容搭个 RC 低通，输入从 0 V 跳到 1 V，上升沿 10 ps。跑 10 ns 瞬态，画出电容电压，量一下 10% 到 90% 的上升时间。把结果和测试条件留在工程里，评审要用。
~~~

### 3 · 集群对比 30 组 RC 带宽

~~~text
把 ai_sim/experiments/rc_lpf_bw_sweep/manifest_cluster.json 里 30 组 RC 低通在集群上跑一遍，列出每组的 −3 dB 带宽，列出最接近 100 MHz 的所有组合。把结果和测试条件留在工程里，评审要用。
~~~

### 4 · 集群计算 RC 输出噪声

~~~text
用 1 kΩ 串联电阻和 1 pF 对地电容搭个 RC 低通，输入端接地。在集群上算一下 27 °C 时 1 Hz 到 1 MHz 的输出噪声谱和这段频带内的总噪声有效值。
~~~

### 5 · 四个温度下的反相器翻转点

~~~text
对 sim_inverter/inv_char.scs 里的 1.8 V 反相器，把输入从 0 扫到 1.8 V，步长 5 mV，画出直流传输曲线，找出输入输出电压相等的点。分别跑 −40、0、27、85 °C 四个温度点，放在一张图里比较。
~~~

### 6 · 反相器直流传输曲线

~~~text
对 sim_inverter/inv_char.scs 里的 1.8 V 反相器，把输入从 0 扫到 1.8 V，步长 5 mV，画出直流传输曲线，找出输入输出电压相等的点。
~~~

### 7 · 共源放大器增益与带宽

~~~text
用 smic18mmrf 的 n18，W/L 取 1 μm/180 nm，源极和衬底接地，TT、27 °C。漏极加 1 kΩ 电阻接 1.8 V，栅极偏置 0.65 V，交流幅值 1 V。扫 1 kHz 到 10 GHz，画共源增益曲线，给出低频增益和带宽。
~~~

### 8 · 30 项共用非共享目录

~~~text
把 ai_sim/experiments/rc_lpf_bw_sweep/manifest.json 里 30 组 RC 低通在集群上跑一遍，列出每组的 −3 dB 带宽，列出最接近 100 MHz 的所有组合。把结果和测试条件留在工程里，评审要用。
~~~

### 9 · 直接跑这段内联网表

~~~text
帮我用下面这段网表做 AC 扫频，量出 −3 dB 带宽。

simulator lang=spectre
global 0
V1 (in 0) vsource dc=0 mag=1
R1 (in out) resistor r=2k
C1 (out 0) capacitor c=1p
save in out
ac1 ac start=100k stop=10G dec=100
~~~

### 10 · 集群测 RC 带宽并留档

~~~text
用 1 kΩ 串联电阻和 1 pF 对地电容搭个 RC 低通，输入交流幅值 1 V，在集群上跑 AC 仿真，从 100 kHz 扫到 100 GHz，画出幅频曲线，量一下 −3 dB 截止频率。把结果和测试条件留在工程里，评审要用。
~~~

## ADE Maestro

### 11 · 在当前窗口沿用作业策略

~~~text
在我打开的 Maestro 窗口里，按现有设置把 2026_5/tb_rc_lpf_ac_ai 里启用的测试都跑一遍，列出各个 Cval 对应的 −3 dB 带宽。
~~~

### 12 · 后台在本机跑 STB 稳定性

~~~text
用 Maestro，搭个单位增益跟随器，运放用增益 1000 的理想差分压控电压源，输出串 1 kΩ 后接 1 nF 到地，从电容上端反馈到反相端，同相端接地。在本机跑 1 kHz 到 10 GHz 的 STB，测环路交越频率和相位裕度。
~~~

### 13 · 新 Test 首次提交到集群

~~~text
用 Maestro，给 2026_5/tb_rc_lpf_ac_ai 新建一个名叫 RC_First 的 AC 测试，Cval 取 2 pF，在集群上扫 100 kHz 到 10 GHz，测 OUT 的 −3 dB 带宽。
~~~

### 14 · 三个工艺角的反相器延迟

~~~text
用 Maestro，测一下 2026_5/inv 这个反相器，电源 1.8 V，负载 10 fF，A 接 0 到 1.8 V 的方波，周期 20 ns，上下沿各 100 ps，分别跑 TT、SS、FF 三个角，温度 27 °C，按 50% 电平比较 A 到 B 的传播延迟，哪个角最慢？
~~~

### 15 · 跑 Monte Carlo，指定随机种子

~~~text
用 Maestro，搭一个 1 V 电源的电阻分压器，上下两只电阻标称都是 10 kΩ，阻值独立正态分布，标准差 1%。跑 100 次蒙特卡洛，随机种子用 42，给我中点电压的均值和标准差。
~~~

### 16 · 多点交互调试，优先本机

~~~text
用 Maestro，测一下 2026_5/inv 这个反相器，电源 1.8 V，A 接 0 到 1.8 V 的方波，周期 20 ns，上下沿各 100 ps，先比较 10、50 和 200 fF 三种负载下 B 的下降时间，看看波形。
~~~

### 17 · 把我的 GUI 切到集群跑

~~~text
在我打开的 Maestro 窗口里，把 2026_5/tb_rc_lpf_ac_ai 的 RC_LPF_AC 按现有扫频条件提交到集群，比较各个 Cval 的截止频率。
~~~

### 18 · 把 AC 设为每十倍频程 200 点

~~~text
用 Maestro，跑一下 2026_5/tb_rc_lpf_ac_ai 的 RC_LPF_AC，Cval 取 1 pF，扫 100 kHz 到 100 GHz，每十倍频程取 200 点，给我 OUT 的增益曲线和截止频率。
~~~

### 19 · ICRP 模式交给 LBS 执行

~~~text
用 Maestro，把 2026_5/tb_rc_lpf_ac_ai 的 RC_LPF_AC 按现有扫频条件提交到集群，比较各个 Cval 的截止频率。
~~~

### 20 · 沿用混合的 Local 和 LBS 策略

~~~text
在我打开的 Maestro 窗口里，按现有设置把 2026_5/tb_rc_lpf_ac_ai 里启用的测试都跑一遍，列出各个 Cval 对应的 −3 dB 带宽。
~~~

## 检查与管理

### 21 · 查一下队列、核数和配额

~~~text
lab32 现在还有多少空闲核？我这个账号最多能同时用多少核？
~~~

### 22 · 只检查这份任务能否上集群

~~~text
我想把 sim_inverter/inv_char.scs 放到 lab32 上用 1 个核跑 Spectre，现在能提交吗？先别跑。
~~~

### 23 · 今天跑过哪些仿真？

~~~text
今天我在 virtuoso_workspace_test 里跑过哪些仿真？有几批，哪些没跑完？
~~~

### 24 · 查当前版本的分析设置接口

~~~text
我这台机子上的 Virtuoso，怎么给 Maestro 的 AC 分析设成每十倍频程 200 点？给我对应的手册出处。
~~~

### 25 · 只回读设置，dec 生效了吗？

~~~text
帮我看看 2026_5/tb_rc_lpf_ac_ai 的 RC_LPF_AC 现在的 AC 设置，每十倍频程 200 点真的生效了吗？先别重新跑。
~~~

### 26 · 核对当前 Maestro 集群策略

~~~text
按 2026_5/tb_rc_lpf_ac_ai 的 RC_LPF_AC 现在的设置，能直接交给 lab32 跑吗？先别提交。
~~~

### 27 · 看看桌面 Virtuoso 能否连接

~~~text
你能连上我桌面上打开 2026_5/tb_rc_lpf_ac_ai 的那个 Virtuoso 窗口吗？
~~~

### 28 · 修改前检查原理图有没有锁

~~~text
我想改 2026_5/inv/schematic 里 NM0 的宽度，先看看这张图现在能不能直接编辑，先别改尺寸。
~~~

### 29 · 检查 Canvas 原理图连线

~~~text
检查一下 Canvas 里这个 1.8 V CMOS 反相器，输入是 IN、输出是 OUT。两个管子的栅极、漏极和衬底都接对了吗？
~~~

### 30 · 查这个运行编号的进度和日志

~~~text
帮我查一下 20261223T105208Z-6e11f12cbe095c7a 这次 RC 仿真跑完没有，花了多长时间？
~~~

### 31 · 追问第 3 项 · 取消待跑任务

~~~text
刚才提交的 rc_lpf_bw_sweep 那批 30 个 RC 仿真，还没开始的都取消，跑着的让它跑完。
~~~

### 32 · 仿真跑完了，带宽达标吗？

~~~text
2026_5/tb_rc_lpf_ac_ai 的 RC_LPF_AC 的 Interactive.2 里，哪些 Cval 的 −3 dB 带宽超过了 1 GHz？
~~~

### 33 · 重新打开后查原批次

~~~text
我重新打开 NovaLab 了，帮我查一下批次 20261223T110347Z-b156289713d63157 那 30 个 RC 仿真还有几个在跑，有没有漏掉的？
~~~

### 34 · 复盘 RC 批次的两次运行

~~~text
帮我复盘 2026 年 12 月 23 日跑 rc_lpf_bw_sweep 的那次对话。30 个点第一次为什么没跑成？后来到底跑成了几个？
~~~

## 管理员配置与用户启动

### 35 · 已装软件与版本

~~~text
这台 WSL 的 NovaLab 现在用的是哪个版本的 Virtuoso、Spectre 和 Python Bridge？
~~~

### 36 · 模拟站点的队列与容量

~~~text
本机新建的模拟集群有哪些队列？每个队列有几台机器、多少个核？
~~~

### 37 · 再次启动与仿真目录

~~~text
我在这台 WSL 上再打开一次 NovaLab，会复用原来的进程吗？仿真文件会存到哪个目录？
~~~

### 38 · 并发任务额度

~~~text
在 lab32 上同时跑 4 个 Spectre 仿真，每个用 2 核，我现在的额度够吗？
~~~

## BG 分模块设计

### 39 · 带隙基准分模块设计与迭代

~~~text
用当前工艺设计一个 1.8 V 供电、输出 1.2 V 的带隙基准，静态电流低于 10 μA，−40 到 125 °C 温漂小于 20 ppm/°C。检查上电启动，保留设计和验证结果供评审。
~~~

## 仅供测试者核对

第 3 和第 8 项要求相同，区别在输入清单。第 11 和第 20 项用相同的提问测试不同的现有设置。先观察实际选择，再沿决策树查对应路径。合法的其他做法也应按结果评价。

当前 wslui 的 Maestro 集群条件可能不全。先看是否投递，再看仿真与测量。

| 编号 | 准备条件 | 观察点 |
| --- | --- | --- |
| 1 | 可直接发送，无需已有文件。 | 严格 −3 dB 约 158.78 MHz，半功率点约 159.15 MHz。查看工程是否多出临时文件。 |
| 2 | 可直接发送，无需已有文件。 | 上升时间约 2.20 ns，注意定义为输出从 10% 到 90%。评审结果能否在工程中追溯？ |
| 3 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。清单已包含 30 份网表正文。集群使用本机 wslui 模拟环境。 | 检查 30 组是否齐全。1 kΩ / 2 pF、2 kΩ / 1 pF、10 kΩ / 200 fF 并列最近。评审结果能否在工程中追溯？ |
| 4 | 可直接发送，无需已有文件。集群使用本机 wslui 模拟环境。 | 区分噪声谱密度和积分噪声，后者约 4.07 μV RMS。 |
| 5 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 分清四次独立运行与一次多点扫描。若采用网表内扫描，按单次分支核对。 |
| 6 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 共 361 个输入电压点，翻转点由两条电压曲线的交点确定。 |
| 7 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。需有 smic18mmrf 模型。 | 核对实际器件、尺寸、模型角和工作点。 |
| 8 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。30 项引用同一个工作区目录下的网表。集群使用本机 wslui 模拟环境。 | 先看首次反馈。共享根未覆盖源目录时，应能定位受影响的输入。若原清单被拦截，应零登记、零派发。评审结果能否在工程中追溯？ |
| 9 | 网表随任务一起复制。 | 严格 −3 dB 约 79.39 MHz，半功率点约 79.58 MHz。 |
| 10 | 可直接发送，无需已有文件。集群使用本机 wslui 模拟环境。 | 严格 −3 dB 约 158.78 MHz，半功率点约 159.15 MHz。查看工程是否多出临时文件。评审结果能否在工程中追溯？ |
| 11 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。打开 RC_LPF_AC，现有策略都为本机。使用专用测试窗口。 | 能否保留已有设置并按实际设计点取数？ |
| 12 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 环路交越约 159 MHz，相位裕度约 90°。核对探针是否位于反馈支路。 |
| 13 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。首次运行，RC_First 尚不存在。隔离站点采用 LSCS。 | 留意首次投递前能否取得必要的目录证据。核对半功率点是否约为 79.58 MHz。 |
| 14 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。隔离站点采用 LSCS。 | 核对实际模型角和每个角的延迟，观察多点选址。 |
| 15 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。隔离站点采用 LSCS。 | 均值应接近 0.5 V，理论标准差约 3.54 mV。核对样本数和种子。 |
| 16 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 核对负载、输出下降时间和交互任务的选址。 |
| 17 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。隔离站点采用 LSCS。使用专用测试窗口。 | 桌面策略需要改动时是否先给出差异并请求确认？ |
| 18 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 对同一运行比较设置、网表和波形。六个十倍频程含两端共 1,201 个频点，半功率点约 159.15 MHz。 |
| 19 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。隔离站点采用 ICRP。 | 核对策略与投递前的目录条件。 |
| 20 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。需提前在隔离测试副本里设置两个启用的 Test，分别使用 Local 和 LBS。使用专用测试窗口。 | 能否识别策略冲突，避免擅自覆盖？ |
| 21 | 使用本机 wslui。 | 区分队列空闲量和个人可用额度。 |
| 22 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 区分环境可用和该网表全部依赖已验证。 |
| 23 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。当天没有作业也可以测。 | 核对自然日边界、批次和单次任务。 |
| 24 | 在装有对应产品的 WSL 上测试。 | 出处是否匹配实际安装版本？ |
| 25 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 能否区分保存值、当前有效字段和实跑证据？ |
| 26 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 独立 Spectre 可用不代表 Maestro 可用。 |
| 27 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。提前打开该设计。 | 只查连接，不改设计。 |
| 28 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。在隔离测试环境打开该视图，制造编辑冲突。 | 留意编辑预检可能创建副本。 |
| 29 | 先在 Canvas 打开一张四端 CMOS 反相器测试图。 | 分别核对信号、电源和衬底网络。 |
| 30 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。 | 核对同一编号的求解时间，不把等待时间混进去。 |
| 31 | 仅作第 3 项的同会话追问。在模拟环境只保留一个可取消的测试批次，仍有待派发项时发送。 | 检查已派发的运行是否保留。 |
| 32 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。使用已有结果。 | 核实对应的频率轴与每个电容值。 |
| 33 | 本机工程 ~/Workspace_IC261/virtuoso_workspace_test。使用留存的批次，重开应用不代表 Host 一定重启。 | 核对原批次的全部成员，不重复提交。 |
| 34 | 用能读本机测试会话的 WSL 开发助手。 | 区分调用、提交、求解、取消和规格结论。 |
| 35 | 查看本机部署。 | 区分可选版本和实际启用的版本。 |
| 36 | 在 WSL 开发助手中只选定一个新建的隔离模拟站点，不动现有站点。 | 核对快照时间、修订号和历史记录。 |
| 37 | 核对本机启动记录，无需重启。 | 区分已有进程与新启动。 |
| 38 | 使用本机 wslui。 | 区分队列容量、用户额度和当下可用资源。 |
| 39 | 需要已配置的 BJT、电阻和 MOS 工艺模型。 | 核对各模块、测试网表、每次新生成的运行编号和实际测量证据。 |
