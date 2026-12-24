# DSH 原生触发率评测与 `description` 自动调优指南

## 为什么会漏触发？
DSH 启动菜单里只放每个常驻 Skill 的 `name + description`。如果环境里已经有现成工具（比如 `spectre_run`），模型看到简单提问时可能会觉得“我自己直接调工具就搞定了”，从而跳过 Skill。好的 `description` 既要贴近工程师口语，又要写清“在做什么操作之前先读本技能”。

## 1. 构造 20 题真实评测集（10 正例 + 10 近似反例）

保存为 `trigger-eval.json`：
```json
[
  {"query": "跑一个反相器的仿真看看瞬态波形，别复用以前的电路", "should_trigger": true},
  {"query": "帮我把正在打开的 Virtuoso 原理图里 M1 的宽改成 4u", "should_trigger": false}
]
```
- **正例（8～10 条）**：覆盖不同口吻（口语、简写、带文件路径、没提技能名但明显需要本技能的场景）；
- **反例（8～10 条）**：专挑**容易混淆的近邻问题**（含相近关键词但实际该走另一个技能或直接答复），别放一眼无关的凑数题。
- 可将 `assets/eval_review.html` 中的占位符替换后用 `present` 交给工程师复核并导出最终 `eval_set.json`。

## 2. 运行 DSH 触发率评测与自动调优

所有脚本均调用本机 **`dsh --profile headless --json`**（使用当前用户的 `$DSH_HOME` 配置）。注意：完整 `run_loop.py`（20 题 × 3 次 × 5 轮）耗时较长且消耗可观 Token，在受限沙盒下也可能因无法读取模型配置或外发请求而失败——**无论全量还是小规模试跑，启动前均须先向用户说明耗时、配额与权限要求并获明确同意**；获同意后可先用小规模题集（如 6～8 题、`--runs-per-query 1 --max-iterations 2`）试跑验证：

```bash
# 单次摸底当前触发率（每题默认跑 3 次取触发比例）
python3 <skill-creator>/scripts/run_eval.py \
  --eval-set trigger-eval.json \
  --skill-path <skill目录> \
  --runs-per-query 3

# 自动 60%/40% 训练测试集循环调优（最多 5 轮，按留出测试集挑最优 description）
python3 <skill-creator>/scripts/run_loop.py \
  --eval-set trigger-eval.json \
  --skill-path <skill目录> \
  --max-iterations 5 \
  --report <out-dir>/trigger-report.html
```

注意：`description` 调优结果会强制限制在公司门禁 **≤ 450 字符** 内，避免被 DSH 500 字符菜单截断。
