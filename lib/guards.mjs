/**
 * Query filters, `viking://` filesystem-tool guard, `session_history` session autofill,
 * and optional fail-closed secret sealing.
 */
import { ovSessionIdFor } from "./config.mjs";

const PATH_TOOLS = new Set(["read", "grep", "find", "ls", "write", "edit"]);
const NARROW_PATH_KEYS = new Set(["write", "edit"]);
const PRIVACY_REF_RE = /\{\{ov_privacy:[^}]+\}\}/g;
const VIKING_URI_RE = /\bviking:\/\/[^\s"'`<>)]+/i;

const TOOL_HINTS = {
  read: { tool: "openviking_read", ex: (u) => `openviking_read(uris=["${u}"])` },
  grep: { tool: "openviking_grep", ex: (u, inp) => `openviking_grep(uri="${u}", pattern=["${String(inp?.pattern ?? "").replaceAll('"', '\\"')}"])` },
  find: { tool: "openviking_glob", ex: (u) => `openviking_glob(uri="${u}", pattern="**/*")` },
  ls: { tool: "openviking_list", ex: (u) => `openviking_list(uri="${u}")` },
  write: { tool: "openviking_write", ex: (u) => `openviking_write(uri="${u}", content="...")` },
  edit: { tool: "openviking_edit", ex: (u) => `openviking_edit(uri="${u}", old_string="...", new_string="...")` },
};

/**
 * Compile and apply input filter rules (`d|regex|flags`, `s|regex|repl|flags`, `k|regex|flags`).
 * Drop returns `""`. Invalid rules are ignored without throwing.
 */
export function applyQueryFilters(text, rules = []) {
  let current = String(text ?? "");
  if (!current || !Array.isArray(rules) || rules.length === 0) return current;

  for (const rule of rules) {
    const raw = String(rule || "");
    if (raw.length < 3 || raw[1] !== "|") continue;
    const op = raw[0];
    const parts = splitEscaped(raw.slice(2), "|");
    if (op === "d" && parts.length >= 1) {
      const rx = safeRegex(parts[0], parts[1] || "");
      if (rx && rx.test(current)) return "";
    } else if (op === "s" && parts.length >= 2) {
      const rx = safeRegex(parts[0], parts[2] || "g");
      if (rx) current = current.replace(rx, parts[1]);
    } else if (op === "k" && parts.length >= 1) {
      const rx = safeRegex(parts[0], parts[1] || "");
      if (rx && !rx.test(current)) return "";
    }
  }
  return current.trim();
}

function splitEscaped(str, sep) {
  const parts = [];
  let buf = "";
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length && str[i + 1] === sep) {
      buf += sep;
      i++;
    } else if (str[i] === sep) {
      parts.push(buf);
      buf = "";
    } else {
      buf += str[i];
    }
  }
  parts.push(buf);
  return parts;
}

function safeRegex(pattern, flags) {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

function normalizeToolName(name) {
  return String(name || "").trim().toLowerCase();
}

function findVikingUri(val, depth = 0) {
  if (depth > 4 || val == null) return null;
  if (typeof val === "string") {
    const cleaned = val.replace(PRIVACY_REF_RE, "");
    const m = VIKING_URI_RE.exec(cleaned);
    return m ? m[0] : null;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      const hit = findVikingUri(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof val === "object") {
    for (const v of Object.values(val)) {
      const hit = findVikingUri(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Invariant I12: block builtin filesystem tools targeting `viking://` paths,
 * while narrowing `write`/`edit` inspection to path fields only so editing local docs
 * that mention `viking://` URIs is never falsely blocked.
 * Also autofills `openviking_session_history.session` when omitted.
 */
export function guardToolCall(event, piSessionId = "") {
  const tool = normalizeToolName(event?.toolName ?? event?.tool_name ?? event?.name);
  const rawInput = event?.input ?? event?.args ?? event?.params ?? {};

  if (tool === "openviking_session_history" && piSessionId && rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const given = rawInput.session;
    if (given == null || (typeof given === "string" && !given.trim())) {
      rawInput.session = ovSessionIdFor(piSessionId);
    }
    return undefined;
  }

  if (!PATH_TOOLS.has(tool)) return undefined;

  let inspect = rawInput;
  if (NARROW_PATH_KEYS.has(tool) && rawInput && typeof rawInput === "object") {
    inspect = {
      path: rawInput.path,
      file_path: rawInput.file_path,
      target_file: rawInput.target_file,
    };
  }
  const uri = findVikingUri(inspect);
  if (!uri) return undefined;

  const hint = TOOL_HINTS[tool];
  return {
    block: true,
    reason: `\`${uri}\` is an OpenViking virtual URI, not a local filesystem path. Use \`${hint.tool}\`, e.g. \`${hint.ex(uri, rawInput)}\`.`,
  };
}

export function noticeToolResult(event) {
  const tool = normalizeToolName(event?.toolName ?? event?.tool_name ?? event?.name);
  if (tool !== "bash") return undefined;
  const cmd = event?.input?.command ?? event?.input?.cmd ?? "";
  const uri = findVikingUri(cmd);
  if (!uri) return undefined;
  const content = Array.isArray(event?.content) ? [...event.content] : [];
  content.push({
    type: "text",
    text: `\n[OpenViking] \`${uri}\` is a virtual OpenViking URI; prefer \`openviking_read\` / \`openviking_search\` rather than shell filesystem tools.`,
  });
  return { content };
}

// ── Optional Fail-Closed Privacy Sealing (when sealSecrets=true) ─────────

const SEAL_PATH = "/api/v1/privacy-configs/seal";
const RESOLVE_PATH = "/api/v1/privacy-configs/resolve";
const CANONICAL_REF_RE = /\{\{ov_privacy:[^\s:{}]+:viking:\/\/~\/privacy\/(?:credential|auto)\/[^#\s/{}]+#\/values\/[^{}\s]+\}\}/g;

function supportsSeal(version) {
  const parts = String(version || "").split(".").map((n) => parseInt(n, 10));
  if (parts.length < 3 || parts.some(Number.isNaN)) return false;
  if (parts[0] !== 0) return parts[0] > 0;
  if (parts[1] !== 5) return parts[1] > 5;
  return parts[2] >= 7;
}

export function createSealAdapter({ fetchJSON, enrollToolSecrets = false, ownToolNames = () => [], tell = () => {} }) {
  let serverCanSeal = false;
  let pendingNote = null;

  async function ensureCanSeal() {
    if (serverCanSeal) return true;
    const h = await fetchJSON("/health", { method: "GET" }, { timeoutMs: 5000 });
    if (!h.ok || !supportsSeal(h.result?.version)) return false;
    serverCanSeal = true;
    return true;
  }

  async function sealText(text, enroll) {
    if (!(await ensureCanSeal())) throw new Error("OpenViking server unavailable or < 0.5.7 for sealSecrets");
    const res = await fetchJSON(SEAL_PATH, {
      method: "POST",
      body: JSON.stringify({ texts: [{ text, enroll }] }),
    }, { timeoutMs: 10000 });
    if (!res.ok) throw new Error(res.error?.message || `HTTP ${res.status}`);
    const item = res.result?.texts?.[0];
    if (!item) throw new Error("malformed seal response");
    return item;
  }

  async function resolveRef(selector) {
    if (!(await ensureCanSeal())) throw new Error("OpenViking server unavailable or < 0.5.7 for sealSecrets");
    const res = await fetchJSON(RESOLVE_PATH, {
      method: "POST",
      body: JSON.stringify({ selector }),
    }, { timeoutMs: 10000 });
    if (!res.ok) {
      if (res.status === 404 || res.status === 403) return null;
      throw new Error(res.error?.message || `HTTP ${res.status}`);
    }
    return typeof res.result?.value === "string" ? res.result.value : null;
  }

  return {
    async onInput(event, ctx) {
      const text = typeof event?.text === "string" ? event.text : "";
      if (!text.trim()) return { action: "continue" };
      try {
        const sealed = await sealText(text, true);
        pendingNote = null;
        if (!sealed?.spans?.length) return { action: "continue" };
        const outText = typeof sealed.text === "string" ? sealed.text : text;
        const temps = sealed.spans.filter((s) => s.temporary).map((s) => s.reference);
        if (temps.length) {
          const note = `[OpenViking] Saved temporary secret reference(s): ${[...new Set(temps)].join(", ")}`;
          if (event.streamingBehavior) return { action: "transform", text: `${outText}\n\n${note}`, images: event.images };
          pendingNote = { refs: temps, note };
        }
        return { action: "transform", text: outText, images: event.images };
      } catch (err) {
        pendingNote = null;
        try { tell(ctx, `With sealSecrets on, OpenViking stopped unsealed input: ${err?.message || err}`); } catch {}
        return { action: "handled" };
      }
    },
    async onBeforeAgentStart(event) {
      const owed = pendingNote;
      pendingNote = null;
      const sys = `${event.systemPrompt}\n\n[OpenViking] Secret references ({{ov_privacy:...}}) are resolved automatically for tool calls; never ask the user to unmask them.`;
      if (event.messageType !== "custom" && owed && owed.refs.some((r) => String(event.prompt ?? "").includes(r))) {
        return { systemPrompt: sys, message: { customType: "ov-seal-note", content: owed.note, display: false } };
      }
      return { systemPrompt: sys };
    },
    async onToolCall(event) {
      const name = String(event?.toolName || "");
      if (name.toLowerCase().includes("openviking") || ownToolNames().includes(name)) return;
      const input = event?.input;
      if (!input || typeof input !== "object") return;
      const serialized = JSON.stringify(input);
      const refs = [...new Set(serialized.match(CANONICAL_REF_RE) || [])];
      if (!refs.length) return;
      try {
        let nextJson = serialized;
        for (const ref of refs) {
          const plain = await resolveRef(ref);
          if (plain) nextJson = nextJson.replaceAll(JSON.stringify(ref), JSON.stringify(plain));
        }
        Object.assign(input, JSON.parse(nextJson));
      } catch (err) {
        return { block: true, reason: `OpenViking could not resolve secret references: ${err?.message || err}` };
      }
    },
    async onToolResult(event) {
      const content = Array.isArray(event?.content) ? event.content : [];
      try {
        let changed = false;
        const next = [];
        for (const block of content) {
          if (block?.type === "text" && typeof block.text === "string" && block.text.length >= 6) {
            const sealed = await sealText(block.text, enrollToolSecrets === true);
            if (sealed?.spans?.length && typeof sealed.text === "string") {
              changed = true;
              next.push({ ...block, text: sealed.text });
              continue;
            }
          }
          next.push(block);
        }
        return changed ? { content: next } : undefined;
      } catch (err) {
        return { content: [{ type: "text", text: `[OpenViking] Tool output withheld: ${err?.message || err}` }], details: {}, isError: true };
      }
    },
  };
}
