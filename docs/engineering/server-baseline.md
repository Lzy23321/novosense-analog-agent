# 公司内网服务器环境基线与多同事验收规范

管理员统一发布只读共享底座，分发运行时、插件与审核过的公司 Skill。每位同事零 `sudo` 按各自 Linux 账号独立运行个人 DSH 实例，独占端口与私有数据目录。

> 记录公司生产服务器的实测环境基线、速石（fastHub）内网网关契约、EDA/PDK 目录规范、部署红线与本地模拟同事验收流程。所有开发、配置模板与打包均以“公司生产服务器基线”为最低兼容底线。
>
> **实机基线来源**：2026-12-03 交接资料 + **2026-12-07 与 2026-12-25 生产服务器 `shns186`（普通无 `sudo` 账号 `ns503`）只读实测调研**（所有密钥、账户 ID 与余额数值已脱敏）。

## 1. 公司内网生产服务器（`shns186`） vs 本机 WSL 开发机对照表

| 类别 | 项目 | 公司内网生产服务器基线（实测） | 本机 WSL（Rocky 8.10） | 开发兼容要点 |
|---|---|---|---|---|
| 操作系统 | Linux 发行版 / 内核 | Rocky Linux **8.9** (Green Obsidian) / `4.18.0-513.5.1.el8_9.x86_64` | Rocky Linux 8.10（`x86_64`） | 同属 RHEL 8 系 |
| 底层库与硬件 | `glibc` / GCC / 配置 | `glibc 2.28` / `GCC 8.5.0` / 12 核 63 GB 内存 | `glibc 2.28` / `GCC 8.5.0` | 所有原生二进制必须兼容 `glibc 2.28`，不依赖高版本 `libstdc++` |
| 运行时 | DSH 用 Node.js | **26.13.1**（由只读底座内置） | 24.19.0（`~/.nvm` 按需加载） | 仅使用稳定标准 JS/Node API，零依赖系统全局 Node |
| 运行时 | Canvas 配套栈 | 复用底座 Node **26.13.1**，静态编辑器与纯 Node 模块位于 `runtime/analog-canvas` | 使用底座 Node 26.13.1、pnpm 11.16.0 构建 | 在个人 DSH 进程内按需监听回环地址，无 Wrangler、`workerd` 或第二套 Node |
| 运行时 | 系统 Python 3 | **3.6.8**（系统自带，版本很老） | Python 3.11.13 / npm 11.17.0 | 严禁依赖系统 Python 3.6；Python 工具须自带独立运行环境与离线 wheel |
| 权限与网络 | 外网 / npm 源 / Git / `sudo` | **全部无** | 有外网、有 Git | 交付物必须自包含离线包，普通用户可装可用 |
| 客户端 | 浏览器 | 底座内置绿色中文版 **Firefox 153.8.0esr** + 便携雾凇拼音（锁定值见 `config/versions.lock.yaml`） | — | 默认以底座内置 Firefox `153.8.0esr` 为统一目标浏览器，无需依赖系统旧版浏览器 |
| DSH 生态 | DSH / Cordis / Schemastery | **0.2.3-alpha.3** / 4.2.0-alpha.2 / 3.20.0-alpha.2 | `upstream/` 0.2.3-alpha.3 | 本次交付 DSH `0.2.3-alpha.4`，自研包 `engines.dsh` 写 `^0.2.3-alpha.4` |
| 插件 | `dshmarket` / `DSH-better-sidebar` | `dshmarket 1.85.2` / `DSH-better-sidebar 0.34.0-alpha.2` | `upstream/` `1.86.0` / `0.34.0-alpha.3` | 遵循离线打包与 `dshmarket` 规范，侧栏作为统一扩展载体 |
| 画布 | `analog-canvas` | M5 锁定 **0.9.2**（提交 `660e36cb`） | `upstream/analog-canvas` 只作源快照，补丁在 `patches/analog-canvas/` | 每用户独立鉴权，助手按会话与编辑器实例配对 |
| 文件系统 | 家目录 / `/apps` / 临时目录 | `/home`（`/nashome/<user>` 指向 `/home/<user>`）为 **NFS v3**（`192.168.5.241:/nfs01/home`，130 TB）；`/apps` 为 **NFS v3**（`192.168.5.241:/nfs03/apps`）；`/tmp`、`/var/tmp` 为**本地 xfs**（86 GB，`1777`） | ext4 本地盘 | NFS 上 `inotify` 不可靠须轮询兜底；锁、PID、Socket 与高频缓存必须放本地 `/tmp/novalab-$USER/` |
| 端口与监听 | 监听地址 / 端口段 / 防火墙 | 仅绑 `127.0.0.1`；系统临时端口为 **`32768–60999`**；`firewalld` 未运行（存在 `/etc/sysconfig/nftables.conf`，本机回环现有服务未见拦截） | ext4 本地盘 | **避开 `32768–60999` 系统临时端口段！** 三段按用户号派生，DSH `16000–21999`、Analog Canvas `22000–25999`、Virtuoso Bridge `26000–31999` |
| 团队只读底座 | 公共只读目录候选 | `/apps/ai_studio/`（属主 `root`，全员只读，已有 `agents/skills/mcp/tools/knowledgeBase/memory`）；现行临时做法放 `/nashome/ns503/novalab/current` 设全员可读 | `/var/tmp/novosense-analog-agent-base` | 建议向管理员申请组可写目录 `/apps/ai_studio/dsh/`（组使用独立的 `novalab-admin`，权限 `2775`） |
| 账号命名 | Linux 用户名格式 | **`ns` + 数字**（如 `ns503`、`ns502`、`ns342`），账号描述字段为姓名拼音 | `mortal` / `colleague1` / `colleague2` | 严禁读取或公开 `/home/.cshrc/nsname.list` 等含员工个人信息的文件 |
| 模型接入 | 内网中转网关与额度平台 | **速石 fastHub**：`http://192.168.6.44:8080`（纯 HTTP，无 HTTPS） | — | 见第 2 节详表；地址与密钥一律外置配置，零硬编码 |
| EDA | Virtuoso / Spectre / PDK | `/apps/Cadence/`（Virtuoso `ic51..ic261`，Spectre `191..261`，默认值依环境而定）；PDK 根 `/home/libman/pdk/` | IC261 / Spectre 26.1 / `virtuoso-bridge-lite` v1.0.0+ | 见第 3 节详表；环境由 Environment Modules + `madd` 管理 |

---

## 2. 公司内网大模型网关：速石（fastHub）实测契约

> 2026-12-17 补充的完整只读端点表、免认证人民币定价接口（`/api/v1/public/models`、`/api/v1/public/pricing`）、用量/管理员 API 鉴权实测与公司项目盘目录权限调研，见 [速石与项目盘调研](fasthub-and-project-dirs.md)。

- **产品与入口**：速石 `fastHub`（前端 `nginx`，响应头带追踪标识 `Fh-Ray`，Chat 接口另带 `X-Request-Id`）。
- **服务地址**：`http://192.168.6.44:8080`（**纯 HTTP**，HTTPS 不通，无自签名证书问题）。
- **门户网页**：`http://192.168.6.44:8080/`（自动跳转 `/en/`，含 `/balance`、`/balance-transactions`、`/usage`、`/dashboard` 等页面，需门户登录）。

### 2.1 协议端点与 DSH `baseURL` 写法

| 协议 | 网关路径 | DSH 配置 `baseURL` | 实测状态 |
|---|---|---|---|
| OpenAI Chat Completions | `/v1/chat/completions` | `http://192.168.6.44:8080/v1` | ✅ 已实测通过 |
| OpenAI Responses | `/v1/responses` | `http://192.168.6.44:8080/v1` | ✅ 已实测通过 |
| Anthropic Messages | `/v1/messages` | `http://192.168.6.44:8080`（**不带 `/v1`**） | ✅ 已实测通过 |
| Google Gemini 原生（`/v1beta/...`） | 无 | — | ❌ **不支持**（307 跳转网页）；Gemini 模型须通过 OpenAI 或 Anthropic 协议由网关转译调用 |
| 其他能力 | `/v1/embeddings`、`/v1/rerank`、`/v1/images`、`/v1/videos` | — | 门户脚本可见，未测 |

- `/v1/models` 返回每个模型均带 `contracts`（`anthropic_messages` / `openai_chat_completions` / `openai_responses`）与 `translated_contracts`，任意对话模型均可走以上三种协议之一。

### 2.2 鉴权、模型清单、用量字段与限流报错

- **单 Key 多协议复用**：**一把个人 API Key 通吃全部三种协议与只读余额接口**，格式为 `sk-fh-oat-<REDACTED>`（`Authorization: Bearer <KEY>` 与 `X-Api-Key: <KEY>` 均实测通过）。
- **可用模型清单**（来自 `GET /v1/models` 与公开目录 `GET /api/v1/public/models`，亦支持不带前缀的别名）：
  - `deepseek/deepseek-v4-pro`（`tencent-tokenhub`，上下文 `1,048,576`）
  - `deepseek/deepseek-v4.1-flash`（`volcengine-ark`，上下文 `1,048,576`）
  - `anthropic/claude-opus-5`（`aws-bedrock-runtime`，上下文 `1,000,000`）
  - `openai/gpt-6-sol`（`azure`，支持 WebSocket，上下文 `1,050,000`）
  - `google/gemini-4-argon`、`google/gemini-4-carbon`、`google/gemini-4-neon`（`github_copilot`，上下文 `1,048,576`）
  - `qwen/qwen3-embedding-8b`（向量模型，不可用于对话）
- **允许请求头约束（重要）**：网关允许的请求头仅有 `Origin, Content-Type, Authorization, X-Api-Key, Accept, X-Requested-With`，**不支持自定义 `X-User-Id` 等扩展头**（请勿向网关盲目注入自定义头）；请求体 `user` 字段可通过（网关是否记录待确认）。
- **标准 `usage` 与缓存命中明细（全部支持）**：
  - Chat：`prompt_tokens`、`completion_tokens`、`total_tokens`、`prompt_tokens_details.cached_tokens`、`completion_tokens_details.reasoning_tokens`
  - Messages：`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`cache_creation.{ephemeral_5m,ephemeral_1h}_input_tokens`、`output_tokens_details.thinking_tokens`
  - Responses：`input_tokens`、`input_tokens_details.{cached_tokens,cache_write_tokens}`、`output_tokens_details.reasoning_tokens` 及 `attribution` 明细
- **探测与报错格式**：
  - 连通探测：`GET /v1/models`（需鉴权，返回 `200`）
  - 缺头 / 无效 Key：`401`（`{"error":{"message":"...","type":"authentication"}}`）
  - 模型/路径不存在：`404`（`not_found_error` / `invalid_path`）
  - Gemini 思考档位不支持 `max`：`400`（`invalid_reasoning_effort`）
  - 限流响应头：`X-Ratelimit-Limit-Requests: 1860`、`X-Ratelimit-Limit-Tokens: 10000000` 及对应 `-Remaining-*`。

### 2.3 速石只读余额 API（实测可用）

- **接口**：`GET http://192.168.6.44:8080/api/v1/balances/current`（头带 `Authorization: Bearer <KEY>` 或 `X-Api-Key: <KEY>`）
- **核心返回字段**：
  - `balance`、`available_credits`（单位：点数）
  - `credit_rate`: `10000`（点数 ÷ `credit_rate` = 人民币元）
  - `currency` / `symbol` / `display_mode`（`CNY` / `¥` / `currency`）
  - `held`、`credit_limit`、`credit_cap`（`-1` 表示不封顶）
  - `subscription_type`（`on_demand`）、`status`（`active`）、`refill_*`、`next_credit_expiry_at`
  - `tenant_id`、`billing_account_id`（实测随调用实时扣减余额）
- **权限边界**：个人 API Key **只能调用只读余额接口**；`/api/v1/usage` 和 `/api/v1/balance-transactions` 用 API Key 返回 `401`（需要门户登录会话令牌）。

---

## 3. 公司 EDA / PDK 目录与环境规范

- **公共只读 PDK 根目录**：`/home/libman/pdk/`（属主 `cad01:analog`，权限 `drwxr-xr-x` 全员只读），按代工厂分子目录（`TSMC`、`SMIC`、`GSMC`、`CSMC`、`XFAB`、`TowerJazz`、`umc`、`dongbu_hitek`、`novosns`、`commonpdk` 等）；另开发目录 `/home/pdk_dev/`（`cad01:cad`）。
- **多产品线项目目录规范**：
  ```text
  /home/project/<产品线>/<PROJ>/          # 产品线示例：sensor, power, signal_chain, iso_driver, iso_interface, iso_motor...
  ├── env/  project.cshrc  project.cdsinit  project.cdsenv  project.lib
  ├── pdk/  doc/  dig/  ref_design/  verification/  tapeout/
  └── user/<USER>/                        # 工程师个人目录（<USER> 为 nsXXX）
      ├── cds.lib
      └── soslibs/<PROJ>_sch/             # ClioSoft SOS 管理的设计库
  ```
- **个人 `user/<USER>/cds.lib` 标准写法**：
  ```text
  INCLUDE ${CDSHOME}/share/cdssetup/cds.lib
  INCLUDE ${XLM_HOME}/tools/affirma_ams/etc/connect_lib/cds.lib
  SOFTINCLUDE ./project.lib               # 指向 /home/libman/pdk/<代工厂>/...
  INCLUDE ./project_sos.lib
  ```
- **Cadence 工具与环境初始化**：
  - 由 **Environment Modules** 管理（模块路径 `/home/.modules/cadence_modules`），通过 `madd` 别名加载（定义于 `/home/project/cad_data/utility/shell/madd.csh`）；
  - 模拟环境初始化脚本：`/home/.cshrc/analog.cshrc`（加载 `sge spectre xcelium virtuoso qrc aether alpsae iwave calibre matlab sos`）；公共别名在 `/home/.cshrc.alias`；
  - 安装目录 `/apps/Cadence/`（`/apps` 属主 `cad01:cad` `0755`，`/apps/Cadence` 属主 `root:root` `0775`），实测主力构建版本：`IC618.320`（`IC6.1.8-64b.500.32` / ISR32）、`IC231`（`IC23.1-64b.ISR17.40` / ISR17）、`IC251`（`IC25.1-64b.ISR8.24` / ISR8）、`IC261`（`IC26.1-64b.42` / BASE），配套 `SPECTRE201/211/231/251/261`、`QUANTUS*`、`XCELIUM*`，License 目录 `/apps/license/`；
  - 可选版本：Virtuoso `ic51 / ic614 / ic615 / ic617 / ic618 / ic618.320 / ic231 / ic251 / ic261`；Spectre `191 / 201 / 211 / 231 / 251 / 261 / mmsim131 / mmsim151`。不同节点环境的默认版本可能不同；
  - **纯净版本切换档位（`NOVOSENSE_EDA_PROFILES` 实测写法）**：`/home/project/cad_data/utility/shell/ic618.csh` 等传统脚本含 `mpurge`、删除 `.cadence` 并直接启动 `virtuoso`，**严禁**作为 `NOVOSENSE_EDA_PROFILES` 档位脚本。实测在 `csh -f` 下应使用独立只读 `.csh` 脚本（权限 `0644`，无 `o+w`）：`source /etc/profile.d/module.csh` → `module use /home/.modules/cadence_modules /home/.modules/novosns_modules` → `module load nslic sge` → 分行执行 `module unload virtuoso` 与 `module unload spectre` → `module load spectre/<ver> virtuoso/<ver>`（注意 `module unload` 须独立成行，避免 `csh -f -c` 别名展开异常）。

集群的实际版本组合、共享目录、fsched 参数和 Maestro 策略见[集群仿真环境与接入设计](cluster-simulation.md)。登录机可启动的版本仍需核对计算节点兼容性。

---

## 4. 六条公司落地硬约束

1. **只读共享底座 + 个人独立目录**：公共软件/Canvas 底座安装后设为只读，每个同事的配置、工程、会话、日志、Token 只写各自家目录。
2. **端口按用户隔离且避开系统临时端口段**：自动端口位于 `10000–32767`，系统临时端口从 `32768` 开始。`ns` 加纯数字的账号取数字部分，其他账号取 UID。设该值为 `n`，DSH 默认 `16000 + n % 6000`，Analog Canvas 默认候选为 `22000 + n % 4000`，Virtuoso Bridge 默认 `26000 + n % 6000`。
3. **NFS v3 家目录与挂载适配**：
   - `/home` 与 `/apps` 均为 NFS v3，文件监控必须支持轮询兜底；锁文件、PID、Socket、Firefox XDG 缓存与高频缓存必须放到本机 xfs 临时目录（`/tmp/novalab-$USER/`，`0700`），严禁在 NFS 家目录使用 SQLite WAL 或 `mmap` `dconf/user`（详见 [firefox-ime.md](firefox-ime.md)）。
   - **系统挂载软链（`/nashome -> /home`）**：`scripts/deploy-base.sh` 通过 `canonicalize_safe_shared_dir` 允许共享目录祖先路径中属主为 `root` 且父目录安全的系统挂载软链，但始终拒绝原始 `..` 穿越、用户自建软链及叶目录软链。
   - **NFS v3 临时目录 silly-rename**：`shns186` 实测 `deploy-base.sh --stage` 提交完成后，退出清理 `.deploy-unpack.*/runtime/node/{bin,lib}` 可能出现 NFS v3 `Directory not empty` 延迟释放；脚本层需对已提交后的临时目录清理做重试与非致命降级。
   - **两种生产使用形态**：① 多位同事各自以本人 Linux 账号登录同一台共享 Rocky 8.9 节点（如 `shns186`）共用只读底座；② 同事将个人登录机升级至 Rocky 8.9（或登录 `rockey8-9v2` 等其他 Rocky 8 节点）通过 NFS 挂载同一只读底座。两种形态均按 Linux 账号隔离端口、`/tmp/novalab-<USER>` 与 `/simulation/<USER>/ai_sim`，个人集群缓存另按 `hostname` 隔离；同一 Linux 账号切勿在同一时刻于两台主机并发写入同一份 NFS `~/.novalab/dsh`。
   - **站点管理员**。启动器只取只读底座 `config/site.env` 的 `NOVOSENSE_ADMIN_USERS` 和 `NOVOSENSE_ADMIN_GROUP`，清除调用者同名环境变量并忽略 `user.env` 对这两项的设置。组名留空时沿用单发布者模式。启用专用组前须确认 NSS 支持完整枚举，使用 `getent group <组名>` 和 `getent passwd` 检查所有附加成员和主 GID 成员都在名单内。拒绝 GID 0、普通员工公共组、账号映射异常和 NSS 失败。发布者和管理员必须同时在名单、NSS 成员及真实进程组中。原属主首次迁移和复核命令见[部署指南第 3.1 节](../ops/server-deploy-guide.md#31-多管理员共管和存量站点迁移)。
   - **共管权限**。发布根、`releases/`、共享根、`shared-skills/`、其下的 `current/`、`backup/` 及技能目录使用专用组和 `2775`。共享站点配置、索引、普通文件用 `0664`，可执行脚本用 `0775`。`.reviews/` 使用 `2731`，`0664` 回执可由提交人按完整提报编号的哈希读取。跨管理员操作只认可名单 UID、匹配 GID 且无其他人写权限的对象，拒绝软链及多链接普通文件。单个 `releases/<id>` 保持目录及可执行文件 `0555`、普通文件 `0444`。`--keep` 只清理本人版本并列出保留、清理和跳过的版本。
   - **NFS v3 无 POSIX ACL 回退**。共管站点的 `skills-submissions/` 和 `telemetry/` 是仅有的全员写入口，必须为专用组 `3777`（SGID 加粘滞位）。单发布者默认用 `1777` 和管理员读取 ACL。缺少 `setfacl` 或明确返回 ENOTSUP 时，仅对核验后的私有组或管理员组启用 `3777`。用量文件核验继承的 GID，无默认 ACL、缺少 `getfacl` 或 ENOTSUP 时补齐 `g+r`。拒绝权限错误、超时及其他异常。
   - **在线提报**。SGID 公司队列和新初始化的项目队列使用 `flat-v2`，随机文件名不含账号、项目或技能名。元数据与受限 ustar/gzip 包封装为单文件，直接在队列中排他创建临时文件、核验 UID 和继承 GID、设置 `0640` 后同目录原子改名。管理员以不跟随链接的文件描述符检查类型、单链接、大小和真实提交 UID，重新解包、计算摘要和运行 lint，决定只信共享审核回执。传统队列继续兼容读取 `nested-v1`，不自动改权或迁移。项目提报箱 `skills-submissions/` 与技能目录同级，设置为 `03777`（SGID 和 sticky），以属主控制的 `.novalab-skills-dir` 和快照摘要核对实际项目路径。提报箱允许有父目录穿越权限的用户投递，项目成员范围由上级目录访问权限控制。
   - **项目负责人**。需同时满足 Linux 写入和穿越权限以及属主或专用管理组身份。禁止全员可写的技能目录授予管理权。项目在线提报须能通过 NSS 核实同名个人主组（仅属主一人），或由 CAD 配置带 SGID 的 `novalab-<项目标识>-admins` 专用组，目录属主须在组内。核对主组及附加成员、进程组和实际文件 GID 继承。上线前确认 NSS 支持完整枚举，且无额外 ACL 向无关账号授权。
   - **部署互斥**。同机按规范化目标路径的 SHA-256 绑定 Linux 抽象套接字，跨 UID 覆盖发布、回滚、历史清理及共用同一共享根的部署。不同 NFS 客户端之间需另行错开发布时间。
4. **鉴权边界清晰**：本机服务默认仅监听 `127.0.0.1`；个人模型密钥统一存各自 `$DSH_HOME/.credentials.yaml`（`0600`），零明文进命令行参数、日志或 Git；Canvas 本地工程接口校验每用户独立令牌。
5. **离线自包含**：插件以含运行依赖的 `.tgz` 交付并支持 `--offline --ignore-scripts` 验证；绝不依赖外网 CDN、在线图标、外网价格表或系统自带的旧版 Python 3.6。
6. **Cadence 环境变量与 `csh`/`tcsh` 终端惯例**：
   - 在开发机与生产机运行非 EDA 的 Node/Python/部署脚本前须隔离 Cadence 注入的 `LD_LIBRARY_PATH`（避免命中旧版 `libcurl`）；生产机模拟工程师常用 `csh`/`tcsh`，不支持 bash 的 `unset LD_LIBRARY_PATH`，部署命令须用 `env -u LD_LIBRARY_PATH ./deploy-base.sh ...`，配置个人快捷路径用 `set path = (/nashome/<发布者>/novalab/current/bin $path)` 写入 `~/.cshrc`。
   - **同包改 `site.env` 零影响切换**：`site.env` 在部署时固化进只读底座 `<BASE>/config/site.env`。修改 `<shared>/site.env` 后若复用同一 `.tar.gz` 归档包重跑 `deploy-base.sh`，必须显式传新的 `--release-id`（如 `v20261217-1802-cfg1`）生成独立版本目录并原子切换 `current`，避免撞已有目录或中断在线同事。
   - **多版本 Cadence 离线索引**：`scripts/build-cadence-index.sh` 随底座分发于 `<BASE>/scripts/`，可在生产机执行 `--all-installed --by-version` 建 `<shared>/cadence-index/<IC版本>/search.sqlite`；启动器读取 `NOVOSENSE_SHARED_DIR` 自动发现共享索引，`ns-cadence-search` 按 `$CDS_INST_DIR` 或 `which virtuoso` 自动匹配对应 IC 版本（精确匹配优先跨根命中）。
   - **默认模型模板参数**：`config/site-models.patch.yml.example` 三通道默认启用 `defaultInput: [text, image]`（配合 `capture_screenshot` 自动附图）与 **`maxTokens: 65536`**（已对齐 `shns186` 生产机配置；纯文本模型按需单条覆写 `input: [text]`）。

<a id="bridge-port"></a>

### 本机 Bridge 端口与底座版本

- 依次取第一个非空值：环境变量 `RB_PORT_OVERRIDE` → `RB_PORT` → `NOVOSENSE_BRIDGE_PORT` → `VB_LOCAL_PORT` → `VB_REMOTE_PORT` → 个人 `user.env` 中的 `NOVOSENSE_BRIDGE_PORT` → 站点 `site.env` 中的同名值 → 按用户派生。配置文件由启动器读取，插件不重复读文件。
- 本机显式值限 1–5 位十进制数字且为 `1024–32767`，选中的值非法就报错，不回退。自动分配的 `NOVOSENSE_BRIDGE_PORT_BASE` 和 `NOVOSENSE_BRIDGE_PORT_SPAN` 默认分别为 `26000`、`6000`，区间必须完整落在 `26000–31999`。启动器和仿真插件将本机子进程的五个端口变量对齐；远程主机保留独立的隧道端口，不按本机规则改写 `VB_*`。
- 默认版本以 `config/versions.lock.yaml` 为准，构建结果写入底座的 `manifest/versions.lock.yaml`。搬迁后用底座自带的 `scripts/check-env.sh --base <底座绝对路径>` 检查实际程序版本；在源码仓库另跑 `MODE=release`，核对交付清单与仓库锁定值。仅靠命令行覆盖版本的实验包不能当作锁定版本发布。

---

## 5. 待向公司管理员 / 速石确认的 7 项遗留事项

1. fastHub 的 `billing_account_id` 计费账户是“每人一户”还是“部门共用”？Linux 账号 `nsXXX` 与公司工号、域账号如何对应？
2. 限流统计窗口与触发 `429` 时的具体报错 JSON 格式（模型站点模板 `maxTokens` 已在 `shns186` 实机调至 `65536`）。
3. 网关是否会记录请求体里的 `user` 字段，或是否有约定的员工审计字段？
4. 速石门户是否开放部门/管理员视角的全员用量只读汇总接口？（已实测个人/公开定价/余额接口详见 [fasthub-and-project-dirs.md](fasthub-and-project-dirs.md)）
5. IT 已创建专用共管组 `novalab-admin`（待正式切流时同步启用 `NOVOSENSE_ADMIN_GROUP`）；中长期仍可申请公共只读发布目录（如 `/apps/ai_studio/dsh/`，组 `novalab-admin`，权限 `2775`）以及 NFS POSIX ACL 支持（目前发布在 `/home/ns503/novalab/`，`/home/ns503` 为 `0755` 全员可读）。
6. `/etc/sysconfig/nftables.conf` 规则是否对本机回环 `127.0.0.1` 端口存在限制。
7. 生产机模拟团队默认 Virtuoso 版本以 `ic251` 还是 `ic618` 为准（需 `module avail` 实机确认）。

---

## 6. 多同事模拟验收流程（本机 Rocky 8.10）

本机已创建两个无 `sudo` 权限的普通测试账号：
- `colleague1`（家目录 `/home/colleague1`）
- `colleague2`（家目录 `/home/colleague2`）

每个里程碑交付前必须完成以下 3 项验收：
1. **干净账号初始化**：以 `colleague1` 执行同事安装/初始化流程，确认不需 `sudo`、不写公共目录、启动正常。
2. **双人并发运行**：同时以 `colleague1` 和 `colleague2` 启动服务，确认端口无冲突、界面均可访问、各自工程与令牌互相隔离。
3. **重启与清理**：停止服务并重新启动，确认无残留锁文件、无僵尸进程、状态完整恢复。

本地开发工具 `novosense-mock-fasthub` 的管理员页面使用用户名 `admin`，密码从启动者私有状态目录的 `admin.token`（`0600`）读取。每次启动生成新令牌，也可通过 `MOCK_FASTHUB_ADMIN_TOKEN` 提供。脚本访问管理 API 时使用 `X-Admin-Token`，写操作还需原有的 `X-Requested-With` 校验头。修改上游地址时须同时提供新密钥或清除旧密钥。

双账号验收使用 `scripts/accept-colleagues.sh --firefox`。验收脚本在临时只读底座的 `<BASE>/config/site.env` 中指定首个测试账号为管理员，复用候选底座的程序和资源，保留原站点配置。测试为两名员工建立独立 HOME，启动回环 mock fastHub，并给测试管理员授予共享遥测快照的读取权限。验收环境可在独立网络命名空间中仅启用回环网卡。浏览器使用共享底座中的 Firefox 和临时 profile，执行绑定、刷新、换绑、设计库及总览操作。

使用 `/nashome/ns503/novalab/current/bin/novalab open` 启动个人工作台。默认配置在 `~/.novalab/user.env`，会话与凭证在 `~/.novalab/dsh/`。旧命令通过相对软链调用同一启动器。升级前先用旧底座停止个人服务，按需备份并迁移个人数据，新启动器不会自动迁移。运行目录取 `id -un` 返回的账号名，保留其中的点号。

启动器先读取进程环境，再按个人 `user.env`、底座 `config/site.env` 的顺序取值。端口可用 `--port` 覆盖 `NOVOSENSE_PORT`，老配置 `NOVOSENSE_DSH_PORT` 仍可使用。`colleague1`、`colleague2`、`ns503` 的默认 DSH 端口分别为 `17001`、`17002`、`16503`。站点可在各服务保留段内调整 base 和 span。自动选择遇占用时在 DSH 段内回绕，如果探测后绑定仍遇占用，最多启动五次。`--port` 固定端口，遇占用即报错。显式 DSH / Bridge 端口接受 `1024–32767`。本地 `launcher.lock` 由内核 `flock` 管理，空闲时文件可以保留，进程退出后锁自动释放。

站点配置可设置 `NOVOSENSE_FASTHUB_URL`、`NOVOSENSE_ADMIN_USERS`、`NOVOSENSE_ADMIN_GROUP`、`NOVOSENSE_TELEMETRY_DIR`、`NOVOSENSE_SHARED_SKILLS_DIR`、`NOVOSENSE_SKILL_SUBMISSIONS_DIR`、`NOVOSENSE_PROJECT_SKILLS_DIR`、`NOVOSENSE_NFS_POLLING` 与 `NOVOSENSE_CHOKIDAR_INTERVAL`。生产站点应按管理员身份配置共享目录的操作系统读取权限，普通员工仅需向目录发布自己的快照。修改 `NOVOSENSE_FASTHUB_URL` 后启动器将默认模型模板渲染为本用户运行目录中的 `site-models.patch.yml`（`0600`），使绑定、余额与三类模型使用同一地址。`NOVOSENSE_SITE_MODELS_PATCH` 可指向自定义补丁，启动器直接传入该文件。`NOVOSENSE_DEFAULT_LOCALE` 控制新配置的默认语言，`NOVOSENSE_ALLOW_NATIVE_PICKER=true` 允许 DSH 使用图形环境中的原生选择器。新会话默认走 fastHub Chat 的 `deepseek/deepseek-v4-pro`。模板关闭 DeepSeek 官方 API Key 和账号两个公网入口。

离线包按 `plugins-offline/installed-manifest.json` 预装 11 个插件；市场「发现」展示 `plugins-offline/plugins.json` 中的 8 个工程工具（增强侧栏、设计库、技能中心、仿真与 PDK 网表引擎、Analog Canvas、上下文洞察、动态图表与表单（`dsh-genui`）、SVG 预览）。启动器将 `NOVOSENSE_ANALOG_CANVAS_DIST` 默认指向底座 `runtime/analog-canvas`，显式覆盖只应指向可信产物，Host 会在进程内加载其中的代码。底座内置独立可重定位 Python 3.11 运行时（`runtime/python`），启动器自动前置入 DSH 进程 `PATH` 并按用户派生 `26000–31999` 段 Virtuoso Bridge 隔离端口。
---

## 7. NovaLab 对外命令与目录命名规范

面向模拟电路工程师的外部入口、个人目录、运行态临时目录与交付归档统一采用 **NovaLab（`novalab`）** 命名体系；同时保持内部协议、环境变量和门禁边界稳定，不盲目全局改名。

### 7.1 对外统一命名（用户与运维直接可见）

| 类别 | 规范命名 | 兼容 / 备注 |
|---|---|---|
| 主启动命令 | `$BASE/bin/novalab` | 同目录保留相对软链 `novosense-dsh -> novalab`；源码仓库保留实体 `scripts/novosense-dsh` 与相对软链 `scripts/novalab -> novosense-dsh`，确保架构门禁 `ENV-02` 持续覆盖实体实现 |
| 便携浏览器命令 | `$BASE/bin/novalab-firefox` | 同目录保留相对软链 `novosense-firefox -> novalab-firefox`；源码仓库保留实体 `scripts/novosense-firefox` 与相对软链 `scripts/novalab-firefox -> novosense-firefox` |
| 离线交付归档 | `novalab-base-<release-id>.tar.gz` + `.sha256` | `scripts/deploy-base.sh` 同时兼容旧版 `novosense-analog-agent-base-*` 归档前缀解包与回滚 |
| 生产推荐发布布局 | `/nashome/<发布者>/novalab/{current,releases/<id>}` | `current` 为相对软链，通过 `--keep 5 --readonly --check` 保留最近 5 个只读版本；跨版本共享 Skill/提报/遥测实体目录建在版本目录外固定路径 |
| 个人数据目录 | `~/.novalab/`（含 `user.env`、`dsh/`、`rime/`） | 拒绝个人根目录软链；由老目录 `~/.novosense-analog-agent` 升级前须先停止旧服务并按需手工备份迁移 |
| 本机运行态临时目录 | `/tmp/novalab-<真实系统用户名>/` | 统一承载 `dsh.pid`/`dsh.port`/`dsh.meta`/`dsh.log`/`launcher.lock`、`virtuoso-instances/`、`bridge/<PID>/`、`pdk-host-internal/`、`clv-index/`、`firefox-profile/`、`ime/`、`rime-user/`、`fontconfig/`；TypeScript、Python 与 Shell 必须全部基于真实系统用户名（`id -un` / `userInfo().username` / `pwd.getpwuid`）派生，严禁分叉 |
| 仿真热盘三级兜底目录 | `/var/tmp/novalab-<真实系统用户名>/sim` | 仅当 `$NOVOSENSE_SIM_SCRATCH` 未设置且 `/simulation/<USER>` 不可用时启用；生产机默认优先写入 `/simulation/<USER>/ai_sim` |

### 7.2 内部稳定不变边界（禁止随意改名）

- **公司环境变量前缀**：统一保持 `NOVOSENSE_*`（如 `NOVOSENSE_BASE_DIR`、`NOVOSENSE_FASTHUB_URL`、`NOVOSENSE_ADMIN_USERS`、`NOVOSENSE_SHARED_SKILLS_DIR` 等），不引入混用前缀。
- **上游与 EDA 协议前缀**：`DSH_*`、`RB_*`、`VB_*`、`CDS_*`、`IBUS_*`、`GTK_*`、`MOZ_*`、`PNPM_*`、`CHOKIDAR_*` 严格遵循上游约定。
- **内部插件包名与受管标记**：`novosense-*` 插件包名、`manifest/BASE_MARKER` 首行 `novosense-analog-agent-base`、本机开发默认验收前缀 `/var/tmp/novosense-analog-agent-base`、`.cdsinit` 托管注释锚点及研发工具 `scripts/novosense-mock-fasthub` / `scripts/novosense-eval-web` 保持稳定。

### 7.3 新增功能或脚本时的准入要求

1. 任何新引入的用户可见命令须以 `novalab` 命名（或按上表在底座 `bin/` 暴露 `novalab-*` 入口），并在构建/发布断言中核验可执行权限与相对软链目标。
2. 任何需要写入长期运行态目录的 Shell、Node/TypeScript 或 Python 模块，必须统一落到 `/tmp/novalab-<真实系统用户名>/` 下的独立子目录并执行属主、非软链与 `0700` 校验，且须补齐无环境变量覆盖时的跨语言默认路径回归测试（单次瞬时操作目录如 `/tmp/novosense-capture-*` 除外，须独立做好 `0700`/`0600` 属主与反软链防护）。

### 插件与波形的现场排查

上表记录调研时的服务器版本。新底座按 `config/versions.lock.yaml` 构建，交付 DSH `0.2.3-alpha.4`、dshmarket `1.86.0`、Better Sidebar `0.34.0-alpha.3`。同版本离线包可更新，应比对安装路径中的内容摘要和底座校验清单。

市场从本地归档获取兼容性信息。原生插件管理器使用官方版本的包元数据缓存，关闭注册表探测。首次读取、配置锁与热重载仍有文件系统开销。按人工验收手册分开记录首屏、开关和模型审查耗时，避免用 WSL 本地盘结果推算 NFSv3 延迟。若 NFS 元数据延迟显著，评估本机只读底座副本，保留个人目录和权限隔离。

底座 Python 的普通 PSF 读取一次最多 32 MiB、200 万展开单元。大瞬态用 `iter_psf_ascii` 指定信号并逐点消费，勿把迭代器转成列表。独立 JS 验收与评分只处理小波形，每文件最多 8 MiB、10 万点、30 万数据单元。外部解释器、自写整读脚本不受这些库限制。共享服务器的用户级硬限额仍由运维配置。
