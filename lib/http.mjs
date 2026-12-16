/**
 * Shared Keep-Alive REST client and stateless Streamable HTTP MCP client.
 *
 * Design notes:
 *  - Zero persistent `GET /mcp` SSE streams (OpenViking `/mcp` runs statelessly).
 *  - Process-wide 60s-TTL tool catalog cache + single-flight deduplication across `pi-web` sessions.
 *  - Negotiates `MCP-Protocol-Version: 2025-11-25` (fallback `2025-06-18` on protocol-version 400).
 *  - Non-idempotent `tools/call` is never retried automatically.
 */
import { createHash } from "node:crypto";

const MIN_TIMEOUT_MS = 1000;
const DEFAULT_TOOL_CATALOG_TTL_MS = 60_000;
const MAX_RESULT_BYTES = 50 * 1024;
const MAX_RESULT_LINES = 500;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", ""];

const catalogCache = new Map();
const catalogInFlight = new Map();
const negotiatedProtocol = new Map();

export function clearHttpCaches() {
  catalogCache.clear();
  catalogInFlight.clear();
  negotiatedProtocol.clear();
}

export function buildOvHeaders(cfg = {}, { actorPeerId = "", extraHeaders = {} } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;
  if (cfg.sendIdentityHeaders && cfg.account) headers["X-OpenViking-Account"] = cfg.account;
  if (cfg.sendIdentityHeaders && cfg.user) headers["X-OpenViking-User"] = cfg.user;
  if (actorPeerId) headers["X-OpenViking-Actor-Peer"] = actorPeerId;
  if (cfg.userAgent) headers["User-Agent"] = cfg.userAgent;
  return { ...headers, ...(cfg.extraHeaders || {}), ...extraHeaders };
}

export function isRetryableFailure(res) {
  if (!res || res.ok) return false;
  const s = Number(res.status || 0);
  if (s === 0 || s === 408 || s === 429 || s >= 500) return true;
  if (s >= 200 && s < 300) return true; // non-JSON 2xx proxy/WAF page
  return false;
}

export async function ovRequest(cfg, path, init = {}, options = {}) {
  const baseUrl = String(cfg?.endpoint || "").replace(/\/+$/, "");
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Number(options.timeoutMs ?? cfg?.timeoutMs) || 15000);
  const controller = new AbortController();
  const signals = [controller.signal, options.signal, init.signal].filter(Boolean);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : controller.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`OpenViking request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    signal.throwIfAborted();
    const headers = {
      ...buildOvHeaders(cfg, { actorPeerId: options.actorPeerId ?? cfg?.peerId ?? "" }),
      ...(init.headers || {}),
    };
    const res = await fetch(`${baseUrl}${path}`, { ...init, headers, signal });
    const contentType = res.headers.get("content-type") || "";
    const text = await res.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (body === null && res.ok && contentType && !/json/i.test(contentType)) {
      return {
        ok: false,
        status: res.status,
        result: null,
        error: { message: `non-JSON response (${contentType})` },
      };
    }
    if (options.requireJsonBody && !body) {
      return {
        ok: false,
        status: res.status,
        result: null,
        error: { message: "empty or invalid JSON response" },
      };
    }
    const traceId = body?.result?.trace_id || body?.error?.trace_id || body?.trace_id || undefined;
    if (!res.ok || body?.status === "error") {
      return {
        ok: false,
        status: res.status,
        result: null,
        error: body?.error || { message: `HTTP ${res.status}` },
        traceId,
      };
    }
    return {
      ok: true,
      status: res.status,
      result: body?.result ?? body ?? {},
      traceId,
    };
  } catch (err) {
    const message = err?.message || String(err);
    return {
      ok: false,
      status: 0,
      result: null,
      error: timedOut || signal.aborted ? { name: "AbortError", aborted: true, message } : { message },
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseMcpBody(text, contentType) {
  if (!text) return null;
  if (/text\/event-stream/i.test(contentType || "") || /^event:|^data:/m.test(text)) {
    let lastData = null;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const chunk = line.slice(5).trim();
        if (chunk && chunk !== "[DONE]") {
          try {
            lastData = JSON.parse(chunk);
          } catch {
            // keep scanning
          }
        }
      }
    }
    if (lastData) return lastData;
  }
  return JSON.parse(text);
}

let rpcSeq = 1;

async function postMcpRpc(cfg, method, params, { timeoutMs, signal } = {}) {
  const mcpUrl = String(cfg?.mcpUrl || `${String(cfg?.endpoint || "").replace(/\/+$/, "")}/mcp`);
  const effectiveTimeout = Math.max(MIN_TIMEOUT_MS, Number(timeoutMs ?? cfg?.timeoutMs) || 15000);
  const controller = new AbortController();
  const signals = [controller.signal, signal].filter(Boolean);
  const combined = signals.length > 1 ? AbortSignal.any(signals) : controller.signal;
  const timer = setTimeout(() => {
    controller.abort(new Error(`MCP ${method} timed out after ${effectiveTimeout}ms`));
  }, effectiveTimeout);

  const startVer = negotiatedProtocol.get(mcpUrl);
  const candidates = startVer !== undefined
    ? [startVer, ...PROTOCOL_VERSIONS.filter((v) => v !== startVer)]
    : PROTOCOL_VERSIONS;

  try {
    combined.throwIfAborted();
    for (let i = 0; i < candidates.length; i++) {
      const ver = candidates[i];
      const headers = {
        ...buildOvHeaders(cfg, { actorPeerId: cfg?.peerId || "" }),
        Accept: "application/json, text/event-stream",
      };
      if (ver) headers["MCP-Protocol-Version"] = ver;

      const body = JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params });
      const res = await fetch(mcpUrl, { method: "POST", headers, body, signal: combined });
      const text = await res.text();

      if (res.status === 400 && i + 1 < candidates.length && /protocol|version/i.test(text)) {
        continue;
      }

      if (!res.ok) {
        let detail = res.statusText || `HTTP ${res.status}`;
        try {
          const j = JSON.parse(text);
          detail = j?.error?.message || j?.message || detail;
        } catch {
          if (text) detail = text.slice(0, 200);
        }
        const err = new Error(`HTTP ${res.status}: ${detail}`);
        err.status = res.status;
        throw err;
      }

      negotiatedProtocol.set(mcpUrl, ver);
      const parsed = parseMcpBody(text, res.headers.get("content-type"));
      if (parsed?.error) {
        const err = new Error(parsed.error.message || `MCP error ${parsed.error.code ?? ""}`);
        err.code = parsed.error.code;
        throw err;
      }
      return parsed?.result ?? {};
    }
  } finally {
    clearTimeout(timer);
  }
}

function catalogCacheKey(cfg) {
  const keyHash = createHash("sha256").update(String(cfg?.apiKey || "")).digest("hex").slice(0, 12);
  return `${cfg?.mcpUrl || ""}\0${keyHash}\0${cfg?.peerId || ""}`;
}

export function rootKeyHint(error) {
  return error && /\b403\b/.test(String(error))
    ? "\nA root key cannot reach /mcp — use a user or admin key."
    : "";
}

export function toPiResult(tool, result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");

  const lines = text.split("\n");
  const overBytes = Buffer.byteLength(text, "utf8") > MAX_RESULT_BYTES;
  const overLines = lines.length > MAX_RESULT_LINES;
  if (overBytes || overLines) {
    const hint = "\n[OpenViking] Output truncated. Request fewer items or use a narrower URI, offset or limit.";
    const clipped = lines.slice(0, MAX_RESULT_LINES - 1).join("\n");
    const buf = Buffer.from(clipped, "utf8");
    let end = Math.min(buf.length, MAX_RESULT_BYTES - Buffer.byteLength(hint, "utf8"));
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    const shortened = buf.subarray(0, end).toString("utf8") + hint;
    if (result?.isError) throw new Error(shortened);
    return {
      content: [{ type: "text", text: shortened }, ...content.filter((b) => b?.type === "image")],
      details: { tool, truncated: true },
    };
  }
  if (result?.isError) throw new Error(text.trim() || `OpenViking ${tool} failed`);
  return {
    content,
    details: { tool, truncated: false, ...(tool === "rule_search" ? { delivery: { complete: true } } : {}) },
  };
}

export function createMcpClient({ readConfig, ttlMs = DEFAULT_TOOL_CATALOG_TTL_MS } = {}) {
  const state = { connected: false, closed: false, error: null, tools: [] };

  async function listTools(budgetMs = 5000, { forceRefresh = false } = {}) {
    if (state.closed) return state;
    const cfg = readConfig();
    const key = catalogCacheKey(cfg);
    const now = Date.now();
    if (!forceRefresh) {
      const cached = catalogCache.get(key);
      if (cached && now - cached.at < ttlMs) {
        state.tools = cached.tools;
        state.connected = true;
        state.error = null;
        return state;
      }
    }

    let pending = catalogInFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const res = await postMcpRpc(cfg, "tools/list", {}, { timeoutMs: budgetMs });
        const tools = Array.isArray(res?.tools) ? res.tools : [];
        catalogCache.set(key, { at: Date.now(), tools });
        return tools;
      })().finally(() => {
        catalogInFlight.delete(key);
      });
      catalogInFlight.set(key, pending);
    }

    try {
      state.tools = await pending;
      state.connected = true;
      state.error = null;
    } catch (err) {
      state.connected = false;
      state.error = err?.message || String(err);
    }
    return state;
  }

  async function callTool(name, args, { signal } = {}) {
    signal?.throwIfAborted();
    const cfg = readConfig();
    const timeoutMs = cfg.mcpToolCallTimeoutMs || cfg.timeoutMs || 60000;
    const result = await postMcpRpc(cfg, "tools/call", { name, arguments: args ?? {} }, { timeoutMs, signal });
    return toPiResult(name, result);
  }

  function close() {
    state.closed = true;
    state.connected = false;
  }

  return { state, connect: listTools, callTool, close };
}
