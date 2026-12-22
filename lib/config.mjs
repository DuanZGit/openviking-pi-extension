/**
 * Layered OpenViking configuration & pure-FS workspace peer resolution.
 *
 * Invariants enforced:
 *  - I1: Every call resolves relative to explicit `cwd`, never frozen to `process.cwd()`.
 *  - I6: Explicit `0` / `false` values are preserved (no `||` fallback on falsy numbers).
 *  - I10: Workspace files cannot set credentials, endpoints, or `sealSecrets`, and never expand `${VAR}`.
 *  - Hot reload: JSON files are cached by `(mtimeMs, size)` so edits to `ovcli.conf` apply live.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const SESSION_PREFIX = "pi-";
export const ovSessionIdFor = (piSessionId) => `${SESSION_PREFIX}${String(piSessionId || "")}`;

export const FORBIDDEN_WORKSPACE_KEYS = new Set([
  "url", "baseUrl", "base_url", "endpoint", "mcpUrl", "mcp_url",
  "apiKey", "api_key", "rootApiKey", "root_api_key", "bearerToken", "bearer_token",
  "account", "accountId", "account_id", "user", "userId", "user_id",
  "authMode", "auth_mode", "extraHeaders", "extra_headers", "extraHeader", "extra_header",
  "sealSecrets", "seal_secrets", "enrollToolSecrets", "enroll_tool_secrets",
]);

const MAX_PEER_ID_LENGTH = 100;
const fileJsonCache = new Map();
const peerCache = new Map();

export function clearConfigCache() {
  fileJsonCache.clear();
  peerCache.clear();
}

function readJsonCached(filePath) {
  if (!filePath) return null;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    fileJsonCache.delete(filePath);
    return null;
  }
  const hit = fileJsonCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.data;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch {
    parsed = null;
  }
  fileJsonCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
  return parsed;
}

export function resolveOvHome(env = process.env) {
  const explicit = String(env.OPENVIKING_HOME || "").trim();
  if (explicit) return explicit;
  const home = String(env.HOME || env.USERPROFILE || homedir()).trim() || homedir();
  return join(home, ".openviking");
}

function userHomePath(env = process.env) {
  return resolve(String(env.HOME || env.USERPROFILE || homedir()).trim() || homedir());
}

export function legacySanitize(value) {
  return String(value || "").replace(/[^A-Za-z0-9]/g, "-");
}

export function sanitizePeerId(value) {
  const raw = String(value || "").trim();
  let cleaned = raw
    .replace(/[^a-zA-Z0-9_.@-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!cleaned) return "";
  const at = cleaned.indexOf("@");
  if (at !== -1) cleaned = cleaned.slice(0, at + 1) + cleaned.slice(at + 1).replace(/@/g, "-");
  if (cleaned.startsWith("ext-")) cleaned = `x-${cleaned}`;
  if (cleaned === "__self") cleaned = "self";
  if (cleaned === "." || cleaned === "..") return "";
  if (cleaned.length > MAX_PEER_ID_LENGTH) {
    const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
    cleaned = `${cleaned.slice(0, MAX_PEER_ID_LENGTH - 13).replace(/[-.]+$/, "")}-${digest}`;
  }
  return cleaned;
}

export function normalizeGitRemote(url) {
  const raw = String(url || "").trim();
  if (!raw || /^[A-Za-z]:[\\/]/.test(raw)) return "";
  let host = "";
  let path = "";
  const scp = /^(?:[^@/\\]+@)?([^:/\\]+):(?!\/)(.+)$/.exec(raw);
  if (scp && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    host = scp[1];
    path = scp[2];
  } else {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return "";
    }
    if (parsed.protocol === "file:" || !parsed.hostname) return "";
    host = parsed.hostname;
    path = parsed.pathname;
  }
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  return host && path ? `${host}/${path}` : "";
}

function resolveGitCommonDir(repoRoot) {
  const dotGit = join(repoRoot, ".git");
  let st;
  try {
    st = statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) return null;
  try {
    const text = readFileSync(dotGit, "utf-8");
    const m = /^gitdir:\s*(.+)$/im.exec(text);
    if (!m) return null;
    const raw = m[1].trim();
    const gitDir = isAbsolute(raw) ? raw : resolve(repoRoot, raw);
    const commonPtr = join(gitDir, "commondir");
    if (existsSync(commonPtr)) {
      const rel = readFileSync(commonPtr, "utf-8").trim();
      if (rel) return isAbsolute(rel) ? rel : resolve(gitDir, rel);
    }
    return gitDir;
  } catch {
    return null;
  }
}

function readGitOrigin(commonDir) {
  if (!commonDir) return "";
  let text = "";
  try {
    text = readFileSync(join(commonDir, "config"), "utf-8");
  } catch {
    return "";
  }
  let inOrigin = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const sec = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sec) {
      const q = /^remote\s+"(.*)"$/i.exec(sec[1].trim());
      inOrigin = Boolean(q && q[1] === "origin");
      continue;
    }
    if (!inOrigin) continue;
    const pair = /^url\s*=\s*(.*)$/i.exec(trimmed);
    if (pair) return pair[1].split(/[#;]/)[0].trim().replace(/^["']|["']$/g, "");
  }
  return "";
}

export function resolveWorkspaceRoot(cwd, env = process.env) {
  if (!cwd) return null;
  let cur = resolve(cwd);
  const home = userHomePath(env);
  while (cur && cur !== home) {
    const hasGit = existsSync(join(cur, ".git"));
    const hasCfg = existsSync(join(cur, ".openviking", "config.json")) || existsSync(join(cur, ".openviking", "config.local.json"));
    if (hasGit || hasCfg) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function inspectWorkspaceIdentity(cwd, env = process.env) {
  const absCwd = cwd ? resolve(cwd) : "";
  const root = resolveWorkspaceRoot(absCwd, env);
  if (!root) return { root: null, isGit: false, gitCommonDir: "", remote: "", absCwd };
  const gitCommonDir = resolveGitCommonDir(root);
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // keep logical root
  }
  const remote = gitCommonDir ? normalizeGitRemote(readGitOrigin(gitCommonDir)) : "";
  return { root: realRoot, isGit: Boolean(gitCommonDir), gitCommonDir: gitCommonDir || "", remote, absCwd };
}

function identityKey(id) {
  if (id.remote) return `remote:${id.remote}`;
  if (id.isGit) return `git:${id.gitCommonDir}`;
  return "path";
}

export function registryEntryPath(root, identity, env = process.env) {
  if (!root) return "";
  const key = identity ? identityKey(identity) : "path";
  const source = key === "path" ? root : key;
  const label = key.startsWith("remote:") ? key.split("/").pop() : basename(root);
  const readable = String(label || "").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const digest = createHash("sha256").update(source).digest("hex").slice(0, 12);
  return join(resolveOvHome(env), "workspaces", `${readable ? `${readable}-` : ""}${digest}.json`);
}

function stripForbiddenKeys(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_WORKSPACE_KEYS.has(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = stripForbiddenKeys(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function readWorkspaceLayer(filePath, expectedIdentity = null) {
  const raw = readJsonCached(filePath);
  if (!raw || typeof raw !== "object" || raw.version !== 1) return null;
  if (expectedIdentity && typeof raw.identity === "string" && raw.identity) {
    if (raw.identity !== identityKey(expectedIdentity)) return null;
  }
  const clean = stripForbiddenKeys(raw);
  const mapped = {};
  if (clean.peer && typeof clean.peer === "object") {
    if (typeof clean.peer.id === "string" && clean.peer.id.trim()) mapped.peerId = clean.peer.id.trim();
    if (clean.peer.source !== undefined) mapped.peerSource = clean.peer.source;
  }
  if (clean.recall && typeof clean.recall === "object") {
    if (clean.recall.enabled !== undefined) mapped.autoRecall = clean.recall.enabled;
    if (clean.recall.peer_scope !== undefined) mapped.recallPeerScope = clean.recall.peer_scope;
    if (clean.recall.dedup_turns !== undefined) mapped.recallDedupTurns = clean.recall.dedup_turns;
    if (clean.recall.max_items !== undefined) mapped.recallLimit = clean.recall.max_items;
    if (clean.recall.score_threshold !== undefined) mapped.scoreThreshold = clean.recall.score_threshold;
  }
  if (clean.capture && typeof clean.capture === "object") {
    if (clean.capture.enabled !== undefined) mapped.autoCapture = clean.capture.enabled;
    if (clean.capture.commit_token_threshold !== undefined) mapped.commitTokenThreshold = clean.capture.commit_token_threshold;
  }
  if (clean.bypass && typeof clean.bypass === "object") {
    if (Array.isArray(clean.bypass.session_patterns)) mapped.bypassSessionPatterns = clean.bypass.session_patterns;
  }
  return mapped;
}

const KNOB_SPECS = [
  { name: "enabled", type: "bool", default: true, env: "OPENVIKING_MEMORY_ENABLED" },
  { name: "mcpEnabled", type: "bool", default: true, env: "OPENVIKING_MCP_ENABLED" },
  { name: "mcpToolAllow", type: "list", default: [] },
  { name: "mcpToolCallTimeoutMs", type: "int", default: 60000, min: 1000, max: 600000 },
  { name: "timeoutMs", type: "int", default: 15000, min: 1000, max: 300000, env: "OPENVIKING_TIMEOUT_MS", aliases: ["requestTimeoutMs"] },
  { name: "peerId", type: "string", default: "", env: "OPENVIKING_PEER_ID", aliases: ["peer_id"] },
  { name: "peerSource", type: "template", default: "git", env: "OPENVIKING_PEER_SOURCE" },
  { name: "workspacePeer", type: "bool", default: true, env: "OPENVIKING_WORKSPACE_PEER" },
  { name: "autoRecall", type: "bool", default: true, env: "OPENVIKING_AUTO_RECALL" },
  { name: "recallLimit", type: "int", default: 10, min: 1, max: 50, env: "OPENVIKING_RECALL_LIMIT", trackConfigured: true },
  { name: "scoreThreshold", type: "number", default: 0.35, min: 0, max: 1, env: "OPENVIKING_SCORE_THRESHOLD", aliases: ["recallScoreThreshold"] },
  { name: "minQueryLength", type: "int", default: 3, min: 1, max: 64, env: "OPENVIKING_MIN_QUERY_LENGTH", aliases: ["recallMinQueryLength"] },
  { name: "recallTokenBudget", type: "int", default: 2000, min: 200, max: 50000, env: "OPENVIKING_RECALL_TOKEN_BUDGET", aliases: ["recallBudget"] },
  { name: "recallMaxContentChars", type: "int", default: 500, min: 100, max: 5000, env: "OPENVIKING_RECALL_MAX_CONTENT_CHARS" },
  { name: "recallPreferAbstract", type: "bool", default: true, env: "OPENVIKING_RECALL_PREFER_ABSTRACT" },
  { name: "recallPeerScope", type: "enum", values: ["all", "actor"], default: "all", env: "OPENVIKING_RECALL_PEER_SCOPE" },
  { name: "recallEventsDecayProtection", type: "string", default: "30d", env: "OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION" },
  { name: "recallDedupTurns", type: "int", default: 5, min: 0, max: 20, env: "OPENVIKING_RECALL_DEDUP_TURNS" },
  { name: "recallMaxTokens", type: "int", default: 1600, min: 64, max: 200000, env: "OPENVIKING_RECALL_MAX_TOKENS", trackConfigured: true },
  { name: "recallQueryExpansion", type: "enum", values: ["auto", "off"], default: "auto", env: "OPENVIKING_RECALL_QUERY_EXPANSION", trackConfigured: true },
  { name: "recallTimeoutMs", type: "int", default: 120000, min: 1000, max: 600000, env: "OPENVIKING_RECALL_TIMEOUT_MS" },
  { name: "recallContextTimeoutMs", type: "int", default: 0, min: 0, max: 600000, env: "OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS" },
  { name: "recallLedger", type: "bool", default: true, env: "OPENVIKING_RECALL_LEDGER" },
  { name: "recallQueryFilters", type: "list", default: [], env: "OPENVIKING_RECALL_QUERY_FILTERS" },
  { name: "recallExcludeUris", type: "list", default: [], env: "OPENVIKING_RECALL_EXCLUDE_URIS" },
  { name: "recallCompress", type: "string", default: "off", env: "OPENVIKING_RECALL_COMPRESS", aliases: ["recallRewrite"] },
  { name: "recallCompressMaxBullets", type: "int", default: 6, min: 1, max: 50, env: "OPENVIKING_RECALL_COMPRESS_MAX_BULLETS", trackConfigured: true },
  { name: "autoCapture", type: "bool", default: true, env: "OPENVIKING_AUTO_CAPTURE", aliases: ["syncTurns"] },
  { name: "captureMode", type: "enum", values: ["semantic", "keyword"], default: "semantic", env: "OPENVIKING_CAPTURE_MODE" },
  { name: "captureMaxLength", type: "int", default: 24000, min: 200, max: 100000, env: "OPENVIKING_CAPTURE_MAX_LENGTH" },
  { name: "captureToolMaxChars", type: "int", default: 1000000, min: 200, max: 1000000, env: "OPENVIKING_CAPTURE_TOOL_MAX_CHARS" },
  { name: "captureAssistantTurns", type: "bool", default: true, env: "OPENVIKING_CAPTURE_ASSISTANT_TURNS" },
  { name: "captureToolResults", type: "bool", default: false, env: "OPENVIKING_CAPTURE_TOOL_RESULTS" },
  { name: "captureFilters", type: "list", default: [], env: "OPENVIKING_CAPTURE_FILTERS" },
  { name: "captureTimeoutMs", type: "int", default: 0, min: 0, max: 600000, env: "OPENVIKING_CAPTURE_TIMEOUT_MS" },
  { name: "commitTokenThreshold", type: "int", default: 100000, min: 1000, max: 1000000, env: "OPENVIKING_COMMIT_TOKEN_THRESHOLD" },
  { name: "autoCommitOnCompact", type: "bool", default: true, env: "OPENVIKING_AUTO_COMMIT_ON_COMPACT" },
  { name: "commitIdleSeconds", type: "int", default: 1800, min: 0, max: 604800, env: "OPENVIKING_COMMIT_IDLE_SECONDS" },
  { name: "noAutoInject", type: "bool", default: false, env: "OPENVIKING_NO_AUTO_INJECT" },
  { name: "recallEmptyHint", type: "bool", default: true, env: "OPENVIKING_RECALL_EMPTY_HINT" },
  { name: "profileTokenBudget", type: "int", default: 10000, min: 500, max: 50000, env: "OPENVIKING_PROFILE_TOKEN_BUDGET", aliases: ["profileBudget"] },
  { name: "resumeContextBudget", type: "int", default: 32000, min: 1024, max: 128000, env: "OPENVIKING_RESUME_CONTEXT_BUDGET" },
  { name: "resumeArchiveInject", type: "bool", default: false, env: "OPENVIKING_RESUME_ARCHIVE_INJECT" },
  { name: "sessionHistoryPointer", type: "bool", default: true, env: "OPENVIKING_SESSION_HISTORY_POINTER" },
  { name: "skillCatalog", type: "bool", default: true, env: "OPENVIKING_SKILL_CATALOG" },
  { name: "skillCatalogTokenBudget", type: "int", default: 1200, min: 0, max: 20000, env: "OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET" },
  { name: "sealSecrets", type: "bool", default: false, env: "OPENVIKING_SEAL_SECRETS", workspaceForbidden: true },
  { name: "enrollToolSecrets", type: "bool", default: false, env: "OPENVIKING_ENROLL_TOOL_SECRETS", workspaceForbidden: true },
  { name: "takeoverEnabled", type: "bool", default: false, env: "OPENVIKING_TAKEOVER" },
  { name: "takeoverTokenThreshold", type: "int", default: 30000, min: 1, max: 1000000 },
  { name: "takeoverKeepRecentTurns", type: "int", default: 3, min: 0, max: 100 },
  { name: "takeoverOverviewBudget", type: "int", default: 3000, min: 100, max: 50000 },
  { name: "takeoverOverviewPollMs", type: "int", default: 2000, min: 0, max: 60000 },
  { name: "takeoverOverviewPollMax", type: "int", default: 15, min: 1, max: 120 },
  { name: "bypassSession", type: "bool", default: false, env: "OPENVIKING_BYPASS_SESSION" },
  { name: "bypassSessionPatterns", type: "list", default: [], env: "OPENVIKING_BYPASS_SESSION_PATTERNS", aliases: ["bypassPatterns"] },
  { name: "debug", type: "bool", default: false, env: "OPENVIKING_DEBUG" },
  { name: "debugLogPath", type: "string", default: "", env: "OPENVIKING_DEBUG_LOG" },
  { name: "logLevel", type: "enum", values: ["silent", "error", "info"], default: "error", env: "OPENVIKING_LOG_LEVEL" },
];

function coerceBool(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(s)) return true;
    if (["0", "false", "no", "off"].includes(s)) return false;
  }
  return undefined;
}

function coerceNum(val, min, max, isInt) {
  if (val === null || val === undefined || val === "" || typeof val === "boolean") return undefined;
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  const v = isInt ? Math.trunc(n) : n;
  const lo = min !== undefined ? Math.max(min, v) : v;
  return max !== undefined ? Math.min(max, lo) : lo;
}

function coerceList(val) {
  if (Array.isArray(val)) return val.map((x) => String(x)).filter((x) => x.length > 0);
  if (typeof val === "string") {
    return val.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return undefined;
}

function coerceKnobValue(spec, raw) {
  if (raw === undefined || raw === null) return undefined;
  switch (spec.type) {
    case "bool": return coerceBool(raw);
    case "int": return coerceNum(raw, spec.min, spec.max, true);
    case "number": return coerceNum(raw, spec.min, spec.max, false);
    case "enum": {
      const s = String(raw).trim();
      return spec.values.includes(s) ? s : undefined;
    }
    case "string": return String(raw);
    case "list": return coerceList(raw);
    case "template": return Array.isArray(raw) || typeof raw === "string" ? raw : undefined;
    default: return raw;
  }
}

function readKnobFromObj(spec, obj) {
  if (!obj || typeof obj !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, spec.name)) return obj[spec.name];
  for (const alias of spec.aliases || []) {
    if (Object.prototype.hasOwnProperty.call(obj, alias)) return obj[alias];
  }
  return undefined;
}

function mergeListLayers(layers) {
  let out = [];
  for (const list of layers) {
    if (!Array.isArray(list) || list.length === 0) continue;
    if (list[0] === "!reset") {
      out = [...list.slice(1)];
    } else {
      out.push(...list);
    }
  }
  return [...new Set(out)];
}

export function deriveWorkspacePeer(cwd, peerSource = "git", env = process.env) {
  const id = inspectWorkspaceIdentity(cwd, env);
  const templates = Array.isArray(peerSource)
    ? peerSource
    : peerSource === "none"
      ? []
      : peerSource === "cwd"
        ? ["{cwd}"]
        : typeof peerSource === "string" && peerSource.includes("{")
          ? [peerSource]
          : ["{git_remote}", "{git_root}"];

  const vars = {
    git_remote: id.remote ? sanitizePeerId(id.remote) : "",
    git_root: id.isGit && id.root ? legacySanitize(id.root) : "",
    cwd: id.absCwd ? legacySanitize(id.absCwd) : "",
    dir: id.root ? sanitizePeerId(basename(id.root)) : "",
    harness: "pi",
  };

  let derived = "";
  for (const tpl of templates) {
    let missing = false;
    const expanded = String(tpl).replace(/\{([a-z_]+)\}/g, (_m, name) => {
      const val = vars[name] || "";
      if (!val) missing = true;
      return val;
    });
    if (!missing && expanded) {
      derived = expanded;
      break;
    }
  }
  const legacyPeerId = id.absCwd ? legacySanitize(id.absCwd) : "";
  return {
    workspaceRoot: id.root,
    identity: id,
    peerId: derived,
    legacyPeerId: legacyPeerId && legacyPeerId !== derived ? legacyPeerId : "",
  };
}

function resolveCredentials(cliCfg, srvCfg, env) {
  const srcRaw = String(env.OPENVIKING_CREDENTIAL_SOURCE || env.OPENVIKING_CREDENTIALS_SOURCE || "auto").trim().toLowerCase();
  const mode = srcRaw === "env" ? "env"
    : ["cli", "ovcli", "file", "config"].includes(srcRaw) ? "cli"
      : "auto";

  const envUrl = String(env.OPENVIKING_URL || env.OPENVIKING_BASE_URL || "").trim();
  const envMcpUrl = String(env.OPENVIKING_MCP_URL || "").trim();
  const envKey = String(env.OPENVIKING_BEARER_TOKEN || env.OPENVIKING_API_KEY || "").trim();
  const envAcc = String(env.OPENVIKING_ACCOUNT || "").trim();
  const envUser = String(env.OPENVIKING_USER || "").trim();
  const envAuth = String(env.OPENVIKING_AUTH_MODE || "").trim();

  const cliUrl = String(cliCfg?.url || "").trim();
  const cliKey = String(cliCfg?.api_key || cliCfg?.plugin?.pi?.apiKey || cliCfg?.plugin?.apiKey || "").trim();
  const hasEnvCred = Boolean(envUrl || envMcpUrl || envKey);
  const hasCliCred = Boolean(cliUrl || cliKey);

  const pinnedCli = mode === "cli" || (mode === "auto" && !hasEnvCred && hasCliCred);
  let url = "";
  let apiKey = "";
  let mcpUrl = "";
  let account = "";
  let user = "";
  let authMode = "";

  if (mode === "env") {
    url = envUrl || "http://127.0.0.1:1933";
    mcpUrl = envMcpUrl;
    apiKey = envKey;
    account = envAcc;
    user = envUser;
    authMode = envAuth;
  } else if (pinnedCli) {
    url = cliUrl || srvCfgUrl(srvCfg) || "http://127.0.0.1:1933";
    apiKey = cliKey || String(srvCfg?.server?.root_api_key || "").trim();
    account = String(cliCfg?.account || cliCfg?.account_id || cliCfg?.plugin?.pi?.accountId || cliCfg?.plugin?.accountId || "").trim();
    user = String(cliCfg?.user || cliCfg?.user_id || cliCfg?.plugin?.pi?.userId || cliCfg?.plugin?.userId || "").trim();
    authMode = String(cliCfg?.auth_mode || cliCfg?.plugin?.pi?.authMode || cliCfg?.plugin?.authMode || srvCfg?.server?.auth_mode || "").trim();
  } else {
    url = envUrl || cliUrl || srvCfgUrl(srvCfg) || "http://127.0.0.1:1933";
    mcpUrl = envMcpUrl;
    apiKey = envKey || cliKey || String(srvCfg?.server?.root_api_key || "").trim();
    account = envAcc || String(cliCfg?.account || cliCfg?.account_id || cliCfg?.plugin?.pi?.accountId || cliCfg?.plugin?.accountId || "").trim();
    user = envUser || String(cliCfg?.user || cliCfg?.user_id || cliCfg?.plugin?.pi?.userId || cliCfg?.plugin?.userId || "").trim();
    authMode = envAuth || String(cliCfg?.auth_mode || cliCfg?.plugin?.pi?.authMode || cliCfg?.plugin?.authMode || srvCfg?.server?.auth_mode || "").trim();
  }

  const endpoint = url.replace(/\/+$/, "");
  const resolvedMcp = (mcpUrl || `${endpoint}/mcp`).replace(/\/+$/, "");
  const resolvedAuth = authMode || (apiKey ? "api_key" : "dev");
  const sendIdentityHeaders = resolvedAuth === "trusted";
  const extraHeaders = (cliCfg?.extra_headers && typeof cliCfg.extra_headers === "object" && !Array.isArray(cliCfg.extra_headers))
    ? { ...cliCfg.extra_headers }
    : {};

  return {
    credentialSource: pinnedCli ? "ovcli" : (mode === "env" ? "env" : "auto"),
    endpoint,
    mcpUrl: resolvedMcp,
    apiKey,
    account,
    user,
    authMode: resolvedAuth,
    sendIdentityHeaders,
    extraHeaders,
    cliPeerId: String(cliCfg?.actor_peer_id || cliCfg?.agent_id || "").trim(),
  };
}

function srvCfgUrl(srvCfg) {
  const s = srvCfg?.server;
  if (!s || typeof s !== "object") return "";
  if (typeof s.url === "string" && s.url.trim()) return s.url.trim();
  if (s.port) {
    const host = s.host && s.host !== "0.0.0.0" ? s.host : "127.0.0.1";
    return `http://${host}:${s.port}`;
  }
  return "";
}

export function loadConfig(cwd = process.cwd(), env = process.env) {
  const ovHome = resolveOvHome(env);
  const cliConfigPath = String(env.OPENVIKING_CLI_CONFIG_FILE || "").trim() || join(ovHome, "ovcli.conf");
  const serverConfigPath = String(env.OPENVIKING_CONFIG_FILE || "").trim() || join(ovHome, "ov.conf");

  const cliCfg = readJsonCached(cliConfigPath);
  const srvCfg = readJsonCached(serverConfigPath);
  const creds = resolveCredentials(cliCfg, srvCfg, env);
  const id = inspectWorkspaceIdentity(cwd, env);

  const regPath = id.root ? registryEntryPath(id.root, id, env) : "";
  const regLayer = regPath ? readWorkspaceLayer(regPath, id) : null;
  const localWsLayer = id.root ? readWorkspaceLayer(join(id.root, ".openviking", "config.local.json")) : null;
  const teamWsLayer = id.root ? readWorkspaceLayer(join(id.root, ".openviking", "config.json")) : null;
  const piPluginLayer = (cliCfg?.plugin?.pi && typeof cliCfg.plugin.pi === "object") ? cliCfg.plugin.pi : null;
  const sharedPluginLayer = (cliCfg?.plugin && typeof cliCfg.plugin === "object") ? cliCfg.plugin : null;
  const ovPiLayer = (srvCfg?.pi && typeof srvCfg.pi === "object") ? srvCfg.pi : null;

  // Ordered lowest -> highest priority
  const fileLayers = [
    { name: "ov.conf", data: ovPiLayer },
    { name: "plugin", data: sharedPluginLayer },
    { name: "plugin.pi", data: piPluginLayer },
    { name: "workspace", data: teamWsLayer },
    { name: "workspace.local", data: localWsLayer },
    { name: "registry", data: regLayer },
  ];

  const resolved = {};
  for (const spec of KNOB_SPECS) {
    if (spec.type === "list") {
      const listLayers = [spec.default];
      for (const layer of fileLayers) {
        if (!layer.data) continue;
        if (spec.workspaceForbidden && layer.name.startsWith("workspace")) continue;
        const val = coerceKnobValue(spec, readKnobFromObj(spec, layer.data));
        if (val !== undefined) listLayers.push(val);
      }
      if (spec.env && env[spec.env] !== undefined && String(env[spec.env]).trim() !== "") {
        const val = coerceKnobValue(spec, env[spec.env]);
        if (val !== undefined) listLayers.push(val);
      }
      resolved[spec.name] = mergeListLayers(listLayers);
      continue;
    }

    let val = spec.default;
    let configured = false;
    let source = "default";

    for (const layer of fileLayers) {
      if (!layer.data) continue;
      if (spec.workspaceForbidden && layer.name.startsWith("workspace")) continue;
      const candidate = coerceKnobValue(spec, readKnobFromObj(spec, layer.data));
      if (candidate !== undefined) {
        val = candidate;
        configured = true;
        source = layer.name;
      }
    }

    if (spec.env && env[spec.env] !== undefined && String(env[spec.env]).trim() !== "") {
      const candidate = coerceKnobValue(spec, env[spec.env]);
      if (candidate !== undefined) {
        val = candidate;
        configured = true;
        source = "env";
      }
    }

    resolved[spec.name] = val;
    if (spec.trackConfigured) resolved[`${spec.name}Configured`] = configured;
    resolved[`_${spec.name}Source`] = source;
  }

  // Legacy debug log env fallback
  if (!resolved.debugLogPath && env.OV_DEBUG_LOG) {
    resolved.debugLogPath = String(env.OV_DEBUG_LOG).trim();
  }
  if (!resolved.debugLogPath && resolved.debug) {
    resolved.debugLogPath = join(ovHome, "logs", "pi-extension.log");
  }

  // Effective peer resolution
  const peerSource = resolved.workspacePeer === false ? "none" : resolved.peerSource;
  const wsPeer = deriveWorkspacePeer(cwd, peerSource, env);

  let effectivePeerId = "";
  if (creds.credentialSource !== "ovcli" && env.OPENVIKING_PEER_ID && String(env.OPENVIKING_PEER_ID).trim()) {
    effectivePeerId = String(env.OPENVIKING_PEER_ID).trim();
  } else if (resolved.peerId && resolved._peerIdSource !== "ov.conf") {
    effectivePeerId = String(resolved.peerId).trim();
  } else if (creds.cliPeerId) {
    effectivePeerId = String(creds.cliPeerId).trim();
  } else if (resolved.peerId) {
    effectivePeerId = String(resolved.peerId).trim();
  } else {
    effectivePeerId = wsPeer.peerId;
  }

  return {
    ...resolved,
    ovHome,
    cliConfigPath,
    serverConfigPath,
    workspaceRoot: wsPeer.workspaceRoot,
    registryPath: regPath,
    ...creds,
    peerId: effectivePeerId,
    legacyPeerId: wsPeer.legacyPeerId,
    bypassPatterns: resolved.bypassSessionPatterns,
    userAgent: "openviking-pi/2.0.0",
  };
}

function globToRegex(pattern) {
  let re = "^";
  const src = String(pattern || "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "*") {
      if (src[i + 1] === "*") {
        re += ".*";
        i += src[i + 2] === "/" ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function isSessionBypassed(cfg, { cwd = "", sessionId = "" } = {}) {
  if (cfg?.bypassSession) return true;
  const patterns = Array.isArray(cfg?.bypassSessionPatterns) ? cfg.bypassSessionPatterns : [];
  if (!patterns.length) return false;
  const normCwd = String(cwd || "").replace(/\\/g, "/");
  const sid = String(sessionId || "");
  for (const pat of patterns) {
    const p = String(pat || "").trim();
    if (!p) continue;
    try {
      const rx = globToRegex(p);
      if ((normCwd && rx.test(normCwd)) || (sid && rx.test(sid))) return true;
    } catch {
      // ignore invalid glob
    }
  }
  return false;
}
