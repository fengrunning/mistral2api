<p align="center">
  <img src="docs/banner.png" alt="Mistral Vibe Gateway" width="100%">
</p>

<h1 align="center">Mistral Vibe Gateway</h1>

<p align="center">
  把多个 Mistral Vibe Code / Studio 账号聚合为一个稳定、可观测的 OpenAI 兼容网关。
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.0.0-FF3D00?style=flat-square&labelColor=17171D">
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D22.13-FF7A00?style=flat-square&labelColor=17171D">
  <img alt="storage" src="https://img.shields.io/badge/storage-SQLite%20(node%3Asqlite)-B1004B?style=flat-square&labelColor=17171D">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-2B2B33?style=flat-square&labelColor=17171D">
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#客户端接入">客户端接入</a> ·
  <a href="#环境变量">环境变量</a> ·
  <a href="#生产部署">生产部署</a> ·
  <a href="#常见问题">常见问题</a>
</p>

> **非官方项目**：本项目与 Mistral AI 没有隶属关系。请使用自己的账号，并遵守 Mistral 服务条款、配额和使用限制。

## 这是什么

Mistral Vibe Gateway 是一个可独立部署的服务端网关。它在本地或服务器上接收标准 OpenAI Chat Completions 请求，再将请求路由到一个或多个 Mistral Vibe Code 账号，并在额度耗尽、限流或上游异常时自动切换账号。

它适合以下场景：

- 让 Cursor、Open WebUI、Cherry Studio、ChatBox、OpenAI SDK 等客户端接入 Mistral Vibe。
- 聚合多个 Mistral 账号，统一管理额度、并发、冷却和模型可用性。
- 在 Vibe Code 额度与 Studio/API 额度之间自动回退。
- 需要 Web 管理后台、请求日志和成本统计，但不想引入数据库或额外 npm 依赖。

## 核心能力

- **OpenAI 兼容接口**：支持 `GET /v1/models` 与 `POST /v1/chat/completions`，包括流式 SSE 和非流式 JSON。
- **多账号池与故障转移**：智能均衡、最少并发、轮询、最低额度优先；支持会话粘性和冷却恢复。
- **双额度策略**：优先消耗 Vibe Code 额度，耗尽后自动切换到同账号的 Studio/API 额度。
- **Mistral 协议适配**：处理 `reasoning_effort`、思考块、工具调用 ID、图片上限、前缀缓存和 `x-affinity`。
- **实时模型与成本统计**：从账号同步模型目录，根据单价计算输入、缓存输入、输出成本，并写入 SQLite；支持按模型、账号、网关 API Key 和会话查看 Token 用量与估算成本。
- **账号批量备份与恢复**：账号池支持一键导出完整 JSON，并在另一台网关批量导入；保留每个账号的 Vibe / Studio Key、Base URL、优先级和启用状态。
- **内置 Web 控制台**：管理账号、PKCE 登录、模型、网关 API Key、路由策略、预算和请求日志。
- **账号级流式测试**：从账号卡片选择模型直接发起流式测试，查看 HTTP 状态、首字耗时、总耗时和响应预览；测试不会触发账号冷却、自动切号或写入正式请求统计。
- **多核高并发部署**：内置 `node:cluster` 多 Worker 架构（Primary 单写者 + Worker 纯内存转发）、`undici` 连接池、SQLite 小时级预聚合与批量事务落盘，支持直接运行或 Docker Compose。

```text
OpenAI 客户端
      │  OpenAI Chat Completions
      ▼
┌─────────────────────┐
│ Mistral Vibe Gateway │
│ 鉴权 / 调度 / 故障转移 │
└──────────┬──────────┘
           │
     ┌─────┴─────┐
     ▼           ▼
Vibe 账号 A   Vibe 账号 B ...
     │           │
     └─────┬─────┘
           ▼
  Vibe Code / Studio API
```

## 快速开始

### 方式一：Docker Compose（推荐）

```sh
git clone https://github.com/fengrunning/mistral2api.git
cd mistral2api
cp .env.example .env
```

编辑 `.env`，**必须把 `ADMIN_TOKEN` 改成足够长的随机字符串**：

```dotenv
ADMIN_TOKEN=replace-with-a-long-random-admin-token
```

启动服务：

```sh
docker compose up -d --build
docker compose logs -f
```

启动后访问：

| 用途 | 地址 |
| --- | --- |
| Web 管理后台 | `http://<服务器IP>:3080/` |
| OpenAI Base URL | `http://<服务器IP>:3080/v1` |
| 健康检查 | `http://<服务器IP>:3080/health` |

> Windows PowerShell 可使用 `Copy-Item .env.example .env` 代替 `cp`。

### 方式二：Node.js 直接运行

要求 **Node.js >= 22.23.1**，推荐 Node.js 24 LTS。

```sh
npm ci --omit=dev
cp .env.example .env
# 编辑 .env，设置 ADMIN_TOKEN
npm start
```

开发时自动重载：

```sh
npm run dev
```

### 通过 HTTP(S) 代理访问 Mistral

如果本机必须通过代理访问外网，请在 `.env` 中配置：

```dotenv
HTTP_PROXY=http://127.0.0.1:7897
HTTPS_PROXY=http://127.0.0.1:7897
NO_PROXY=localhost,127.0.0.1,::1
```

`npm start` 和 `npm run dev` 已启用 Node.js 的 `--use-env-proxy`，会在启动时读取这些变量。直接运行源码时也必须使用：

```sh
node --env-file-if-exists=.env --use-env-proxy src/server.js
```

只设置系统代理而不使用该参数时，Node.js 原生 `fetch` 不会自动走代理，账号额度和模型同步可能显示 `fetch failed`。

> 如果启动时留空 `ADMIN_TOKEN`，服务会生成一个随机管理员 Token，并只在首次启动日志中打印一次。生产环境建议显式配置固定 Token。

## 首次使用

1. 打开 Web 控制台并登录。
2. 进入 **账号池**，使用 **Mistral 浏览器登录 (PKCE)**、**手动添加账号**，或通过 **批量导入** 导入 TXT / JSON 账号列表。
3. 如有 Studio/API Key，可一并填写，以启用 Vibe 额度耗尽后的自动回退。
4. 进入 **模型目录**，点击 **从账号池同步模型**。
5. 进入 **网关与设置**，创建一个 `mvg-...` 格式的网关 API Key。
6. 将客户端的 Base URL 设置为 `http://<host>:3080/v1`，API Key 设置为刚创建的网关 Key。

PKCE 登录需要浏览器回调。远程服务器无法弹出本地浏览器时，可复制授权链接到本机浏览器完成登录。

批量导出生成的 JSON 文件包含 Vibe / Studio API Key 明文，可用于跨网关备份恢复；请仅在可信设备保存，不要提交到 Git 或公开分享。导入时重复 API Key 或同名账号会自动跳过。

## 客户端接入

| 配置项 | 值 |
| --- | --- |
| Base URL | `http://<host>:3080/v1` |
| API Key | Web 控制台创建的 `mvg-...` 网关 Key |
| Model | 从 `GET /v1/models` 返回的模型 ID |

查看当前可用模型：

```sh
curl http://localhost:3080/v1/models \
  -H "Authorization: Bearer mvg-your-gateway-key"
```

发起流式对话：

```sh
curl http://localhost:3080/v1/chat/completions \
  -H "Authorization: Bearer mvg-your-gateway-key" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: session-demo-1" \
  -d '{
    "model": "deepseek-v4-1-flash-1017",
    "messages": [
      { "role": "user", "content": "用一句话解释前缀缓存。" }
    ],
    "stream": true
  }'
```

`X-Session-Id` 为可选项。相同的会话 ID 会优先调度到同一账号，以提高 Mistral 前缀缓存命中率。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 服务监听地址 |
| `PORT` | `3080` | 服务监听端口 |
| `DATA_DIR` | `./data` | SQLite、主密钥等持久化数据目录 |
| `DB_PATH` | `${DATA_DIR}/gateway.db` | 可选，自定义 SQLite 文件路径 |
| `ADMIN_TOKEN` | 自动生成 | Web 控制台管理员密码 / Bearer Token，生产环境必须显式设置 |
| `PROXY_API_KEYS` | 空 | 逗号分隔的静态网关 Key，也可在 Web 控制台动态创建 |
| `ALLOW_UNAUTHENTICATED_PROXY` | `false` | 是否允许无 Key 调用 `/v1/*`，仅限可信内网 |
| `ENCRYPTION_KEY` | 自动生成 | 加密数据库内 Mistral 密钥；支持 64 位 hex 或任意口令 |
| `MISTRAL_API_KEY` | 空 | 首次启动且账号池为空时，自动导入的 Vibe Code Key |
| `MISTRAL_STUDIO_API_KEY` | 空 | 与 `MISTRAL_API_KEY` 配套的 Studio/API Key |
| `MISTRAL_BASE_URL` | `https://api.mistral.ai/v1` | 默认 Mistral 上游地址 |
| `MISTRAL_MODELS_DEV_URL` | `https://models.dev/api.json` | 模型元数据补全源 |
| `HTTP_PROXY` | 空 | 出站 HTTP 代理，例如 `http://127.0.0.1:7897` |
| `HTTPS_PROXY` | 空 | 出站 HTTPS 代理，通常与 `HTTP_PROXY` 相同 |
| `NO_PROXY` | `localhost,127.0.0.1,::1` | 不经过代理的地址列表 |
| `OUTBOUND_IPS` | 空 | 逗号分隔的宿主机多出口 IP 列表；配置后为每个账号自动均衡并持久化固定绑定一个出口 IP（单账号永不跨 IP） |
| `TRUST_PROXY` | `false` | 位于可信反向代理后时设为 `true` |
| `MAX_BODY_BYTES` | `134217728` | 请求体上限，默认 128 MB |
| `WORKERS` | `auto` | Cluster Worker 进程数（`auto` 最多起 16 核，`1` 为单进程，支持 `1-64`） |
| `LOG_MAX_ROWS` | `200000` | `request_logs` 明细表滚动保留行数上限（不影响小时级汇总统计） |
| `LOG_FLUSH_INTERVAL_MS` | `1000` | SQLite 批量事务落盘周期（毫秒） |
| `LOG_ERRORS_ONLY` | `false` | 设为 `true` 时明细表仅记录非 2xx 错误，小时级用量与成本仍全量统计 |
| `USAGE_CACHE_TTL_MS` | `15000` | 管理后台 `/api/overview` 与 `/api/usage` 统计结果内存缓存时长（毫秒） |

## 数据与安全

- SQLite 数据库默认位于 `data/gateway.db`。
- 如果没有配置 `ENCRYPTION_KEY`，系统会在 `data/.master.key` 自动生成主密钥。
- **备份时必须同时备份 `gateway.db` 和 `.master.key`**，否则数据库内的 Mistral 密钥无法解密。
- `.env`、`data/`、数据库和日志文件均已被 `.gitignore` 忽略，请勿提交到 Git。
- 管理后台 Cookie 使用 `HttpOnly` 和 `SameSite=Strict`；网关 Key 保存 SHA-256 哈希用于鉴权，并同步以 AES-256-GCM 加密保存以便后台随时复制；Mistral 密钥使用 AES-256-GCM 加密。
- 不要把 `ADMIN_TOKEN` 设置为示例值，不要公开暴露无 TLS 的管理后台。
- 不要在生产环境启用 `ALLOW_UNAUTHENTICATED_PROXY`，除非服务只在可信内网中使用。

## 生产部署

推荐让网关监听本机回环地址，再由 Nginx、Caddy 或 Traefik 提供 HTTPS：

```yaml
# docker-compose.yml
ports:
  - "127.0.0.1:3080:3080"
```

反向代理需要：

- 设置 `TRUST_PROXY=true`。
- 传递 `Host`、`X-Forwarded-For` 和 `X-Forwarded-Proto`。
- 对 `/v1/chat/completions` 关闭响应缓冲，避免 SSE 流式输出被延迟。
- 限制管理后台的访问来源，或增加额外身份认证。
- 定期备份 `data/`，并限制目录权限。

## 接口范围

当前公开兼容接口只有：

- `GET /v1/models`：返回合并后的模型目录、价格、上下文和思考档位。
- `POST /v1/chat/completions`：对话补全，支持流式与非流式。

暂不提供 Embeddings、Images、Responses API、Files 等其他 OpenAI 接口。客户端应支持自定义 OpenAI Base URL，并能接受仅实现 Chat Completions 的兼容层。

其他 `/api/*` 路由由内置 Web 控制台使用，不属于稳定公共 API。

## 常见问题

### 登录后台时提示认证失败

确认 `.env` 中的 `ADMIN_TOKEN` 已经修改，并且重启了容器或服务。若首次启动使用了自动生成的 Token，请查看启动日志；也可以通过设置新的 `ADMIN_TOKEN` 后重启来更换。

### 客户端返回 401

客户端应使用 Web 控制台创建的 `mvg-...` 网关 Key，而不是管理员 `ADMIN_TOKEN`。请求头格式为：

```http
Authorization: Bearer mvg-your-gateway-key
```

### 模型列表为空或提示模型不可用

先在 Web 控制台执行 **从账号池同步模型**，确认至少有一个健康账号；再检查该账号套餐是否支持目标模型。

### 额度读取错误：`fetch failed`

优先检查能否访问 `https://api.mistral.ai`。如果浏览器或 `curl` 通过代理可以访问，但控制台仍显示 `fetch failed`，通常是因为 Node.js 原生 `fetch` 默认不读取 `HTTP_PROXY/HTTPS_PROXY`。请按上面的 **通过 HTTP(S) 代理访问 Mistral** 配置 `.env`，并使用 `npm start` 重启服务。新版错误提示会附带底层原因，例如 `UND_ERR_CONNECT_TIMEOUT`、`ENOTFOUND` 或 TLS 错误。

### 请求中途失败或频繁切换账号

检查上游限流、账号额度和网络状况。单账号默认软并发为 8；多账号场景可在设置中尝试 **最少并发优先**，并适当调整流式首包超时、非流式 Headers 超时、最大并发和故障转移次数。

### 流式输出在反向代理后卡住

确认反向代理已关闭响应缓冲，并正确传递 `X-Forwarded-Proto`。使用 Caddy/Nginx 时不要对 SSE 响应启用压缩或缓存。

### 日志出现 `ExperimentalWarning: SQLite`

这是 Node.js 内置 `node:sqlite` 的实验性功能提示，通常不影响运行。生产环境建议使用 Docker 镜像中固定的 Node.js 24。

## 开发与测试

```sh
npm test
```

目录概览：

```text
src/
├── server.js        # 启动入口与优雅停机
├── app.js           # HTTP 路由、安全头与静态资源
├── config.js        # 环境变量与运行配置
├── db.js            # SQLite 持久化与密钥加密
├── auth.js          # 管理员会话与网关 Key 鉴权
├── catalogue.js     # 模型目录、价格与元数据
├── mistral-wire.js  # Mistral 请求清洗、工具适配与 SSE 转换
├── pool.js          # 多账号调度、额度、冷却与故障转移
├── pkce.js          # PKCE S256 授权
├── proxy.js         # OpenAI 兼容代理
└── admin-api.js     # 管理后台 API
public/              # 无构建步骤的 Web 控制台
test/                # Node.js 内置测试
```

## 致谢与许可

本项目由 DeepSeek Harness 插件 `@khuraie/dsh-mistral-vibe-provider`（派生自 Meltartica 的 `dsh-mistral-vibe`）改造而来，保留了 Mistral 协议适配、模型目录、PKCE 登录和预算监控等能力，并重构为可独立部署的多账号服务端网关。

MIT © 2026 Meltartica and Mars-Sea。详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
