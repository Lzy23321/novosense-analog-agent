# 设计库 Python API

只读查库、搜索 Cell 优先用 DSH 工具 `virtuoso_design_library`，不占用 GUI License。需要创建、修改设计库、绑定工艺库或管理分类时，使用本册的 `client.library`。

`VirtuosoClient` 通过 `client.library` 提供库管理功能。这些方法使用 Cadence 支持的 SKILL API，并在返回前核实操作后的 Virtuoso 库状态。

## 读取设计库

```python
names = client.library.list()
info = client.library.get("MY_LIB")

print(info.name)
print(info.path)
print(info.technology_library)  # str or None
```

`list()` 读取当前 Virtuoso 会话中已经可见的库。它不会调用 `ddUpdateLibList()`，也不会扫描文件系统。

## 创建库

建库时必须指定本地绝对路径。请将示例中的目录换成当前账号可写的工程目录。

```python
info = client.library.create(
    "MY_LIB",
    "/path/to/project/MY_LIB",
    technology_library="TECH_LIB",
)
```

创建库使用 `ddCreateLib`。如果指定了 `technology_library`，会通过 `techBindTechFile` 将新库绑定到工艺库，再用 `techGetTechLibName` 回读绑定结果。

如果建库成功但工艺绑定失败，会抛出 `LibraryPartialSuccessError`。异常的 `library` 属性包含新库经核实的状态。API 不会擅自删除这个库。

## 更改工艺库绑定

```python
current = client.library.get_technology_library("MY_LIB")
bound = client.library.set_technology_library("MY_LIB", "OTHER_TECH_LIB")
```

对尚未绑定工艺库的设计库，使用 `techBindTechFile` 建立绑定；更改已有绑定则使用 `techSetTechLibName`。目标工艺库必须已经存在，此 API 不会创建或复制工艺数据。

## 重命名与删除

```python
renamed = client.library.rename("MY_LIB", "MY_RENAMED_LIB")
client.library.delete("MY_RENAMED_LIB")
```

重命名使用 `ccpRename`，并禁用覆盖；删除使用 `ddDeleteObj`。两者均无 `force` 选项，也不会改用 Python 直接操作文件系统。如果 Cadence 拒绝操作，或操作后的状态与预期不符，均会抛出 `RuntimeError`。`ccpRename` 有可能在创建新库后失败（例如在 IC6.1.8 中重命名一个没有单元且未绑定工艺的库）。此时，如果新库中没有单元，Bridge 会删除新库，原库保留原名。如果两个库都还存在，错误信息会明确说明，两者都不会被删除。

## 管理顶层分类

此 API 按单层结构管理分类。`Everything` 和 `Uncategorized` 是 Library Manager 提供的显示视图，不会作为分类存盘，因此也不会出现在返回结果中。

```python
categories = client.library.list_categories("MY_LIB")
created = client.library.create_category("MY_LIB", "ADC")
cells = client.library.list_category_cells("MY_LIB", "ADC")

client.library.add_cell_to_category("MY_LIB", "ADC", "comparator")
client.library.remove_cell_from_category("MY_LIB", "ADC", "comparator")

renamed = client.library.rename_category("MY_LIB", "ADC", "Comparators")
client.library.delete_category("MY_LIB", "Comparators")
```

分类操作使用 `ddCatOpenEx`、`ddCatOpen`、`ddCatGetLibCats`、`ddCatGetCatMembers`、`ddCatAddItem`、`ddCatSubItem`、`ddCatSave`、`ddCatRemove` 和 `ddCatClose`。

- 创建空分类时会设置 `keepEmpty` 标志。在某些 Library Manager 视图中，要等到加入单元后才看得到该分类。
- `list_categories()` 会逐一按返回的名称打开分类，滤掉分类文件已不存在的过期条目。
- `list_category_cells()` 仅返回仍然存在且类型为 `cell` 的成员。
- 重复添加已有成员，或移除并非成员的单元，都会抛出 `RuntimeError`，分类内容保持原样。
- 删除分类只会删除成员关系数据，成员单元本身会保留。
- 分类重命名时，如果目标名称已存在，操作会被拒绝。受支持的 `ddCat` API 没有直接重命名接口，因此实现上会把核实过的单元成员关系复制到新分类，然后删除旧分类。
- 此单层分类 API 无法重命名含有子分类的分类。
- 所有分类操作均不直接编辑 `.Cat` 或 `.TopCat` 文件。

如果多步骤的分类修改可能只保存了一部分，`CategoryPartialSuccessError` 会报告受影响的库和分类。接口不会尝试自动回滚，也不会改为直接操作文件系统。

## 返回值与错误

- `list()` 返回 `list[str]`。
- `get()`、`create()` 和 `rename()` 返回 `LibraryInfo`。
- `get_technology_library()` 返回 `str | None`。
- `set_technology_library()` 返回经核实的工艺库名称。
- 分类列表查询方法返回 `list[str]`。
- `create_category()` 和 `rename_category()` 返回经核实的分类名称。
- 修改分类成员关系的方法和 `delete_category()` 返回 `None`。
- `delete()` 在确认删除成功后返回 `None`。
- 必填字符串为空时抛出 `ValueError`。
- 对象缺失、名称冲突、传输失败、Cadence 操作失败或验证失败时，均抛出 `RuntimeError`。
