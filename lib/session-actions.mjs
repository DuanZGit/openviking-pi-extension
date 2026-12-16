/**
 * Local session archive & delete helpers for `/va` and `/vd`.
 *
 * Interoperates cleanly with `pi-web`:
 *  - Uses `proper-lockfile`-compatible `<path>.lock` directory mutex on
 *    `pi-web-session-state.json`.
 *  - Writes atomically via unique tmp file + rename (mode 0600) so `pi-web`'s
 *    `statSync` cache (`mtimeMs`/`size`/`ino`) invalidates immediately and
 *    `revision` advances strictly past any cached revision.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  openSync,
  readSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { captureStatePath } from "./capture.mjs";
import { defaultLedgerDir } from "./recall.mjs";

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 4_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function writeFileAtomicSync(targetPath, text, mode = 0o600) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(targetPath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode });
    chmodSync(tmp, mode);
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function safeUnlinkSync(filePath) {
  if (!filePath) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

function bumpPiSessionListGeneration() {
  if (typeof globalThis.__piSessionListGeneration === "number") {
    globalThis.__piSessionListGeneration += 1;
  }
}

/** Resolve pi's agent directory dynamically (never cached at module load). */
export function resolvePiAgentDir(env = process.env) {
  const home = env.HOME || homedir();
  const raw = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (raw) {
    if (raw === "~") return resolve(home);
    if (raw.startsWith("~/")) return resolve(home, raw.slice(2));
    return resolve(raw);
  }
  return join(home, ".pi", "agent");
}

/**
 * Acquire a `proper-lockfile`-compatible directory lock at `lockPath`,
 * run `fn`, and release in `finally`. Recovers stale lock dirs past `staleMs`.
 */
export async function withLockDir(lockPath, fn, { staleMs = LOCK_STALE_MS, timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let delayMs = 25;
  let acquired = false;

  while (!acquired) {
    try {
      await mkdir(lockPath);
      acquired = true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          await rm(lockPath, { recursive: true, force: true }).catch(() => {});
          continue;
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") continue;
      }
      if (Date.now() >= deadline) {
        const lockErr = new Error(`Timed out waiting for lock: ${lockPath}`);
        lockErr.code = "ELOCKED";
        throw lockErr;
      }
      await sleep(delayMs);
      delayMs = Math.min(200, delayMs * 2);
    }
  }

  try {
    return await fn();
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Atomically mutate `<agentDir>/pi-web-session-state.json` under `<path>.lock`.
 * Preserves unknown top-level keys and advances `revision` strictly past cache.
 */
export async function updatePiWebSessionState(agentDir, mutator, { createIfMissing = true } = {}) {
  const statePath = join(agentDir, "pi-web-session-state.json");
  const lockPath = `${statePath}.lock`;
  if (createIfMissing) {
    mkdirSync(agentDir, { recursive: true });
  } else if (!existsSync(statePath)) {
    return { changed: false, state: null };
  }

  return withLockDir(lockPath, async () => {
    let doc;
    if (!existsSync(statePath)) {
      if (!createIfMissing) return { changed: false, state: null };
      doc = { version: 1, revision: 0, sessions: {}, projects: {} };
    } else {
      const parsed = JSON.parse(readFileSync(statePath, "utf8"));
      if (!isPlainObject(parsed)) {
        throw new Error(`Invalid pi-web session state JSON object: ${statePath}`);
      }
      doc = {
        ...parsed,
        version: 1,
        revision: Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0,
        sessions: isPlainObject(parsed.sessions) ? { ...parsed.sessions } : {},
        projects: isPlainObject(parsed.projects) ? { ...parsed.projects } : {},
      };
    }

    const changed = Boolean(await mutator(doc));
    if (!changed) return { changed: false, state: doc };

    const cachedRev = Number(globalThis.__piWebSessionUiStateCache?.revisions?.get(statePath)) || 0;
    doc.revision = Math.max(Number(doc.revision) || 0, cachedRev) + 1;

    writeFileAtomicSync(statePath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
    return { changed: true, state: doc };
  });
}

function validateSessionId(piSessionId) {
  const id = typeof piSessionId === "string" ? piSessionId.trim() : "";
  if (!id || id === "__proto__" || id === "constructor" || id === "prototype") {
    throw new Error(`Invalid session ID: ${String(piSessionId)}`);
  }
  return id;
}

/** Mark a session archived in `pi-web-session-state.json` (preserving `.jsonl`). */
export async function archiveLocalSession(
  piSessionId,
  { agentDir = resolvePiAgentDir(), now = Date.now() } = {},
) {
  const id = validateSessionId(piSessionId);
  const res = await updatePiWebSessionState(
    agentDir,
    (doc) => {
      const prev = Object.hasOwn(doc.sessions, id) && isPlainObject(doc.sessions[id])
        ? { ...doc.sessions[id] }
        : {};
      prev.archivedAt = now;
      delete prev.pinnedAt;
      doc.sessions[id] = prev;
      return true;
    },
    { createIfMissing: true },
  );
  bumpPiSessionListGeneration();
  return { ok: true, archivedAt: now, revision: res.state?.revision ?? 0 };
}

function isInsideSessionsDir(agentDir, filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const sessionsDir = resolve(agentDir, "sessions");
  const resolved = resolve(filePath);
  const rel = relative(sessionsDir, resolved);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel) && resolved.endsWith(".jsonl");
}

function readFirstLineHeader(filePath) {
  try {
    const raw = readFileSync(filePath, "utf8");
    const nl = raw.indexOf("\n");
    const first = (nl === -1 ? raw : raw.slice(0, nl)).replace(/\r$/, "").trim();
    if (!first) return null;
    const header = JSON.parse(first);
    return isPlainObject(header) ? { header, raw, nl } : null;
  } catch {
    return null;
  }
}

function reparentSiblingForks(dir, deletedPath, deletedParent) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sibling = resolve(dir, name);
    if (sibling === deletedPath) continue;
    try {
      const parsed = readFirstLineHeader(sibling);
      if (!parsed) continue;
      const { header, raw, nl } = parsed;
      if (header.type !== "session" || typeof header.parentSession !== "string") continue;
      if (resolve(header.parentSession) !== deletedPath) continue;
      if (deletedParent) {
        header.parentSession = deletedParent;
      } else {
        delete header.parentSession;
      }
      const nextText = nl === -1 ? JSON.stringify(header) : `${JSON.stringify(header)}${raw.slice(nl)}`;
      writeFileAtomicSync(sibling, nextText, 0o600);
    } catch {
      // Best-effort reparenting; never abort deletion on a corrupt sibling
    }
  }
}

function pruneSessionIndex(agentDir, keys) {
  const indexPath = join(agentDir, "pi-web-session-index.json");
  if (!existsSync(indexPath)) return;
  try {
    const data = JSON.parse(readFileSync(indexPath, "utf8"));
    if (!isPlainObject(data) || !isPlainObject(data.entries)) return;
    let changed = false;
    for (const k of keys) {
      if (k && Object.hasOwn(data.entries, k)) {
        delete data.entries[k];
        changed = true;
      }
    }
    if (changed) {
      writeFileAtomicSync(indexPath, JSON.stringify(data), 0o600);
    }
  } catch {
    // Best-effort index cleanup; pi-web re-scans missing files automatically
  }
}

const CHILD_TYPES = new Set(["pi-web:subagent", "pi-web:side"]);

function readChildLink(file) {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(65536);
      const n = readSync(fd, buf, 0, buf.length, 0);
      for (const line of buf.toString("utf8", 0, n).split("\n").slice(1, 30)) {
        if (!line.includes("pi-web:")) continue;
        try {
          const e = JSON.parse(line);
          if (e?.type === "custom" && CHILD_TYPES.has(e.customType) && typeof e.data?.parentSessionId === "string") {
            return e.data.parentSessionId;
          }
        } catch { /* partial line */ }
      }
    } finally { closeSync(fd); }
  } catch { /* unreadable */ }
  return null;
}

/** All transitive subagent/side `.jsonl` files (and ids) under a root session, scanning its directory. */
export function collectDescendantSessions(dir, rootId) {
  const links = [];
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { return []; }
  for (const n of names) {
    const file = join(dir, n);
    const parent = readChildLink(file);
    const m = /_([0-9a-f-]{36})\.jsonl$/.exec(n);
    if (parent && m) links.push({ id: m[1], parent, file });
  }
  const seen = new Set([rootId]);
  const out = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const l of links) {
      if (seen.has(l.parent) && !seen.has(l.id)) { seen.add(l.id); out.push(l); grew = true; }
    }
  }
  return out;
}

/** Running or not-yet-delivered pi-web subagents descending from `rootId`. */
export function activeSubagentCount(rootId) {
  const runs = [...(globalThis.__piSubagentRuns?.values?.() ?? [])].map((r) => r.run).filter(Boolean);
  const notes = [...(globalThis.__piSubagentParentNotifications ?? [])].filter((n) => !n.completedAt);
  const all = [...runs, ...notes];
  const set = new Set([rootId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of all) {
      if (set.has(r.parentSessionId) && !set.has(r.sessionId)) { set.add(r.sessionId); grew = true; }
    }
  }
  return set.size - 1;
}

/**
 * Delete the local `.jsonl` session file (strictly inside `<agentDir>/sessions/`),
 * reparent sibling forks, clear pi-web UI state/index entries, and remove local
 * extension hook-state / recall-ledger files while preserving OpenViking server memories.
 */
export async function deleteLocalSession(
  piSessionId,
  sessionFile,
  opts = {},
) {
  const { agentDir = resolvePiAgentDir(), ovHome, ledgerDir = defaultLedgerDir() } = opts;
  const id = validateSessionId(piSessionId);
  let deletedFile = false;

  if (sessionFile && isInsideSessionsDir(agentDir, sessionFile) && !opts.noCascade) {
    for (const child of collectDescendantSessions(dirname(resolve(sessionFile)), id)) {
      await deleteLocalSession(child.id, child.file, { agentDir, ovHome, ledgerDir, noCascade: true });
    }
  }

  if (sessionFile && isInsideSessionsDir(agentDir, sessionFile)) {
    const resolved = resolve(sessionFile);
    if (existsSync(resolved)) {
      const parsed = readFirstLineHeader(resolved);
      const deletedParent = parsed?.header?.type === "session" && typeof parsed.header.parentSession === "string"
        ? parsed.header.parentSession
        : undefined;
      reparentSiblingForks(dirname(resolved), resolved, deletedParent);
      deletedFile = safeUnlinkSync(resolved);
    }

    const indexKeys = new Set([resolved, sessionFile]);
    if (globalThis.__piWebScanIndex instanceof Map) {
      for (const k of indexKeys) globalThis.__piWebScanIndex.delete(k);
    }
    pruneSessionIndex(agentDir, indexKeys);
  }

  const stRes = await updatePiWebSessionState(
    agentDir,
    (doc) => {
      let changed = false;
      if (Object.hasOwn(doc.sessions, id)) {
        delete doc.sessions[id];
        changed = true;
      }
      if (isPlainObject(doc.readAt) && Object.hasOwn(doc.readAt, id)) {
        delete doc.readAt[id];
        if (Object.keys(doc.readAt).length === 0) delete doc.readAt;
        changed = true;
      }
      return changed;
    },
    { createIfMissing: false },
  );

  if (ovHome) {
    try {
      safeUnlinkSync(captureStatePath({ ovHome }, id));
    } catch {
      // best-effort
    }
  }
  if (ledgerDir) {
    try {
      const safe = id.replace(/[^A-Za-z0-9._-]/g, "_");
      safeUnlinkSync(join(ledgerDir, `${safe}.json`));
    } catch {
      // best-effort
    }
  }

  bumpPiSessionListGeneration();
  return { ok: true, deletedFile, stateCleared: Boolean(stRes.changed) };
}
