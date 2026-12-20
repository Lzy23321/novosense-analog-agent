# 版图与堆叠示意

内置 Three.js 支持拖动旋转和滚轮缩放。用 1 至 5 个几何体表达关键层，shape 取 box、cylinder、sphere、cone、torus。box 的 size 为宽、高、深，position 是中心坐标，rotation 用弧度。用统一比例，若纵向夸张须说明。只用纯色，注明层名与各轴方向。
```json
{"items":[{"type":"scene3d","title":"双层金属与过孔示意，Y 轴向上","ambient":1,"meshes":[{"shape":"box","size":[3,0.15,1],"position":[0,-0.4,0],"color":"#4876bc"},{"shape":"cylinder","size":[0.2,0.8,0.2],"color":"#bea665"},{"shape":"box","size":[1,0.15,3],"position":[0,0.4,0],"color":"#bc7748"}]}]}
```
图形仅帮助理解相对关系。另列电气连接依据和需核对的 DRC、LVS 项。无法使用 WebGL 时提供层表。
