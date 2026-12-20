# 静态布局

优先使用 row 的 wrap 和 col 的 items。grid 用 cols 指定列数。badge 用 label，callout 用 content 和 tone，避免只靠颜色表示状态。
```json
{"items":[{"type":"badge","label":"待复核"},{"type":"callout","tone":"warning","content":"缺少高温角数据"}]}
```
visual 的 html 只放被动 HTML 片段，不超过 12000 字符。可用常规文字、表格、details、summary、简单内联样式和基础矢量图形。禁用脚本、外链、样式表、事件、表单和资源加载。
```json
{"items":[{"type":"visual","html":"<details><summary>测试条件</summary><p>室温，典型工艺角</p></details>"}]}
```
