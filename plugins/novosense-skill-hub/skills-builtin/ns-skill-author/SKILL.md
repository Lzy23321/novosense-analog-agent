---
name: ns-skill-author
description: 当工程师希望把当前对话经验、调试步骤或现成笔记创建、改写或整理为规范的个人 Skill（含中文标题、字数裁剪与脱敏）时使用本技能。
metadata:
  title: 创建与整理个人 Skill
  category: script-util
  tier: core
---
# 纳芯智研个人 Skill 创建与整理规范

按以下步骤帮工程师把零散经验沉淀为高质量、符合公司门禁的 Skill。

## 1. 明确存放位置与命名
- **默认写入全局个人目录**：`$DSH_HOME/skills/<skill-name>/SKILL.md`（通常为 `~/.novosense-analog-agent/dsh/skills/<skill-name>/SKILL.md`）。
- **仅当前项目专用时**：写入 `<当前工作区>/.dsh/skills/<skill-name>/SKILL.md`。
- **命名规则**：
  - `name` 必须为小写英文字母、数字与单连字符（如 `my-bandgap-cold-start`）；
  - **严禁使用 `ns-` 前缀**（`ns-` 为公司审核发布层保留前缀）；
  - 如工程师想基于某个公司/项目 Skill 做个人改写，先读取原文件，再另起个人名（如 `my-<原名去前缀>`）写入个人目录，绝不修改只读共享层。

## 2. 必须遵守的三层渐进式披露红线
1. **YAML Frontmatter（L1 菜单层）**：
   - `name`：唯一英文连字符 ID；
   - `description`：**必须 ≤ 450 字符**（避免触发 DSH 500 字符截断），前 120 字直接写清适用场景与触发关键词；
   - `metadata.title`：写一句简洁中文展示标题（如「带隙基准低温启动排查」）；
   - `metadata.category`：从 6 大模拟 IC 分类中选 1 个：`sim-verify`（仿真与验证）、`circuit-design`（电路设计）、`eda-tool`（EDA 工具）、`layout-phys`（版图物理）、`report-flow`（报告规范）、`script-util`（脚本效率）。
2. **`SKILL.md` 正文（L2 入口骨架）**：
   - **必须 ≤ 6,000 字符**（避免长会话 80% 压缩时触发 8,192 码点拦腰截断）；
   - 结构精简为：适用前提 → 标准步骤骨架 → 配套参考导航表（如有）→ 常见坑/红线。
3. **配套资料与脚本（L3 按需层）**：
   - 超过 6,000 字的细节、参数表、排错案例拆到同目录 `references/<topic>.md`，并在 `SKILL.md` 用相对路径写明“遇到什么问题读哪份文件”；
   - 禁止引用 `../` 树外路径、禁止创建符号链接、禁止放入二进制可执行文件；
   - 如有辅助脚本放入 `scripts/`（仅纯文本脚本如 `.py`/`.sh`/`.il`），并写明输入输出与无破坏性说明。

## 3. 写盘前自动脱敏检查
- 移除个人家目录绝对路径（如 `/home/nsXXX/...` 改为占位符 `<workspace>`）；
- 移除任何 API Key、令牌、密码或未脱敏的内部机密项目代号；
- 写完后向工程师简要汇报：保存路径、中文标题、英文 `name`、字数自检结果，并提示可在右侧「技能中心 → 我的私有」中预览或提报共享。
