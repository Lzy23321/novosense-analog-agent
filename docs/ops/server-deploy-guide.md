# NovaLab 服务器内部部署与运维傻瓜指南

> **适用对象**：纳芯微内网服务器管理员（无 `sudo` 权限即可部署）与日常使用 NovaLab 的模拟 IC 工程师。  
> **阅读方式**：按第 1～7 章从上到下照着复制执行即可完成从零部署；每条命令下方都写明了每个参数的作用；日常翻查直接跳到文末 **[第 9 章 常用命令速查表](#9-常用命令速查表)**。

---

## 1. 先花 30 秒看懂服务器上的 4 块目录

把目录分工看懂，后面升级、回滚、改配置、迁聊天记录就完全不会乱：

| 区域 | 服务器典型路径 | 谁能写 | 里面放什么 | 升级/回滚受影响吗？ |
|---|---|---|---|---|
| **① 共享只读底座** | `/nashome/ns503/novalab/novalab/current`（软链指向 `releases/<版本号>`） | 发布者或专用管理员组切换版本，版本内容只读 | 程序本体、离线 Node/Python、绿色 Firefox + 便携中文输入法、11 个标配插件、默认 Cadence 文档索引 | 升级建新目录并原子切换软链，旧版本自动保留可一键回滚 |
| **② 团队共享数据** | `/nashome/ns503/novalab/dsh-shared/` | 按子目录分权 | `site.env`（站点配置）、自定义模型补丁（如 `site-models.patch.yml`）、`shared-skills`（公司共享技能）、`skills-submissions`（全员提报箱）、`telemetry`（团队用量）、`cadence-index`（可选多 IC 版本索引） | **完全不受影响**（独立放在版本目录外，升级/回滚不丢数据） |
| **③ 个人配置与聊天记录** | `~/.novalab/`（每个同事家目录下各一份） | 仅本人（`0700`） | `user.env`（个人覆盖配置）、`dsh/sessions/`（**全部聊天记录**）、`dsh/skills/`（个人私有技能）、`dsh/.credentials.yaml`（个人速石 Key，`0600`）、`dsh/storages/`（工作区与 `cds.lib` 绑定） | **完全不受影响** |
| **④ 本机临时盘与热盘** | `/tmp/novalab-<账号>/` 与 `/simulation/<账号>/ai_sim` | 仅本人（`0700`） | Firefox 临时 Profile、XDG 本地缓存（避免 NFS 崩溃）、便携输入法运行态、Virtuoso 实例注册表；`/simulation` 放 Spectre 大波形 | 临时/运行态数据，迁移服务器时**不需要拷贝** |

---

## 2. 第一步：把离线发布包放到服务器并校验（管理员）

先通过内网文件传输工具（如 SFTP / 跳板机 / 共享盘），把构建机产出的三个文件传到服务器的接收目录（例如 `/nashome/ns503/novalab/incoming/`）：

- `novalab-base-<版本号>.tar.gz`（离线底座压缩包）
- `deploy-base.sh`（版本化部署与回滚脚本）
- `novalab-base-<版本号>.tar.gz.sha256`（压缩包校验文件）

登录服务器后，先做一次完整性校验和可执行权限设置：

```bash
cd /nashome/ns503/novalab/incoming
sha256sum -c novalab-base-*.tar.gz.sha256
chmod +x deploy-base.sh
```

**每条命令的作用**：
- `cd /nashome/ns503/novalab/incoming`：进入你存放发布包的目录。
- `sha256sum -c ...`：校验压缩包在传输过程中有没有损坏或传缺；看到 `OK` 说明文件完整。
- `chmod +x deploy-base.sh`：给部署脚本加上可执行权限。

---

## 3. 第二步：一键首次部署（管理员，无需 `sudo`）

在服务器终端执行下面这条部署命令（如在 `csh` 终端下，把 `unset LD_LIBRARY_PATH` 换成 `env -u LD_LIBRARY_PATH ./deploy-base.sh ...`）：

```bash
unset LD_LIBRARY_PATH
./deploy-base.sh \
  --archive /nashome/ns503/novalab/incoming/novalab-base-<版本号>.tar.gz \
  --releases-dir /nashome/ns503/novalab/novalab \
  --shared-dir /nashome/ns503/novalab/dsh-shared \
  --sync-builtin-skills auto \
  --keep 5 \
  --check
```

**逐个参数讲清作用**：
- `unset LD_LIBRARY_PATH`：**非常重要**！防止当前终端加载了 Cadence 旧版动态库，把脚本里的 Node/Python/curl 冲坏。
- `--archive <压缩包>`：指定刚上传的离线底座压缩包路径。
- `--releases-dir /nashome/ns503/novalab/novalab`：指定底座发布根目录。脚本会在里面自动创建 `releases/<版本号>/`（只读）和一个指向最新版的软链 `current`。以后所有人统一用 `/nashome/ns503/novalab/novalab/current/bin/novalab`，升级时不用改任何人的路径！
- `--shared-dir /nashome/ns503/novalab/dsh-shared`：指定团队固定共享目录（如果不写，默认也会建在发布目录同级的 `../dsh-shared`）。脚本会自动初始化里面的 `site.env`、`shared-skills/`、`skills-submissions/`、`telemetry/` 并把权限和 ACL 配好；同时把 `site.env` 复制进本次只读版本的 `<BASE>/config/site.env`。
- `--sync-builtin-skills auto`：首次部署自动把内置公司技能（`ns-analog-canvas`、`ns-spectre-run`、`ns-virtuoso-gui`、`ns-index`）初始化进共享技能目录；以后升级时也会自动按 SHA-256 同步新增或有官方更新的内置技能（并把旧版保留在 `.prev`，不会覆盖同事自己发布的公司技能）。如果不希望自动同步、想每次人工确认，可改成 `prompt`（默认）或 `skip`。
- `--keep 5`：保留最近 5 个版本并清理自己发布的更早版本。其他管理员的只读旧版本会告警跳过，核对日志中的 `keep`、`cleaned` 和 `skipped` 清单。
- `--check`：部署完成后自动跑一遍内置体检（检查 `current` 软链、可执行文件、权限、共享目录结构是否全部正常）。

> **权限与 `/nashome` 软链说明（常见疑问）**：
> - 如果其他同事账号要能访问 `/nashome/ns503/novalab/novalab` 和 `/nashome/ns503/novalab/dsh-shared`，发布者家目录及其父目录至少要有遍历权限（例如 `chmod o+x /nashome/ns503 /nashome/ns503/novalab` 或同组 `chmod g+x`，否则同事进不去子目录）。
> - 单发布者默认使用仅发布者可写的共享技能目录，提报与遥测目录使用 `1777` 和管理员默认读取 ACL。未安装 `setfacl` 或挂载明确不支持 POSIX ACL 时，脚本验证发布者私有组或专用管理员组后改用 `3777`。其他错误会中止部署。多人共管见下节。
> - **关于 `/nashome -> /home` 系统软链**：部分公司服务器上 `/nashome` 是指向 `/home` 的系统级软链。最新版 `deploy-base.sh` 已自动兼容 root 属主的系统挂载软链（自动规范为真实路径 `/home/...` 写入 `site.env`，同时继续拦截普通用户自建软链）；如果手里是旧版脚本提示 `unsafe shared-dir`，只需把 `--shared-dir` 改成 `/home/...` 或直接省略 `--shared-dir` 即可。
> - **关于解压速度**：压缩包有 648 MB 且包含数万个小文件，在 NFSv3 网盘上解压通常需要 **3～10 分钟**且期间不刷进度条，并非卡死；另开终端跑 `du -sh /home/ns503/novalab/novalab/.deploy-unpack.*` 看到体积在涨即正常。

### 3.1 多管理员共管和存量站点迁移

保留单发布者时将 `NOVOSENSE_ADMIN_GROUP` 留空。需要多人轮值发布时，先请 IT 建专用 Linux 组，例如 `novalab-admin`。成员变更后各管理员重新登录 SSH 或 VNC，在实际部署终端运行以下命令。全程使用普通账号，无须 `sudo`。

```bash
id -un
id -G
getent group novalab-admin
getent passwd | awk -F: -v gid="$(getent group novalab-admin | cut -d: -f3)" '$4 == gid {print $1}'
```

核对组记录末列的附加成员和最后一条命令列出的主组成员。两类成员都必须在站点管理员名单内，当前进程也必须持有该 GID。禁止 GID 0、`analog`、`users`、`staff` 等公共组。NIS/LDAP 必须支持完整的 `getent passwd` 枚举。查询失败、名单账号无法解析或混入普通员工时应先修复账号服务或专用组。不要把员工补进管理员名单来通过检查。

**首次启用和已有站点均由原发布者执行一次**。新站点可先按第 3 节生成共享目录。如果服务器没有 ACL 且默认组为公共组，先按下方命令预建站点配置。暂停其他发布、审核和提报，确认公共父目录是原发布者持有且可供另一管理员遍历的真实目录。使用以下 Bash 命令。把 `archive` 改成已校验的实际归档路径，编辑 `site.env` 中原有的管理员配置，每个键只留一行。

```bash
unset LD_LIBRARY_PATH
cd /nashome/ns503/novalab/incoming
archive="$PWD/novalab-base-v20261220.tar.gz"
parent=$(realpath -e /nashome/ns503/novalab)
releases="$parent/novalab"
shared="$parent/dsh-shared"
group=novalab-admin
# 仅限全新站点。保留任何已有的站点文件
if [[ ! -e $shared && ! -L $shared ]]; then
  (
    set -euo pipefail
    mkdir -m 0755 "$shared"
    mkdir -m 0755 "$shared/shared-skills"
    cat > "$shared/site.env" <<EOF
NOVOSENSE_SHARED_DIR="$shared"
NOVOSENSE_SHARED_SKILLS_DIR="$shared/shared-skills"
NOVOSENSE_SKILL_SUBMISSIONS_DIR="$shared/skills-submissions"
NOVOSENSE_TELEMETRY_DIR="$shared/telemetry"
NOVOSENSE_ADMIN_USERS="ns503,ns502"
NOVOSENSE_ADMIN_GROUP="$group"
EOF
  )
fi
vim "$shared/site.env"
```

```dotenv
NOVOSENSE_ADMIN_USERS="ns503,ns502"
NOVOSENSE_ADMIN_GROUP="novalab-admin"
```

先用部署脚本验证专用组并初始化权限，包括可选的 `site-models.patch.yml`。暂缓同步内置技能，下一步只迁移原发布者拥有的共享技能树。遇到软链、硬链接、特殊文件、他属数据或未完成的发布请先核查。不要递归修改 `releases/<id>`、`skills-submissions` 或 `telemetry` 中的内容。

```bash
(
  set -euo pipefail
  skills="$shared/shared-skills"
  test ! -e "$skills/.skill-hub-publication"
  test -d "$skills" && test ! -L "$skills" || exit 1
  unsafe=$(find "$skills" \( ! -uid "$(id -u)" -o ! \( -type d -o \( -type f -links 1 \) \) \) -print -quit)
  test -z "$unsafe"
  deploy=(./deploy-base.sh --archive "$archive" --releases-dir "$releases" --shared-dir "$shared" --keep 5 --check)
  stamp=$(date +%Y%m%d-%H%M%S)
  "${deploy[@]}" --release-id "v$stamp-group" --sync-builtin-skills skip
  test "$(stat -c %G "$shared")" = "$group"
  # 另一位管理员也需要通过发布脚本对公共父目录的 UID、GID 和权限检查
  test -O "$parent"
  chgrp "$group" "$parent"
  chmod 2755 "$parent"
  find "$skills" -type d ! -path "$skills/.reviews" -exec chgrp "$group" {} + -exec chmod 2775 {} +
  find "$skills" -type f -links 1 -exec chgrp "$group" {} + -exec chmod ug+rw,o+r,o-w,ug-s,-t,a+X {} +
  if test -d "$skills/.reviews"; then chgrp "$group" "$skills/.reviews"; chmod 2731 "$skills/.reviews"; fi
  "${deploy[@]}" --release-id "v$stamp-sync" --sync-builtin-skills auto
  stat -c '%a %U:%G %n' "$releases" "$releases/releases" "$shared" "$skills" "$shared/site.env" \
    "$shared/telemetry" "$shared/skills-submissions" "$releases/current/config/site.env"
)
```

确认输出中发布根、`releases/`、共享根和共享技能目录为 `2775`，站点文件为 `0664`，两处收件目录为 `3777`，版本内站点快照为 `0444`。如需撤销成员权限，先由 IT 移除组成员，结束其旧登录会话，再更新站点名单并重新部署。保留版本各自携带当时的配置，回滚前核对目标版本的管理员名单和组名。同机的部署、回滚和清理由抽象套接字互斥，同一 NFS 站点从不同主机操作时请安排串行执行。

### 3.2 NFSv3 无 ACL 时在线提报

同事执行 `novalab sync-plugins && novalab restart` 后，仍从技能中心选择“提报”并提交到公司。系统在 `3777` 队列直接生成一个随机命名的 `flat-v2` 文件，权限为 `0640`，目录列表不显示技能名和项目名。提交人可查看自己的状态，管理员审核时重新解包、计算摘要并运行 lint。审批结果以 `shared-skills/.reviews/` 内按完整编号哈希保存的回执为准。项目队列与旧版 `nested-v1` 记录继续可读，存量目录保留原权限。如果旧提报一直缺少跨账号读取权限，请原提交人用新版重新提报。

用量快照同样继承收件目录的管理员组。缺少 `getfacl` 或文件系统明确不支持 ACL 时，程序核对 SGID 和文件实际属组后补齐组读权限。遇到权限拒绝、超时或其他 I/O 错误需检查挂载和目录权限，原快照会保留。

---

## 4. 第三步：速石（fastHub）网关与模型配置详解

NovaLab 对速石的配置分成**两层**，设计上做到**“模型地址团队统一配，API Key 人人各自管，绝不共享密钥”**：

1. **站点级配置（管理员配一次）**：告诉 NovaLab 速石网关地址、有哪些模型、哪些模型支持图片输入。
2. **个人级密钥（同事各自填一次）**：把自己的速石 API Key 存进各自 `~/.novalab/dsh/.credentials.yaml`（权限 `0600`，别人无权读取）。

### 4.1 场景 A：直接用内置三协议模型模板（最省事）

编辑共享站点配置文件 `/nashome/ns503/novalab/dsh-shared/site.env`：

```bash
vim /nashome/ns503/novalab/dsh-shared/site.env
```

确认或修改这几行：

```bash
# 内网速石 fastHub 地址（注意：不带末尾斜杠，不带 /v1）
NOVOSENSE_FASTHUB_URL="http://192.168.6.44:8080"

# 留空即可！启动器会自动把底座默认模板的三个通道地址同步成上面的 NOVOSENSE_FASTHUB_URL
NOVOSENSE_SITE_MODELS_PATCH=""

# 管理员账号列表（逗号分隔，仅列表内账号在界面可见“团队用量总览”和公司 Skill 审核权限）
NOVOSENSE_ADMIN_USERS="ns503,ns502"
# 可选。多人共管按第 3.1 节配置专用组名
NOVOSENSE_ADMIN_GROUP=""

# 团队用量统计由 NOVOSENSE_TELEMETRY_DIR 控制（首次部署已自动填入 <shared>/telemetry 即开启）
```

> **重要**：`site.env` 在部署时会被复制到只读底座内部（`<BASE>/config/site.env`）。因此修改完 `/nashome/ns503/novalab/dsh-shared/site.env` 后，需要**重新执行一遍 `deploy-base.sh` 部署命令**；若复用同一 `.tar.gz` 归档包，**必须显式传新的 `--release-id`（例如 `--release-id <版本号>-cfg1`）**生成新版本目录并原子切换 `current`，然后同事执行 `novalab restart` 即可生效。

### 4.2 场景 B：自定义模型清单 / 单独关闭某些模型的图片输入 / 保留思考档位配置

如果你想增删模型（例如加上 `google/gemini-4-hydrogen`）、给 DeepSeek 保留思考档位（`thinkingFormat: deepseek` + `reasoningEfforts`）、修改新建会话默认模型，或者把某个不支持视觉的模型单独关掉图片输入，按下面 **4 步**操作：

> **避坑提醒（不要直接照搬旧版 `cordis.patch.yml`！）**：
> 1. 新版 DSH 的模型通道用 `- insert:` + `name: '@deepseek-ai/dsh-llm-pi-ai/provider'`，**不再使用**旧版的 `- id: llm-pi-ai` + `providers:` 写法；
> 2. 密钥变量名必须写 **`apiKeyEnv: NOVOSENSE_GATEWAY_KEY`**（**不要写 `DEEPSEEK_API_KEY`**），这样网页里的「绑定速石 API Key」弹窗、个人余额显示和全员密钥槽才能自动联动变绿！

**第 1 步：把底座模板复制到团队共享目录（这样升级底座时不会被覆盖）**

```bash
cp /nashome/ns503/novalab/novalab/current/config/site-models.patch.yml.example \
   /nashome/ns503/novalab/dsh-shared/site-models.patch.yml
chmod 644 /nashome/ns503/novalab/dsh-shared/site-models.patch.yml
# 启用多人共管时改用 chmod 664，确认属组继承了专用管理员组
```

**第 2 步：编辑 `/nashome/ns503/novalab/dsh-shared/site-models.patch.yml`**

直接参考下面这份完整可用的自定义写法（已兼容你原有的 `thinkingFormat`、`reasoningEfforts`、`gemini-4-hydrogen`，并演示了默认开启图片输入 + 单个模型关闭图片输入）：

```yaml
# 1. 新建会话的默认模型（provider 必须与下方某个通道的 provider 名字一致）
- id: agent-default-model
  config:
    provider: novosense-fasthub-chat
    model: deepseek/deepseek-v4-pro

# 2. 屏蔽公网 DeepSeek 官方通道（内网离线必留）
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true

# 3. 速石 OpenAI Chat 通道（DeepSeek、Gemini 等；baseURL 必须带 /v1）
- insert:
    - id: llm-pi-ai-novosense-openai-chat
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: novosense-fasthub-chat
        displayName: NovaLab fastHub Chat
        api: openai-completions
        baseURL: http://192.168.6.44:8080/v1
        apiKeyEnv: NOVOSENSE_GATEWAY_KEY
        reasoning: high
        # 通道级默认：该通道下所有模型默认同时支持文字和图片输入
        defaultInput: [text, image]
        models:
          - id: deepseek/deepseek-v4-pro
            contextWindow: 1048576
            maxTokens: 65536
            # 如果速石上该模型仅支持纯文本，取消下面这行注释即可单独关闭图片输入：
            # input: [text]
            compat:
              thinkingFormat: deepseek
            reasoningEfforts:
              off:
              low: low
              high: high
              max: max
          - id: deepseek/deepseek-v4.1-flash
            contextWindow: 1048576
            maxTokens: 65536
            # 若仅支持纯文本，可单独写 input: [text]
            compat:
              thinkingFormat: deepseek
            reasoningEfforts:
              off:
              low: low
              high: high
              max: max
          - id: google/gemini-4-neon
            contextWindow: 1048576
            maxTokens: 65536
          - id: google/gemini-4-carbon
            contextWindow: 1048576
            maxTokens: 65536
          - id: google/gemini-4-argon
            contextWindow: 1048576
            maxTokens: 65536
          - id: google/gemini-4-hydrogen
            contextWindow: 1048576
            maxTokens: 65536

# 4. 速石 OpenAI Responses 通道（GPT 系列；baseURL 必须带 /v1）
- insert:
    - id: llm-pi-ai-novosense-openai-responses
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: novosense-fasthub-responses
        displayName: NovaLab fastHub Responses
        api: openai-responses
        baseURL: http://192.168.6.44:8080/v1
        apiKeyEnv: NOVOSENSE_GATEWAY_KEY
        defaultInput: [text, image]
        models:
          - id: openai/gpt-6-sol
            contextWindow: 1050000
            maxTokens: 65536

# 5. 速石 Anthropic 通道（Claude 系列；注意 baseURL 绝对不要带 /v1）
- insert:
    - id: llm-pi-ai-novosense-anthropic
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: novosense-fasthub-anthropic
        displayName: NovaLab fastHub Anthropic
        api: anthropic-messages
        baseURL: http://192.168.6.44:8080
        apiKeyEnv: NOVOSENSE_GATEWAY_KEY
        defaultInput: [text, image]
        models:
          - id: anthropic/claude-opus-5
            contextWindow: 1000000
            maxTokens: 65536
```

**第 3 步：在 `/nashome/ns503/novalab/dsh-shared/site.env` 里指向这份自定义补丁**

```bash
vim /nashome/ns503/novalab/dsh-shared/site.env
```
把 `NOVOSENSE_SITE_MODELS_PATCH` 改成：
```bash
NOVOSENSE_SITE_MODELS_PATCH="/nashome/ns503/novalab/dsh-shared/site-models.patch.yml"
```

**第 4 步：重新执行一次部署让新 `site.env` 生效（之后只改 `site-models.patch.yml` 内容就不用再重新部署了！）**

```bash
cd /nashome/ns503/novalab/incoming
unset LD_LIBRARY_PATH
./deploy-base.sh \
  --archive /nashome/ns503/novalab/incoming/novalab-base-<版本号>.tar.gz \
  --releases-dir /nashome/ns503/novalab/novalab \
  --shared-dir /nashome/ns503/novalab/dsh-shared \
  --release-id <版本号>-cfg1 \
  --sync-builtin-skills auto \
  --keep 5 \
  --check
```

> **生效规律记住这两句就够了**：
> - **首次绑定路径或修改 `site.env`**（例如第一次填 `NOVOSENSE_SITE_MODELS_PATCH`、改 `NOVOSENSE_ADMIN_USERS`）：需要管理员**重新跑一次 `deploy-base.sh`**。如果复用同一个 `.tar.gz` 归档包，**必须加一个新的 `--release-id`（例如 `<版本号>-cfg1`）**生成新版本目录并原子切换 `current`，实现在线同事零影响切换；切换后同事执行 `novalab restart` 即可生效。
> - **以后只是增删模型、给某个模型加 `input: [text]`**：直接编辑 `/nashome/ns503/novalab/dsh-shared/site-models.patch.yml` 保存即可，**不用重新部署**，同事执行 `novalab restart` 立刻生效！

### 4.3 个人绑定速石 API Key（每个同事自己操作）

- **推荐方式（网页直接填）**：打开 NovaLab 网页后，首次会弹出「绑定速石 API Key」引导框（也可随时点左侧 **账号与用量**），粘贴自己的速石 Key 点保存，后台会自动写入 `~/.novalab/dsh/.credentials.yaml` 并锁定 `0600` 权限，立即生效。
- **验证速石网关在服务器上是否通畅**（排查模型无响应时用）：

```bash
unset LD_LIBRARY_PATH
# 通过静默交互读取密钥并经标准输入传给 curl，避免密钥明文出现在命令行参数、ps 进程列表或 shell 历史中
read -rs -p "速石 Key: " FH_KEY; echo
printf 'header = "Authorization: Bearer %s"\n' "$FH_KEY" \
  | curl -sS -m 5 -K - http://192.168.6.44:8080/v1/models | head -c 300
unset FH_KEY
```

**作用**：直接从服务器向速石网关发起一次 5 秒超时的模型列表查询。如果能返回包含 `"data"` 和模型 ID 的 JSON，说明服务器到速石的网络和你的 Key 完全正常。

---

## 5. 第四步：环境变量完全手册

### 5.1 配置生效优先级（从高到低）

管理员名单（`NOVOSENSE_ADMIN_USERS`）、管理员组（`NOVOSENSE_ADMIN_GROUP`）和多版本 EDA 环境映射（`NOVOSENSE_EDA_PROFILES`）属于站点信任边界，**只**从部署到只读底座的 `<BASE>/config/site.env` 加载，终端环境和个人 `user.env` 均不可覆盖（且不做 `$HOME` 或命令替换展开）。修改 `site.env`（重新部署后）或个人 `user.env` 后，须执行 `novalab restart` 重启个人 DSH 服务方可生效。其他常规配置按下图选择。

```text
1. 启动命令行里临时传的环境变量（最高，例如 NOVOSENSE_PORT=17005 novalab start）
   ↓
2. 个人配置文件：$HOME/.novalab/user.env（每个同事自己的个性化覆盖）
   ↓
3. 站点共享配置：/nashome/ns503/novalab/dsh-shared/site.env（部署时复制到只读底座 <BASE>/config/site.env）
   ↓
4. 启动器内置默认值（兜底）
```

> **安全注意**：`site.env` 和 `user.env` 都是纯 `KEY="value"` 配置文件，启动器只会安全解析键值对，**不会**把它们当 shell 脚本执行；**严禁**往 `site.env` 里写任何真实 API Key。

### 5.2 全部核心环境变量详解

#### A. 速石与模型配置
| 变量名 | 一般写在哪 | 默认值 | 人话解释与什么时候要改 |
|---|---|---|---|
| `NOVOSENSE_FASTHUB_URL` | `site.env` | `http://192.168.6.44:8080` | 内网速石网关地址（纯 HTTP，不带 `/v1`）。速石换 IP 或端口时改这里 |
| `NOVOSENSE_SITE_MODELS_PATCH` | `site.env` / `user.env` | 留空（用底座模板） | 自定义模型补丁 YAML 的绝对路径。要增删模型或单模型关图片输入时填这里 |

#### B. 共享目录、权限与团队治理
| 变量名 | 一般写在哪 | 默认值 | 人话解释与什么时候要改 |
|---|---|---|---|
| `NOVOSENSE_SHARED_DIR` | `site.env` | 部署时自动写入 | 团队共享根目录（如 `/nashome/ns503/novalab/dsh-shared`），供共享目录和多版本 Cadence 文档索引自动发现 |
| `NOVOSENSE_SHARED_SKILLS_DIR` | `site.env` | `<shared>/shared-skills` | 公司共享技能目录，放版本目录外升级不丢沉淀。共享部署模式（`--shared-dir`）下**必填且须等于 `<shared>/shared-skills`**；仅 `--no-shared-dir` 独立模式可留空（回退底座内置技能） |
| `NOVOSENSE_SKILL_SUBMISSIONS_DIR` | `site.env` | `<shared>/skills-submissions` | 同事提报个人 Skill 的收件箱。共享部署模式下**必填且须等于 `<shared>/skills-submissions`**；仅 `--no-shared-dir` 模式可留空关闭 |
| `NOVOSENSE_PROJECT_SKILLS_DIR` | `site.env` / `user.env` | 留空（自动识别） | 强制指定项目共享 Skill 目录。留空时会自动向上识别 `.../user/<账号>` 对应的 `<项目>/skills` |
| `NOVOSENSE_ADMIN_USERS` | `site.env` | 部署时默认填发布者 | 管理员 Linux 账号列表，逗号分隔（如 `"ns503,ns502"`）。启用专用组时还必须是实际组成员，公司技能审核还需要共享目录写权限 |
| `NOVOSENSE_ADMIN_GROUP` | 仅 `site.env` | 留空 | 填写管理员专用 Linux 组名以启用多人共管，迁移步骤见第 3.1 节 |
| `NOVOSENSE_TELEMETRY_DIR` | `site.env` | `<shared>/telemetry` | 团队用量统计目录（每人只写自己的 `<账号>.json`）。共享部署模式下**必填且须等于 `<shared>/telemetry`**；仅 `--no-shared-dir` 独立模式留空时关闭团队汇总 |

#### C. 端口与个人目录
| 变量名 | 一般写在哪 | 默认值 | 人话解释与什么时候要改 |
|---|---|---|---|
| `NOVOSENSE_PORT` | `user.env` / 命令行 | 按账号自动算 | 强制固定当前账号的 NovaLab 网页端口。默认自动按 `16000 + 账号数字 % 6000`（非 `ns<数字>` 账号按 Linux `UID % 6000`）分配，一般不用改 |
| `NOVOSENSE_PORT_BASE` / `SPAN` | `site.env` | `16000` / `6000` | 全站网页端口段（默认 `16000–21999`），与机房其他服务端口撞车时可整体平移 |
| `NOVOSENSE_BRIDGE_PORT` | `user.env` / 命令行 | 按账号自动算 | 强制固定 Virtuoso Bridge 监听端口。默认自动在 `26000–31999` 按账号隔离分配 |
| `NOVOSENSE_DEFAULT_WORKSPACE` | `user.env` | 执行启动命令的当前目录 | 打开 NovaLab 时默认进入的工作区目录 |
| `DSH_HOME` | 终端环境 | `$HOME/.novalab/dsh` | 个人会话、插件与密钥目录。仅在你想把聊天记录改存到别的磁盘路径时，在启动前 `export DSH_HOME=/新路径` |

#### D. EDA、Spectre 仿真、Virtuoso 与文档索引
| 变量名 | 一般写在哪 | 默认值 | 人话解释与什么时候要改 |
|---|---|---|---|
| `NOVOSENSE_EDA_PROFILES` | **仅 `site.env`** | 留空 | 多版本 EDA 环境映射表，格式 `ic618=/apps/eda/env/ic618.csh,ic251=/apps/eda/env/ic251.csh,ic261=/apps/eda/env/ic261.csh`。属于站点只读信任边界，`user.env` 与终端环境不可覆盖，不做 `$HOME` 展开；脚本须为绝对路径、普通可读且非全局可写文件。变更后须重新部署并 `novalab restart` |
| `NOVOSENSE_EDA_PROFILE` | `site.env` / `user.env` / 终端环境 | 留空 | 默认选用的命名 EDA 环境名称（仅名称，须在 `NOVOSENSE_EDA_PROFILES` 中已声明）。优先级：`eda_profile` 工具参数 > 工作区 `.novalab/eda-profile`（仅可填名称，拒软链） > `NOVOSENSE_EDA_PROFILE`。若名称未知或对应脚本不可读会立即报错（不静默回退到旧脚本或默认 PATH）。修改 `site.env`/`user.env` 后须 `novalab restart` |
| `NOVOSENSE_EDA_ENV_SCRIPT` | `site.env` / `user.env` | 留空（自动探测或继承当前终端） | 可选（旧版单脚本兼容）：指向初始化 Cadence/Spectre 的 `.sh` 或 `.csh` 脚本。仅在未指定命名 Profile 时生效；如果工程师进终端时已经自动 `source` 了 EDA 环境，留空即可 |
| `NOVOSENSE_SIM_SCRATCH` | `site.env` / `user.env` | `/simulation/$USER/ai_sim`（无则回退 `/var/tmp/novalab-$USER/sim`） | Spectre 仿真大波形外置热盘路径（须为个人子目录，避免把 NFS 家目录写爆） |
| `NOVOSENSE_SPECTRE_MAX_CONCURRENCY` | `site.env` / `user.env` | `8` | 单个账号同时最多跑几个 Spectre 进程 |
| `NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC` | `site.env` / `user.env` | `0`（不限时长） | 单次 Spectre 仿真最长允许跑多少秒；`0` 表示不限制（支持跑几天的长瞬态） |
| `NOVOSENSE_OCEAN_IDLE_TTL_SEC` | `site.env` / `user.env` | `3600`（1 小时） | `pdk_netlist_gen` 后台 OCEAN 常驻池空闲多久后自动退出释放 License；设 `0` 表示每次用完立刻退出 |
| `NOVOSENSE_MANAGED_VIRTUOSO_MAX` | `site.env` / `user.env` | `2` | 后台 Xvfb 托管 Virtuoso 最多同时开几个；设 `0` 表示禁止自动起后台 Virtuoso |
| `NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC` | `site.env` / `user.env` | `1800`（30 分钟） | 后台托管 Virtuoso 空闲自动回收时间（秒）。修改 `site.env`（重新部署后）或 `user.env` 后须执行 `novalab restart` 生效 |
| `NOVOSENSE_CADENCE_INDEX_DIR` | `site.env` / `user.env` / 终端环境 | 自动优先 `<shared>/cadence-index`，其次 `<base>/cadence-index` | Cadence 离线文档索引目录（支持单版本 `search.sqlite` 或多版本 `<IC版本>/search.sqlite`） |

#### E. 浏览器、NFS 稳定性与界面偏好
| 变量名 | 一般写在哪 | 默认值 | 人话解释与什么时候要改 |
|---|---|---|---|
| `NOVOSENSE_NFS_POLLING` / `NOVOSENSE_CHOKIDAR_INTERVAL` | `site.env` | `true` / `1000` | NFSv3 家目录用定时轮询替代 `inotify`，防止文件监听失效或卡死 |
| `NOVOSENSE_DEFAULT_LOCALE` | `site.env` / `user.env` | `zh` | 网页默认界面语言（`zh` 或 `en`） |
| `NOVOSENSE_ALLOW_NATIVE_PICKER` | `site.env` / `user.env` | `false` | 选工作区时默认用网页内置目录浏览器；`false` 可避免多用户 VNC/SSH 下系统弹窗卡死 |
| `NOVOSENSE_FIREFOX_BIN` / `NOVOSENSE_IME_DIR` | `site.env` / `user.env` | 自动使用底座内置版本 | 覆盖默认自带的绿色 Firefox 或便携中文输入法目录，一般无需改动 |
| `NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY` | 终端环境（运行 `novalab-firefox` 前设置） | 未设置（直连 `network.proxy.type=0`） | 内置 `novalab-firefox` 默认通过 **`GSETTINGS_BACKEND=memory` + 本机 `/tmp` XDG 目录** 彻底规避 RHEL/Rocky 8 在 NFSv3 家目录下因 `mmap` `~/.config/dconf/user` 导致的 `SIGBUS` 崩溃，并默认配置直连。仅在确需走代理时设 `NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY=1`（如在纯本地磁盘且确需读取 GNOME dconf 代理，再额外设 `NOVOSENSE_FIREFOX_ALLOW_DCONF=1`） |

---

## 6. 第五步（可选）：服务器多 IC 版本 Cadence 文档索引部署

如果构建机上安装了 Cadence，底座中已自带一份该版本的离线只读索引（`<BASE>/cadence-index/search.sqlite`，毫秒级检索 SKILL 函数和 Cadence 手册，纯只读打开不锁 NFS）。

如果你们生产服务器上同时装了多个 IC 版本（例如 `IC618`、`IC231`、`IC251`），或构建机与服务器 IC 版本不同，管理员可以执行一次多版本索引构建，把所有版本一起放到团队共享目录：

```bash
unset LD_LIBRARY_PATH
/nashome/ns503/novalab/novalab/current/scripts/build-cadence-index.sh \
  --output /nashome/ns503/novalab/dsh-shared \
  --cache /tmp/cadence-idx-cache \
  --python /nashome/ns503/novalab/novalab/current/runtime/python/bin/python3 \
  --all-installed
```

**这条命令的作用**：
- `--all-installed`：自动扫描服务器 `/apps/Cadence` 和 `/eda/cadence` 下所有已安装的 IC 版本（也可以加 `--cds-dirs /path/IC618,/path/IC231` 手动指定目录清单），以原子替换方式安全生成 `/nashome/ns503/novalab/dsh-shared/cadence-index/IC618/search.sqlite`、`.../IC231/search.sqlite` 等（不中断正在查询的同事）。
- **自动版本匹配**：以后每个同事启动 `novalab` 时，启动器会从 `site.env` 读取 `NOVOSENSE_SHARED_DIR` 并自动发现团队共享索引目录；AI 调用 `ns-cadence-search` 时，会按启动 `novalab` 时的环境变量 `$CDS_INST_DIR`（或 `which virtuoso` 路径）**自动匹配对应 IC 版本的索引**（跨目录优先精确匹配）；未检测到 IC 或未匹配到时，按配置目录优先级先选用最高优先级目录中的可用版本（例如共享目录中的最新 IC 版本），再依次回退到底座默认索引。普通终端手动检查时调用底座内完整路径：`/nashome/ns503/novalab/novalab/current/runtime/python/bin/ns-cadence-search status`。

### 6.1 同目录升级与严格检索

安装或更新 IC 后重新执行上方命令。脚本扫描安装根、版本标记和文档内容指纹，只重建变化的版本。旧格式库首次会更新。刷新期间保留普通离线查询兼容性，严格模式要求内外清单同代。已连接实例时，用 `getVersion(t)` 对照安装标签，用 `cdsGetInstPath()` 提供实际安装根。例如在个人 DSH 终端中运行以下命令。

```bash
ns-cadence-search --strict --ic-version IC261 --install-root /eda/cadence/IC261 status
ns-cadence-search --strict --ic-version IC261 --install-root /eda/cadence/IC261 search maeGetJobPolicy --kinds skill --json
```

若同一标签有多个根，增加 `--index-dir` 指定团队索引根。仅在有明确 ISR 证据时增加 `--isr ISR16` 等参数。未知补丁或冲突将被拒绝。不应从安装目录后缀或构建号推断补丁编号。

### 6.2 可选的集群环境发现

在正式发布后，由指定管理员按[集群目录与配置样例](../engineering/cluster-simulation.md)填写站点共享根下的 `simulation/site-config.json`，用 `realpath` 检查并填写共享根、slurm_bin 和 fsquota 的真实绝对路径，包括 /nashome 或软件版本目录的上级链接。单管理员模式目录 0755、文件 0644，专用共管组模式目录 2775、文件 0664，也接受管理组手工保存的 0644。无共管组时只有仿真目录属主可以发布，其他已登记管理员可查状态。先确认配置中的只读命令、集群 ID 和账号返回格式，再在选定的一台登录机上运行。

```bash
novalab cluster discover
novalab cluster status
# 已确认扩缩容、换机或其他变更后可立即采集
novalab cluster refresh
```

首次或快照满 7 天后 `discover` 才会运行调度命令。需要自动更新时，仅在这台机器的管理员 crontab 中增加一行，路径改成真实安装位置。每天调用一次只做过期判断，到期才发现。未安装计划任务也可以手动运行。跨主机不共享本地互斥锁，请使用单一发布主机。

```text
15 3 * * * /nashome/ns503/novalab/novalab/current/bin/novalab cluster discover
```

发现成功后按实测发布兼容记录、能力和策略。普通账号先用 `sim_environment` 的 `list`、`resources` 验证读取与本人额度，确认新增节点显示待验证。生产 fsched 返回格式未经本地实测，若本人权限或额度为未知，请对照接口样例接入真实输出。无需启动仿真。

---

## 7. 第六步：普通同事 3 分钟无 `sudo` 接入

每位同事只需要做一次下面 3 步（全程不需要管理员权限）：

### 7.1 把 `novalab` 加进快捷命令（二选一，看你用 bash 还是 csh/tcsh）

- **如果你用 `bash`（大多数人）**：
  ```bash
  echo 'export PATH="/nashome/ns503/novalab/novalab/current/bin:$PATH"' >> ~/.bashrc
  source ~/.bashrc
  ```
- **如果你用 `csh` / `tcsh`（EDA 机房常见）**：
  ```csh
  echo 'set path = (/nashome/ns503/novalab/novalab/current/bin $path)' >> ~/.cshrc
  source ~/.cshrc
  ```

**作用**：以后在任何目录直接敲 `novalab` 和 `novalab-firefox` 就能用，不用每次打一长串绝对路径。

### 7.2 一键启动并打开带中文输入法的内置浏览器

```bash
novalab open
```

**作用**：这一条命令会按顺序自动完成 4 件事：① 首次运行时自动初始化 `~/.novalab/` 并安装 11 个离线插件；② 自动备份原 `~/.cdsinit` 并配置 Virtuoso 自动连接钩子（如用户曾手动 `uninstall` 则尊重关闭状态）；③ 在后台启动当前账号专属端口的 NovaLab 服务；④ 弹出自带绿色 Firefox + 便携中文输入法（Rime），并自动登录你的工作台。

> **如果你是在纯 SSH 终端里操作（没有图形桌面 `DISPLAY`）**：  
> 改用 `novalab start` 启动服务，然后敲 `novalab url` 拿到登录地址，直接贴到你本机 Windows 浏览器（需通端口或 SSH 端口转发）或远程桌面里打开即可。

### 7.3 Virtuoso 自动连接钩子（已默认自动配置，按需查状态/补装/卸载）

从当前版本起，运行 `novalab init`、`novalab sync-plugins`、`novalab start`、`novalab restart` 或 `novalab open` 时会**默认自动**备份原 `~/.cdsinit` 并在末尾追加安全托管块，新开 Virtuoso 即自动连接并注册实例（老版本升级后的同事重新运行上述任一命令也会自动补齐并更新底座路径）。

仅在以下情况需要手动执行命令：

```bash
# 查看当前 ~/.cdsinit 钩子是否已生效
novalab virtuoso-hook status

# 已在旧版底座配置过、未重启 novalab，或曾卸载后想重新开启自动连接
novalab virtuoso-hook install

# 不希望自动注入 ~/.cdsinit 时干净移除（后续 init/start/open 也会保持关闭，不再自动写回）
novalab virtuoso-hook uninstall
```

> 若你在执行 `novalab open` 之前就已经打开了 Virtuoso 窗口，无需重启，让 AI 检查桌面连接后直接按提示卡片在 CIW 执行一行 `load("...novosense_bridge_autoload.il")` 即可立即接入。

---

## 8. 第七步：版本升级、一键回滚与聊天记录完整转移

### 8.1 管理员日常升级（推荐先灰度内测、确认无误再一键切全员）

升级过程中**不会丢失团队配置，也不会丢失任何人的聊天记录与速石绑定**。

#### 推荐流程：三步灰度升级（同事不动 → 管理员和内测同事试跑 → 一键全员切换）

**① 预安装新版到 `candidate`（绝不改动线上 `current` 与共享 Skill）**

```bash
unset LD_LIBRARY_PATH
./deploy-base.sh \
  --archive /nashome/ns503/novalab/incoming/novalab-base-<新版本号>.tar.gz \
  --releases-dir /nashome/ns503/novalab/novalab \
  --shared-dir /nashome/ns503/novalab/dsh-shared \
  --stage \
  --keep 5 \
  --check
```
- 此时全员的 `current` 软链依然指向旧版本，**其他同事照常工作、随时执行 `novalab restart` 或 `novalab open` 都不会误切到新版**。
- 清理旧版本时会自动同时保护 `current` 和 `candidate` 两个版本。

**② 管理员与指定内测同事试跑新版（直接复用各自历史对话和速石绑定）**

把下面这一行发给参与内测的同事即可（无需新建配置目录）：

```bash
/nashome/ns503/novalab/novalab/candidate/bin/novalab open
```
- 启动器会自动停掉当前账号的旧版进程，按底座清单同步 11 个标配插件，移除已退役的标配插件。个人自装插件、历史对话、速石绑定和工作区会保留，无需手动删除个人配置目录。
- 如果内测中途想切回旧版，直接敲平时用的正式版命令 `novalab open`（或 `novalab restart`）即可切回旧版进程，历史对话和速石绑定零损失（旧版启动器会校验旧版必需插件就位，不会主动卸载新版多装的 3 个离线插件；如需彻底还原纯净 9 插件目录，停服后删除 `~/.novalab/dsh/profiles/web` 再跑 `novalab open` 即可）。

**③ 内测确认没问题后，一键切换全员底座（`--promote`）**

```bash
unset LD_LIBRARY_PATH
./deploy-base.sh \
  --releases-dir /nashome/ns503/novalab/novalab \
  --shared-dir /nashome/ns503/novalab/dsh-shared \
  --promote \
  --sync-builtin-skills auto \
  --keep 5 \
  --check
```
- 原子把 `current` 切到刚才内测的 `candidate` 版本、同步更新内置公司 Skill、并自动移除已转正的 `candidate` 软链。
- 切换不会强杀同事正在跑的旧版进程；群里通知同事有空执行下方命令（或直接 `novalab open`）即可全部平滑切到新版：

```bash
novalab restart
```
（若希望提前强制重同步一次 11 个标配插件，也可执行 `novalab sync-plugins && novalab restart`。）

#### 备选：直接全员发布（无需内测、直接切换 `current`）

```bash
unset LD_LIBRARY_PATH
./deploy-base.sh \
  --archive /nashome/ns503/novalab/incoming/novalab-base-<新版本号>.tar.gz \
  --releases-dir /nashome/ns503/novalab/novalab \
  --shared-dir /nashome/ns503/novalab/dsh-shared \
  --sync-builtin-skills auto \
  --keep 5 \
  --check
```

### 8.2 管理员一键回滚（发现新版本有问题时 3 秒切回上一版）

```bash
# 回滚到紧邻的上一版（自动识别）
./deploy-base.sh --releases-dir /nashome/ns503/novalab/novalab --rollback --check

# 或者显式指定回滚到某个具体版本 ID（先 ls /nashome/ns503/novalab/novalab/releases 查看）
./deploy-base.sh --releases-dir /nashome/ns503/novalab/novalab --rollback <旧版本号> --check
```

**作用**：把 `current` 软链原子切回旧版本并做完整体检；同事执行 `novalab sync-plugins && novalab restart` 即回到旧版。

### 8.3 聊天记录与个人数据怎么完整转移？（换服务器 / 换目录 / 从旧版迁移）

先看清 `~/.novalab/` 里哪些该搬、哪些**不要搬**：

| 路径 | 里面存着什么 | 迁移时要不要搬？ |
|---|---|---|
| `~/.novalab/dsh/sessions/` | **全部历史对话记录、会话索引与聊天附件** | **必须搬** |
| `~/.novalab/dsh/storages/workspace.json` | 左侧栏历史工作区列表 | **建议搬** |
| `~/.novalab/dsh/storages/novosense_design_library/` | 每个工作区绑定的 `cds.lib` 记录 | **建议搬** |
| `~/.novalab/dsh/skills/` | 你自己创建的个人私有 Skill | **必须搬** |
| `~/.novalab/dsh/.credentials.yaml` | 你个人绑定的速石 API Key（`0600`） | **按需搬**（也可到新机重新填） |
| `~/.novalab/user.env` | 个人覆盖环境变量 | **建议搬** |
| `~/.novalab/dsh/profiles/` | 插件运行态与 `node_modules` 缓存 | **不要搬！**（含旧路径依赖，新机跑 `novalab init --reinit-plugins` 自动重建最干净） |
| `/tmp/novalab-<账号>/` | 临时运行态、Firefox profile、输入法缓存 | **不要搬！** |

#### 场景 1：同一账号换一台服务器迁移（最标准、最安全）

**① 在旧服务器上先停掉服务再打包（防止聊天记录写到一半损坏）**：

```bash
novalab stop
# 压缩包内含个人速石密钥与聊天记录，务必在 0700 私有目录 + umask 077 下打包，严禁写入公共 /tmp
umask 077
BACKUP_DIR="$HOME/.novalab-backup"
mkdir -m 700 -p "$BACKUP_DIR"
cd ~
tar --exclude='.novalab/dsh/profiles' \
    --exclude='.novalab/dsh/storages/dsh-context' \
    --exclude='.novalab/dsh/storages/session_projcache' \
    -czf "$BACKUP_DIR/novalab-backup-$(id -un).tar.gz" .novalab
```

**作用**：
- `novalab stop`：优雅停止旧机服务，把内存里的会话日志全部刷盘。
- `umask 077` + `$HOME/.novalab-backup`（`0700`）：确保包含 `.credentials.yaml` 和聊天记录的归档仅本人可读（`0600`），避免公共 `/tmp` 路径可预测或权限泄露风险。
- `tar --exclude=... -czf ...`：打包个人配置、全部聊天记录、个人 Skill 和工作区绑定，跳过不需要搬的插件缓存和投影缓存。

**② 通过 `scp` / `sftp` 等加密通道拷到新服务器本人私有目录并解压恢复**：

```bash
# 假设已通过 scp/sftp 传到新机的 ~/.novalab-backup/（确认权限为 0600）
novalab stop 2>/dev/null || true
umask 077
cd ~
tar -xzf "$HOME/.novalab-backup/novalab-backup-$(id -un).tar.gz"

# 锁定隐私目录和密钥文件权限（防止启动器因权限过宽拒绝读取）
chmod 700 ~/.novalab ~/.novalab/dsh
[ -f ~/.novalab/dsh/.credentials.yaml ] && chmod 600 ~/.novalab/dsh/.credentials.yaml

# 重建本机插件运行态并启动
novalab init --reinit-plugins
novalab start
```

**作用**：
- `chmod 700` / `chmod 600`：恢复安全权限（NovaLab 会严格检查密钥和个人目录不能对他人可读）。
- `novalab init --reinit-plugins`：按新服务器底座路径干净重建 `profiles/` 里的 11 个插件，不触碰刚恢复出来的 `sessions/` 和 `skills/`。

#### 场景 2：从极早期旧目录 `~/.novosense-analog-agent` 迁到新版 `~/.novalab`

```bash
novalab stop 2>/dev/null || true
mkdir -p ~/.novalab/dsh
chmod 700 ~/.novalab ~/.novalab/dsh

# 只迁核心个人资产，不迁旧 profiles
cp -a ~/.novosense-analog-agent/dsh/sessions ~/.novalab/dsh/
cp -a ~/.novosense-analog-agent/dsh/skills ~/.novalab/dsh/
cp -a ~/.novosense-analog-agent/dsh/storages ~/.novalab/dsh/
if [ -f ~/.novosense-analog-agent/dsh/.credentials.yaml ]; then
  cp -a ~/.novosense-analog-agent/dsh/.credentials.yaml ~/.novalab/dsh/
  chmod 600 ~/.novalab/dsh/.credentials.yaml
fi

novalab init --reinit-plugins
novalab start
```

#### 场景 3：迁移后聊天记录里如果提示找不到旧工作区路径怎么办？
- DSH 的会话按工作区路径归档（例如 `sessions/--home-ns503-work-projA--/`）。
- **如果新旧两台机器挂载了同一个 NFS 家目录（路径完全一样）**：直接打开网页就能无缝看到所有历史对话，什么都不用改！
- **如果换了账号名或工程目录路径变了**：历史聊天记录依然完整保存在 `dsh/sessions/` 里可以翻阅；如果想在新路径下继续使用，在网页左侧重新添加新工作区即可（老会话只读回看完全不受影响）。

---

## 9. 常用命令速查表

### 9.1 管理员部署、升级与维护

| 命令 | 作用 |
|---|---|
| `unset LD_LIBRARY_PATH` | 跑部署/Node/curl 命令前先清掉 Cadence 动态库变量，防兼容报错 |
| `./deploy-base.sh --archive <包.tar.gz> --releases-dir <发布根> --shared-dir <共享根> --stage --keep 5 --check` | 灰度预装新版到 `candidate`（不动 `current` 和共享 Skill，不影响同事） |
| `<发布根>/candidate/bin/novalab open` | 管理员/内测同事直接用本人历史数据试跑灰度新版 |
| `./deploy-base.sh --releases-dir <发布根> --shared-dir <共享根> --promote --sync-builtin-skills auto --keep 5 --check` | 内测通过后一键全员转正（原子切 `current` + 同步内置 Skill） |
| `./deploy-base.sh --archive <包.tar.gz> --releases-dir <发布根> --shared-dir <共享根> --sync-builtin-skills auto --keep 5 --check` | 首次部署或直接全员发布（不经过灰度直接切 `current`） |
| `./deploy-base.sh --releases-dir <发布根> --rollback --check` | 一键回滚到上一个版本并体检（自动跳过未转正的 `candidate`） |
| `./deploy-base.sh --releases-dir <发布根> --rollback <版本ID> --check` | 回滚到指定的历史版本 |
| `ls -la /nashome/ns503/novalab/novalab/current` | 查看当前线上生效的版本号 |
| `ls /nashome/ns503/novalab/novalab/releases` | 查看服务器上保留的全部历史版本 |
| `.../scripts/build-cadence-index.sh --output <共享根> --cache /tmp/idx-cache --python <底座python3> --all-installed` | 为服务器所有已安装 IC 版本预建离线 Cadence 文档索引 |

### 9.2 普通同事日常使用

| 命令 | 作用 |
|---|---|
| `novalab open` | **最常用**：一键启动个人服务并弹出内置绿色中文 Firefox |
| `novalab start` | 仅在后台启动个人服务（不弹窗，适合纯 SSH 场景） |
| `novalab stop` | 停止当前账号的 NovaLab 服务 |
| `novalab restart` | 重启个人服务（改完 `user.env`、`site-models.patch.yml` 或管理员重新部署后执行） |
| `novalab status` | 查看当前服务状态、监听端口和本机存活的 Virtuoso 实例（不泄露令牌） |
| `novalab url` | 查看最新登录链接（含个人登录令牌，**切勿发给他人**） |
| `novalab logs -n 100` / `novalab logs -f` | 查看最近 100 行日志 / 实时追踪个人服务日志 |
| `novalab sync-plugins` | 底座升级后同步最新 11 个标配插件到个人目录 |
| `novalab init --reinit-plugins` | 重建插件运行环境（迁机后或插件异常时使用，不删聊天记录） |
| `novalab-firefox --dsh` | 单独用内置绿色中文 Firefox 打开当前用户的 NovaLab 界面 |
| `novalab-firefox --dry-run --dsh` | 仅打印 Firefox 启动参数与隔离环境，不真正拉起浏览器（排错用） |

### 9.3 Virtuoso 与 Cadence 离线检索

| 命令 | 作用 |
|---|---|
| `novalab virtuoso-hook install` | 安装或恢复 `~/.cdsinit` 自动桥接钩子（`init/sync-plugins/start/restart/open` 默认自动配置；老环境补装或卸载后恢复时执行） |
| `novalab virtuoso-hook status` | 查看 `~/.cdsinit` 钩子安装状态、自动加载脚本路径及是否关闭自动配置 |
| `novalab virtuoso-hook uninstall` | 干净移除 `~/.cdsinit` 里的托管块，并关闭后续 `init/sync-plugins/start/restart/open` 自动写入 |
| `<BASE>/runtime/python/bin/ns-cadence-search status` | 查看当前生效的 Cadence 离线文档索引版本与可用版本列表（`novalab` 进程内已在 `PATH` 中，普通终端需用完整路径） |
| `<BASE>/runtime/python/bin/ns-cadence-search search "<关键词>" --kinds skill` | 离线毫秒级检索 Cadence SKILL 函数签名与手册（零 License） |

### 9.4 常见排错 30 秒速查

| 现象 | 排查命令 / 解决办法 |
|---|---|
| 启动时报 `glibc` / `libstdc++` / `OpenSSL` 错误 | 终端先执行 `unset LD_LIBRARY_PATH`，再重新运行 `novalab` |
| `novalab open` 提示 `无权访问图形桌面 DISPLAY` | 常见于在他人桌面里 `su` 切账号；改跑 `novalab start && novalab url`，把链接贴进已打开的 `novalab-firefox` 或本机 Windows 浏览器 |
| 网页里模型列表为空，或发消息连不上 | 跑 `novalab logs -n 80` 检查报错；按第 4.3 节使用 `read -rs` + `curl -K -` 通过标准输入测内网网关（勿把 Key 直接写进命令行参数） |
| 某模型发图片时网关报错不支持视觉 | 在 `site-models.patch.yml` 里给该模型条目加一行 `input: [text]`，然后 `novalab restart` |
| 提示端口已被占用 | 在 `~/.novalab/user.env` 指定一个空闲端口（如 `NOVOSENSE_PORT="17088"`），然后 `novalab restart` |
