---
name: ns-skill-creator-lite
description: 快速把当前对话经验、排错步骤或手头笔记整理成规范的个人 Skill（含命名、人话润色、字数裁剪与脱敏检查）。日常随手沉淀优先用本技能；若要给公司级核心 Skill 跑对照评测、盲评或自动优化触发率，请改用 ns-skill-creator。
metadata:
  title: 快速创建个人 Skill（轻量版）
  category: script-util
  tier: core
---
# 快速创建个人 Skill（轻量版）

把零散的调试经验快速整理成一份**人读得舒服、AI 用得顺手、能直接过公司审核**的个人 Skill。全程大约 1 分钟即可落盘；如果要做完整 A/B 评测和触发率调优，请改用 `/ns-skill-creator`。

## 1. 先从对话里抽干货，再补问缺口

如果当前对话已经走完过一遍流程，先直接从中提取：做成了什么事、用了哪些工具/命令、踩过哪些坑、输出长什么样，然后只向工程师补问 2~3 个缺口问题确认边界：
1. 下次遇到什么具体问题或口语提问时，应该想起这个 Skill？
2. 哪些看似相关、但其实不该触发它的情况？
3. 放全局个人目录还是只放当前项目？

## 2. 存放位置与命名

- **个人全局（默认）**：`$DSH_HOME/skills/<skill-name>/SKILL.md`（通常为 `~/.novalab/dsh/skills/<skill-name>/SKILL.md`）。
- **仅当前项目用**：`<当前工作区>/.dsh/skills/<skill-name>/SKILL.md`。
- **起名一眼看懂用途**：用小写英文、数字和单连字符，建议 `动作-对象` 或 `领域-动作`（如 `my-bandgap-startup-debug`、`my-ldo-loop-check`）。**个人目录不要用 `ns-` 开头**（`ns-` 留给公司审核发布的共享 Skill）；如果要改写公司 Skill，先读原文件再另起个人名保存，不改共享目录。

## 3. 写好 Skill 的 4 条人话原则

1. **说人话，讲清“为什么”**：少贴“严禁 / 必须 / 红线 / 铁律”大字报，把背后的原因说明白（比如“先用 `pdk_netlist_gen` 拿器件行，因为手写裸 MOS 管缺 `as/ad/ps/pd` 结电容，瞬态延时会偏快”）。原因讲透了，AI 比死背规则更靠谱。
2. **写准 `description`（≤ 450 字符）**：DSH 每轮常驻菜单里只展示 `name + description`，超 500 字会被截断。前 120 字直接写出工程师常说的触发口语，并说明“什么时候该先读本技能、什么时候别用”。
3. **正文压在 6,000 字符以内**：DSH 长会话压缩时会把超过 8,192 字符的工具结果拦腰截断，正文守住 6,000 字就能全程完整不被剪断。大段参数表、长排错案例拆到同目录 `references/<topic>.md`，并在正文写明“遇到什么再读哪份”；确定性校验或重复脚本放 `scripts/`。
4. **给 1～2 个简短例子**：一个 5 行“输入 → 做法/输出”示例，往往比三段抽象规则管用得多。

## 4. Frontmatter 模板

```yaml
---
name: my-example-task
description: 写清什么提问触发本技能，以及和相近技能的边界（≤ 450 字符）。
metadata:
  title: 一句简洁中文标题
  category: sim-verify   # 可选：circuit-design / sim-verify / layout-phys / eda-tool / script-util / report-flow / other，缺省或未知归入 other
---
```

## 5. 落盘前做两项检查

1. **脱敏检查**：把 `/home/nsXXX/...` 等个人绝对路径换成 `<workspace>` 或环境变量；清掉所有密钥、Token、密码和未脱敏的项目机密代号。
2. **自动门禁检查**：用 `python3` 跑一次同底座内置的校验脚本确认零报错（无超长、无软链接、无越界路径）：
   ```bash
   python3 "<ns-skill-creator目录>/scripts/validate_skill.py" "<skill目录>" --scope personal
   ```
落盘后向工程师简明汇报：保存路径、中文标题、英文 `name`、字数自检结果，并提醒可在右侧「技能中心 → 我的私有」里预览或一键提报共享；如果时间充裕，可顺手拿 1～2 句真实提问试跑一次看看效果。
