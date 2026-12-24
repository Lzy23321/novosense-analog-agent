# DSH 对照实验、盲评与离线审阅循环指南

所有评测临时文件统一放在当前用户外置仿真热盘，避免污染工程工作区与 OA 设计库：
`$NOVOSENSE_SIM_SCRATCH/skill-evals/<skill-name>/iteration-<N>/`（若未配置 `NOVOSENSE_SIM_SCRATCH`，改用 `$VB_REMOTE_SCRATCH_ROOT/skill-evals/...` 或外置临时目录，勿硬编码 `/var/tmp/novalab-<user>`）。

## 1. 准备测试题（`evals/evals.json`）

造 2～3 个贴近模拟工程师日常口语的真实提问（不要写空泛的“测试一下这个技能”），让用户先确认是否贴切。每题先填 `id`、`prompt`、`expected_output`、`files`；客观断言 `assertions` 可以在并行试跑期间补写。

## 2. 用 DSH 原生 `subagent` 并行跑对照

同一轮里同时拉起「带 Skill」和「基线」子代理：
- 新建 Skill：基线为不加载该 Skill（`without_skill`）；
- 改进已有 Skill：先快照旧版，基线指向旧版（`old_skill`）。
- 每个子代理把输出保存到 `<eval-dir>/eval-<id>/{with_skill,without_skill}/outputs/`，并在完成后把耗时和 Token 写入同级的 `timing.json`（字段见 `schemas.md`）。

## 3. 打分、汇总与离线审阅页

1. **自动打分**：按 `agents/grader.md` 核验每条断言（含模拟 IC 真值核验）并写 `grading.json`。
2. **盲测复盘（可选）**：对两版输出胜负拿不准时，按 `agents/comparator.md` 匿名 A/B 打分，再按 `agents/analyzer.md` 揭盲找原因。
3. **汇总指标**：
   ```bash
   python3 <skill-creator>/scripts/aggregate_benchmark.py <workspace>/iteration-1 --skill-name <name>
   ```
4. **生成离线单文件 HTML 审阅页（公司服务器推荐 `--static`，不占端口）**：
   ```bash
   python3 <skill-creator>/eval-viewer/generate_review.py \
     <workspace>/iteration-1 \
     --skill-name <name> \
     --benchmark <workspace>/iteration-1/benchmark.json \
     --static <workspace>/iteration-1/review.html
   ```
   再用 DSH 原生 `present` 工具把 `review.html` 呈递给工程师在内置 Firefox 打开查看并导出 `feedback.json`。

## 4. 泛化改稿

读完 `feedback.json` 和 `benchmark.json` 后，重点修两类问题：
- 人类明确不满意的输出；
- `with_skill` 反而比基线更慢、更费 Token 或多走了弯路的步骤（通常是指令写太繁琐或要求过度工程化）。
改完进 `iteration-<N+1>/` 复测，直到结果稳定满意。
