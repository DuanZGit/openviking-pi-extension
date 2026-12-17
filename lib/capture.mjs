/**
 * Session capture, anti-backflow stripping, monotonic cursor, 7-day offline pending queue,
 * and strict FIFO commit barrier.
 *
 * Invariants enforced:
 *  - I3: Anti-backflow stripping is idempotent and left-inverse of `<openviking-context>` injection.
 *  - I7: `commitSession()` ALWAYS drains offline pending messages for the session before `/commit`.
 *  - I8: `commitSession()` skips `/commit` when the session has never written to the server (0 404s).
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ovSessionIdFor } from "./config.mjs";
import { applyQueryFilters } from "./guards.mjs";
import { isRetryableFailure, ovRequest } from "./http.mjs";

export const BATCH_LIMIT = 40;
export const MAX_BATCH_BYTES = 256 * 1024;
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_PROCESSING_MS = 60_000;
const MAX_PENDING_RETRIES = 5;
const MAX_CAPTURED_IDS = 1000;
const MIN_IDLE_COMMIT_SECONDS = 300;

const DIGEST_HDR_RE = /^OpenViking memory digest:[ \t]*(?:\r?\n|$)/;
const HISTORY_NOTE_RE = /^[ \t]*More detail: use the OpenViking MCP .*$/gim;
const LEGACY_NOTE_RE = /^[ \t]*Use `?(?:openviking_)?session_history`? to look up earlier conversation details stored in OpenViking\.?[ \t]*$/gim;

const ACK_RE = /^(?:ok|okay|k|yes|yep|no|nope|thanks|thank you|thx|done|收到|好的|好|嗯|可以|继续|不用|不需要|没了|好了)[.!?。！？\s]*$/i;
const SLASH_COMMAND_RE = /^\/[a-z0-9_-]{1,64}\b/i;
const CAPTURE_TRIGGERS = [
  /\b(?:remember|memorize|store|save|capture|note|record)\b|preference|prefer|important|decision|decided|always|never/i,
  /记住|保存|记录|记忆|偏好|喜欢|喜爱|崇拜|讨厌|害怕|重要|决定|总是|永远|优先|习惯|爱好|擅长|最爱|不喜欢/i,
  /[\w.-]+@[\w.-]+\.\w+/,
  /\+\d{10,}/,
  /(?:我|my)\s*(?:是|叫|名字|name|住在|live|来自|from|生日|birthday|电话|phone|邮箱|email)/i,
  /(?:我|i)\s*(?:喜欢|崇拜|讨厌|害怕|擅长|不会|爱|恨|想要|需要|希望|觉得|认为|相信)/i,
  /(?:favorite|favourite|love|hate|enjoy|dislike|admire|idol|fan of)/i,
];

let pendingSeq = 0;

function stripDigestBlocks(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (DIGEST_HDR_RE.test(lines[i])) {
      i += 1;
      while (i < lines.length && (/^- /.test(lines[i]) || !lines[i].trim())) i += 1;
      continue;
    }
    out.push(lines[i++]);
  }
  return out.join("\n");
}

export function stripInjectedContext(text) {
  let v = String(text ?? "")
    .replace(/\u0000/g, "")
    .replace(/<openviking-context\b[^>]*>[\s\S]*?<\/openviking-context>/gi, "")
    .replace(/<relevant-memor(?:y|ies)\b[^>]*>[\s\S]*?<\/relevant-memor(?:y|ies)>/gi, "")
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(HISTORY_NOTE_RE, "")
    .replace(LEGACY_NOTE_RE, "");
  v = stripDigestBlocks(v);
  return v.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").trim();
}

function truncateText(text, maxChars) {
  const v = String(text || "").trim();
  if (!Number.isFinite(maxChars) || maxChars <= 0 || v.length <= maxChars) return v;
  return `${v.slice(0, Math.max(0, maxChars - 20)).trimEnd()}\n[truncated]`;
}

function normalizeRole(raw) {
  const r = String(raw || "").toLowerCase();
  if (r === "user") return "user";
  if (r === "assistant" || r === "model") return "assistant";
  if (r === "toolresult" || r === "tool_result" || r === "tool") return "user";
  return null;
}

function isAssistantSide(raw) {
  const r = String(raw || "").toLowerCase();
  return r === "assistant" || r === "model" || r === "toolresult" || r === "tool_result" || r === "tool";
}

function contentBlocksText(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const out = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const t = String(b.type || "").toLowerCase();
    if ((t === "text" || t === "input_text" || t === "output_text") && typeof b.text === "string") {
      out.push(b.text);
    } else if (t === "image" || t === "input_image" || t === "output_image") {
      out.push("[image]");
    } else if (typeof b.text === "string") {
      out.push(b.text);
    }
  }
  return out.length ? out.join("\n") : null;
}

function collectToolNamesById(branch) {
  const map = {};
  for (const entry of Array.isArray(branch) ? branch : []) {
    const msg = entry?.message;
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const b of msg.content) {
      if (!b || typeof b !== "object") continue;
      const t = String(b.type || "").toLowerCase();
      if (t === "toolcall" || t === "tool_call" || t === "tool_use" || b.function?.name) {
        const id = String(b.id || b.call_id || b.toolCallId || "").trim();
        const name = String(b.name || b.tool_name || b.function?.name || "").trim();
        if (id && name) map[id] = name;
      }
    }
  }
  return map;
}

export function buildCapturePayload(msg, cfg = {}, toolNameById = {}) {
  const rawRole = msg?.role || msg?.type;
  const wireRole = normalizeRole(rawRole);
  if (!wireRole) return null;
  if (cfg.captureAssistantTurns === false && isAssistantSide(rawRole)) return null;

  const maxLen = Number.isFinite(cfg.captureMaxLength) ? cfg.captureMaxLength : 24000;
  const maxTool = Number.isFinite(cfg.captureToolMaxChars) ? cfg.captureToolMaxChars : 1000000;
  const raw = String(rawRole || "").toLowerCase();
  const isToolRes = raw === "toolresult" || raw === "tool_result" || raw === "tool";

  if (isToolRes && cfg.captureToolResults !== true && cfg.captureAssistantTurns === false) return null;

  const parts = [];
  if (isToolRes) {
    const id = String(msg.toolCallId || msg.tool_call_id || msg.call_id || "").trim();
    const name = String(msg.toolName || msg.tool_name || (id ? toolNameById[id] : "") || "").trim();
    const rawContent = Array.isArray(msg.content) ? (contentBlocksText(msg.content) ?? JSON.stringify(msg.content)) : msg.content;
    const output = truncateText(typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent ?? ""), maxTool);
    parts.push({
      type: "tool",
      ...(id ? { tool_id: id } : {}),
      ...(name ? { tool_name: name } : {}),
      tool_status: msg.isError || msg.is_error || msg.error ? "error" : "completed",
      tool_output: output,
    });
    return { role: wireRole, parts };
  }

  const content = msg.content;
  if (typeof content === "string") {
    let txt = stripInjectedContext(content);
    txt = applyQueryFilters(txt, cfg.captureFilters);
    txt = truncateText(txt, maxLen);
    if (txt) parts.push({ type: "text", text: txt });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const t = String(b.type || "").toLowerCase();
      if (t === "toolcall" || t === "tool_call" || t === "tool_use" || b.function?.name) {
        const id = String(b.id || b.call_id || b.toolCallId || "").trim();
        const name = String(b.name || b.tool_name || b.function?.name || "").trim();
        let inp = b.arguments ?? b.input ?? b.args ?? b.function?.arguments;
        if (typeof inp === "string") {
          try { inp = JSON.parse(inp); } catch {}
        }
        const toolPart = {
          type: "tool",
          ...(id ? { tool_id: id } : {}),
          ...(name ? { tool_name: name } : {}),
          tool_status: "running",
        };
        if (inp !== undefined && inp !== null && inp !== "") {
          toolPart.tool_input = typeof inp === "object" && !Array.isArray(inp) ? inp : { value: inp };
        }
        parts.push(toolPart);
      } else if (t === "text" || t === "input_text" || t === "output_text") {
        let txt = stripInjectedContext(b.text || "");
        txt = applyQueryFilters(txt, cfg.captureFilters);
        txt = truncateText(txt, maxLen);
        if (txt) parts.push({ type: "text", text: txt });
      }
    }
  }

  if (parts.length === 0) return null;

  // Apply keyword / noise checks only when turn is purely text (tool-bearing turns always keep)
  const hasTool = parts.some((p) => p.type === "tool");
  if (!hasTool) {
    const joined = parts.map((p) => p.text).join("\n\n").trim();
    if (!joined) return null;
    if (wireRole === "user" && SLASH_COMMAND_RE.test(joined)) return null;
    if (ACK_RE.test(joined)) return null;
    if (cfg.captureMode === "keyword" && !CAPTURE_TRIGGERS.some((rx) => rx.test(joined))) return null;
  }

  return { role: wireRole, parts };
}

export function decodeBranchTurns(branch, cursor = {}, cfg = {}) {
  const entries = Array.isArray(branch) ? branch : [];
  const toolNameById = collectToolNamesById(entries);
  const known = new Set(Array.isArray(cursor?.capturedTurnIds) ? cursor.capturedTurnIds : []);
  const last = cursor?.lastTurnId || "";
  const startIdx = last ? entries.findIndex((e) => e?.id === last) : -1;

  const fresh = [];
  const seenLocal = new Set();
  for (let i = startIdx + 1; i < entries.length; i++) {
    const entry = entries[i];
    const id = typeof entry?.id === "string" ? entry.id : "";
    let msg = entry?.message;
    // Background subagent reports arrive as top-level custom_message entries (no `message`).
    if (!msg && entry?.type === "custom_message" && entry.customType === "pi-web:subagent-notification") {
      const text = typeof entry.content === "string"
        ? entry.content
        : Array.isArray(entry.content)
          ? entry.content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n")
          : "";
      if (text.trim()) msg = { role: "user", content: [{ type: "text", text }] };
    }
    if (!id || !msg || typeof msg !== "object") continue;
    const rawRole = String(msg.role || msg.type || "");
    const wireRole = normalizeRole(rawRole);
    if (!wireRole) continue;
    const key = `${id}:${wireRole}`;
    if (known.has(key) || seenLocal.has(key)) continue;
    seenLocal.add(key);

    const payload = buildCapturePayload(msg, cfg, toolNameById);
    if (!payload) continue;
    payload.turn_id = id;
    // Preserve the original conversation time so OV's message created_at (and
    // event-dated memory paths) reflect when the turn happened, not when it was captured.
    const ts = entry?.timestamp;
    if (typeof ts === "string" && ts) {
      payload.created_at = ts;
    } else if (typeof ts === "number" && Number.isFinite(ts)) {
      payload.created_at = new Date(ts).toISOString();
    }
    if (cfg.peerId) payload.peer_id = cfg.peerId;
    fresh.push({ turnId: id, key, payload });
  }
  return fresh;
}

export function legacyBranchCursor(branch, ovSessionId, forked = false) {
  const entries = Array.isArray(branch) ? branch : [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "custom" && e.customType === "ov-capture" && e.data?.sessionId === ovSessionId) {
      const id = e.data?.lastEntryId;
      if (typeof id === "string" && id && entries.some((x, idx) => idx < i && x?.id === id)) {
        return { lastTurnId: id, capturedTurnIds: [] };
      }
    }
  }
  if (!forked) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === "custom" && e.customType === "ov-takeover") {
        const count = e.data?.syncedEntryCount;
        if (Number.isSafeInteger(count) && count > 0 && count <= i) {
          const id = entries[count - 1]?.id || "";
          if (id) return { lastTurnId: id, capturedTurnIds: [] };
        }
      }
    }
  }
  return null;
}

// ── Atomic State & Pending Queue Persistence ─────────────────────────────

async function writeAtomic(filePath, data, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data, { mode });
  await rename(tmp, filePath);
}

export function captureStatePath(cfg, piSessionId) {
  const dir = cfg?.hookStateDir || join(cfg.ovHome, "hook-state", "pi");
  const safe = String(piSessionId || "default").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(dir, `${safe}.json`);
}

export async function readCaptureState(cfg, piSessionId) {
  try {
    const raw = await readFile(captureStatePath(cfg, piSessionId), "utf-8");
    const data = JSON.parse(raw);
    const cursor = data?.cursor && typeof data.cursor === "object" ? data.cursor : null;
    const lastTurnId = (typeof data.lastTurnId === "string" && data.lastTurnId)
      ? data.lastTurnId
      : (typeof cursor?.lastTurnId === "string" ? cursor.lastTurnId : "");
    const capturedTurnIds = Array.isArray(data.capturedTurnIds)
      ? data.capturedTurnIds
      : (Array.isArray(cursor?.capturedTurnIds) ? cursor.capturedTurnIds : []);
    const hasServerSession = data.hasServerSession === true
      || Boolean(lastTurnId)
      || capturedTurnIds.length > 0
      || data.historyPointerSent === true;
    return {
      lastTurnId,
      capturedTurnIds,
      hasServerSession,
      commitPolicy: typeof data.commitPolicy === "string" ? data.commitPolicy : "",
      capturedSinceCommit: Math.max(0, Number(data.capturedSinceCommit) || 0),
    };
  } catch {
    return { lastTurnId: "", capturedTurnIds: [], hasServerSession: false, commitPolicy: "", capturedSinceCommit: 0 };
  }
}

export async function writeCaptureState(cfg, piSessionId, state) {
  await writeAtomic(captureStatePath(cfg, piSessionId), JSON.stringify(state));
}

function resolvePendingDir(cfg) {
  return cfg?.pendingDir || process.env.OPENVIKING_PENDING_DIR || join(cfg.ovHome, "pending");
}

export async function enqueuePending(cfg, ovSessionId, payload, createdAt = Date.now()) {
  const dir = resolvePendingDir(cfg);
  const seq = String(++pendingSeq).padStart(4, "0");
  const name = `${createdAt}_${seq}_${process.pid}_${randomBytes(3).toString("hex")}.json`;
  const entry = { type: "addMessage", sessionId: ovSessionId, payload, createdAt, retries: 0 };
  await writeAtomic(join(dir, name), JSON.stringify(entry));
  return name;
}

export async function listPendingForSession(cfg, ovSessionId, now = Date.now()) {
  const dir = resolvePendingDir(cfg);
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names.sort()) {
    if (name.endsWith(".processing")) {
      // Recover stale claims from crashed processes
      const base = name.slice(0, -".processing".length);
      try {
        const raw = await readFile(join(dir, name), "utf-8");
        const entry = JSON.parse(raw);
        if (now - Number(entry?.claimedAt || entry?.createdAt || 0) > STALE_PROCESSING_MS) {
          delete entry.claimedAt;
          await writeAtomic(join(dir, base), JSON.stringify(entry));
          await unlink(join(dir, name)).catch(() => {});
        }
      } catch {
        await unlink(join(dir, name)).catch(() => {});
      }
      continue;
    }
    if (!name.endsWith(".json")) continue;
    try {
      const entry = JSON.parse(await readFile(join(dir, name), "utf-8"));
      if (now - Number(entry?.createdAt || 0) > PENDING_TTL_MS) {
        await unlink(join(dir, name)).catch(() => {});
        continue;
      }
      if (entry?.sessionId === ovSessionId && entry?.type === "addMessage") {
        items.push({ filename: name, entry });
      }
    } catch {
      await unlink(join(dir, name)).catch(() => {});
    }
  }
  return items;
}

export function chunkPayloads(payloads, maxItems = BATCH_LIMIT, maxBytes = MAX_BATCH_BYTES) {
  if (!Array.isArray(payloads) || payloads.length === 0) return [];
  const limit = Math.max(1, Math.floor(maxItems) || 1);
  const bytesLimit = Math.max(1, Math.floor(maxBytes) || 1);
  const chunks = [];
  let current = [];
  let currentBytes = 2; // "[]"
  for (const item of payloads) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item) ?? "null");
    const nextBytes = current.length === 0 ? 2 + itemBytes : currentBytes + 1 + itemBytes;
    if (current.length > 0 && (current.length >= limit || nextBytes > bytesLimit)) {
      chunks.push(current);
      current = [item];
      currentBytes = 2 + itemBytes;
    } else {
      current.push(item);
      currentBytes = nextBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function sendBatchOrSerial(cfg, ovSessionId, payloads, opts = {}) {
  const sid = encodeURIComponent(ovSessionId);
  const baseTimeout = opts.timeoutMs || cfg.captureTimeoutMs || cfg.timeoutMs || 15000;
  const chunks = chunkPayloads(payloads);
  let sent = 0;
  let offset = 0;
  for (const chunk of chunks) {
    let timeoutMs = baseTimeout;
    if (opts.deadlineMs) {
      const rem = opts.deadlineMs - Date.now();
      if (rem < 500) {
        return { sent, failedAt: offset, retryable: true, error: { message: "deadline exceeded" } };
      }
      timeoutMs = Math.max(1500, Math.min(baseTimeout, rem));
    }

    const res = await ovRequest(cfg, `/api/v1/sessions/${sid}/messages/batch`, {
      method: "POST",
      body: JSON.stringify({ messages: chunk }),
    }, { timeoutMs });

    if (res.ok) {
      sent += chunk.length;
      offset += chunk.length;
      await opts.onSent?.(chunk.length);
      continue;
    }

    if (res.status === 404 || res.status === 405) {
      for (let j = offset; j < payloads.length; j++) {
        let singleTimeout = baseTimeout;
        if (opts.deadlineMs) {
          const rem = opts.deadlineMs - Date.now();
          if (rem < 500) {
            return { sent, failedAt: j, retryable: true, error: { message: "deadline exceeded" } };
          }
          singleTimeout = Math.max(1500, Math.min(baseTimeout, rem));
        }
        const single = await ovRequest(cfg, `/api/v1/sessions/${sid}/messages`, {
          method: "POST",
          body: JSON.stringify(payloads[j]),
        }, { timeoutMs: singleTimeout });
        if (single.ok) {
          sent += 1;
          await opts.onSent?.(1);
        } else {
          return { sent, failedAt: j, retryable: isRetryableFailure(single), error: single.error };
        }
      }
      return { sent, failedAt: -1, retryable: false, error: null };
    }

    return { sent, failedAt: offset, retryable: isRetryableFailure(res), error: res.error };
  }
  return { sent, failedAt: -1, retryable: false, error: null };
}

export async function drainPendingSession(cfg, ovSessionId, opts = {}) {
  const dir = resolvePendingDir(cfg);
  const items = await listPendingForSession(cfg, ovSessionId);
  if (!items.length) return { drained: 0, remaining: 0, dropped: 0 };

  let drained = 0;
  let dropped = 0;
  for (let start = 0; start < items.length; start += BATCH_LIMIT) {
    if (opts.deadlineMs && Date.now() >= opts.deadlineMs) break;
    const batch = items.slice(start, start + BATCH_LIMIT);
    const claimed = [];
    for (const item of batch) {
      const src = join(dir, item.filename);
      const claim = join(dir, `${item.filename}.processing`);
      try {
        await rename(src, claim);
        await writeFile(claim, JSON.stringify({ ...item.entry, claimedAt: Date.now() }), { mode: 0o600 });
        claimed.push({ ...item, claimPath: claim });
      } catch {
        // already claimed concurrently
      }
    }
    if (!claimed.length) continue;

    let idx = 0;
    const res = await sendBatchOrSerial(cfg, ovSessionId, claimed.map((c) => c.entry.payload), {
      timeoutMs: opts.timeoutMs,
      deadlineMs: opts.deadlineMs,
      onSent: async (count) => {
        for (let k = 0; k < count; k++) {
          await unlink(claimed[idx++].claimPath).catch(() => {});
          drained += 1;
        }
      },
    });

    if (idx < claimed.length) {
      for (const rem of claimed.slice(idx)) {
        if (!res.retryable || Number(rem.entry.retries || 0) >= MAX_PENDING_RETRIES) {
          await unlink(rem.claimPath).catch(() => {});
          dropped += 1;
        } else {
          const nextEntry = { ...rem.entry, retries: Number(rem.entry.retries || 0) + 1 };
          delete nextEntry.claimedAt;
          await writeAtomic(join(dir, rem.filename), JSON.stringify(nextEntry));
          await unlink(rem.claimPath).catch(() => {});
        }
      }
      break;
    }
  }

  const left = (await listPendingForSession(cfg, ovSessionId)).length;
  return { drained, remaining: left, dropped };
}

export function buildAutoCommitPolicy(cfg) {
  const idle = Number.isFinite(cfg?.commitIdleSeconds) ? cfg.commitIdleSeconds : 1800;
  return {
    pending_token_threshold: cfg.commitTokenThreshold,
    message_count_threshold: 0,
    idle_timeout_seconds: idle > 0 ? Math.max(MIN_IDLE_COMMIT_SECONDS, idle) : 0,
    keep_recent_count: 0,
    min_commit_interval_seconds: 0,
  };
}

export function estimatePayloadTokens(payload) {
  if (!payload) return 0;
  const s = typeof payload === "string" ? payload : JSON.stringify(payload);
  return s ? Math.ceil(s.length / 4) : 0;
}

export async function captureBranch(cfg, piSessionId, branch, opts = {}) {
  if (!cfg.enabled || (!cfg.autoCapture && !opts.forceCapture)) {
    return { added: 0, tokens: 0, allDelivered: true, queued: 0, permanentFailures: 0, sent: 0 };
  }
  const ovSid = ovSessionIdFor(piSessionId);
  let state = await readCaptureState(cfg, piSessionId);
  if (!state.lastTurnId) {
    const legacy = legacyBranchCursor(branch, ovSid, opts.forked);
    if (legacy) state = { ...state, ...legacy };
  }

  // Drain prior offline backlog for this session first
  const drain = await drainPendingSession(cfg, ovSid, opts);
  if (drain.drained > 0) state.hasServerSession = true;

  const fresh = decodeBranchTurns(branch, state, cfg);
  if (!fresh.length) {
    if (drain.drained > 0) await writeCaptureState(cfg, piSessionId, state);
    return { added: 0, tokens: 0, allDelivered: drain.remaining === 0, queued: 0, permanentFailures: drain.dropped, sent: 0 };
  }

  let sent = 0;
  let queued = 0;
  let failed = 0;
  let tokens = 0;
  let settled = 0;
  const payloads = fresh.map((t) => t.payload);

  if (drain.remaining > 0) {
    // Backlog still exists: preserve FIFO by enqueueing behind it
    let ts = Date.now();
    for (const p of payloads) {
      try {
        await enqueuePending(cfg, ovSid, p, ts++);
        queued += 1;
        settled += 1;
        tokens += estimatePayloadTokens(p);
      } catch {
        break;
      }
    }
  } else {
    const res = await sendBatchOrSerial(cfg, ovSid, payloads, opts);
    sent = res.sent;
    for (let i = 0; i < sent; i++) {
      settled += 1;
      tokens += estimatePayloadTokens(payloads[i]);
    }
    if (res.failedAt >= 0) {
      if (res.retryable) {
        let ts = Date.now();
        for (let i = res.failedAt; i < payloads.length; i++) {
          try {
            await enqueuePending(cfg, ovSid, payloads[i], ts++);
            queued += 1;
            settled += 1;
          } catch {
            break;
          }
        }
      } else {
        failed = payloads.length - res.failedAt;
        if (!opts.strictCapture) settled += failed; // permanent refusal: do not infinitely retry
      }
    }
  }

  if (settled > 0) {
    const ack = new Set(state.capturedTurnIds);
    for (const t of fresh.slice(0, settled)) ack.add(t.key);
    state.lastTurnId = fresh[settled - 1].turnId;
    state.capturedTurnIds = [...ack].slice(-MAX_CAPTURED_IDS);
    state.capturedSinceCommit += sent + queued;
  }
  if (sent > 0) {
    state.hasServerSession = true;
    if (!cfg.takeoverEnabled && !opts.skipPolicy) {
      const policy = buildAutoCommitPolicy(cfg);
      const key = JSON.stringify(policy);
      if (state.commitPolicy !== key) {
        const patch = await ovRequest(cfg, `/api/v1/sessions/${encodeURIComponent(ovSid)}/config`, {
          method: "PATCH",
          body: JSON.stringify({ auto_commit_policy: policy }),
        }, { timeoutMs: 5000 });
        if (patch.ok) state.commitPolicy = key;
      }
    }
  }
  await writeCaptureState(cfg, piSessionId, state);
  return {
    added: sent + queued,
    sent,
    queued,
    permanentFailures: failed + drain.dropped,
    tokens,
    allDelivered: drain.remaining === 0 && queued === 0 && failed === 0 && settled === fresh.length,
  };
}

export async function commitSession(cfg, piSessionId, branch = null, opts = {}) {
  const ovSid = ovSessionIdFor(piSessionId);
  if (branch && (cfg.autoCapture || opts.forceCapture)) {
    const cap = await captureBranch(cfg, piSessionId, branch, { ...opts, skipPolicy: true });
    if (opts.strictCapture && cap.permanentFailures > 0) {
      return { ok: false, skipped: false, reason: "capture_rejected" };
    }
  }
  const drain = await drainPendingSession(cfg, ovSid, opts);
  let state = await readCaptureState(cfg, piSessionId);
  if (drain.drained > 0) {
    state.hasServerSession = true;
    await writeCaptureState(cfg, piSessionId, state);
  }

  // Invariant I7: NEVER commit ahead of queued messages
  if (drain.remaining > 0) {
    return { ok: false, skipped: false, reason: "pending_backlog" };
  }

  // Invariant I8: NEVER call /commit for a session that never touched the server
  if (!state.hasServerSession && !opts.assumeSessionExists) {
    return { ok: true, skipped: true, reason: "no_server_session" };
  }

  if (state.capturedSinceCommit === 0 && !opts.force) {
    return { ok: true, skipped: true, reason: "nothing_new" };
  }

  const body = { keep_recent_count: opts.keepRecentCount ?? 0 };
  if (opts.enableWorkingMemory !== undefined) body.enable_working_memory = opts.enableWorkingMemory;

  const res = await ovRequest(cfg, `/api/v1/sessions/${encodeURIComponent(ovSid)}/commit`, {
    method: "POST",
    body: JSON.stringify(body),
  }, { timeoutMs: opts.timeoutMs || 30_000 });

  if (!res.ok) {
    return { ok: false, skipped: false, status: res.status, error: res.error, reason: res.error?.message || `HTTP ${res.status}` };
  }

  state.capturedSinceCommit = 0;
  await writeCaptureState(cfg, piSessionId, state);
  return { ok: true, skipped: false, result: res.result, traceId: res.traceId };
}
