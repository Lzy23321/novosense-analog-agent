# 参数采集

直接把控件放在 items 中。input、textarea、slider、select 和 segmented-control 用唯一 id，checkbox 用 group。用 choices 展示含 label 和 hint 的候选项。只需本地操作就省略 action。需要继续对话时，用一个 submit 汇总参数，清楚注明发送内容。避免在每次调整时自动发送。
```json
{"items":[{"type":"segmented-control","id":"corner","options":["TT","SS","FF"],"value":"TT"},{"type":"checkbox","group":"outputs","label":"输出波形"},{"type":"submit","label":"发送分析选项","action":"review_options"}]}
```
提交只提供选择信息。执行耗时任务或更改工程前仍需按用户要求确认范围。
