# 参数与明细

每行与 columns 等长，最多 50 行、12 列。数值保留为数字，单位写在列头。wrap 控制换行，export 启用导出。stat 的 value 是带单位的字符串，spark 可放趋势数列。
```json
{"items":[{"type":"stat","label":"峰值","value":"12 mA","spark":[4,9,12]},{"type":"table","columns":["工艺角","电流 (mA)"],"rows":[["TT",9],["FF",12]],"wrap":true,"export":true}]}
```
两图对照用 compare，before 与 after 各含 label、src 和 alt。mode 取 side、stack 或 slider。src 只接受内嵌的 PNG、JPEG、GIF 或 WebP base64 数据。没有可用图片时用表格。
