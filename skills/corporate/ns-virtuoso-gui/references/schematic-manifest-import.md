# 精确坐标原理图清单导入（Exact-coordinate Schematic Manifest Import）

当外部编辑器或生成器已经明确知道预期的器件摆放位置与走线几何形状时，请使用此工作流（本机直接使用 `python3` 运行，传入本机文件路径）。它与 `SchematicPlanner` 形成互补：规划器负责套用一组模拟电路摆放规则，而清单导入（manifest import）则原样保留源坐标与显式走线路径。

## 公开 API

```python
result = client.schematic.import_manifest(
    "source.json",
    "process-map.json",
    processes=["pdk180", "pdk28"],  # 省略表示全部工艺
    cells=["ota", "comparator"],    # 省略表示全部单元
    verify=True,
    validate_masters=True,
    overwrite=False,                 # 默认拒绝覆盖已存在的目标
)

pngs = client.schematic.capture_import_result(
    result,
    "output/schematic-evidence",
    margin=0.75,
)
```

上述参数既可以是本机文件路径，也可以是已加载的 Python 字典。如需离线转换与单元测试，可直接用本机 `python3` 调用：

```python
from virtuoso_bridge.virtuoso.schematic import plan_manifest_circuit

prepared, layout = plan_manifest_circuit(source_circuit, process_map, "pdk180")
assert layout["geometryAudit"]["afterViolationCount"] == 0
```

## 源清单契约（Source contract）

顶层对象包含 `circuits`。每个电路对象包含：

- `cellName`、`instances`、`ports` 与 `nets`；
- `sourceGeometry.bounds`；
- 精确的 `portOccurrences`、`junctions`、`routes` 与 `contacts`；
- 可选的 `localBulkLabels`、`localBulkShorts` 与 `annotationStubs`。

每个实例都有稳定的 `id` 和 `reference`、`deviceClass`（以及可选的 `kind`）、`sourcePosition`、`sourceTransform`、端口 `nodes`，以及可选的 `sourceParameters`。走线（route）和接触点（contact）的端点会引用实例 ID、端口出现（port occurrence）ID 或节点（junction）ID，并携带各自的原始 `sourcePoint`。

坐标遵循源编辑器约定：x 轴向右递增，y 轴向下递增。转换器会自动为 Virtuoso 翻转 y 轴。源旋转角度必须是 90 度的整数倍，镜像取值为 `none`、`horizontal`、`vertical` 或 `both`。

完整的 JSON 结构示例可对照上游示例 `examples/01_virtuoso/schematic_manifest/source.example.json`。

导入前预检（preflight）非常严格：schema 必须是受支持的 v1 标识符；电路、实例、走线、接触点、端口出现与节点的 ID 必须全局唯一；坐标必须是有限数值；旋转角度必须是 90° 的精确整数倍；并且每一个网络、引脚与端点引用都必须无歧义地解析。多个选择项不得映射到同一个目标库/单元名。

## 工艺映射表契约（Process-map contract）

必填的全局字段：

- `gridUnit`：目标原理图数据库/格点单位（以用户单位计）；
- `sourceScaleInGridUnits`：源坐标到目标格点的缩放比例；
- `originInGridUnits`：目标 x/y 原点平移量；
- `localLabelStubInGridUnits`：局部衬底标签的短线长度；以及
- `processes`：按名称索引的 PDK 映射配置。

每个工艺项包含 `outputLibrary` 和器件映射。单条器件映射包含目标 `library`、`cell`、可选的 `view`、`pinMap`、`pinOffsets`，以及可选的 `parameterMap` / `parameterOverrides`。其中 `pinOffsets` 是目标符号各端口中心相对符号原点的偏移量（以格点单位计）。导入流程会先探测本机 Virtuoso 库中真实的 master 符号，如果探测到的坐标与映射表不一致，会在修改任何内容前直接报错退出。

系统不会补充任何通用的 MOS 管默认尺寸。既未出现在 `sourceParameters` 也未出现在 `parameterOverrides` 中的参数，将保持目标 master 的默认值。CDF 回调会在清理保护机制下执行；回调失败会中止暂存（staging）构建，且回读校验会拒绝被 PDK 擅自改写的参数值。

切勿猜测 PDK 的单元名、端口名、引脚偏移或 CDF 参数。务必检查本机库中真实的符号和 CDF；当 PDK 许可协议禁止再分发时，请将生成的工艺映射表妥善私有保存。

## 确定性行为（Deterministic behavior）

对于每一条水平或垂直的源线段，转换器都会在目标端点之间建立精确的坐标相等约束。它对每个连通的轴向分量求解一个最接近直接缩放源坐标的确定性平移量；若存在相互矛盾的相等约束则会直接报错。斜线（diagonal edges）保留原有方向并直接绘制。

目标符号的引脚偏移可能与源符号不同。因此器件实例原点会按需平移，同时保持源端点之间的相对关系严格精确。只有当这种 PDK 适配导致某条走线意外穿过无关器件的端口时，才会添加一个确定性的折线绕行（dogleg）。

在执行原生创建之前，导入器会读取目标库的原理图数据库分辨率（database resolution）。器件原点、走线和端口会一起按该分辨率量化；若出现无法精确表示的 master 偏移或坍缩为零长度的线段，导入器会直接拒绝。严格的摆放回读校验也基于同一套可表示坐标。

显式标记为 `power-rail` 的走线可以包含超出最后一个电气连接点的视觉延长尾段（visual overhang）。只有满足“单段直线、一端为未被其他对象引用的 `route-anchor`、另一端存在有效电气连接”的尾段，才符合仅显示（display-only）转换条件。凡是涉及引脚、端口、标签、接触点、重叠或存在歧义的交叉，均不允许转换。符合条件的尾段会在 `annotate/drawing` 图层上保留其原始几何形状，不绑定任何电气网络。`displayOnlyRails` 会记录这些图形；原生回读会校验它们的标识、坐标、图层以及确实未绑定电气连接。信号线与有歧义的尾段一律保持电气属性，且不会压制正常的 `schCheck` 警告。

整个工作流会创建命名网络、绑定器件端口，并绘制所有声明的走线。`schCheck` 具有最终权威性：如果 Cadence 将断开的几何图形拆分成不同网络或报出错误，导入会直接失败，而不会强行执行 OA 网络合并。系统支持同名的重复顶层端口，并统一按 `inputOutput` 创建，以兼容显式飞线与局部标签。

目标 cellview 绝不会被原地直接修改。导入器会先构建一个唯一命名的暂存（staging）单元，对其执行两次 check/save/read，并要求两次通过后的拓扑完全稳定。回读会逐项核验器件 master、摆放位置、朝向、端口到网络的划分、顶层端口到网络的映射、重复端口数量、映射后的 CDF 参数，以及所有仅显示电源轨图形。只有在全部校验通过后，才会将暂存视图复制到目标位置。启用 `overwrite=True` 时，原有目标会被保存在私有备份中，直到新写入的副本通过最终 check 和回读；任意一步失败都会自动恢复原备份。过去在 check 之后调用 `dbMergeNet` 的变通做法已被刻意移除，因为后续的 `schCheck` 可能会撤销这种合并。

PNG 截图会严格使用 `open_window` 返回的数字窗口编号，从而避免在多个 Virtuoso 窗口并发打开时，静默截出错误单元的画面作为证据。
