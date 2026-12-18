# NovaLab · 纳芯智研

NOVOSENSE Advanced Lab 开发和运维。首次进入工作台时输入个人 fastHub API Key。选择「稍后配置」会在当前浏览器标签会话中关闭自动提示。工作台可派发 `novosense:open-rebind` 打开换绑弹窗，绑定成功后会收到 `novosense:key-updated`。

## Host 与接口

Host 服务名为 `novosenseAccount`。浏览器使用 DSH 所有者登录态向同源 `POST /novosense-account-admin/api/<方法>` 发送 JSON。反向代理部署时路径相对于工作台的 base URI。成功响应为 `{ok:true,data}`，失败为 `{ok:false,error:{code,message}}`。这组方法只供工作台用户操作。

| 方法 | JSON 请求 | data |
| --- | --- | --- |
| getStatus | `{}` | userId、displayName、uid、bound、keyTail、fastHubUrl、balancePortalUrl、isAdmin、onboardingEnabled |
| verifyAndBind | `{"apiKey":"…"}` | ok、keyTail、modelsCount、balance |
| getBalance | `{}` | balance、available_credits、credit_rate、amount、currency、symbol、status、subscription_type、billing_account_id、tenant_id |
| unbind | `{}` | bound、keyTail |
| getCompanyOverview | `{}`（可选 `from`/`to`） | from、to、kpis（含实时 CNY 费用与未定价 Token）、dailySeries、modelBreakdown、members、pricing、fastHubAdminUrl |

验证时并发查询模型清单和只读余额，两个请求共用 8 秒期限。两项成功后用 `credentials.set` 保存具名引用。每次查询通过 `credentials.resolve` 读取当前值。解除绑定调用 `credentials.unset`，并返回实际生效的状态；如果启动环境仍提供同名凭据，DSH 会自动使用该值。金额 `amount` 等于 `available_credits / credit_rate`。有效 Key 最多显示最后四位，长度不超过四位时尾号留空。

## 配置

| 选项 | 默认值 |
| --- | --- |
| fastHubUrl | NOVOSENSE_FASTHUB_URL，缺省为 `http://192.168.6.44:8080` |
| credentialRef | `NOVOSENSE_GATEWAY_KEY` |
| telemetryDir | NOVOSENSE_TELEMETRY_DIR，留空只计算本机当前用户 |
| adminUsers | NOVOSENSE_ADMIN_USERS，逗号分隔的 Linux 用户名，插件配置支持数组 |
| onboardingEnabled | true |

## 全公司用量

管理员可搜索姓名和 Linux 账号，按绑定状态筛选，展开明细，或导出当前筛选结果。用量与费用按上海时间记账，支持按月及近 90 天窗口汇总；结合速石 `/api/v1/public/pricing` 实时人民币价目表折算 CNY 费用并标出未匹配价目的 Token。成员表 Token、活跃时长和主力模型使用当前 Host 可汇总的会话历史。活跃时长累计已结束回合的起止时间。输入 Token 包含未缓存输入、缓存读取和缓存写入。成员命中率等于缓存读取除以总输入，公司平均值取有输入记录成员的算术平均。没有记录的指标显示破折号。

Host 延迟汇总历史，在会话回合结束后刷新该会话，常规写入间隔 60 秒。换绑和解绑立即更新。快照只含身份、绑定状态、尾号、Token、模型、会话数和活动时间。文件名为 `<Linux账号>.json`，写入同目录独占临时文件，完成后以 rename 替换。NFS 无需 SQLite 或文件监听。每个账号对应一个独立 DSH 数据目录和一个发布进程。

共享目录由 `deploy-base.sh` 自动准备：支持 POSIX ACL 时配置 `1777` 与管理员默认只读 ACL；在无 POSIX ACL 的 NFS v3 上先通过 `getent group`/`getent passwd` 核验属组无非管理员成员，确认安全后降级为 `3777`（SGID + sticky），也兼容管理员预建的 `3773` 专属组目录。快照申请权限 `0640`，创建时继承目录默认 ACL。启动器使用 `umask 077`。对于上述 setgid 目录，若 `getfacl` 确认没有默认 ACL，发布时给继承的管理员组补上读权限。若配置了默认 ACL，则遵从其授权；可为指定管理员赋予目录访问权限和默认只读 ACL。快照含姓名、账号和 Key 末四位，仅对获授权的管理员开放。生产 NFS 导出需保留 UID/GID、setgid 与 sticky 语义。Host 根据文件属主和系统账号核验成员身份，跳过损坏文件及符号链接。页面汇总范围取决于已上报且可读取的个人快照。权限不足时记录简短告警；凭据绑定仍然生效。

## 开发验证

Node 24 下执行 `pnpm install --frozen-lockfile`、`npm run typecheck`、`npm run build`、`npm test`、`npm pack --dry-run`。发行包自含 Host 与客户端 JS，React 由 DSH 提供。
