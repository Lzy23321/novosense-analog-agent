# Novosense Analog Agent（纳芯微模拟电路 Agent 平台）

面向公司内网部署的模拟电路 Agent 工作台。基于 **DeepSeek Harness（DSH）**，集成增强边栏、插件市场、**Analog Canvas** 及后续 Cadence Virtuoso 能力，并支持多同事共享底座、各自独立运行。

## 目录地图

| 目录 | 放什么 | 是否进主 Git |
|---|---|---|
| `plugins/` | 我们自己开发的 DSH 插件（如 Analog Canvas 接入、Virtuoso 联动等） | 是 |
| `patches/` | 对开源软件做的最小化改动与适配脚本 | 是 |
| `scripts/` | 一键环境准备、构建、启动与多用户验收脚本 | 是 |
| `config/` | 服务器与个人配置模板（内网 API、PDK/EDA 路径、端口等） | 是 |
| `docs/` | 架构说明、开发记录与公司部署手册 | 是 |
| `upstream/` | 4 个开源项目的原始仓库（各自独立 Git，方便对照与升级） | 否（已忽略） |
| `.runtime/` | 运行时数据、缓存与日志（运行后自动生成） | 否（已忽略） |

## 依赖的 4 个开源项目（位于 `upstream/`）

1. **DeepSeek Harness (`deepseek-harness`)**：https://github.com/deepseek-ai/deepseek-harness
2. **增强边栏 (`DSH-better-sidebar`)**：https://github.com/omdsh-dev/DSH-better-sidebar
3. **插件市场 (`dsh-market`)**：https://github.com/dsh-market/dsh-market
4. **模拟电路画布 (`analog-canvas`)**：https://github.com/cascode-ai/analog-canvas

## 环境约定（Rocky Linux 8.10）

- **Node.js**：按需加载 `~/.nvm` 中的 Node v24（不写入默认 PATH，避免干扰 Cadence）。
- **Python**：统一使用 `python3.11` 创建项目虚拟环境 `.venv`（不使用系统默认的 3.6）。
- **EDA 隔离**：运行非 EDA 的网络/Node 工具时，避免混入 Cadence 的 `LD_LIBRARY_PATH`（尤其是 `wicked/contrib/lib` 中的旧版 `libcurl`）。
