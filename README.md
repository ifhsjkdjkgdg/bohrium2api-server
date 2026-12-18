
# bohrium2api-server

把「玻尔·科学空间」（Bohrium SciX）桌面端的模型直接暴露成 OpenAI 兼容 HTTP API。单文件 Node.js 服务，零 npm 依赖，可部署在任意能访问 `www.bohrium.com` 的 Linux / Windows / 容器服务器上。

不依赖桌面端在线，不需要 `brain-node`，不需要 magpie，不需要本地插件；只需要账号登录态里的 `brmToken`。

## 为什么原插件不能上服务器

原插件的链路是：

```
插件 -> 本机网关 127.0.0.1:60380 -> 云端 sigma-search
         ^ 需要 BRAIN_SCIX_AUTH_TOKEN
         ^ 需要 brain-node 的 run 租约（一个 run 只允许一次模型调用）
         ^ 需要 scix.log 里的 x-scix-credential-generation
         ^ 需要本地 brain.db 查询 waiting_input
```

这些都绑在桌面端进程和本机文件上，所以它只能作为本机插件使用。

桌面端本机网关真正转发的云端接口只有两个：

```
POST https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2
GET  https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2
```

认证只需要 2 个东西：

| 项目 | 值 |
|---|---|
| `Authorization` | `Bearer <brmToken>` |
| `x-scix-execution` | `base64url(JSON)`，其中 `scenario` 必须是 `local_agent` |

`x-scix-execution` 里的 `storeId` / `sessionId` / `callId` / `runId` 只是 UUID，云端不要求它们对应本机 brain 的真实 run。服务端为每次请求生成一组随机 UUID 即可。这一点已在桌面端登录态下实测通过：流式输出、非流式、推理字段、工具调用全部正常返回。

因此服务端只需要：**一个能访问 bohrium.com 的运行环境 + 一个 brmToken**。

## 快速开始

要求：Node.js >= 20（推荐 22）。不需要 `npm install`。

### 1. 拿 token

Windows 上桌面端登录后，token 就在：

```
%LOCALAPPDATA%\com.bohrium.scix\.cookies
```

这个文件是 JSON 数组，里面 `raw_cookie` 以 `brmToken=` 开头的条目就是账号令牌。直接把整个 `.cookies` 文件拷到服务器即可；也可以运行脚本把 token 打印出来：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\extract-token.ps1
# 输出 eyJhbGciOi...
```

### 2. 启动

方式 A：直接读取桌面端 cookie 文件（服务器上推荐，方便后续更新 token）：

```bash
BOHR_COOKIES_FILE=/opt/bohrium2api/data/.cookies \
BOHR_API_KEY=sk-your-key \
PORT=8787 \
node server.mjs
```

方式 B：直接用 token：

```bash
BOHR_TOKEN='eyJhbGciOi...' \
BOHR_API_KEY=sk-your-key \
node server.mjs
```

Windows PowerShell：

```powershell
$env:BOHR_COOKIES_FILE = "$env:LOCALAPPDATA\com.bohrium.scix\.cookies"
$env:BOHR_API_KEY = "sk-your-key"
$env:PORT = "8787"
node .\server.mjs
```

启动日志：

```
[... ] bohrium2api-server 1.0.0 listening on http://0.0.0.0:8787
[... ] upstream=https://www.bohrium.com/bohrapi/v1/sigma-search tag=shrimp-brain-v2 auth=api_key token=cookies_file
```

### 3. 测试

```bash
# 模型列表
curl http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer sk-your-key"

# 流式
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"dsflash-high","stream":true,"messages":[{"role":"user","content":"你好"}]}'

# 非流式
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"dsflash-high","stream":false,"messages":[{"role":"user","content":"你好"}]}'
```

客户端配置：Base URL 填 `http://<服务器IP>:8787/v1`，API Key 填 `BOHR_API_KEY`，模型名见 `/v1/models`。

## Docker 部署

```bash
docker build -t bohrium2api-server .

mkdir -p /opt/bohrium2api/data
cp /path/to/.cookies /opt/bohrium2api/data/.cookies
sudo chown 1000:1000 /opt/bohrium2api/data/.cookies
sudo chmod 600 /opt/bohrium2api/data/.cookies

docker run -d --name bohrium2api --restart unless-stopped \
  -p 8787:8787 \
  -e BOHR_API_KEY=sk-your-key \
  -e BOHR_COOKIES_FILE=/data/.cookies \
  -v /opt/bohrium2api/data:/data:ro \
  bohrium2api-server
```

或者复制 `.env.example` 为 `.env`，填好 `BOHR_API_KEY`、`BOHR_COOKIES_FILE`，然后：

```bash
docker compose up -d --build
```

如果 8787 已被 nginx 等占用，在 `.env` 中设置：

```
BOHR_HOST_BIND=127.0.0.1
BOHR_HOST_PORT=8792
```

nginx 再加一个路径反代即可（SSE 必须关闭 `proxy_buffering`）：

```nginx
location ^~ /bohrium/ {
    proxy_pass http://127.0.0.1:8792/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

对外 Base URL 为 `http://<服务器>/bohrium/v1`。

## systemd 部署

```bash
sudo mkdir -p /opt/bohrium2api
sudo cp server.mjs package.json bohrium2api.service /opt/bohrium2api/
sudo cp .env.example /opt/bohrium2api/.env
sudo install -d -m 700 /opt/bohrium2api/data
sudo cp /path/to/.cookies /opt/bohrium2api/data/.cookies
sudo chmod 600 /opt/bohrium2api/data/.cookies
sudo nano /opt/bohrium2api/.env          # 填 BOHR_API_KEY、BOHR_COOKIES_FILE=/opt/bohrium2api/data/.cookies
sudo cp /opt/bohrium2api/bohrium2api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bohrium2api
```

## 配置项

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `BOHR_HOST_BIND` | `0.0.0.0` | docker compose 宿主机绑定地址 |
| `BOHR_HOST_PORT` | `8787` | docker compose 宿主机端口 |
| `HOST` | `0.0.0.0` | 容器内监听地址 |
| `PORT` | `8787` | 容器内监听端口 |
| `BOHR_API_KEY` | 空 | 客户端调用 `/v1/*` 需要的 API Key，可用逗号分隔多个；为空表示不校验 |
| `BOHR_COOKIES_FILE` | 空 | 桌面端 `.cookies` 文件路径；每次请求读取，替换文件即可刷新 token |
| `BOHR_TOKEN` | 空 | 直接提供 brmToken |
| `BOHR_TOKEN_FILE` | 空 | 只包含 brmToken 的文件路径 |
| `BOHR_BASE_URL` | `https://www.bohrium.com/bohrapi/v1/sigma-search` | 上游基础地址 |
| `BOHR_TAG` | `shrimp-brain-v2` | 上游 URL 的 `tag` 参数 |
| `BOHR_DEFAULT_MODEL` | `dsflash-high` | 请求未带 model 时使用 |
| `BOHR_MAX_BODY_BYTES` | `67108864` | 请求体上限（默认 64 MB，给图片输入留余量） |
| `BOHR_UPSTREAM_TIMEOUT_MS` | `0` | 上游超时；0 表示不设超时，依赖客户端断开取消 |
| `BOHR_STORE_ID` | 随机 UUID | 写入 `x-scix-execution.storeId` |

## 模型

`/v1/models` 实时读取上游目录并过滤 `presentation.visible`，缓存 5 分钟；上游不可用时回退内置列表：

| 模型 ID | 名称 | 上下文 | 最大输出 | 图片 |
|---|---|---:|---:|---|
| `dspro-high` | DeepSeek V4 Pro | 1,000,000 | 384,000 | 否 |
| `dsflash-high` | DeepSeek V4.1 Flash 1214 | 1,000,000 | 384,000 | 否 |
| `glm-5.3f` | GLM-5.3-Flash | 1,000,000 | 131,072 | 是 |
| `glm-5.4` | GLM-5.4 | 1,000,000 | 131,072 | 是 |
| `kimi-k3` | Kimi K3 | 1,050,000 | 128,000 | 是 |
| `kimi-k3.1-pro` | Kimi K3.1 Pro | 1,000,000 | 128,000 | 是 |
| `qwen4-max` | Qwen4-Max | 1,000,000 | 262,144 | 是 |

上游目录里还有 `standard`、`advanced` 等 `visible=false` 的内部模型，默认不对外暴露。

## 支持的能力

- `POST /v1/chat/completions`，`stream=true` 和 `stream=false` 都支持；上游只接受 SSE，服务端对非流式做聚合。
- 推理字段：`reasoning_content` 原样返回，并双写 `reasoning` 字段。
- 工具调用：`tools`、`tool_choice`、`parallel_tool_calls` 透传，流式 tool_calls 和非流式聚合都处理。
- 多模态图片输入：`messages[].content` 里的 `image_url` 原样透传。
- `temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`response_format`、`seed` 等参数透传。
- `reasoning_effort` 归一化：`low/high/max`，以及 `none/minimal -> low`、`medium -> high`、`xhigh/ultra -> max`。
- `GET /v1/models`、`GET /health`、CORS 预检。
- 上游错误按 OpenAI 错误格式返回；客户端断开时自动取消上游请求。

## 注意

- 这个服务等价于你的玻尔账号凭证使用入口。`BOHR_API_KEY` 务必设置；对外开放时把 8787 放到反向代理 + HTTPS 后面，不要直接裸露公网。
- token 过期时 `/health` 返回 `503` 且 `tokenExpired: true`，`tokenExpiresAt` 显示过期时间。在桌面端重新登录后重新拷贝 `.cookies`；服务端每次请求都会重新读取 `BOHR_COOKIES_FILE`，不需要重启。
- `brmToken` 是账号级令牌，不是官方 API Key。上游协议如果改版，只需要改 `server.mjs` 顶部的 `UPSTREAM_PATH`、`MODELS_PATH` 和 `buildExecutionHeader`。
- 请求由 Bohrium 账号计费，与桌面端使用同一额度。

## 文件

- `server.mjs` — 服务端本体，单文件
- `extract-token.ps1` — Windows 下从 `.cookies` 提取 brmToken
- `Dockerfile`、`docker-compose.yml`、`.env.example`
- `bohrium2api.service` — systemd 单元

## License

MIT
