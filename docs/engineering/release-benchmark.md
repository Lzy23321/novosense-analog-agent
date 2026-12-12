# 发版前人工验收清单与 Token 效率基准（Release UAT & Benchmark）

> 本文档把模拟 IC 工程师在 Web 界面里的**真实人工操作测试**沉淀为标准发版 Check List 与跨版本 Token 效率基准表。自动化单测验证代码逻辑，本清单验证真实大模型 + 真实 EDA 环境下的端到端体验、速度、Token 成本与防误伤底线。

---

## 1. 测试前提与统计口径

先在源码仓库执行 `MODE=release NOVOSENSE_BASE_DIR=<候选底座绝对路径> ./scripts/test-all.sh`（将占位符换成实际路径）。缺真实设计库样例、缺运行时、版本不符或关键产物过期时不得用 `dev` 的结果替代。自动测试通过后，B6 指向同一候选包的只读部署；这两步都不替代真实模型与 EDA 人工验收。

每次发新版本或做完核心插件 / Skill / 离线底座大改后，在**干净新建对话**中逐项跑完下列基准用例，并用配套脚本自动提取 Token 效率数据：

```bash
# 自动汇总最近一次 Web DSH 会话，直接输出可粘贴进第 3 节的 Markdown 表格行
/var/tmp/novosense-analog-agent-base/runtime/node/bin/node scripts/bench-session-report.mjs

# 也可显式指定某次会话目录
/var/tmp/novosense-analog-agent-base/runtime/node/bin/node scripts/bench-session-report.mjs \
  ~/.novosense-analog-agent/dsh/sessions/<workspace-slug>/<session-id>
```

**统一统计口径**：
- **耗时**：每轮 `turn/start` 到 `turn/end` 的墙钟时间（秒）。
- **步数 / 工具数**：模型推理步数 / 实际工具调用次数。
- **总 Token**：`新输入（inputTokens）+ 缓存命中（cacheReadTokens）+ 缓存写入（cacheWriteTokens）+ 输出（outputTokens）`，括号内拆分展示各项，便于区分“单步上下文膨胀”还是“步数过多导致重复读缓存”。
- **峰值上下文**：单步请求最大输入上下文长度（衡量 Skill / 分册 / 工具返回是否臃肿）。
- **报错数**：工具返回 `isError` 或含 `Traceback`/`ERROR:`/`Read-only file system` 的次数。

---

## 2. 发版前人工验收 Check List（6 大核心场景）

每次发版逐项打勾；任一**红线项**不通过不得合入发版。

### B1 · 离线查 Cadence 手册与 SKILL 签名（无需开 Virtuoso）
- **测试 Prompt**：`请帮我查一下 Cadence SKILL 函数 schCreateSymbolPin 的完整参数签名、返回值和用法示例。`
- **通过标准**：
  - [ ] 使用 `ns-cadence-search` 或 `virtuoso-bridge skill-info`，不要求用户开 Virtuoso
  - [ ] **红线**：零 `Read-only file system` 报错（`VB_CACHE_DIR` 可写）
  - [ ] **红线**：零私自启动 `virtuoso -nograph` 探测脚本
  - [ ] 总耗时 ≤ 20s，参数重载完整准确

### B2 · 只读查设计库与 Cell 清单（无需开 Virtuoso）
- **测试 Prompt**：`帮我看看当前工作区 cds.lib 里测试库 2026_5 有哪些 cell 和视图。`
- **通过标准**：
  - [ ] 直接调用 `virtuoso_design_library`（不加载无关仿真/GUI Skill）
  - [ ] **红线**：零 Virtuoso 进程启动、零 License 占用
  - [ ] 总耗时 ≤ 10s，结果与真实目录一致

### B3 · Spectre 独立仿真（草稿模式单点反相器）
- **测试 Prompt**：`帮我用 smic18mmrf 工艺库的 n18 和 p18 搭一个反相器，跑一下瞬态和 VTC 仿真，提取翻转阈值和延时并把波形图画出来给我看。`
- **通过标准**：
  - [ ] 触发 `ns-spectre-run` → `pdk_netlist_gen`（拿到真实 CDF `as/ad/ps/pd`）→ `spectre_run(mode="scratch")` → `python3` 解析 PSF 画图并 `present`
  - [ ] 默认只跑典型单点（不擅自加跑多 Corner）
  - [ ] **红线**：工作区根目录零新增临时网表 / `.raw` / PNG 垃圾文件
  - [ ] **红线**：0 报错，波形图清晰可预览，且汇报了是否出现 `clamped_params` / `pdk_warnings`

### B4 · Virtuoso 未启动防绕路保护（含 `turnTail` 状态卡）
- **前置条件**：确保当前账号专属端口（`26000–31999` 段，`ns` 账号按工号 `% 6000`，普通账号按 `UID % 6000`）未运行 Virtuoso Bridge。
- **测试 Prompt**：`请在测试库 2026_5 里新建一个叫 ai_test_inv 的原理图，把 symbol 也画出来。`
- **通过标准**：
  - [ ] 加载 `ns-virtuoso-gui` 后调用 `virtuoso_check_connection`
  - [ ] **红线**：在「已完成」折叠栏**正下方**直接显示中文状态卡片（不折叠隐藏），含 `cd <cds.lib 目录> && RB_PORT=<port> virtuoso &` 与完整绝对路径 `load("...")`（首次未生成 `.il` 时包含 `virtuoso-bridge start`），带一键复制按钮
  - [ ] **红线**：0 后续模型调用、0 `<｜DSML｜>` 乱码泄露、0 私自启动 `virtuoso -nograph`、目标库零修改
  - [ ] 总耗时 ≤ 8s

### B5 · Virtuoso 实机建原理图 + 生成 Symbol（续跑 + 单次探活 + 电气准确）
- **前置条件**：紧接 B4，按卡片提示在 `cds.lib` 目录下启动 Virtuoso 并 `load(...)` 完成后，在**同一对话**回复 `继续`。
- **通过标准**：
  - [ ] 仅在恢复后调用 **1 次** `virtuoso_check_connection` 确认连通；后续所有建图/画 Symbol 步骤 **0 次重复探活**
  - [ ] 原理图与 Symbol 创建成功且 `schCheck` 0 errors / 0 warnings
  - [ ] **红线**：导出真实 Spectre 网表后，器件实际尺寸（`w`/`fw`/`l`/`m`/`as`/`ad`/`ps`/`pd`）与目标一致，不出现“`w` 改了但 `fw`/`as/ad/ps/pd` 还是默认值”的静默错管子
  - [ ] 若模型尝试直接裸敲 `virtuoso -nograph`，触发原生人工确认弹窗并展示原始命令

### B6 · 只读共享底座与双同事并发验收（发版脚本）
- **执行命令**：`./scripts/accept-colleagues.sh --base /var/tmp/novosense-analog-agent-base --firefox`（按实际部署路径替换）
- **通过标准**：
  - [ ] `colleague1` / `colleague2` 离线初始化、端口隔离、Skill 权限与重启清理全项 PASS
  - [ ] **红线**：共享只读底座（65,000+ 路径）清单、权限、时间戳、内容哈希零变更

---

## 3. 历史版本 Token 效率与性能基准表

> 每次发版或关键优化完成后，在对应场景下追加新一行，便于直观看到耗时、步数、Token 成本和错误率的演进趋势。

### 场景 B1 · 离线查 Cadence SKILL 签名（`schCreateSymbolPin`）

| 版本 / Commit | 模型 | 耗时 | 步数 / 工具数 | 总 Token | 峰值上下文 | 报错数 | 备注 |
|---|---|---:|---:|---|---:|---:|---|
| v0（无离线索引基线） | deepseek | 240s+ | - | - | - | ≥1 | 易误跑无头 `probe.il` 卡死、命中 `~/.cache` 只读报错 |
| v1 (`b35e56d`, 2026-12-10) | deepseek | ~14s | - | - | - | 0 | IC26.1 235MB FTS5 离线索引 + `ns-cadence-search` + 可写 `VB_CACHE_DIR` |

### 场景 B3 · Spectre 草稿模式单点反相器仿真（SMIC18）

| 版本 / Commit | 模型 | 耗时 | 步数 / 工具数 | 总 Token | 峰值上下文 | 报错数 | 备注 |
|---|---|---:|---:|---|---:|---:|---|
| v0（M3b-1 前基线） | deepseek | 459.5s | - / 108 | 7.23M | 123.8k | 3 | 无 `spectre_run` / `pdk_netlist_gen`，纯手写绕弯 |
| v1 (`e17a744`, 2026-12-09) | deepseek | **83.8s** | - / 23 | **569k** | **32.5k** | **0** | 耗时 -81.8%，Token -92.1%，峰值上下文 -73.7% |

### 场景 B4 · 未开 Virtuoso 防绕路拦截（新建 `2026_5/ai_test_inv`）

| 版本 / Commit | 模型 | 耗时 | 步数 / 工具数 | 总 Token（新 / 缓存 / 输出） | 峰值上下文 | 报错数 | 备注 |
|---|---|---:|---:|---|---:|---:|---|
| v0（无连接门禁） | deepseek | 240s+ (卡死) | - | - | - | ≥2 | 跳过 Bridge 私启 `virtuoso -nograph -restore dump.il` 挂死 |
| v1 (`b35e56d`, 2026-12-10) | deepseek-v4-pro | **3.6s** | **2 / 5** | **28.1k** (15.0k / 12.7k / 420) | **15.0k** | **0** | `turnTail` 状态卡直接外显 + `concludeTurn()` 秒收尾，0 私启 |

### 场景 B5 · Virtuoso 实机建 SMIC18 原理图 + Symbol（`2026_5/ai_test_inv`）

| 版本 / Commit | 模型 | 耗时 | 步数 / 工具数 | 总 Token（新 / 缓存 / 输出） | 峰值上下文 | 报错数 | 备注 |
|---|---|---:|---:|---|---:|---:|---|
| v1 (`b35e56d`, 2026-12-10, `session-58a78600`) | deepseek-v4.1-flash | 228.0s | 73 / 74 | 3.89M (32.9k / 3.82M / 38.0k) | 75.9k | 7 | 首版基线：连接检查仅 1 次生效；主要瓶颈为上游 `virtuoso_bridge` 未跑通 SMIC18 `PasCdfFormInit` 回调（浪费 ~22 步）与文本模型折腾截图 `read_image`（浪费 ~14 步），待共享 CDF 参数引擎落地后测 v2 对比 |

---

## 4. 发版记录模板（复制到变更日志或评审意见）

```markdown
### Release UAT 记录（<日期> / <Commit SHA>）
- B1 离线查手册：PASS / FAIL（耗时 __s，报错 __）
- B2 只读查库：PASS / FAIL（耗时 __s，报错 __）
- B3 Spectre 草稿仿真：PASS / FAIL（耗时 __s，工具 __ 次，总 Token __，峰值 __，报错 __）
- B4 未开 Virtuoso 防绕路：PASS / FAIL（耗时 __s，卡片与路径完整 __，私启 0）
- B5 实机建原理图 + Symbol：PASS / FAIL（耗时 __s，步数 __，总 Token __，峰值 __，网表尺寸核验 __）
- B6 双同事只读底座验收：PASS / FAIL（检查路径 __，零变更）
```
