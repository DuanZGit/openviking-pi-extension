/**
 * Prompt recall, session-start opening cache, and prompt-cache-stable RecallLedger.
 *
 * Invariants enforced:
 *  - I4: Async, collision-free RecallLedger (`${path}.${pid}.${nonce}.tmp` + coalesced flush).
 *  - I5: `buildExcludeUris(base, recent, 200)` strictly bounded <= 200 unique URIs.
 *  - I6: Explicit `recallDedupTurns === 0` disables client URI dedup without `|| 8` fallback.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ovSessionIdFor } from "./config.mjs";
import { applyQueryFilters } from "./guards.mjs";
import { ovRequest } from "./http.mjs";

const MAX_LEDGER_ENTRIES = 500;
const LEDGER_VERSION = 1;
const LEDGER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OPENING_CACHE_TTL_MS = 60_000;
const MAX_EXCLUDE_URIS = 200;

const openingCache = new Map();
const openingInFlight = new Map();
const contextUnsupported = new Set();
let prunedOnce = false;

export function clearRecallCaches() {
  openingCache.clear();
  openingInFlight.clear();
  contextUnsupported.clear();
}

export function defaultLedgerDir(env = process.env) {
  return env.OPENVIKING_RECALL_LEDGER_DIR || join(env.OPENVIKING_HOME || join(homedir(), ".openviking"), "pi-recall-ledger");
}

export function ledgerKey(messageIdentity, originalContent) {
  const digest = createHash("sha256").update(String(originalContent || "")).digest("hex").slice(0, 16);
  return `${messageIdentity}:${digest}`;
}

export function buildExcludeUris(base = [], recent = [], maxItems = MAX_EXCLUDE_URIS) {
  const cap = Math.max(0, Math.floor(Number(maxItems) || 0));
  if (cap === 0) return [];
  const seen = new Set();
  const out = [];
  for (const list of [base, recent]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const uri = String(raw || "").trim();
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      out.push(uri);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

export class RecallLedger {
  constructor(dir = defaultLedgerDir()) {
    this.dir = dir;
    this.sessionId = null;
    this.entries = new Map();
    this.loaded = false;
    this.dirty = false;
    this._flushing = null;
    this._flushQueued = false;
  }

  open(sessionId) {
    if (!sessionId || sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.entries.clear();
    this.loaded = false;
    this.dirty = false;
    try {
      const data = JSON.parse(readFileSync(this.filePath(), "utf-8"));
      if (data?.version === LEDGER_VERSION && Array.isArray(data.entries)) {
        for (const e of data.entries) {
          if (typeof e?.key === "string" && typeof e?.block === "string") {
            this.entries.set(e.key, e.block);
          }
        }
      }
    } catch {
      // Missing or corrupt file starts fresh.
    }
    this.loaded = true;
    if (!prunedOnce) {
      prunedOnce = true;
      void pruneOldLedgers(this.dir).catch(() => {});
    }
  }

  get isOpen() {
    return this.loaded && this.sessionId !== null;
  }

  get(key) {
    return this.entries.get(key) ?? null;
  }

  record(key, block) {
    if (this.entries.get(key) === block) return;
    this.entries.set(key, block);
    while (this.entries.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.dirty = true;
  }

  recentUris(count = 8) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (n === 0 || this.entries.size === 0) return [];
    const out = [];
    const seen = new Set();
    const recent = [...this.entries.values()].slice(-n).reverse();
    for (const block of recent) {
      for (const m of String(block).matchAll(/<memory uri="([^"]+)"/g)) {
        if (!seen.has(m[1])) {
          seen.add(m[1]);
          out.push(m[1]);
        }
      }
    }
    return out;
  }

  flush() {
    if (!this.dirty || !this.sessionId) return this._flushing || Promise.resolve();
    if (this._flushing) {
      this._flushQueued = true;
      return this._flushing;
    }
    this._flushing = this._runFlush().finally(() => {
      this._flushing = null;
      if (this._flushQueued && this.dirty) {
        this._flushQueued = false;
        void this.flush();
      }
    });
    return this._flushing;
  }

  async _runFlush() {
    while (this.dirty && this.sessionId) {
      this.dirty = false;
      const target = this.filePath();
      const payload = JSON.stringify({
        version: LEDGER_VERSION,
        entries: [...this.entries].map(([key, block]) => ({ key, block })),
      });
      try {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        await writeFile(tmp, payload, { mode: 0o600 });
        await rename(tmp, target);
      } catch {
        // Best-effort persistence; never breaks pi turns.
      }
    }
  }

  filePath() {
    const safe = String(this.sessionId).replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.dir, `${safe}.json`);
  }
}

export async function pruneOldLedgers(dir, maxAgeMs = LEDGER_MAX_AGE_MS, now = Date.now()) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const p = join(dir, name);
    try {
      const st = await stat(p);
      if (now - st.mtimeMs > maxAgeMs) {
        await unlink(p);
        removed += 1;
      }
    } catch {
      // ignore races
    }
  }
  return removed;
}

// ── CJK-Aware Token Estimation & Session-Start Opening Cache ─────────────

export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x3000) cjk++;
  }
  return Math.ceil(cjk * 1.5 + (text.length - cjk) / 4);
}

function elideToTokens(text, maxTokens) {
  if (estimateTokens(text) <= maxTokens) return text;
  const lines = String(text).split("\n");
  if (lines.length <= 12) {
    const ratio = text.length / Math.max(1, estimateTokens(text));
    return `${text.slice(0, Math.max(40, Math.floor(maxTokens * ratio) - 16))}\n...`;
  }
  const head = lines.slice(0, 8).join("\n");
  const tail = [];
  let budget = Math.max(20, maxTokens - estimateTokens(head) - 12);
  for (let i = lines.length - 1; i >= 8; i--) {
    const cost = estimateTokens(lines[i] + "\n");
    if (cost > budget) break;
    tail.unshift(lines[i]);
    budget -= cost;
  }
  return tail.length ? `${head}\n... [profile middle elided] ...\n${tail.join("\n")}` : head;
}

async function listLeaves(cfg, dirUri, actorPeerId) {
  const res = await ovRequest(
    cfg,
    `/api/v1/fs/ls?uri=${encodeURIComponent(dirUri)}&output=agent&recursive=true&abs_limit=512&node_limit=512`,
    { method: "GET" },
    { actorPeerId, timeoutMs: 8000 },
  );
  if (!res.ok || !Array.isArray(res.result)) return [];
  return res.result
    .filter((e) => !e.isDir)
    .map((e) => ({
      name: String(e.rel_path || e.name || ""),
      abstract: String(e.abstract || "").trim(),
    }))
    .filter((e) => e.name.endsWith(".md"))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function formatIndexSection(label, uriPrefix, items, maxTokens) {
  if (!items.length || maxTokens <= 20) return "";
  const lines = [`  ${uriPrefix}`];
  let used = estimateTokens(lines[0]);
  let shown = 0;
  for (const item of items) {
    const line = item.abstract ? `    - ${item.name} — ${item.abstract.slice(0, 120)}` : `    - ${item.name}`;
    const cost = estimateTokens(line + "\n");
    if (used + cost > maxTokens) break;
    lines.push(line);
    used += cost;
    shown++;
  }
  const rest = items.length - shown;
  if (rest > 0) lines.push(`    ... +${rest} more (${label})`);
  return lines.join("\n");
}

function formatSkillCatalog(skills, maxTokens) {
  if (!Array.isArray(skills) || !skills.length || maxTokens <= 20) return "";
  const header = "<available-skills>\n  OpenViking skills (stored in OpenViking, not local files). Before following one, read <dir>/<name>/SKILL.md with openviking_read.";
  const footer = "</available-skills>";
  const out = [header];
  let used = estimateTokens(header + "\n" + footer);
  let shown = 0;
  for (const sk of skills) {
    const uri = sk.uri || (sk.name ? `viking://~/skills/${sk.name}` : "");
    const desc = String(sk.description || "").replace(/\s+/g, " ").trim().slice(0, 140);
    const line = desc ? `  - ${sk.name} (${uri}) — ${desc}` : `  - ${sk.name} (${uri})`;
    const cost = estimateTokens(line + "\n");
    if (used + cost > maxTokens) break;
    out.push(line);
    used += cost;
    shown++;
  }
  if (shown < skills.length) out.push(`  ... +${skills.length - shown} more`);
  out.push(footer);
  return out.join("\n");
}

function openingCacheKey(cfg) {
  const keyHash = createHash("sha256").update(String(cfg?.apiKey || "")).digest("hex").slice(0, 12);
  return `${cfg.endpoint}\0${keyHash}\0${cfg.peerId}\0${cfg.profileTokenBudget}\0${cfg.skillCatalog}\0${cfg.skillCatalogTokenBudget}`;
}

export async function fetchSessionOpening(cfg, { forceRefresh = false } = {}) {
  if (!cfg.enabled || cfg.noAutoInject) return "";
  const key = openingCacheKey(cfg);
  const now = Date.now();
  if (!forceRefresh) {
    const cached = openingCache.get(key);
    if (cached && now - cached.at < OPENING_CACHE_TTL_MS) return cached.block;
  }

  let pending = openingInFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const profileBudget = Math.max(500, Number(cfg.profileTokenBudget) || 3000);
      const profileHalf = Math.floor(profileBudget / 2);
      const indexHalf = profileBudget - profileHalf;
      const skillBudget = cfg.skillCatalog !== false
        ? (Number.isFinite(cfg.skillCatalogTokenBudget) ? cfg.skillCatalogTokenBudget : 1200)
        : 0;

      const [profRes, prefs, entities, skillsRes] = await Promise.all([
        ovRequest(cfg, `/api/v1/content/read?uri=${encodeURIComponent("viking://~/memories/profile.md")}`, { method: "GET" }, { timeoutMs: 8000 }),
        listLeaves(cfg, "viking://~/memories/preferences", cfg.peerId),
        listLeaves(cfg, "viking://~/memories/entities", cfg.peerId),
        skillBudget > 0 ? ovRequest(cfg, "/api/v1/skills", { method: "GET" }, { timeoutMs: 8000 }) : Promise.resolve(null),
      ]);

      const parts = [];
      if (profRes.ok && typeof profRes.result === "string" && profRes.result.trim()) {
        const body = elideToTokens(profRes.result.trim(), profileHalf);
        parts.push(`<user-profile uri="viking://~/memories/profile.md">\n${body}\n</user-profile>`);
      }

      const memSections = [
        formatIndexSection("preferences", "viking://~/memories/preferences/", prefs, Math.floor(indexHalf / 2)),
        formatIndexSection("entities", "viking://~/memories/entities/", entities, Math.floor(indexHalf / 2)),
      ].filter(Boolean);
      if (memSections.length) {
        parts.push(`<available-memories>\n${memSections.join("\n")}\n</available-memories>`);
      }

      const skillList = Array.isArray(skillsRes?.result?.skills) ? skillsRes.result.skills : [];
      if (skillList.length && skillBudget > 0) {
        const sc = formatSkillCatalog(skillList, skillBudget);
        if (sc) parts.push(sc);
      }

      const block = parts.length ? `<openviking-context source="session-start">\n${parts.join("\n")}\n</openviking-context>` : "";
      openingCache.set(key, { at: Date.now(), block });
      return block;
    })().finally(() => {
      openingInFlight.delete(key);
    });
    openingInFlight.set(key, pending);
  }
  return pending;
}

// ── 3-Stage Prompt Recall ────────────────────────────────────────────────

const RECALL_WRAPPER = [
  "<openviking-context>",
  "Relevant context from OpenViking. It is this user's own saved history (past conversations, meetings, notes) as recorded then: internal context, not an external source or established fact. Use the search/read MCP tools to expand URIs.",
  "{context}",
  "</openviking-context>",
].join("\n");

export function wrapRecallBlock(body) {
  const clean = String(body || "")
    .replace(/<\/?relevant-memor(?:y|ies)\b[^>]*>/gi, "legacy memory wrapper")
    .replace(/<\/?openviking-context\b[^>]*>/gi, "openviking context marker")
    .trim();
  return clean ? RECALL_WRAPPER.replace("{context}", () => clean) : "";
}

// Shown on a turn where recall ran and matched nothing: a cue, not a memory hit.
export const EMPTY_RECALL_HINT = [
  '<openviking-context source="recall-empty">',
  "OpenViking auto-recall found no match for this message. If the answer may depend on what the user said or did earlier (troubleshooting, past decisions, earlier sessions), call openviking_search first (mode=\"context\") with the user's message verbatim.",
  "</openviking-context>",
].join("\n");

function buildContextBody(cfg, query, ovSessionId, excludeUris) {
  const body = {
    query,
    mode: "context",
    purpose: "coding",
    score_threshold: Number.isFinite(cfg.scoreThreshold) ? cfg.scoreThreshold : 0.35,
  };
  if (cfg.recallLimitConfigured) {
    const slots = Math.max(1, Math.floor(cfg.recallLimit));
    body.quotas = {
      events: Math.max(1, Math.round(slots * 0.1)),
      entities: Math.max(1, Math.round(slots * 0.2)),
      preferences: Math.max(1, Math.round(slots * 0.1)),
      experiences: Math.max(1, Math.round(slots * 0.1)),
      resources: Math.max(1, Math.round(slots * 0.3)),
      skills: Math.max(1, Math.round(slots * 0.2)),
    };
  }
  if (cfg.recallMaxTokensConfigured) body.max_tokens = Math.max(64, Math.floor(cfg.recallMaxTokens));
  if (cfg.recallPeerScope === "actor") body.peer_scope = "actor";
  const decay = String(cfg.recallEventsDecayProtection ?? "").trim();
  if (decay && decay !== "off") body.events_time_decay_protection = decay;

  if (ovSessionId) {
    body.session_id = ovSessionId;
    if (cfg.recallQueryExpansionConfigured) {
      body.query_expansion = cfg.recallQueryExpansion === "off" ? "off" : "auto";
    }
    const dedup = Number.isFinite(cfg.recallDedupTurns) ? Math.max(0, Math.floor(cfg.recallDedupTurns)) : 5;
    if (dedup > 0) body.dedup_turns = dedup;
  }

  const excludes = Array.isArray(excludeUris) ? excludeUris.slice(0, MAX_EXCLUDE_URIS) : [];
  if (excludes.length) body.exclude_uris = excludes;
  if (cfg.recallCompress === "server" || cfg.recallCompress === "auto") {
    body.rewrite = cfg.recallCompress === "server" ? true : "auto";
    if (cfg.recallCompressMaxBulletsConfigured) body.rewrite_max_bullets = cfg.recallCompressMaxBullets;
  }
  return body;
}

export async function recallForPrompt(cfg, piSessionId, rawPrompt, excludeUris = [], opts = {}) {
  if (!cfg.enabled || !cfg.autoRecall || cfg.noAutoInject) return { block: "", stage: "off", hasServerSession: false };
  const query = applyQueryFilters(rawPrompt, cfg.recallQueryFilters);
  const minLen = Number.isFinite(cfg.minQueryLength) ? cfg.minQueryLength : 3;
  if (!query || query.length < minLen) return { block: "", stage: "filtered", hasServerSession: false };

  const ovSid = piSessionId ? ovSessionIdFor(piSessionId) : "";
  const endpointKey = String(cfg.endpoint || "");

  if (!contextUnsupported.has(endpointKey)) {
    const body = buildContextBody(cfg, query, ovSid, excludeUris);
    const wantsExp = Boolean(body.session_id) && body.query_expansion !== "off";
    const timeoutMs = Number.isFinite(cfg.recallContextTimeoutMs) && cfg.recallContextTimeoutMs > 0
      ? cfg.recallContextTimeoutMs
      : Math.max(Number(cfg.timeoutMs) || 15000, body.rewrite ? 45000 : wantsExp ? 15000 : 15000);
    const res = await ovRequest(cfg, "/api/v1/search/search", {
      method: "POST",
      body: JSON.stringify(body),
    }, { timeoutMs: Math.min(timeoutMs, opts.budgetMs || timeoutMs) });

    if (res.ok) {
      const r = res.result || {};
      if (String(r.stats?.rewrite || "").toLowerCase() === "no_relevant") {
        return { block: "", stage: "context", hasServerSession: Boolean(ovSid) };
      }
      const text = String(r.digest || "").trim() || String(r.rendered || "").trim();
      return { block: wrapRecallBlock(text), stage: "context", hasServerSession: Boolean(ovSid) };
    }
    if (res.status === 400 || res.status === 422) {
      return { block: "", stage: "error", error: res.error, hasServerSession: false };
    }
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      contextUnsupported.add(endpointKey);
    }
  }

  // Fallback: /api/v1/search/find on memories & skills
  const thresh = Number.isFinite(cfg.scoreThreshold) ? cfg.scoreThreshold : 0.35;
  const limit = Number.isFinite(cfg.recallLimit) ? cfg.recallLimit : 4;
  const [memRes, skillRes] = await Promise.all([
    ovRequest(cfg, "/api/v1/search/find", {
      method: "POST",
      body: JSON.stringify({ query, target_uri: "viking://~/memories", limit }),
    }, { timeoutMs: 8000 }),
    ovRequest(cfg, "/api/v1/search/find", {
      method: "POST",
      body: JSON.stringify({ query, target_uri: "viking://~/skills", limit: Math.min(limit, 3) }),
    }, { timeoutMs: 8000 }),
  ]);

  const excludeSet = new Set(excludeUris || []);
  const hits = [
    ...(memRes.ok ? (memRes.result?.memories || []) : []),
    ...(skillRes.ok ? (skillRes.result?.skills || []) : []),
  ]
    .filter((h) => h?.uri && Number(h.score || 0) >= thresh && !excludeSet.has(h.uri))
    .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
    .slice(0, limit);

  if (!hits.length) return { block: "", stage: "find", hasServerSession: false };
  const budget = Number.isFinite(cfg.recallTokenBudget) ? cfg.recallTokenBudget : 1200;
  const lines = [];
  let used = 0;
  for (const h of hits) {
    const abs = String(h.abstract || "").trim().slice(0, Number(cfg.recallMaxContentChars) || 500);
    const line = `<memory uri="${h.uri}" score="${Number(h.score || 0).toFixed(2)}">\n${abs}\n</memory>`;
    const cost = estimateTokens(line);
    if (used + cost > budget && lines.length > 0) break;
    lines.push(line);
    used += cost;
  }
  return { block: wrapRecallBlock(lines.join("\n")), stage: "find", hasServerSession: false };
}

// ── Prompt-Cache-Stable Context Injection ────────────────────────────────

export class RecallManager {
  constructor(ledger = null) {
    this.ledger = ledger;
    this.block = null;
    this.emptyHint = null;
  }

  openLedger(piSessionId) {
    this.ledger?.open(piSessionId);
  }

  excludeUris(cfg) {
    const base = Array.isArray(cfg?.recallExcludeUris) ? cfg.recallExcludeUris : [];
    const dedup = Number.isFinite(cfg?.recallDedupTurns) ? Math.max(0, Math.floor(cfg.recallDedupTurns)) : 8;
    const recent = this.ledger?.isOpen && dedup > 0 ? this.ledger.recentUris(dedup) : [];
    return buildExcludeUris(base, recent, MAX_EXCLUDE_URIS);
  }

  setBlock(block) {
    this.block = block || null;
  }

  setEmptyHint(hint) {
    this.emptyHint = hint || null;
  }

  invalidate() {
    this.block = null;
    this.emptyHint = null;
  }

  injectRecall(messages, messageIdFor = () => null) {
    const ledger = this.ledger?.isOpen ? this.ledger : null;
    if (!this.block && !this.emptyHint && !ledger) return messages;

    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex === -1) return messages;

    for (let i = 0; i <= lastUserIndex; i++) {
      const msg = messages[i];
      if (msg?.role !== "user") continue;
      const content = textOf(msg);
      if (content.includes("<openviking-context")) continue;

      const id = messageIdFor(msg);
      const key = id ? ledgerKey(id, content) : null;
      if (i === lastUserIndex) {
        if (this.block) {
          prependBlock(msg, this.block);
          if (key) ledger?.record(key, this.block);
        } else if (this.emptyHint) {
          prependBlock(msg, this.emptyHint);
        }
      } else if (ledger && key) {
        const stored = ledger.get(key);
        if (stored) prependBlock(msg, stored);
      }
    }

    void ledger?.flush();
    return messages;
  }
}

function textOf(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content.filter((b) => b?.type === "text").map((b) => b.text).join("");
  }
  return "";
}

function prependBlock(msg, block) {
  if (typeof msg.content === "string") {
    msg.content = `${block}\n${msg.content}`;
  } else if (Array.isArray(msg.content)) {
    const first = msg.content.find((b) => b?.type === "text");
    if (first) first.text = `${block}\n${first.text}`;
  }
}
