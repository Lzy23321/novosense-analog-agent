# 流程与工程变更

steps 用 steps 数组标注当前流程，timeline 用 items 和 time 回顾实际发生的事件。gantt 的每行给出 label、start、end，时间格式一致。
```json
{"items":[{"type":"steps","steps":[{"title":"网表"},{"title":"仿真"}],"current":1},{"type":"timeline","items":[{"time":"09:00","title":"启动"}]},{"type":"gantt","rows":[{"label":"检查","start":"09:00","end":"09:30"}]}]}
```
目录用 file-tree，子节点写 children。diff 的 diffs 数组每项含 path、oldText、newText。避免在对话中显示凭证或无关文件内容。
```json
{"items":[{"type":"file-tree","items":[{"name":"input.scs"}]},{"type":"diff","diffs":[{"path":"input.scs","oldText":"R=1k","newText":"R=2k"}]}]}
```
