# 模型能力与效率横向对比题库（Model Bench）

本目录独立于主工程验收题库（`docs/evals/cases.json`），专门用于**不同大模型在同等工具与环境下**的模拟电路能力、耗时与 Token 效率横向对比，不阻塞日常工具/Skill 工程门禁。

## 运行方式

```bash
node scripts/eval-agent.mjs --cases docs/evals/model-bench/cases.json --mode with-skill --models <provider/model>
```
