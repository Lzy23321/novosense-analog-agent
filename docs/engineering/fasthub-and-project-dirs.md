# 速石（fastHub）计费契约与公司项目盘目录调研规范

> **来源**：2026-12-17 公司内网生产环境严格只读调研（所有密钥、账户/租户 ID、余额数值、请求追踪 ID、真实项目名与用户名均已脱敏为 `<REDACTED>` / `<BU>` / `<PROJ_A>` / `<USER_1>` / `<LEADER>`）。
> **定位**：作为全公司用量/费用总览升级与「项目共享 Skill」路径匹配功能的唯一上游事实依据；基础服务器对照表与部署铁律仍以 [服务器基线](server-baseline.md) 为准。

---

## 一、公司内网速石（fastHub Enterprise）计费与接口实测契约

### 1.1 基础信息与协议入口

- **部署属性**（来自 `GET /api/v1/public/pricing` 与 `/api/v1/setup/status`）：
  - `deploy_mode`: `"self_hosted"`，`edition`: `"enterprise"`，`tls_mode`: `"none"`（纯 HTTP 8080）。
- **Base URL（Web 控制台与网关同源）**：`http://192.168.6.44:8080`
  - OpenAI 协议前缀：`http://192.168.6.44:8080/v1`（`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`）
  - Anthropic 协议前缀：`http://192.168.6.44:8080`（`/v1/messages`）
  - 平台控制面 API 前缀：`http://192.168.6.44:8080/api/v1`
- **响应头特征**：统一附带网关链路追踪头 `Fh-Ray: <REDACTED>`；认证支持 `Authorization: Bearer <API_KEY>` 与 `X-API-Key: <API_KEY>`（**注意不同端点对两种 Header 的接受程度不同，见下表**）。

### 1.2 已确认可用的只读（GET）端点总览

| 端点 | 无认证 | `Authorization: Bearer <KEY>` | `X-API-Key: <KEY>` | 用途 |
|---|---|---|---|---|
| `GET /api/v1/public/pricing` | **200** | **200** | **200** | 平台计费币种、积分汇率、查询窗口上限等全局配置 |
| `GET /api/v1/public/models` | **200** | **200** | **200** | 当前启用模型的完整目录（含单价、缓存单价、阶梯价，共 56 个） |
| `GET /api/v1/public/models/{canonical_id}` | **200** | **200** | **200** | 单个启用模型的完整元数据与价格 |
| `GET /v1/models` | 401 | **200** | **200** | OpenAI 兼容模型列表（仅能力/契约元数据，**无价格字段**，共 56 个） |
| `GET /v1/embeddings/models` | 401 | **200** | **200** | Embedding 模型目录（含 `pricing_summary`） |
| `GET /api/v1/models` | 401 | **401** | **200** | 全量内置+覆盖模型目录（含未启用模型，共 134 个，含完整价格与 `provider_refs`） |
| `GET /api/v1/models/{canonical_id}` | 401 | **401** | **200** | 单个模型详情（含 `provider_refs` 与价格） |
| `GET /api/v1/balances/current` | 401 | **200** | **200** | 当前账户/租户余额、可用积分、信用额度、币种与汇率 |
| `GET /api/v1/voucher-redemptions` | 401 | **401** | **200** | 代金券兑换记录 |
| `GET /v1/images/models`、`/v1/rerank/models`、`/v1/videos/models` | 401 | 404 | 404 | 当前部署未开启对应能力族（`modelops_family_disabled`） |

### 1.3 核心端点完整响应 JSON 结构（脱敏）

#### (1) `GET /api/v1/public/pricing`（免认证）

```json
{
  "analytics_max_query_days": 90,
  "credit_rate": 10000,
  "currency": "CNY",
  "deploy_mode": "self_hosted",
  "display_mode": "currency",
  "edition": "enterprise",
  "payment_enabled": false,
  "referral_enabled": false,
  "symbol": "¥",
  "videos_enabled": false
}
```

- `credit_rate = 10000`：即 `1 CNY = 10,000 credits`（`1 credit = ¥0.0001`）。
- `analytics_max_query_days = 90`：分析接口最大回溯 90 天。

#### (2) `GET /api/v1/balances/current`

```json
{
  "available_credits": "<REDACTED:int>",
  "balance": "<REDACTED:int>",
  "billing_account_id": "<REDACTED:str>",
  "credit_cap": -1,
  "credit_limit": 0,
  "credit_rate": 10000,
  "credits_expiring_soon": 0,
  "currency": "CNY",
  "display_mode": "currency",
  "held": 0,
  "next_credit_expiry_at": null,
  "next_refill": null,
  "refill_interval": "0s",
  "refill_rate": 0,
  "status": "active",
  "subscription_end": null,
  "subscription_type": "on_demand",
  "symbol": "¥",
  "tenant_id": "<REDACTED:str>"
}
```

#### (3) `GET /v1/models`（无价格字段）

```json
{
  "object": "list",
  "data": [
    {
      "id": "anthropic/claude-opus-5-5",
      "object": "model",
      "owned_by": "aws-bedrock-runtime",
      "contracts": ["anthropic_messages", "openai_chat_completions", "openai_responses"],
      "operations": ["..."],
      "supports_websockets": false
    }
  ]
}
```

#### (4) `GET /api/v1/public/models`（免认证）与 `GET /api/v1/models`（`X-API-Key`）

返回 JSON 数组，单条模型结构示例：

```json
{
  "canonical_id": "openai/gpt-6.2-sol",
  "org": "openai",
  "display_name": "gpt-6.2-sol",
  "contracts": ["anthropic_messages", "openai_chat_completions", "openai_responses"],
  "aliases": ["gpt-6.2-sol"],
  "provider_refs": { "openai": "gpt-6.2-sol" },
  "source": "builtin",
  "access": "open",
  "status": "active",
  "supported": true,
  "context_window": 1050000,
  "release_date": "2026-11-17",
  "knowledge_cutoff": "2026-06-01",
  "modalities": { "input": ["text", "image"], "output": ["text"] },
  "sampling_params": { "unsupported": ["temperature", "top_k", "top_p"] },
  "description_en": "...",
  "description_zh_cn": "...",
  "pricing_input_per_1m": 15,
  "pricing_output_per_1m": 75,
  "pricing_cache_read_per_1m": 0.75,
  "pricing_cache_write_per_1m": 18.75,
  "pricing_cache_write_1h_per_1m": null,
  "pricing_cache_write_12h_per_1m": 37.5,
  "request_pricing_tiers": [
    {
      "above_input_tokens": 272000,
      "input_per_1m": 30,
      "output_per_1m": 112.5,
      "cache_write_per_1m": 37.5,
      "cache_read_per_1m": 1.5,
      "cache_write_12h_per_1m": 75
    }
  ],
  "service_tiers": [
    {
      "service_tier": "fast",
      "pricing_input_per_1m": 30,
      "pricing_output_per_1m": 150,
      "pricing_cache_write_per_1m": 37.5,
      "pricing_cache_read_per_1m": 1.5,
      "pricing_cache_write_12h_per_1m": 75,
      "pricing_cache_write_1h_per_1m": null,
      "request_pricing_tiers": []
    }
  ],
  "input_tiers": [],
  "output_tiers": [],
  "cache_read_tiers": [],
  "operation_pricing": []
}
```

- `provider_refs` 与 `source` 仅在 `/api/v1/models` 返回。
- 模型对象不重复携带 `currency`，统一遵循 `/api/v1/public/pricing` 的全局币种 **人民币 `CNY (¥)`**，单位为 **元 / 百万 Token（`per 1M tokens`）**；`credits` 模式按 `price * credit_rate` 换算（`1 元 = 10,000 credits`）。
- `GET /v1/embeddings/models` 返回 `{ "object": "list", "data": [...] }`，每个模型自带 `pricing_summary` 数组（如 `openai/text-embedding-3-large` 为 `0.975 CNY/1M`、`openai/text-embedding-3-small` 为 `0.15 CNY/1M`、`qwen/qwen3-embedding-8b` 为 `0.3 CNY/1M`）。

### 1.4 个人与团队用量 / 账单 API（鉴权边界实测）

#### A. 个人视角（Web 控制台页面实际调用的后端 API）

| 业务场景 | 后端 API 路径 | 参数与分页 | 关键返回字段 |
|---|---|---|---|
| 个人用量总览（`/en/analytics` Overview） | `GET /api/v1/users/me/analytics/usage` | `date_from`、`date_to`、`timezone`、`tag`（最大回溯 90 天，不分页） | `total_requests`、`total_cost_credits`、`avg_latency_ms`、`error_rate`、`cache_hit_ratio`、`input_tokens`、`output_tokens`、`cache_creation_input_tokens`（含 `5m`/`1h`）、`cache_read_input_tokens`、`openai_cache_write*_tokens`、`openai_cached_input_tokens`、`request_volume[]`、`top_models[]` |
| 个人每日/分桶趋势（`/en/analytics` Series） | `GET /api/v1/users/me/analytics/usage/series` | `date_from`、`date_to`、`timezone`、`metric`（`credits\|tokens\|requests`）、`stack_by`（`model\|none`）、`compare`（`off\|prev\|month`）、`tag` | `totals[]: { bucket, requests, tokens, credits, errors, avg_latency_ms }`、`prev_totals[]`、`stack`、`stack_order` |
| 个人按模型/标签拆解 | `GET /api/v1/users/me/analytics/usage/breakdown` | `group_by`（`model\|tag:{key}`）、`date_from`、`date_to` | `top_entities[]: { id, name, total_requests, total_cost_credits, error_rate, input_tokens, output_tokens, cache_creation_*_tokens, cache_read_input_tokens, openai_cache_*_tokens }` |
| 个人单次请求明细与导出（`/en/requests`） | `GET /api/v1/requests`、`/api/v1/requests/export` | `date_from`、`date_to`、过滤参数、`sort_by`、`sort_order`、`limit`（默认 25）+ `offset` | `requests[]` 含 `id`、`ray_id`、`created_at`、`model`、`provider`、`service_tier`、`latency_ms`、`ttft_ms`、各输入/输出/缓存 Token、`cost_credits`、`cost`、`input_cost`、`output_cost`、`cache_read_cost`、`cache_write*_cost` |
| 个人简易 7 日概览（`/en/usage`） | `GET /api/v1/usage` | 无参数 | `requests_past_24h/30d`、`tokens_past_24h/30d`、`cost_past_24h/30d`、`daily_usage_7d[]`、`recent_requests[]` |
| 个人首页 24h / 昨日消耗（`/en/dashboard`） | `GET /api/v1/dashboard` | 无参数 | `credits: { consumed_past_24h, consumed_yesterday, ... }` |
| 个人余额变动流水（`/en/balance`） | `GET /api/v1/balance-transactions/history`、`/api/v1/balance-transactions` | `date_from`、`date_to` | `current_hour.net_change.credits`、`history[]: { timestamp, type, change, balance }` |
| 个人月度账单 | `GET /api/v1/users/me/bills` | `state`、`limit`、`offset` | 自托管模式默认隐藏月结账单菜单 |

#### B. 管理员 / 租户级接口（分两级）

1. **平台全局管理员级**（需 `role === "admin"` 的 Web JWT / Session）：
   - `GET /api/v1/analytics/usage/breakdown?group_by=user&date_from=...&date_to=...`（一次拉全员用量/费用/缓存；`group_by` 支持 `user`/`tenant`/`model`/`endpoint`/`tag:{key}`）
   - `GET /api/v1/analytics/usage`、`/series`、`/entity-series?group_by=user&entities={id1,id2,...}`
   - 交叉下钻：`/api/v1/analytics/usage/users/{user_id}/models`、`/models/users?model={canonical_id}`、`/endpoints/{endpoint_id}/users`
   - 财务汇总与 CSV 导出：`GET /api/v1/analytics/finance`（带 `format=csv` 直接导出 CSV）
   - 全平台请求日志与用户账单：`GET /api/v1/request-logs`、`/export`、`/api/v1/users`、`/api/v1/users/{id}/{usage,balance,balance-history}`、`/api/v1/admin/bills`
2. **组织租户管理员级**（需 `tenant_role` 为 `"owner"` 或 `"tenant_admin"` 的 Web JWT / Session）：
   - `GET /api/v1/tenants/{tenant_id}/analytics/usage`、`/breakdown`、`/series`
   - `GET /api/v1/tenants/{tenant_id}/requests`、`/export`、`/members`、`/billing/balance`

#### C. 鉴权实测硬结论（极其关键！）

- **个人 API Key（`sk-...`）无法调用任何用量、请求明细、流水、账单或管理员分析接口！** 使用 `Authorization: Bearer <API_KEY>` 或 `X-API-Key: <API_KEY>` 均返回 `HTTP 401 {"error":"Unauthorized"}`。
- 这些分析与管理员接口仅接受 Web 控制台登录态（`POST /api/v1/auth/login` 获取的短期 JWT `access_token` / `refresh_token`，或浏览器 `HttpOnly Session Cookie`）。
- **API Key 与免认证仅允许以下计费/模型接口**：
  1. `GET /api/v1/public/pricing`（免认证）
  2. `GET /api/v1/public/models`（免认证，含全部 56 个启用模型的完整人民币单价与缓存/阶梯单价）
  3. `GET /api/v1/balances/current`（支持 `Bearer <API_KEY>` 或 `X-API-Key`）
  4. `GET /api/v1/models`（仅支持 `X-API-Key`）

### 1.5 单次推理响应 `usage` 字段三协议精确对照

| 维度 | OpenAI Chat Completions (`/v1/chat/completions`) | OpenAI Responses (`/v1/responses`) | Anthropic Messages (`/v1/messages`) |
|---|---|---|---|
| 常规输入 Token | `usage.prompt_tokens` | `usage.input_tokens` | `usage.input_tokens`（仅非缓存常规输入） |
| 输出 Token | `usage.completion_tokens` | `usage.output_tokens` | `usage.output_tokens` |
| 推理/思考 Token | `usage.completion_tokens_details.reasoning_tokens` | `usage.output_tokens_details.reasoning_tokens` | `usage.output_tokens_details.thinking_tokens` |
| 总 Token | `usage.total_tokens` | `usage.total_tokens` | 无（需自行求和） |
| 缓存读取（Cache Read） | `usage.prompt_tokens_details.cached_tokens` | `usage.input_tokens_details.cached_tokens` | `usage.cache_read_input_tokens` |
| 缓存写入（Cache Write） | `usage.prompt_tokens_details.cache_write_tokens` | `usage.input_tokens_details.cache_write_tokens` | 总量 `usage.cache_creation_input_tokens`；TTL 细分 `usage.cache_creation.ephemeral_5m_input_tokens`、`ephemeral_1h_input_tokens` |
| 单次 `cost` 字段 | **无**（响应体与 HTTP 头均无） | **无**（响应体与 HTTP 头均无） | **无**（响应体与 HTTP 头均无） |
| 追踪头 | `Fh-Ray: <REDACTED>` | `Fh-Ray: <REDACTED>` | `Fh-Ray: <REDACTED>` |

### 1.6 对 NovaLab 全公司用量与费用设计的直接架构结论

1. **无需手抄价目表，也不需要求用户交出 Web 登录密码/Cookie**：NovaLab 后端可直接免认证调用 `GET <NOVOSENSE_FASTHUB_URL>/api/v1/public/models` 与 `/api/v1/public/pricing` 自动获取公司速石官方实时人民币单价（支持缓存读/写与超长上下文阶梯价；本地缓存并支持可选手动覆盖兜底）。
2. **本地精确统计 + 速石官方单价算钱**：DSH 本地 `novosense-account-admin` 按 `日期 × 模型` 持久化 4 项精确 Token（常规输入 / 输出 / 缓存读取 / 缓存写入），结合速石实时单价即可在工作台内实现按人、按模型、按任意日期范围的 Token 与人民币估算费用汇总，同时在页面提供直达速石控制台 `/en/admin/analytics` 的快捷跳转链接供财务对账。

---

## 二、公司项目盘真实目录结构、权限现状与项目 Skill 路径规范

### 2.1 典型路径与项目根层级

| 项目形态 | 占比 / 常见度 | 典型工作区 `pwd` 路径 | 项目根 `<PROJ_ROOT>` |
|---|---|---|---|
| **标准项目（主流）** | **96.5%** | `/home/project/<BU>/<PROJ_A>/user/<USER_1>`（或其子目录） | 上 2 级：`/home/project/<BU>/<PROJ_A>` |
| **归档嵌套变体** | 少量 | `/home/project/<BU>/Archive_projects/<PROJ_A>/user/<USER_1>` | 仍为上 2 级（**绝不能写死从 `/home/project` 往下固定 2 层**） |
| **特定 PDK 脚手架** | **~2.7%** | `/home/project/<BU>/<PROJ_A>/<SUB>/work_libs/<USER_1>/cds` | 上 4 级：`/home/project/<BU>/<PROJ_A>` |
| **个人独立目录** | 极常见 | `/nashome/<USER_1>/Project/...`、`/simulation/<USER_1>/...` | **无项目根** |

### 2.2 项目根识别标志与避坑

- **黄金标志（标准项目）**：同级同时存在 `env/` 与 `user/`，且 `env/` 内至少包含 `project.lib`、`project.cshrc`、`project.cdsinit`、`project.cdsenv` 之一。
- **脚手架标志**：含 `usr_lst`（或 `*_ic_start`）且子目录含 `cds_master/` + `work_libs/`。
- **不可单独作为标志（高频误判）**：
  - `.SOS/`：绝大多数个人家目录和公共盘根都有；
  - `cds.lib`：位于 `user/<USER_1>/` 和个人测试目录，不在项目根。

### 2.3 权限现状（直接决定读写架构）

- **无扩展 ACL、无 `setgid`、不按项目单独建组**（以个人私有组 + `analog` / `digital` / `layout` / `cad` 职能组为主）。
- **几乎全盘 `0755`**：
  - 项目根 `<PROJ_A>/`：CAD / `root` 属主，普通成员与项目负责人普遍**只读**；
  - `env/`、`user/`、`doc/`（多为指向负责人工作区的软链）：**仅项目负责人 `<LEADER>` 可写**，普通成员 `0755` 只读；
  - `user/<USER_1>/`：仅本人可写，同项目同事可读。
- **关键架构影响**：普通成员可以读取项目共享 Skill，但默认无权直接写入 `<PROJ_A>/` 或 `env/`。

### 2.4 必须处理的例外场景（高危防踩坑）

1. **`/nashome` 是指向 `/home` 的软链接**（`/nashome -> /home`），`$HOME` 默认走 `/nashome/<USER_1>`：
   - 路径匹配前必须做 `/nashome/` → `/home/` 归一化；
   - **重要工程警示**：所有涉及 `$HOME` / `cwd` 祖先链软链检查的代码（例如 `novosense-skill-hub` 私有删除或路径校验），必须正确区分系统级根软链 `/nashome -> /home` 与用户目录内的恶意软链，避免把生产机 `/nashome/<USER_1>` 误判为软链攻击！
2. **工作区与公共盘软链**：存在 `user/<USER_1>/simulation -> /simulation/<USER_1>`，且部分 `doc` / `pdk` 等公共目录存在失效软链，遍历时必须**静默跳过死软链**。
3. **跨项目 `cds.lib` 引用**：近半数 `cds.lib` 会引用其他项目库，但工作区项目归属必须**严格以 `cwd` 所在项目根为准**，不解析 `cds.lib` 自动挂载多项目。

### 2.5 推荐的「项目共享 Skill」自动匹配 + 手动绑定双机制规范

1. **路径归一化**：先把 `/nashome/` 归一化为 `/home/`；先按逻辑路径向上查找，未命中再对 `realpath`（若落在 `/home/project/` 下）重试。
2. **向上匹配优先级**：
   1. **显式覆盖最高优先**：用户通过技能中心手动绑定的当前工作区项目技能路径（持久化在个人 `~/.novalab`）或工作区/项目内的显式标记文件（如 `.novalab-project.json`）；
   2. **命中停止边界立即停止并返回“无项目根”**：`/`、`/home`、`/home/<USER_1>`、`/home/project`、`/home/project/cad_data`、`/home/libman`、`/home/share`、`/simulation`；
   3. **仅在 `/home/project/` 子树内**：优先按**黄金标志**（`env/` + `user/` + `env/project.*`）判定，其次按**脚手架标志**（`work_libs/` + `cds_master/`）判定项目根。
3. **推荐落盘与兼容读链**：
   - **默认立即可用路径**：`<PROJ_ROOT>/env/novalab/skills/`（契合共享环境目录定位，且 `<LEADER>` 已有写权限、全员有 `0755` 读权限，**零 IT 改造即可落地**）；
   - **兼容读取链**：依次探测 `<PROJ_ROOT>/novalab/skills/`（若后续 CAD 建项脚本预建 `2775` 专用管理组目录）→ `<PROJ_ROOT>/env/novalab/skills/` →（兼顾既有手动配置的 `NOVOSENSE_PROJECT_SKILLS_DIR`）。
4. **写入与提报降级**：项目负责人可直接发布，或在「项目共享」初始化同级 `skills-submissions/`。满足[服务器基线](server-baseline.md)的属组和权限要求后，成员可从「我的私有」在线提报，无需写入共享技能目录。提报箱不可用时导出 `.tgz` 交负责人合入。
