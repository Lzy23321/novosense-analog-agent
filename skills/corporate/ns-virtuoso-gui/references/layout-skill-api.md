# 版图操作参考

## 创建与修改版图的用法

```python
from virtuoso_bridge.virtuoso.layout import (
    layout_create_rect as rect,
    layout_create_path as path,
    layout_create_label as label,
    layout_create_polygon as polygon,
    layout_create_param_inst as inst,
    layout_create_via_by_name as via,
    layout_create_simple_mosaic as mosaic,
)

with client.layout.modify(lib, cell) as lay:
    lay.add(rect("M1", "drawing", 0, 0, 1, 0.5))
    lay.add(path("M2", "drawing", [(0, 0), (1, 0)], 0.1))
    lay.add(label("M1", "pin", 0.5, 0.25, "VDD", "centerCenter", "R0", "roman", 0.1))
    lay.add(polygon("M3", "drawing", [(0, 0), (1, 0), (1, 1), (0.5, 1.5)]))
    lay.add(inst("tsmcN28", "nch_ulvt_mac", "layout", "M0", 0, 0, "R0"))
    lay.add(via("M1_M2", 0.5, 0.25))
    lay.add(mosaic("tsmcN28", "nch_ulvt_mac", rows=2, cols=4,
                   row_pitch=0.5, col_pitch=1.0))
```

- `client.layout.create(...)`：新建版图（会覆盖已有内容）
- `client.layout.modify(...)`：向现有版图追加内容

## 读取与查询

```python
from virtuoso_bridge.virtuoso.layout import layout_read_geometry, layout_list_shapes, layout_read_summary

r = client.execute_skill(layout_read_geometry(lib, cell))
r = client.execute_skill(layout_list_shapes())
r = client.execute_skill(layout_read_summary(lib, cell))
```

## 控制操作

```python
from virtuoso_bridge.virtuoso.layout import (
    layout_fit_view, layout_show_only_layers, layout_highlight_net,
    clear_current_layout, layout_clear_routing,
    layout_delete_shapes_on_layer, layout_delete_cell,
)

client.execute_skill(layout_fit_view())
client.execute_skill(layout_show_only_layers([("M1", "drawing"), ("M2", "drawing")]))
client.execute_skill(layout_highlight_net("VDD"))
client.execute_skill(clear_current_layout())
client.execute_skill(layout_delete_shapes_on_layer("M3", "drawing"))
client.execute_skill(layout_delete_cell(lib, cell))
```

## 使用提示

- **先读几何数据，再布线**：用 `layout_read_geometry()` 获取实际坐标，不要根据标签位置猜测。
- **大批量编辑**：第一批用 `create()`，后续各批用 `modify()`。
- **过孔名称**：不确定时，通过 `execute_skill()` 查询 `techGetTechFile(cv)~>viaDefs`。
- **阵列节距**：按相邻实例原点之间的距离计算。用实测的包围框推算，注意与边缘间距区分。
- **金属上的标签**：将标签锚点直接放在金属图形上，不要放在旁边。
- **编辑后截图**：目视核对几何图形，不能只看坐标。

## 显示细节层级（LoD）容易踩的坑

Cadence 版图查看器会略去显示尺寸低于屏幕像素阈值（约 3 px）的图形。大型单元缩放至全图时，**小矩形可能完全看不见**，即便它们实际存在于版图中。

**诊断现象：** 磁盘中有数据，画布却是空白的。
```scheme
; this should report a non-empty bbox and shape count
let((cv) cv = dbOpenCellViewByType(LIB CELL "layout" "maskLayout" "r")
  sprintf(nil "shapes=%d bb=%L sample=%L"
          length(cv~>shapes) cv~>bBox (car(cv~>shapes))~>bBox))
```
如果查得到图形，但 GUI 中一片空白，就是 LoD 剔除了这些图形。

**处理办法：**
- **放大视图**：放大当前显示的版图区域，直到每个图形在屏幕上至少占 3 个像素。例如，600 px 宽的画布显示 200 μm 时，每微米约占 3 px，1 μm 的矩形就能正常显示。同一画布显示 700 μm 时（约 1 μm/px），2 μm 的矩形就在显示阈值附近。
- **调整窗口大小**：同样显示 700 μm 的区域，画布从 600 px 加宽到 1700 px 后，2 μm 宽的矩形会从约 1.7 px 增至约 4.9 px。缩得太远时小图形肉眼难辨，可用 `hiZoomIn` 放大检查。
- **`envSetVal("layout" "drawTinyObjects" 'boolean t)`**：关闭 LoD 剔除。重绘速度会下降，但所有图形都会画出来。
- **用导出图代替截图**：打印输出所用的渲染器（`lePlotImage`、`axlSaveDisplayResource`）会绕过 LoD，绘出所有尺寸的图形。

**用大矩形做对照**：怀疑是 LoD 时，在相同的层和用途上放一个 200 μm × 200 μm 的矩形，截图检查是否只有这个大矩形可见、小图形仍然看不到。我们用这个方法确认了 AP-drawing 显示正常，被剔除的只有那些 2 μm 的小颗粒。

## 另请参阅

- `layout-python-api.md` — Python API 参考
