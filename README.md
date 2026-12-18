# bohrium2api-server

把「玻尔·科学空间」（Bohrium SciX）桌面端的模型暴露成 OpenAI 兼容 HTTP API。单文件 Node.js，零 npm 依赖，可部署在 Linux / Windows / Docker。

不依赖桌面端在线，只需要账号登录态里的 `brmToken`。

## 特性

- `POST /v1/chat/completions`：流式（SSE）与非流式都支持
- `GET /v1/models`、`GET /health`
- 推理字段 `reasoning_content` 原样返回，并双写 `reasoning`
- 工具调用：`tools`、`tool_choice`、`parallel_tool_calls` 透传
- 图片输入：`messages[].content` 里的 `image_url` 透传
- 参数透传：`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`response_format`、`seed` 等
- `reasoning_effort` 归一化：`low` / `high` / `max`（`none`、`minimal` → `low`；`medium` → `high`；`xhigh`、`ultra` → `max`）
- 客户端断开时自动取消上游请求；上游错误按 OpenAI 格式返回

## 上游接口

服务端直连云端，不走桌面端本机网关：

```
POST https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2
GET  https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2
```

| 请求头 | 值 |
|---|---|
| `Authorization` | `Bearer <brmToken>` |
| `x-scix-execution` | `base64url(JSON)`，其中 `scenario` 必须是 `local_agent` |

`x-scix-execution` 里的 `storeId` / `sessionId` / `callId` / `runId` 只是 UUID，服务端每次请求随机生成。

## 快速开始

要求 Node.js >= 20（推荐 22），不需要 `npm install`。

### 1. 获取 token

Windows 桌面端登录后，cookie 文件位于：

```
%LOCALAPPDATA%\com.bohrium.scix\.cookies
```

文件是 JSON 数组，`raw_cookie` 以 `brmToken=` 开头的条目即账号令牌。直接把文件拷到服务器，或运行脚本打印 token：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\extract-token.ps1
```

### 2. 启动

```bash
# 方式 A：读取 cookie 文件（推荐，替换文件即可刷新 token）
BOHR_COOKIES_FILE=/opt/bohrium2api/data/.cookies \
BOHR_API_KEY=sk-your-key \
node server.mjs

# 方式 B：直接给 token
BOHR_TOKEN='eyJhbGciOi...' \
BOHR_API_KEY=sk-your-key \
node server.mjs
```

PowerShell：

```powershell
$env:BOHR_COOKIES_FILE = "$env:LOCALAPPDATA\com.bohrium.scix\.cookies"
$env:BOHR_API_KEY = "sk-your-key"
node .\server.mjs
```

### 3. 验证

```bash
curl http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer sk-your-key"

curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"dsflash-high","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

客户端配置：Base URL 填 `http://<服务器IP>:8787/v1`，API Key 填 `BOHR_API_KEY`。

## 模型

`/v1/models` 实时读取上游目录并过滤 `presentation.visible`，缓存 5 分钟；上游不可用时回退内置列表。

| 模型 ID | 名称 | 上下文 | 最大输出 | 图片 |
|---|---|---:|---:|---|
| `dspro-high` | DeepSeek V4 Pro | 1,000,000 | 384,000 | 否 |
| `dsflash-high` | DeepSeek V4.1 Flash 1214 | 1,000,000 | 384,000 | 否 |
| `glm-5.3f` | GLM-5.3-Flash | 1,000,000 | 131,072 | 是 |
| `glm-5.4` | GLM-5.4 | 1,000,000 | 131,072 | 是 |
| `kimi-k3` | Kimi K3 | 1,050,000 | 128,000 | 是 |
| `kimi-k3.1-pro` | Kimi K3.1 Pro | 1,000,000 | 128,000 | 是 |
| `qwen4-max` | Qwen4-Max | 1,000,000 | 262,144 | 是 |

上游目录里还有 `standard`、`advanced` 等 `visible=false` 的内部模型，默认不暴露。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `8787` | 监听端口 |
| `BOHR_API_KEY` | 空 | 客户端调用 `/v1/*` 的 API Key，可逗号分隔多个；为空不校验 |
| `BOHR_COOKIES_FILE` | 空 | 桌面端 `.cookies` 路径，每次请求读取 |
| `BOHR_TOKEN` | 空 | 直接提供 brmToken |
| `BOHR_TOKEN_FILE` | 空 | 只包含 brmToken 的文件路径 |
| `BOHR_BASE_URL` | `https://www.bohrium.com/bohrapi/v1/sigma-search` | 上游基础地址 |
| `BOHR_TAG` | `shrimp-brain-v2` | 上游 URL 的 `tag` 参数 |
| `BOHR_DEFAULT_MODEL` | `dsflash-high` | 请求未带 model 时使用 |
| `BOHR_MAX_BODY_BYTES` | `67108864` | 请求体上限（64 MB） |
| `BOHR_UPSTREAM_TIMEOUT_MS` | `0` | 上游超时，0 表示不设超时 |
| `BOHR_STORE_ID` | 随机 UUID | 写入 `x-scix-execution.storeId` |
| `BOHR_HOST_BIND` | `0.0.0.0` | docker compose 宿主机绑定地址 |
| `BOHR_HOST_PORT` | `8787` | docker compose 宿主机端口 |

## Docker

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

### 反向代理

`.env` 中指定宿主机绑定和端口：

```
BOHR_HOST_BIND=127.0.0.1
BOHR_HOST_PORT=8792
```

nginx 路径反代（SSE 必须关闭 `proxy_buffering`）：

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

## systemd

```bash
sudo mkdir -p /opt/bohrium2api
sudo cp server.mjs package.json bohrium2api.service /opt/bohrium2api/
sudo cp .env.example /opt/bohrium2api/.env
sudo install -d -m 700 /opt/bohrium2api/data
sudo cp /path/to/.cookies /opt/bohrium2api/data/.cookies
sudo chmod 600 /opt/bohrium2api/data/.cookies
sudo nano /opt/bohrium2api/.env    # 填 BOHR_API_KEY、BOHR_COOKIES_FILE=/opt/bohrium2api/data/.cookies
sudo cp /opt/bohrium2api/bohrium2api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bohrium2api
```

## 说明

- `BOHR_API_KEY` 务必设置；对外开放时把 8787 放到反向代理 + HTTPS 后面。
- token 过期时 `/health` 返回 `503` 和 `tokenExpired: true`，`tokenExpiresAt` 显示过期时间。在桌面端重新登录后替换 `.cookies` 即可，不需要重启。
- 请求由 Bohrium 账号计费，与桌面端共用额度。
- 上游协议改版时，改 `server.mjs` 顶部的 `UPSTREAM_PATH`、`MODELS_PATH`、`buildExecutionHeader`。

## 文件

- `server.mjs` — 服务端本体
- `extract-token.ps1` — 从 `.cookies` 提取 brmToken
- `Dockerfile`、`docker-compose.yml`、`.env.example`
- `bohrium2api.service` — systemd 单元

## License

MIT
