---
name: ns-bug-diagnose
description: 当用户显式通过 /ns-bug-diagnose 或提交 BUG 流程请求排查异常时，按第一性原理分析问题根因并生成结构化 BUG 报告草稿，等待工程师人工确认提交。
---

# 第一性原理 BUG 诊断与提报技能

仅在用户主动调用 `/ns-bug-diagnose` 时执行。不要在日常电路设计对话中擅自触发本流程。

## 排查原则

1. **只读核查、禁止猜测**：先结合当前对话上下文，调用只读工具 `feedback_collect_diagnostics` 获取运行版本、已加载插件与最近报错日志尾部；如确需补充线索，仅使用只读方式查证，不修改用户工作区文件，也不修改任何只读 PDK 或 EDA 目录。
2. **第一性原理归因四象限**：必须区分表面现象与真实根因，并将结论归入以下四类之一：
   - `base_bug`：底座/插件代码 BUG（如前端交互异常、插件报错、子进程环境变量泄漏等）
   - `skill_prompt`：Skill 或提示词缺陷（如缺少红线约束、工具调用指导偏差导致 AI 给出错误建议）
   - `env_config`：站点或个人环境配置（如环境变量缺失、挂载目录或权限配置异常）
   - `external_eda`：外部 EDA 或集群环境（如 Virtuoso / Spectre / License / fsched 集群队列阻塞）
3. **只生成草稿、绝不越权提交**：整理完证据链与修复方向后，调用 `feedback_prepare_report` 传入 `title`、`category`、`quadrant`、`summary`、`conclusion`、`evidence` 与 `suggested_fix`。该工具只会在界面弹出确认提交框由工程师核对修改，绝不会直接写入共享反馈目录。

## 工具调用说明

- `feedback_collect_diagnostics()`：无参数，只读采集当前底座版本、系统信息、插件清单与最近日志尾部。
- `feedback_prepare_report(title, category, quadrant, summary, conclusion, evidence, suggested_fix)`：
  - `title`：一句话概括根因与现象（必填）
  - `category`：问题分类，取值为 `tool_error`、`eda_sim`、`ai_reasoning`、`skill_prompt`、`ui_ux`、`performance`、`other`（必填）
  - `quadrant`：第一性原理归因象限，取值为 `base_bug`、`skill_prompt`、`env_config`、`external_eda`（必填）
  - `summary`：用户现象与复现上下文摘要（必填）
  - `conclusion`：第一性原理根因结论（必填）
  - `evidence`：关键证据链条目数组（可选）
  - `suggested_fix`：建议修复或规避方向（可选）

调用 `feedback_prepare_report` 成功后，用简洁中文向工程师汇报根因结论，并提示在弹出的窗口中核对后点击「确认提交」。
