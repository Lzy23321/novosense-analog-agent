# 数据图与函数

echart 的 preset 可用 line、bar、scatter、area、pie。每点有 label 和数值 value，多线用 series 数组，每项含 label 和 data。非等间距数轴可改用 option，指定数值轴和坐标对，禁止图片、链接、HTML 与脚本。
```json
{"items":[{"type":"echart","preset":"line","title":"增益 (dB) 随温度 (°C) 变化","data":[{"label":"0","value":48},{"label":"25","value":46}]}]}
```
数学曲线用 plot，每条 series 的 expr 只写含 x 的数学表达式。params 控制本地滑块。写明有效域和近似条件。
```json
{"items":[{"type":"plot","title":"RC 充电示意，时间单位 ms","xMin":0,"xMax":10,"series":[{"label":"V (V)","expr":"1-exp(-x/t)","params":[{"name":"t","min":0.1,"max":5,"value":1}]}]}]}
```
