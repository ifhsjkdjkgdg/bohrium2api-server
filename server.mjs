#!/usr/bin/env node
// Bohrium SciX (玻尔·科学空间) model gateway -> OpenAI-compatible HTTP API.
//
// Direct upstream (no desktop app, no brain-node, no magpie):
//   POST {BASE}/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2
//   GET  {BASE}/api/v1/scix/llm/models?tag=shrimp-brain-v2
// Auth: Authorization: Bearer <brmToken> (from the desktop app cookie store).
// Execution context: x-scix-execution = base64url(JSON), with scenario=local_agent.
//
// Requires Node.js >= 20. Zero npm dependencies.

import http from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID, timingSafeEqual } from "node:crypto";

const VERSION = "1.0.0";
const UPSTREAM_PATH = "/api/v1/scix/llm/chat/completions";
const MODELS_PATH = "/api/v1/scix/llm/models";

const DEFAULT_BASE_URL = "https://www.bohrium.com/bohrapi/v1/sigma-search";
const DEFAULT_TAG = "shrimp-brain-v2";

const ALLOWED_BODY_KEYS = [
  "model",
  "messages",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "stop",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning_effort",
  "response_format",
  "seed",
  "presence_penalty",
  "frequency_penalty",
];

const FALLBACK_MODELS = [
  { id: "dspro-high", name: "DeepSeek V4 Pro", context: 1_000_000, output: 384_000, image: false },
  { id: "dsflash-high", name: "DeepSeek V4.1 Flash 1214", context: 1_000_000, output: 384_000, image: false },
  { id: "glm-5.3f", name: "GLM-5.3-Flash", context: 1_000_000, output: 131_072, image: true },
  { id: "glm-5.4", name: "GLM-5.4", context: 1_000_000, output: 131_072, image: true },
  { id: "kimi-k3", name: "Kimi K3", context: 1_050_000, output: 128_000, image: true },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", context: 1_000_000, output: 128_000, image: true },
  { id: "qwen4-max", name: "Qwen4-Max", context: 1_000_000, output: 262_144, image: true },
].map((m) => ({ ...m, reasoning_efforts: ["low", "high", "max"] }));

const config = {
  host: process.env.HOST || "0.0.0.0",
  port: Number(process.env.PORT || 8787),
  baseUrl: (process.env.BOHR_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""),
  tag: process.env.BOHR_TAG || DEFAULT_TAG,
  token: process.env.BOHR_TOKEN || "",
  tokenFile: process.env.BOHR_TOKEN_FILE || "",
  cookiesFile: process.env.BOHR_COOKIES_FILE || "",
  defaultModel: process.env.BOHR_DEFAULT_MODEL || "dsflash-high",
  apiKeys: (process.env.BOHR_API_KEY || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  maxBodyBytes: Number(process.env.BOHR_MAX_BODY_BYTES || 64 * 1024 * 1024),
  upstreamTimeoutMs: Number(process.env.BOHR_UPSTREAM_TIMEOUT_MS || 0),
  storeId: process.env.BOHR_STORE_ID || randomUUID(),
};

class ProxyConfigError extends Error {}
class UpstreamError extends Error {
  constructor(status, payload) {
    super(payload?.error?.message || payload?.message || `upstream HTTP ${status}`);
    this.status = status;
    this.payload = payload;
  }
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function oaiError(status, message, code, type = "invalid_request_error") {
  return {
    error: { message, type, code, param: null },
  };
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function clientAuthorized(req) {
  if (config.apiKeys.length === 0) return true;
  let key = "";
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    key = auth.slice(7).trim();
  }
  if (!key && typeof req.headers["x-api-key"] === "string") {
    key = req.headers["x-api-key"].trim();
  }
  return config.apiKeys.some((k) => safeEqual(k, key));
}

function extractTokenFromText(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const field of ["brmToken", "sso-brmToken"]) {
      for (const e of entries) {
        if (e && typeof e === "object" && typeof e[field] === "string" && e[field]) {
          return e[field].trim();
        }
      }
    }
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      const cookie = e.raw_cookie || e.cookie || "";
      if (typeof cookie !== "string") continue;
      const m = /(?:^|;\s*)brmToken=([^;\s]+)/.exec(cookie);
      if (m) return m[1].trim();
    }
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      const cookie = e.raw_cookie || e.cookie || "";
      if (typeof cookie !== "string") continue;
      const m = /(?:^|;\s*)sso-brmToken=([^;\s]+)/.exec(cookie);
      if (m) return m[1].trim();
    }
  } catch {
    const m = /(?:^|;\s*)(?:sso-)?brmToken=([^;\s]+)/.exec(raw);
    if (m) return m[1].trim();
    if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(raw)) return raw;
  }
  return "";
}

function readToken() {
  let token = "";
  if (config.cookiesFile) {
    let text;
    try {
      text = readFileSync(config.cookiesFile, "utf8");
    } catch (e) {
      throw new ProxyConfigError(`cannot read BOHR_COOKIES_FILE: ${e.message}`);
    }
    token = extractTokenFromText(text);
    if (!token) throw new ProxyConfigError(`no brmToken found in BOHR_COOKIES_FILE`);
  } else if (config.tokenFile) {
    try {
      token = readFileSync(config.tokenFile, "utf8").trim();
    } catch (e) {
      throw new ProxyConfigError(`cannot read BOHR_TOKEN_FILE: ${e.message}`);
    }
  } else {
    token = config.token;
  }
  token = String(token || "").trim().replace(/^Bearer\s+/i, "");
  if (!token) throw new ProxyConfigError("Bohrium token is not configured (set BOHR_TOKEN or BOHR_COOKIES_FILE)");
  return token;
}

function jwtExpSeconds(token) {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const json = Buffer.from(part, "base64url").toString("utf8");
    const payload = JSON.parse(json);
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

function resolveToken() {
  const token = readToken();
  const exp = jwtExpSeconds(token);
  if (exp && exp * 1000 <= Date.now() + 5000) {
    throw new ProxyConfigError(
      `Bohrium token expired at ${new Date(exp * 1000).toISOString()}; copy a fresh cookie from the desktop app`,
    );
  }
  return token;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > config.maxBodyBytes) {
      const err = new Error("request body too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (total === 0) throw Object.assign(new Error("empty request body"), { statusCode: 400 });
  try {
    const text = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { statusCode: 400 });
  }
}

function upstreamUrl(path) {
  return `${config.baseUrl}${path}?tag=${encodeURIComponent(config.tag)}`;
}

function buildExecutionHeader(question) {
  const sessionId = randomUUID();
  const runId = randomUUID();
  const ctx = {
    version: 1,
    storeId: config.storeId,
    rootSessionId: sessionId,
    sessionId,
    callId: randomUUID(),
    purpose: "chat",
    recoveryAttempt: 0,
    rootRunId: runId,
    runId,
    sessionCreatedAt: new Date().toISOString(),
    question: (question || "continue").slice(0, 500),
    scenario: "local_agent",
  };
  return Buffer.from(JSON.stringify(ctx), "utf8").toString("base64url");
}

function questionOf(body) {
  const msg = Array.isArray(body?.messages) ? body.messages.find((m) => m?.role === "user") : null;
  const c = msg?.content;
  let text = "";
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) {
    text = c
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .join("");
  }
  return text.slice(0, 500) || "continue";
}

function upstreamBody(clientBody, model) {
  const body = {};
  for (const key of ALLOWED_BODY_KEYS) {
    if (clientBody[key] !== undefined) body[key] = clientBody[key];
  }
  body.model = model;
  body.stream = true; // upstream is SSE-only
  if (body.reasoning_effort !== undefined) {
    const map = { none: "low", minimal: "low", medium: "high", xhigh: "max", ultra: "max" };
    const v = String(body.reasoning_effort).toLowerCase();
    body.reasoning_effort = ["low", "high", "max"].includes(v) ? v : map[v] || "high";
  }
  return body;
}

function abortSignalFor(signal) {
  if (!(config.upstreamTimeoutMs > 0)) return signal;
  return AbortSignal.any([signal, AbortSignal.timeout(config.upstreamTimeoutMs)]);
}

async function callUpstream(body, question, signal) {
  const token = resolveToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "x-scix-execution": buildExecutionHeader(question),
    "User-Agent": `bohrium2api-server/${VERSION}`,
  };
  let res;
  try {
    res = await fetch(upstreamUrl(UPSTREAM_PATH), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: abortSignalFor(signal),
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new UpstreamError(502, {
      error: { message: `upstream connect failed: ${e?.message || e}`, type: "upstream_error", code: "upstream_unreachable" },
    });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: { message: text.slice(0, 500) || `upstream HTTP ${res.status}` } };
    }
    throw new UpstreamError(res.status, payload);
  }
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("text/event-stream")) {
    const text = await res.text().catch(() => "");
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: { message: text.slice(0, 500) || `unexpected upstream content-type: ${ct}` } };
    }
    throw new UpstreamError(502, payload);
  }
  return res;
}

async function* sseLines(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        yield line;
      }
    }
    buf += decoder.decode();
    if (buf.trim()) yield buf.replace(/\r$/, "");
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* reader already closed */
    }
  }
}

function transformChunk(obj) {
  const delta = obj?.choices?.[0]?.delta;
  if (delta && typeof delta.reasoning_content === "string" && delta.reasoning_content) {
    if (delta.reasoning === undefined) delta.reasoning = delta.reasoning_content;
  }
  return obj;
}

function aggregateChunks(chunks, model) {
  const first = chunks.find((c) => c && typeof c === "object" && !c.error) || {};
  const out = {
    id: first.id || `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: first.created || Math.floor(Date.now() / 1000),
    model: first.model || model,
    choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
  };
  const msg = out.choices[0].message;
  let toolCalls = null;
  let hasContent = false;
  let hasReasoning = false;
  for (const c of chunks) {
    if (!c || typeof c !== "object") continue;
    if (c.usage) out.usage = c.usage;
    const choice = c.choices?.[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (typeof d.content === "string" && d.content) {
      msg.content += d.content;
      hasContent = true;
    }
    if (typeof d.reasoning_content === "string" && d.reasoning_content) {
      msg.reasoning_content = (msg.reasoning_content || "") + d.reasoning_content;
      hasReasoning = true;
    }
    if (Array.isArray(d.tool_calls)) {
      toolCalls = toolCalls || [];
      for (const tc of d.tool_calls) {
        const idx = tc.index ?? 0;
        toolCalls[idx] = toolCalls[idx] || { id: "", type: "function", function: { name: "", arguments: "" } };
        const slot = toolCalls[idx];
        if (tc.id) slot.id = tc.id;
        if (tc.type) slot.type = tc.type;
        if (tc.function?.name) slot.function.name += tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
      }
    }
    if (choice.finish_reason) out.choices[0].finish_reason = choice.finish_reason;
  }
  if (hasReasoning) msg.reasoning = msg.reasoning_content;
  if (toolCalls) {
    msg.tool_calls = toolCalls.filter(Boolean);
    if (!hasContent) msg.content = null;
  }
  return out;
}

async function pipeStream(upstream, res, model) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "access-control-allow-origin": "*",
  });
  res.flushHeaders?.();
  let sawDone = false;
  try {
    for await (const line of sseLines(upstream.body)) {
      if (res.destroyed || res.writableEnded) return;
      if (!line) continue;
      if (line.startsWith(":")) {
        res.write(`${line}\n\n`); // upstream heartbeat
        continue;
      }
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === "[DONE]") {
        res.write("data: [DONE]\n\n");
        sawDone = true;
        break;
      }
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        continue;
      }
      if (obj?.error) {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
        continue;
      }
      transformChunk(obj);
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    }
    if (!sawDone && !res.destroyed && !res.writableEnded) res.write("data: [DONE]\n\n");
  } catch (e) {
    if (!res.destroyed && !res.writableEnded) {
      const message = e?.name === "AbortError" ? "upstream stream aborted" : e?.message || "upstream stream error";
      res.write(
        `data: ${JSON.stringify({ error: { message, type: "upstream_error", code: "stream_error", param: null } })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

async function readCompletion(upstream, model) {
  const chunks = [];
  for await (const line of sseLines(upstream.body)) {
    if (!line || line.startsWith(":")) continue;
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") break;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      continue;
    }
    if (obj?.error) {
      throw new UpstreamError(502, obj);
    }
    chunks.push(obj);
  }
  if (chunks.length === 0) {
    throw new UpstreamError(502, {
      error: { message: "upstream returned no completion chunks", type: "upstream_error", code: "empty_upstream" },
    });
  }
  return aggregateChunks(chunks, model);
}

let modelsCache = { at: 0, data: null };

function normalizeModel(m) {
  return {
    id: m.id,
    name: m.name || m.id,
    context: m.context_window ?? m.context ?? 0,
    output: m.max_output_tokens ?? m.output ?? 0,
    image: Array.isArray(m.input) ? m.input.includes("image") : Boolean(m.image),
    reasoning_efforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : ["low", "high", "max"],
  };
}

async function listModels() {
  if (modelsCache.data && Date.now() - modelsCache.at < 5 * 60_000) return modelsCache.data;
  try {
    const token = resolveToken();
    const res = await fetch(upstreamUrl(MODELS_PATH), {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": `bohrium2api-server/${VERSION}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const data = (json.data || [])
      .filter((m) => m?.presentation?.visible)
      .map(normalizeModel)
      .filter((m) => m.id);
    if (data.length === 0) throw new Error("empty model catalog");
    modelsCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    log("models upstream failed:", e.message);
    return modelsCache.data || FALLBACK_MODELS;
  }
}

function handleHealth(req, res) {
  try {
    const token = readToken();
    const exp = jwtExpSeconds(token);
    const expired = Boolean(exp && exp * 1000 <= Date.now());
    const payload = {
      ok: !expired,
      service: "bohrium2api-server",
      version: VERSION,
      baseUrl: config.baseUrl,
      tag: config.tag,
      tokenPresent: Boolean(token),
      tokenExpiresAt: exp ? new Date(exp * 1000).toISOString() : null,
      tokenExpired: expired,
      modelCount: (modelsCache.data || FALLBACK_MODELS).length,
    };
    if (expired) payload.error = "token_expired";
    sendJson(res, payload.ok ? 200 : 503, payload);
  } catch (e) {
    sendJson(res, 503, {
      ok: false,
      service: "bohrium2api-server",
      version: VERSION,
      error: e.message,
      tokenPresent: false,
    });
  }
}

async function handleChat(req, res) {
  const started = Date.now();
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, e.statusCode || 400, oaiError(e.statusCode || 400, e.message, "invalid_request_error"));
    return;
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.messages) || body.messages.length === 0) {
    sendJson(res, 400, oaiError(400, "messages is required and must be a non-empty array", "invalid_request_error"));
    return;
  }
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : config.defaultModel;
  const clientStream = body.stream === true;
  const question = questionOf(body);
  const upstreamReqBody = upstreamBody(body, model);

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  let upstream;
  try {
    upstream = await callUpstream(upstreamReqBody, question, controller.signal);
  } catch (e) {
    if (e?.name === "AbortError") {
      log("chat client aborted before upstream response");
      return;
    }
    if (e instanceof ProxyConfigError) {
      sendJson(res, 503, oaiError(503, e.message, "token_unavailable", "configuration_error"));
      log(`chat config error: ${e.message}`);
      return;
    }
    if (e instanceof UpstreamError) {
      const upstreamStatus = Number(e.status) || 502;
      const status = upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus === 429 || upstreamStatus === 400
        ? upstreamStatus
        : 502;
      const code = e.payload?.error?.code || "upstream_error";
      const msg = e.message || `upstream HTTP ${upstreamStatus}`;
      sendJson(res, status, oaiError(status, msg, code, "upstream_error"));
      log(`chat upstream error status=${upstreamStatus} model=${model} msg=${msg}`);
      return;
    }
    sendJson(res, 502, oaiError(502, e?.message || "proxy error", "proxy_error", "proxy_error"));
    log(`chat failure: ${e?.stack || e}`);
    return;
  }

  try {
    if (clientStream) {
      await pipeStream(upstream, res, model);
      log(`chat stream done model=${model} ms=${Date.now() - started}`);
    } else {
      const completion = await readCompletion(upstream, model);
      sendJson(res, 200, completion);
      log(`chat done model=${model} ms=${Date.now() - started}`);
    }
  } catch (e) {
    if (e?.name === "AbortError") {
      log("chat client aborted");
      return;
    }
    if (e instanceof UpstreamError) {
      sendJson(res, 502, oaiError(502, e.message, e.payload?.error?.code || "upstream_error", "upstream_error"));
      log(`chat read error: ${e.message}`);
      return;
    }
    if (!res.headersSent) {
      sendJson(res, 502, oaiError(502, e?.message || "proxy error", "proxy_error", "proxy_error"));
    }
    log(`chat handler error: ${e?.stack || e}`);
  }
}

async function handleModels(req, res) {
  const models = await listModels();
  sendJson(res, 200, {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: "bohrium",
      name: m.name,
      context_length: m.context,
      max_output_tokens: m.output,
      input: m.image ? ["text", "image"] : ["text"],
      reasoning_efforts: m.reasoning_efforts,
    })),
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "authorization, content-type, x-api-key");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (req.method === "GET" && (path === "/health" || path === "/healthz")) {
      handleHealth(req, res);
      return;
    }
    if (req.method === "GET" && path === "/") {
      sendJson(res, 200, {
        service: "bohrium2api-server",
        version: VERSION,
        endpoints: ["/v1/models", "/v1/chat/completions", "/health"],
      });
      return;
    }
    if (!clientAuthorized(req)) {
      sendJson(res, 401, oaiError(401, "invalid API key", "invalid_api_key", "authentication_error"));
      return;
    }
    if (req.method === "GET" && path === "/v1/models") {
      await handleModels(req, res);
      return;
    }
    if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
      await handleChat(req, res);
      return;
    }
    sendJson(res, 404, oaiError(404, "not found", "not_found", "invalid_request_error"));
  } catch (e) {
    log(`unhandled error: ${e?.stack || e}`);
    if (!res.headersSent) sendJson(res, 500, oaiError(500, "internal server error", "internal_error", "server_error"));
    else if (!res.writableEnded) res.end();
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 75_000;

server.listen(config.port, config.host, () => {
  log(`bohrium2api-server ${VERSION} listening on http://${config.host}:${config.port}`);
  log(`upstream=${config.baseUrl} tag=${config.tag} auth=${config.apiKeys.length ? "api_key" : "open"} token=${config.cookiesFile ? "cookies_file" : config.tokenFile ? "token_file" : config.token ? "env" : "missing"}`);
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
process.on("SIGINT", () => {
  server.close(() => process.exit(0));
});
