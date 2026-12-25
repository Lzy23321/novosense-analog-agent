# novosense-feedback

NovaLab 内置意见反馈、对话级 BUG 诊断提报与管理员分诊排期插件。

## 主要功能

- 接管左下角「更多」菜单（`settings.launcher`）：保留设置，提供本地「意见反馈」与「我的提报」。
- 提供会话输入框右下角 `bug` 按钮（`conversation.input.right`）与 `/feedback` 命令，支持在当前会话或独立诊断会话调用内置技能 `/ns-bug-diagnose` 分析根因，或跳过 AI 直接提交。
- 管理员（`NOVOSENSE_ADMIN_USERS` / `NOVOSENSE_ADMIN_GROUP`）在左侧导航可见「反馈与 BUG 管理」面板，支持筛选、状态流转、回复同步与 Markdown/JSON 导出。
- 共享反馈目录隔离存储：`inbox/` 按 `0640` 仅提报人本人与管理员组可读，`triage/` 存放状态与管理员回复并回显至「我的提报」。

## 构建与测试

```bash
pnpm typecheck && pnpm build && pnpm test
```
