---
name: genui
description: 在对话涉及交互图表、工程明细表、滑块曲线、三维版图示意、流程图、结构化表单，或其他适合用可视化卡片/图表辅助解释比纯文字更直观的场景时，主动用 dsh-ui 在对话中呈现。简单问答和只需源码时跳过。
---

# 对话里的工程图形

先判断用户是否需要操作、比较或读图。简单结论直接用文字。按任务只读下表对应的一页，避免一次加载全部参考。

| 需求 | 参考 |
|---|---|
| 表格、指标、图片对照 | [tables-and-stats](references/tables-and-stats.md) |
| ECharts、函数与滑块 | [charts-and-plots](references/charts-and-plots.md) |
| 拓扑、流程、矢量图 | [diagrams-and-svg](references/diagrams-and-svg.md) |
| 立体版图、器件结构 | [scene3d](references/scene3d.md) |
| 参数、选择与提交 | [forms-and-actions](references/forms-and-actions.md) |
| 自定义静态布局、提示和状态 | [visual-and-layout](references/visual-and-layout.md) |
| 步骤、时间线、甘特图、目录与差异 | [engineering](references/engineering.md) |

输出一个独立的 dsh-ui 代码围栏，正文为严格 JSON 对象，根字段 items 是节点数组。示例中的数值仅作说明。沿用对话语言，标明单位、数据来源、假设和缺失值。不要声称示意图通过了仿真或版图验证。

```dsh-ui
{"items":[{"type":"stat","label":"示例电压","value":"1.8 V"}]}
```

含表格、至少三个节点或结构复杂时，先把完整 JSON 字符串作为 spec 传给 validate_dsh_ui，按诊断修正。通过后逐字使用 validated_json。每块不超过 200 个节点、8 层嵌套。长说明放在围栏外。禁止外部资源、脚本和索取密钥。若无法表达，改用文字或源码。
