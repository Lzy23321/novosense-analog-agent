---
name: ns-skill-creator
description: 面向管理员与进阶作者的完整版 Skill 深度创作、A/B 对照评测、盲评迭代与触发率调优工作流。仅在打造公司级核心 Skill、系统排查漏触发/效果差或跑量化基准时使用；普通工程师日常沉淀个人 Skill 请直接用轻量的 ns-skill-creator-lite。
metadata:
  title: Skill 深度创作与评测优化（完整版）
  category: script-util
  tier: catalog
---
# Skill 深度创作与评测优化（DSH 完整版）

本技能把“写 Skill → 跑对照实验 → 量化打分与盲评 → 人类审阅改稿 → 自动优化触发率 → 合规校验”做成完整闭环，全程基于 DSH 原生能力运行。

如果只是随手沉淀一条个人小经验，直接用轻量的 `/ns-skill-creator-lite` 更省事。

## 1. 全流程总览（按需切入任意阶段）

1. **明确意图与边界**：从当前对话或用户描述里定清“解决什么问题、怎么判断做好了、什么时候触发、什么时候别触发”。
2. **起草或改写 Skill**：按人话写作原则与三层渐进式披露完成 `SKILL.md`（正文 ≤ 6,000 字符，防 DSH 压缩 8,192 截断；`description` ≤ 450 字符），细节拆 `references/`，确定性逻辑放 `scripts/`。
3. **造 2～3 个真实提问并跑对照实验**：用 DSH 原生 `subagent` 并行跑“带 Skill”与“基线（无 Skill 或旧版）”，评测工作区统一放在 `$NOVOSENSE_SIM_SCRATCH/skill-evals/<skill-name>/`（未设置时放 `$VB_REMOTE_SCRATCH_ROOT/skill-evals/<skill-name>/` 或独立临时目录），绝不污染工程工作区。
4. **双维度验收（自动打分 + 人工审阅页）**：
   - 派发 `agents/grader.md`（带模拟 IC 真值核验）逐题打分，必要时派发 `agents/comparator.md` 盲测 A/B、`agents/analyzer.md` 揭盲复盘；
   - 运行 `scripts/aggregate_benchmark.py` 汇总通过率、耗时、Token 与峰值上下文；
   - 运行 `eval-viewer/generate_review.py --static <out.html>` 生成离线单文件交互审阅页，并用 DSH 原生 `present` 交付给工程师查看。
5. **泛化改稿迭代**：结合工程师反馈和量化短板修改 Skill，注意把问题提炼成通用规律，不要为了某一道测试题写死特判。
6. **触发率自动优化（按需，须先获用户确认）**：构造 20 条真人口语提问（10 正例 + 10 近似反例），用 `scripts/run_loop.py` 调 `dsh --profile headless --json` 自动迭代优化 `description` 并出报告。完整 5 轮约消耗几十～数百次模型调用且需非受限模型访问权限，切勿未经用户同意擅自启动。

## 2. 写好 Skill 的核心心法

- **讲清原因，别贴口号**：把“为什么这样做”说透（例如“为什么先调 `pdk_netlist_gen` 而不是手写 MOS 管”），少堆“严禁 / 铁律 / 红线 / 纪律”这类生硬词。
- **把关键入口放前 80 行**：前几屏直接交代适用场景、默认路由和核心步骤；长表和长尾报错下沉到 `references/` 并写明“遇到什么再读哪份”。
- **给简短真实例子**：展示 1～2 个“输入 → 期望做法/输出”小片段，能显著减少模型自由发挥走偏。
- **名字自解释**：用 `ns-<领域>-<动作>`（如 `ns-spectre-run`、`ns-virtuoso-gui`），个人 Skill 用 `my-<用途>` 且不带 `ns-` 前缀。
- **防模型跳过 Skill**：如果环境里已经暴露了现成工具（如 `spectre_run`），模型容易觉得“我直接调工具就行”而跳过 Skill——要在 `description` 里明确写出“在写网表或调用某工具前先读本技能”。

## 3. 落盘前必跑校验

```bash
python3 <本技能目录>/scripts/validate_skill.py <目标skill目录> --scope personal   # 个人 Skill
python3 <本技能目录>/scripts/validate_skill.py <目标skill目录> --scope corporate  # 公司 Skill
```

校验通过后，个人 Skill 存至 `$DSH_HOME/skills/<name>/`（默认 `~/.novalab/dsh/skills/<name>/`）或 `<workspace>/.dsh/skills/<name>/`；公司 Skill 经管理员审核后入库。

## 4. 配套文档、评审角色与脚本索引（按需读取）

| 场景 | 路径 |
|---|---|
| 跑 `subagent` 对照实验、打分、汇总与离线 HTML 审阅页完整步骤 | [references/eval-loop.md](references/eval-loop.md) |
| 构造 20 题口语评测集、用 `dsh headless` 自动优化 `description` 触发率 | [references/trigger-opt.md](references/trigger-opt.md) |
| 全流程 JSON 数据格式（`evals.json` / `grading.json` / `benchmark.json` 等） | [references/schemas.md](references/schemas.md) |
| 打分员子代理提示词（含模拟 IC 仿真/PDK 真值核验） | [agents/grader.md](agents/grader.md) |
| 盲测裁判子代理提示词（匿名 A/B 评分） | [agents/comparator.md](agents/comparator.md) |
| 复盘分析师子代理提示词（揭盲归因与改稿建议） | [agents/analyzer.md](agents/analyzer.md) |
| 公司门禁 + 脱敏校验器 | [scripts/validate_skill.py](scripts/validate_skill.py) |
| 量化基准汇总（通过率 / 耗时 / Token） | [scripts/aggregate_benchmark.py](scripts/aggregate_benchmark.py) |
| DSH 触发率评测与自动调优闭环 | [scripts/run_eval.py](scripts/run_eval.py) · [scripts/run_loop.py](scripts/run_loop.py) · [scripts/generate_report.py](scripts/generate_report.py) |
| 离线单文件交互审阅页生成器 | [eval-viewer/generate_review.py](eval-viewer/generate_review.py) |
