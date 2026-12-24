# 按安装版本构建 IC 和 Spectre 离线索引

常规底座构建保留单版本 IC 库，并为本机每个 Spectre 安装单独建库。两类安装分别探测，找不到对应安装时跳过该类。使用 `--skip-python` 时两类都跳过。

服务器有其他版本时，管理员在 Bash 中用已部署底座的 Python 和脚本刷新可写共享目录。将以下路径换成站点的实际目录。

```bash
base="$HOME/novalab/current"
shared="$HOME/novalab/dsh-shared"
cache=$(mktemp -d /tmp/novalab-eda-index.XXXXXXXX)
builder="$base/scripts/build-cadence-index.sh"
args=(--output "$shared" --cache "$cache" --python "$base/runtime/python/bin/python3")

"$builder" "${args[@]}" --all-installed --by-version
"$builder" "${args[@]}" --spectre
```

两条命令分别扫描 `/apps/Cadence` 和 `/eda/cadence` 下的 IC、SPECTRE 安装。只选部分版本时，可改用以下命令。

```bash
"$builder" "${args[@]}" --all-installed --cds-dirs /apps/Cadence/IC618.320,/apps/Cadence/IC251
"$builder" "${args[@]}" --spectre-dirs /apps/Cadence/SPECTRE231,/apps/Cadence/SPECTRE251
"$builder" "${args[@]}" --spectre-dir /eda/cadence/SPECTRE261
```

- IC 多版本库位于 `cadence-index/<IC 标签>/`。单独传 `--cds-dir DIR` 时保留原来的 `cadence-index/search.sqlite`，加 `--by-version` 可按标签存放。
- Spectre 始终写入 `spectre-index/<SPECTRE 标签>/`，只建文档和主题索引，无需 Finder。目录名用安装标签，例如 `SPECTRE261`。文档命中无法证明对应版本在计算节点上可运行。
- 共享目录有该产品的索引时，优先使用整套共享库，不与底座旧版本混用。用 `eda_api` 分产品查 `versions`，再逐版本查已知条目，核对版本、安装根、代次和原文路径。
- 每库包含 `search.sqlite` 和 `manifest.json`。同一次扫描如遇同名安装指向不同目录，需明确选择其中一个。更新安装后重跑即可，安装根、版本标记和文档内容未变时复用原库。加 `--rebuild` 可强制重建。请勿将两个文件分开更新。
