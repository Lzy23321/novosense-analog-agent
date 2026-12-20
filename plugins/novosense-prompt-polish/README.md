# Novosense 提问润色

模拟 IC 工程师可在 DSH 对话输入框右侧点「润色」或按 Alt+P 预览建议。插件只改草稿，不发送消息。默认为精简模式，支持切换工程化表达、展开原稿对比、复制、重试和 Esc 忽略。

自动预览默认关闭。开启后，编辑停顿 1.5 秒会调用模型并消耗 Token。输入法组合期间以及检测到疑似密钥、代码块、日志和长文本时暂停自动调用。检测属于启发式判断，提交前仍请移除敏感信息。

详情见 [使用与数据边界](docs/DETAIL.md)。

## 开发

在 Rocky-8.10 仓库根目录，使用已有的离线缓存和 Node v24。

~~~bash
unset LD_LIBRARY_PATH
. ~/.nvm/nvm.sh --no-use && nvm use 24
export PATH="$PATH:$PWD/.runtime/base-dist/runtime/pnpm/bin"
export PNPM_CONFIG_STORE_DIR="$PWD/.runtime/cache/pnpm/store"
cd plugins/novosense-prompt-polish
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm typecheck && pnpm build && pnpm test
~~~

Host 构建产物为 lib/index.js，浏览器模块为 lib/client.js。运行时只使用 DSH 注入的服务和 React。支持 DSH 0.2.3-alpha.3 的会话输入接口。Web 的自定义快捷键白名单不接受 Alt+P，插件通过标准命令注册入口提供命令，并通过固定快捷键服务接收 Web 按键。终端、模态框、输入法组合态和已消费的按键不会触发润色。

## 接口

POST /novosense-prompt-polish/api/polish 使用同源 DSH owner 鉴权，仅接受 JSON。请求包含 sessionId、draft、refs 和 style。style 可选 concise 或 engineering。draft 中每条 CLV 引用按出现顺序替换为双层方括号标记，refs 按同一顺序保存引用文本。原始草稿最多 8000 个 UTF-16 码元，最多 64 条引用，请求体上限 48 KiB。

响应为单个 JSON 对象，包含 intent、enhanced_prompt、missing_specs、changed、validation、model、elapsedMs 和可选的 tokens。validation.warnings 返回双语词典中的风险代码。调用总时限 25 秒，断连、权限撤销和插件卸载会取消请求。失败仅返回状态码及稳定错误标识。

## 验收

单测覆盖输入边界、HTTP 鉴权与取消、模型选择、上下文裁剪、输出解析及校验、原生编辑与撤回保护、自动预览和快捷键。集成后还需在实际工作台测量 390px 窄屏、明暗主题、中文输入法、真实引用芯片和 Ctrl+Z，并核对会话历史与实际模型用量。
