# 前端与 UI/UX 开发规范

> 完整整合自 DeepSeek Harness 官方文档（`web-styling.zh.md`、`ui-radius.zh.md`、`defensive-patterns/client-components.zh.md`）、创造模式官方技能（`dsh-doc/references/ui-plugin.md`、`practices.md`、`verification.md`）、UI/UX 技能（`dsh-client-ui-ux`、`dsh-responsive-ui`）、`DSH-better-sidebar` 外部插件指南以及公司内网约束。

## 1. 架构与挂载红线

1. **Slot 挂载，不破坏宿主 DOM**
   - 前端扩展一律通过 `ctx.slots.inject(ownerKey, () => ctx.slots.register(...))` 注册 React 组件（懒加载工厂函数必须无副作用）。
   - 样式、定时器、事件监听在 `apply` 中用 `ctx.effect()` / `ctx.on()` 注册并返回清理函数，确保热重载或卸载不泄漏。
   - 严禁替换应用根节点、严禁向 `document.body` 挂载第二个独立应用、严禁读取其他插件的 DOM/样式来反推位置。
2. **普通插件页禁止用 Host HTML + iframe**
   - 普通管理页、面板、弹窗必须以 React 组件渲染在 Slot 中；用 iframe 嵌套自建 HTML 会丢失宿主主题 token、明暗切换和 `ctx.locale`。
   - *例外*：Analog Canvas 等独立专业画布应用需单独设计宿主桥接与明暗主题同步方案，并在评审中说明。
3. **严禁导入 DSH 内部 Client 包，严禁引入外部 UI 库或 Tailwind**
   - **禁止 `require('@deepseek-ai/dsh-client-ui-primitives')` 或导入任何 `@deepseek-ai/dsh-client-*` 模块**（`dsh.client.inject` 仅用于声明加载顺序除外）。内部包无通知变更会导致整个 Slot 崩溃白屏（`slot entry crashed in '<slot>'`）。
   - **禁止引入 Ant Design、MUI、Element、Tailwind 等第三方 UI 框架**（除非独立专业画布组件另行批准）。
   - **正确做法**：编写插件自有控件（可参考宿主控件的 DOM 结构、键盘无障碍行为如 Modal 的焦点/Esc、`role="switch"` + `aria-checked`、Tooltip 定位），使用**插件专属前缀的 CSS 类名**或 CSS Modules，颜色全部引用 `--dsw-alias-*` 语义变量。
4. **优先复用 `DSH-better-sidebar` 承载侧栏**
   - 新增右侧边栏页面（如电路库浏览、设计面板）或自定义文件预览器时，优先遵循 `upstream/DSH-better-sidebar/docs/external-plugin-guide.md` 接入现有侧栏，不重复造第二套侧边栏外壳。
5. **数据与界面严格分层**
   - 业务逻辑、网络请求、会话聚合放在 Host（`ctx.sessionProjections` + `wire.view`）或独立数据层；前端组件只订阅最小数据切片，不在组件里重算整条会话事件流。
6. **Cordis 客户端服务须显式声明 `inject` 或走 `ctx.get()`**
   - DSH 客户端的 Cordis `ctx` Proxy 会拦截所有未在当前 fiber `inject` 中声明的服务属性并抛出 `cannot get property "<name>" without inject`，从而回滚同一 `ctx.inject([...], scope => ...)` 块里已注册的全部副作用（例如整条右侧栏标签、文件预览器与文件操作一起消失）。
   - **正确做法**：必需服务写入顶层 `export const inject = [...]`；按需服务放进 `ctx.inject(['betterSidebar'], scope => ...)` 并只在回调内读 `scope.betterSidebar`；可选服务统一经 `ctx.get?.('connection')` 读取（`typeof ctx.get === 'function'` 时返回 `undefined` 不得再回退读取 `ctx[name]`）。
   - **反例**：`novosense-analog-canvas` 曾仅在顶层声明 `export const inject = ['slots', 'locale', 'theme']`，却在辅助类中直接读取 `this.ctx.connection`，在真实宿主中触发 Proxy 抛错并回滚右侧边栏注册。

## 2. 视觉、主题与样式规则

1. **语义主题变量与明暗模式**
   - 严禁在功能样式中写死颜色字面量（十六进制、`rgb()`、`white`、`black`），统一使用 `--dsw-alias-*` 语义变量；明暗差异用 `light-dark()`。*插图/SVG 图标等 artwork 除外。*
   - JS 逻辑中需区分明暗（如画布、图表）时，通过 `useTheme` 或 `ctx.theme.getTheme()` + `theme/change` 判断 `active.colorScheme`（`'light'` 或 `'dark'`），严禁读取 `body[data-ds-dark-theme]` 等私有 DOM 属性。
2. **圆角、边框与阴影**
   - 遵循 DSH 统一圆角体系：正圆/胶囊（`border-radius: 50%` / `100%`）需配对 `corner-shape: round`；嵌套圆角协调内外间距；相邻拼接块由外框持圆角、内部接缝保持直角。
   - 避免双描边（阴影已含中性细边时不再叠中性边框）；hover/pressed/selected/disabled 切换时几何尺寸必须稳定，不发生抖动或位移。
3. **字体、排版与滚动条**
   - 字号与行高成对使用并遵循主题排版变量；源码/网表/终端/diff 等列对齐文本不得自动换行。
   - 使用宿主共享滚动条样式，不自定义破坏一致性的滚动条，且滚动条不得被圆角裁切。
4. **CSS 选择器与浏览器兼容**
   - 最右侧选择器使用明确的 class/属性/标签作键，避免裸 `:not()` / `:empty` / `:has()` 全局扫树。
   - **默认以共享底座内置的 Firefox 153.8.0esr 为兼容基准**（锁定版本见 `config/versions.lock.yaml`；不使用仅 Chromium 支持且无降级的 CSS/JS API）。
5. **多语言与文案**
   - 所有用户可见文本通过 Client locale 服务与 `locale/en.json`、`locale/zh.json` 管理，禁止硬编码。
   - 英文标题和按钮使用 sentence case（仅首词与专有名词大写）；中文短提示（≤2 句）省略末尾句号。

## 3. 响应式布局与交互反馈规范

1. **窄屏适配（390px 底线）**
   - 以 `390px` 视口宽度为最低验收门槛：不得出现元素重叠、意外裁切、整页横向滚动或主操作按钮丢失。
   - 空间不足时的处理顺序：**先重新分配空间或换行 → 再考虑单行截断、图标按钮或收进“更多”菜单**；绝不靠全局裁切、缩全站字号或缩窄点击热区掩盖冲突。
   - 被截断的信息必须在二级页、菜单或 Tooltip 中完整可见；报错与关键状态禁止截断丢失。
   - 纯图标按钮必须含义明确且提供 hover Tooltip。
2. **Hover 与焦点无障碍**
   - 所有 `:hover` 样式必须包在 `@media (hover: hover)` 内；选中态、展开态、按下态和 `:focus-visible` 键盘焦点独立于 hover。
   - 窗口宽度变化时不得因重挂载组件丢失当前输入焦点或未保存草稿。
3. **加载态与进度提示**
   - 列表加载用骨架屏（skeleton），整页加载用居中 spinner；同一区域保持一种加载样式。
   - 耗时操作（如电路转换、扫描、导入）必须展示进度条（有比例显示比例，无比例显示不定进度条）。
4. **反馈分层与错误保护**
   - **瞬时成功/失败**：使用全局 Toast（托管在跨面板存活的层如 `shell.overlay`，避免删完关闭当前面板导致提示一起消失）；**不给“进行中”弹 Toast**。
   - **页面/表单/查询失败**：就地展示紧凑错误提示并提供“重试（Retry）”；有内容时不整页覆盖，只有空面板才居中展示完整错误态。
   - **失败保底**：任何失败操作不得清空用户已有数据（如删除失败保留原行、提交失败保留表单）。
   - 报错用 1 句人话说清问题和下一步动作，不直接甩内部堆栈给用户。
5. **弹层、菜单与窗口安全区**
   - 菜单、Popover、Tooltip 必须支持点击外部关闭、可聚焦时支持 `Esc` 关闭、自动留出视口边距、通过 portal 避免被父容器裁切，且翻转方向不震荡。
   - 顶部栏/浮层需尊重宿主窗口安全区变量 `--dsh-frame-top-clearance`。

## 4. 前端验收与 UI/UX 评审闭环

1. **最小实测检查**：打开真实运行页面，结合相邻区域同时检查：
   - 浅色 & 深色主题下的对比度、边框与状态；
   - 窄容器（含 390px）、长名称、换行与截断情况；
   - 点击、焦点、加载、错误、禁用、展开和弹层关闭等受影响状态；
   - 控制台无 `slot entry crashed` 等报错，未导入任何 DSH 内部 Client 包。
2. **UI/UX 评审**：每个新插件或明显可见的界面改动交付前，必须做一次独立的 UI/UX 体验审查（重点查可发现性、主流程顺畅度、反馈清晰度与视觉一致性）。
3. **诚实汇报**：若当前环境缺少浏览器实测条件，只做语法/清单/代码核对并明确告知“视觉渲染尚未在浏览器中实测”，绝不用模拟假页面冒充真实运行结果。
