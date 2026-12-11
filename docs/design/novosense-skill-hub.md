# NovaLab 公司级 Skill 治理与技能中心设计规格（`novosense-skill-hub`）

> 本文档固化 M3b 阶段「公司级 Skill 的创建、审核沉淀、分层管理与调用」已拍板的 11 项核心架构与前端审美决策，作为 `plugins/novosense-skill-hub` 开发与验收的唯一事实依据。

## 1. 设计目标与刻意不做（Scope）

- **核心聚焦**：企业内部 Skill 数据如何分层组织、如何借 AI 低门槛创建、如何无外网/无 Git 便捷传递与审核、如何让员工与管理员简约高效地管理。
- **明确不做**：
  - 不新增 `skill_search` / `skill_read_resource` 等额外检索工具；
  - 不修改 DSH 核心源码（零侵入上游，原生 `/` 菜单不打补丁）；
  - 不修改 `/opt/virtuoso-bridge-lite/` 本体（后续已独立审阅并本地化封装 `skills/corporate/{ns-spectre-run,ns-virtuoso-gui,ns-circuit-optimize}` 三套公司级 Skill）；
  - 不做手填新建表单、不做 Fork 按钮（99% 由 AI 通过 `ns-skill-creator-lite`（日常快速版）或 `ns-skill-creator`（完整评测版）完成）；
  - 不做复杂字符级 Diff 算法和多版本归档树（仅保留上一版 `.prev` 极简备份，等公司引入 Git 后统一接管完整版本史）。

## 2. 四层物理存储与权限边界（NFS v3 / 无 sudo / 零 Git）

| 层级 | 物理路径 | 读写权限与管理员认定 | NFS 监听策略 |
|---|---|---|---|
| **1. 公司共享层** | `$NOVOSENSE_SHARED_SKILLS_DIR`（如 `/apps/ai_studio/dsh/skills/`）+ 插件自带基线兜底 | 全员只读 `a+rX`；**公司管理员**由 `NOVOSENSE_ADMIN_USERS` + OS 目录写权限双重校验 | 独立 `SkillProvider`，关闭 OS watcher（`watch: false`），轻量检测清单版本触发 `control.invalidate()` |
| **2. 项目共享层** | `/home/project/<产品线>/<PROJ>/skills/`（从个人工作区 `.../user/<USER>` 自动向上识别） | 项目全员只读；**项目管理员**以当前 Linux 账号对 `<PROJ>/skills/` 的 OS 写权限为唯一真相 | 关闭 OS watcher；目录不存在时静默隐藏、零轮询、不弹提示 |
| **3. 当前工作区个人** | `<当前工作区>/.dsh/skills/`（如 `.../user/ns503/.dsh/skills/`） | 个人私有读写（单条停用移至 `.dsh/skills-disabled/`） | Web preset 配置 `watchPollIntervalMs: 1000` 消除 100ms 缺失目录轮询 |
| **4. 全局个人私有** | `$DSH_HOME/skills/`（`0700`） | 个人私有读写（单条停用移至 `$DSH_HOME/skills-disabled/`） | 初始化预建空目录 + `watchPollIntervalMs: 1000` |

### 命名空间与目录结构
- **严格隔离**：`ns-` 前缀仅公司共享层保留；项目层与个人层均禁止抢占 `ns-` 前缀或覆盖公司 Skill。
- **公司共享层目录结构**：
  ```text
  <shared-skills>/
  ├── registry.json            # 清单：name, title, category, tier, version, author, reviewedBy, updatedAt
  ├── current/
  │   ├── ns-index/SKILL.md    # 后端发布/变更时自动生成的公司技能总目录
  │   └── ns-*/                # SKILL.md + references/ + scripts/
  └── backup/
      └── <name>.prev/         # 覆盖发布前自动保留的上一版极简备份，支持一键恢复
  ```
- **提报暂存区**：
  - 公司提报：`$NOVOSENSE_SKILL_SUBMISSIONS_DIR/<user>/<target>@<ts>/`（无配置时回退 `<shared-skills>/../skills-submissions/<user>/`）
  - 项目提报：`<PROJ>/skills-submissions/<user>/<target>@<ts>/`
  - 每条提报含 `submission.json`（提交人、目标层、目标名、分类、变更说明、Linter 结果、审核状态 `pending|approved|rejected`、退回意见）和 `payload/` 快照；无共享写目录时支持 `.novosense-skill.tgz` 离线导出/导入兜底。

## 3. 三层渐进式披露与 AI 调用机制（零新增工具）

- **L1 菜单层（YAML Frontmatter）**：`name`（唯一英文小写连字符 ID）+ `description`（硬门禁 **≤ 450 字符**，防 DSH 500 截断）+ `metadata.title`（可选中文展示标题，零冲突）+ `metadata.category`（6 大模拟 IC 分类）。
- **L2 入口层（`SKILL.md` 正文）**：硬门禁 **≤ 6,000 字符**（确保含包装远低于 DSH 压缩裁剪器 8,192 码点红线），写清适用前提、骨架步骤与 L3 参考导航表。
- **L3 深度参考与脚本（`references/`、`scripts/`）**：无硬性字数拦截（单文件超 8,000 字仅温和提示建议拆小或分段读）；严禁 `../` 越界引用、软链接和二进制可执行文件。
- **四层对 AI 的加载分工**：
  - **公司共享层**：分「常驻入口（`tier: core`，`modelInvocable: true`，含 `ns-index`、`ns-skill-creator-lite` 与高频默认技能；完整评测版 `ns-skill-creator` 归入 `tier: catalog`）」和「总目录按需（`tier: catalog`，`disable-model-invocation: true`，不占 AI 启动列表但人仍可 `/name` 手动调）」。后端自动将所有按需项的名称、简介、**只读绝对路径**写入 `ns-index/SKILL.md`，AI 读完 `ns-index` 后用原生 `read()` 按需读取。
  - **项目共享层**：首版默认全部 `modelInvocable: true` 直接对当前项目会话 AI 可见（不做二级总目录）。
  - **当前工作区个人 & 全局个人私有**：保持 DSH 原生全常驻，单条可停用。

## 4. 审核、安全与个人启停

- **单条启停开关**：逐条独立控制，仅影响本人当前环境。公司/项目层停用记录在个人 `$DSH_HOME/novosense-skill-prefs.json` 并由 Provider 过滤；个人私有层停用原子移至 `skills-disabled/`（工作区私有移至 `.dsh/skills-disabled/`），随时一键恢复。
- **脚本安全门禁**：允许纯文本脚本（`.py`/`.sh`/`.il`/`.tcl`/`.ocn`/`.js`/`.mjs`），硬禁二进制可执行文件与越界软链；审核台将脚本文件置顶高亮展示全文，需管理员人工核对后再批准发布。
- **原地状态追踪**：员工提报后，在「我的私有」原卡片上直接显示状态徽章（`待项目审核`/`待公司审核`/`已收录`/`已退回`），退回时在详情页顶部清晰展示管理员退回意见。

## 5. 前端界面与审美规范

- **挂点**：
  1. `DSH-better-sidebar` 新增「技能中心」Tab（顶层 3 员工 Tab：`公司共享` / `项目共享` / `我的私有`，管理员额外显示 `审核台`；未启用项目目录时静默隐藏「项目共享」）。
  2. `conversation.input.left` 新增极简按钮「创建 Skill」（与 M2「引用电路」并排，点完自动向输入框填充 `/ns-skill-creator-lite ...` 引导句）。
- **列表分组清晰**：公司共享分「默认对 AI 可见（常驻入口）」与「收录在公司总目录（按需调用）」双分区；我的私有分「当前工作区私有」与「全局个人私有」双分区。
- **中英文标题**：有 `metadata.title` 时主标题显示中文、副标等宽显示 `/name`；无则平滑降级直接显示 `name`。
- **样式红线**：纯 `--dsw-alias-*` + `color-mix()` / `light-dark()` + `nsh-` 前缀，零硬编码色值、零外部 UI 库、兼容 Firefox ESR 140 与 390px 窄屏。
