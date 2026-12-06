# Novosense Design Library

The Design Library panel discovers `cds.lib` files in the current workspace. Choose a file to bind, then browse by library, cell, and view. Pin frequently used libraries or turn on hidden libraries to see entries with `DISPLAY Invisible`. You can copy the selected directory path or insert an `@clv[lib/cell/view]` reference into the current draft.

- A library defined in the primary `cds.lib` whose path resolves inside the workspace appears under **Design libraries**. Libraries from included files or outside the workspace appear under **Reference libraries**.
- Use **Environment variables** to set paths for the current workspace. Overrides take precedence over the DSH process environment. Missing variables and unavailable paths appear in the catalog's parser notices.
- Cell and view listings read the selected library on demand. Cross-library search builds a bounded local index in the background. **Refresh catalog** rebuilds it after changes such as adding a view to an existing cell.
- **Switch / unbind** changes which file the workspace uses. Bindings and preferences live in the DSH storage domain. Minimal hosts use JSON files in profile or user state storage.
- The read-only `virtuoso_design_library` Agent tool can report workspace status, list libraries, cells or views, and search. It resolves references within the calling session's workspace.

## 使用说明

在「设计库」面板选择当前工作区的 `cds.lib` 并绑定。展开库、Cell、View 后可复制目录路径，或将 `@clv[库/Cell/View]` 插入当前对话。可置顶常用库，也可开启「显示隐藏库」查看标记为 Invisible 的库。

如果 PDK 目录用了环境变量，可在「环境变量」中填写当前工作区的值。扫描提示会显示缺失的变量、文件和不可访问的库路径。跨库搜索在后台建立索引。如果在现有 Cell 下新增了 View，使用「刷新目录」可以立即触发重建。
