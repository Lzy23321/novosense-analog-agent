# NovaLab 离线 GenUI

固定上游 [omdsh-dev/dsh-genui v0.18.2](https://github.com/omdsh-dev/dsh-genui/tree/23b5a282e8b3a7cedbd459eb71bba4efdf1976b6)，提交为 `23b5a282e8b3a7cedbd459eb71bba4efdf1976b6`，保留 MIT 许可和引擎许可。npm 原包 `@changfenhuang/dsh-genui@0.18.2` 为 4,416,381 字节，解压 14,768,395 字节。原始入口 45,552 字符，离线入口 976 字符，7 份主题参考由模型按需读取。

## 构建与复核

在仓库根目录使用 WSL Rocky 8.10、Node 24 和底座 pnpm。首次准备源码与依赖需允许访问 GitHub 和 npm。

```bash
unset LD_LIBRARY_PATH
. ~/.nvm/nvm.sh --no-use && nvm use 24
export PATH="$PWD/.runtime/base-dist/runtime/pnpm/bin:$PATH"
git clone --depth 1 --branch v0.18.2 https://github.com/omdsh-dev/dsh-genui.git .runtime/cache/dsh-genui-src
node patches/dsh-genui/build-offline-dsh-genui.mjs
```

已有源码和 pnpm 缓存时可断网重建。下列命令分别执行构建、自检和真实 DSH 空白配置离线安装。底座路径可通过 NOVOSENSE_BASE_DIR 指定。

```bash
node patches/dsh-genui/build-offline-dsh-genui.mjs --offline
node patches/dsh-genui/verify.mjs
node patches/dsh-genui/verify-loader.mjs
```

默认产物为 `.runtime/cache/dsh-genui-dist/changfenhuang-dsh-genui-0.18.2.tgz`。底座构建先核对版本锁中的 `dshGenuiOfflineSha256`，缓存缺失或摘要不符时，从同一缓存根目录下的 `dsh-genui-src` 离线重建。升级上游或修改补丁时，重新构建并复核归档后同步更新锁定摘要。构建支持 `--src 源码目录`、`--out 目录`、`--pnpm 可执行文件或入口脚本`，两个校验脚本也接受归档路径作为首个参数。只校验自行构建的可信归档，校验过程会执行包内代码。

构建读取固定提交的 git archive，忽略工作区文件。prepare.mjs 仅保留编译与渲染依赖，沿用上游锁定的版本及完整性校验。使用 frozen-lockfile 和 ignore-scripts。prune.mjs 的行号针对该提交，升级须复核裁剪范围和网络入口，再运行回归。产物按文件白名单收集，统一时间戳、权限、排序和属主，验证后原子替换。内网安装只需归档和 DSH 自带的 React 运行环境。

## 离线审计

- Host 只读本包资源，静态路由响应 GET 和 HEAD。未启用手机桥接、成就统计、动态提示词拼装和额外的 LLM 空响应重写。fenceSection 默认 minimal，固定提示不插值。保留 fenceFeedback、validate_dsh_ui 与 genui 的 bundled Skill 提供器。省略独立 render_ui 工具、会话面板、模板库、HTML 导出和原 DOM 扫描通道。
- Client 只在 dsh-ui 围栏插槽加载，使用包内独立 React 控件。流式、无可渲染节点或解析失败时显示宿主源码。可修复的混合内容由原 guard 保留合法节点。表单只通过当前会话发送操作，不向远端服务提交。
- 删除地图引擎、地图组件、成就提示、社交预览、海报、轮播、测验、排班、日期选择器与手机适配。此版本未注册独立扫码组件。保留 Gantt 的日期计算。手工输入和模型输出均不得触发外部图片、导航或瓦片请求。图片只允许 PNG、JPEG、GIF、WebP 的内嵌 base64 数据。
- Three.js、Mermaid、ECharts 和图标按需从本源固定路径加载。Three.js 使用白名单几何体和纯色材质，优先 WebGL2，无 GPU 时使用同包 SVGRenderer 计算三维投影，保留轨道操作。SVG 投影的阴影和材质细节与 WebGL 不同。
- ECharts 去除图片、链接、外部符号和危险样式，提示框使用富文本画布。Mermaid 在渲染前拒绝指令、外链及资源语法，并沿用 strict 模式。visual 使用惰性模板、静态元素和属性白名单、无权限 sandbox 和 default-src none，支持简单布局与 details，不能运行脚本。SVG 以静态图片显示。
- 构建自检覆盖模块黑名单、CDN、脚本中的已审查域名、引擎注册、资源路由、校验工具、裁剪节点和所有 Skill 示例。保留引擎许可、错误说明和 XML 命名空间中的 URL 字面量。静态扫描无法证明所有输入路径均无外联，发版还要在目标浏览器监测请求。
- 本次实测在隔离的 Web 配置使用 DSH 的 ReplayAdapter 创建真实会话，检查 Skill 列表和读取、SVG 切换与灯箱、表格、ECharts、Mermaid、含外链及脚本的 visual 和三维场景。在 Firefox 153.8.0esr 的 1200px 与 390px 视口检查溢出、控制台和 HTTP(S) 请求。该无头环境实际走 SVGRenderer，已验证缩放改变场景路径。
