# 连线与几何

diagram 的节点用唯一 id，边用 from 和 to 指向这些 id。可加 description 解释节点。先检查连线方向与反馈路径。
```json
{"items":[{"type":"diagram","nodes":[{"id":"a","label":"输入"},{"id":"b","label":"放大"}],"edges":[{"from":"a","to":"b"}]}]}
```
Mermaid 用 code 放纯文本语法，换行用 JSON 转义。不要附带初始化指令、交互链接、样式、图标或图片。精确几何用 svg，提供 viewBox 和可读标签，code 最多 12000 字符。
```json
{"items":[{"type":"mermaid","code":"flowchart LR\nA[输入] --> B[输出]"},{"type":"svg","code":"<svg viewBox='0 0 80 32'><path stroke='gray' d='M0 16H80'/></svg>"}]}
```
