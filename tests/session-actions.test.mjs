import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearConfigCache } from "../lib/config.mjs";
import { clearHttpCaches } from "../lib/http.mjs";
import { clearRecallCaches, defaultLedgerDir } from "../lib/recall.mjs";
import { captureStatePath, readCaptureState } from "../lib/capture.mjs";
import { deleteLocalSession, withLockDir } from "../lib/session-actions.mjs";
import openvikingExtension from "../index.ts";

function makeFakePi() {
  const handlers = new Map();
  const commands = new Map();
  return {
    on(evt, fn) {
      if (!handlers.has(evt)) handlers.set(evt, []);
      handlers.get(evt).push(fn);
    },
    registerTool() {},
    registerCommand(name, def) { commands.set(name, def); },
    appendEntry() {},
    async emit(evt, payload, ctx) {
      let last;
      for (const fn of handlers.get(evt) || []) {
        const res = await fn(payload, ctx);
        if (res !== undefined) last = res;
      }
      return last;
    },
    commands,
  };
}

function makeMockServer(initialMode = "ok") {
  const state = { mode: initialMode, requests: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = null;
      try {
        parsed = body ? JSON.parse(body) : null;
      } catch {
        parsed = body;
      }
      state.requests.push({ method: req.method, url: req.url, body: parsed });

      if (req.url === "/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
        return;
      }
      if (req.url.includes("/messages")) {
        if (state.mode === "503") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "error", error: { message: "unavailable" } }));
          return;
        }
        if (state.mode === "403") {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "error", error: { message: "forbidden" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: { added: parsed?.messages?.length || 1 } }));
        return;
      }
      if (req.url.includes("/commit")) {
        if (state.mode === "503") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "error", error: { message: "unavailable" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: { status: "accepted" } }));
        return;
      }
      if (req.url.includes("/skills")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: { skills: [] } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", result: {} }));
    });
  });
  return { server, state };
}

async function withIsolatedEnv(fn) {
  const tmp = mkdtempSync(join(tmpdir(), "ov-sa-"));
  const origOvHome = process.env.OPENVIKING_HOME;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const origLedgerDir = process.env.OPENVIKING_RECALL_LEDGER_DIR;
  const origGen = globalThis.__piSessionListGeneration;
  const origScan = globalThis.__piWebScanIndex;
  const origUiCache = globalThis.__piWebSessionUiStateCache;
  try {
    clearHttpCaches();
    clearRecallCaches();
    clearConfigCache();
    const ovHome = join(tmp, "ov");
    const agentDir = join(tmp, "pi-agent");
    mkdirSync(ovHome, { recursive: true });
    mkdirSync(join(agentDir, "sessions", "--proj--"), { recursive: true });
    process.env.OPENVIKING_HOME = ovHome;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.OPENVIKING_RECALL_LEDGER_DIR;
    return await fn({ tmp, ovHome, agentDir });
  } finally {
    if (origOvHome === undefined) delete process.env.OPENVIKING_HOME;
    else process.env.OPENVIKING_HOME = origOvHome;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    if (origLedgerDir === undefined) delete process.env.OPENVIKING_RECALL_LEDGER_DIR;
    else process.env.OPENVIKING_RECALL_LEDGER_DIR = origLedgerDir;
    if (origGen === undefined) delete globalThis.__piSessionListGeneration;
    else globalThis.__piSessionListGeneration = origGen;
    if (origScan === undefined) delete globalThis.__piWebScanIndex;
    else globalThis.__piWebScanIndex = origScan;
    if (origUiCache === undefined) delete globalThis.__piWebSessionUiStateCache;
    else globalThis.__piWebSessionUiStateCache = origUiCache;
    clearHttpCaches();
    clearRecallCaches();
    clearConfigCache();
    rmSync(tmp, { recursive: true, force: true });
  }
}

function makeCtx({ cwd, sessionId, sessionFile, branch, idle = true, notifications = [], shutdownCalls = [] }) {
  return {
    cwd,
    isIdle: () => idle,
    shutdown: () => { shutdownCalls.push(Date.now()); },
    ui: {
      notify(msg, type) { notifications.push({ msg, type }); },
      setStatus() {},
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getBranch: () => branch,
      buildContextEntries: () => branch.map((x) => ({ type: "message", ...x })),
    },
  };
}

// 1. /va end-to-end
test("1. /va captures, commits (keep_recent_count=0), updates pi-web archivedAt, preserves .jsonl, and shuts down without double commit", async () => {
  const { server, state } = makeMockServer("ok");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await withIsolatedEnv(async ({ tmp, ovHome, agentDir }) => {
      const port = server.address().port;
      writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));

      const sid = "sess-va-001";
      const sessionFile = join(agentDir, "sessions", "--proj--", `2026-12-16_${sid}.jsonl`);
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid }) + "\n");

      const uiStatePath = join(agentDir, "pi-web-session-state.json");
      writeFileSync(uiStatePath, JSON.stringify({
        version: 1,
        revision: 41,
        sessions: {
          [sid]: { pinnedAt: 1700000000000 },
          "other-sess": { pinnedAt: 1700000000123 },
        },
        projects: { projA: { pinnedAt: 1700000000999, root: "/tmp/a" } },
        customUnknownField: { keepMe: true },
      }));
      globalThis.__piWebSessionUiStateCache = { revisions: new Map([[uiStatePath, 50]]) };
      globalThis.__piSessionListGeneration = 7;

      const pi = makeFakePi();
      await openvikingExtension(pi);
      assert.ok(pi.commands.has("va"));
      assert.ok(pi.commands.has("vd"));

      const branch = [
        { id: "t1", message: { role: "user", content: "Remember my /va preference." } },
        { id: "t2", message: { role: "assistant", content: "Got it, noted." } },
      ];
      const notifications = [];
      const shutdownCalls = [];
      const ctx = makeCtx({ cwd: tmp, sessionId: sid, sessionFile, branch, notifications, shutdownCalls });

      await pi.emit("session_start", { reason: "startup" }, ctx);
      await pi.commands.get("va").handler("", ctx);

      assert.equal(shutdownCalls.length, 1);
      assert.ok(existsSync(sessionFile), ".jsonl must be preserved by /va");
      assert.equal(globalThis.__piSessionListGeneration, 8);
      assert.ok(notifications.some((n) => n.type === "info" && n.msg.includes("archived")));

      const commitReqs = state.requests.filter((r) => r.url.includes(`/sessions/pi-${sid}/commit`));
      assert.equal(commitReqs.length, 1);
      assert.equal(commitReqs[0].body.keep_recent_count, 0);

      const saved = JSON.parse(readFileSync(uiStatePath, "utf8"));
      assert.equal(saved.revision, 51, "revision must advance past cached revision");
      assert.equal(saved.sessions[sid].pinnedAt, undefined);
      assert.equal(typeof saved.sessions[sid].archivedAt, "number");
      assert.deepEqual(saved.sessions["other-sess"], { pinnedAt: 1700000000123 });
      assert.deepEqual(saved.projects, { projA: { pinnedAt: 1700000000999, root: "/tmp/a" } });
      assert.deepEqual(saved.customUnknownField, { keepMe: true });

      // Subsequent session_shutdown must NOT double-commit or re-capture
      const countBeforeShutdown = state.requests.length;
      await pi.emit("session_shutdown", {}, ctx);
      assert.equal(state.requests.length, countBeforeShutdown);
    });
  } finally {
    server.close();
  }
});

// 2. /vd end-to-end
test("2. /vd commits memory, deletes .jsonl, reparents fork, cleans state/index/caches, and session_shutdown stays silent", async () => {
  const { server, state } = makeMockServer("ok");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await withIsolatedEnv(async ({ tmp, ovHome, agentDir }) => {
      const port = server.address().port;
      writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));

      const sid = "sess-vd-001";
      const sessDir = join(agentDir, "sessions", "--proj--");
      const grandParentFile = join(sessDir, "2026-12-15_grandparent.jsonl");
      const sessionFile = join(sessDir, `2026-12-16_${sid}.jsonl`);
      const forkFile = join(sessDir, "2026-12-16_child-fork.jsonl");

      writeFileSync(grandParentFile, JSON.stringify({ type: "session", id: "grandparent" }) + "\n");
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid, parentSession: grandParentFile }) + "\n");
      writeFileSync(forkFile, JSON.stringify({ type: "session", id: "child-fork", parentSession: sessionFile }) + "\n{\"type\":\"message\"}\n");

      const uiStatePath = join(agentDir, "pi-web-session-state.json");
      writeFileSync(uiStatePath, JSON.stringify({
        version: 1,
        revision: 10,
        sessions: { [sid]: { pinnedAt: 1700000000000 }, keep: { archivedAt: 1700000000001 } },
        readAt: { [sid]: 1700000000555 },
        projects: {},
      }));

      const indexPath = join(agentDir, "pi-web-session-index.json");
      writeFileSync(indexPath, JSON.stringify({
        version: 1,
        entries: {
          [sessionFile]: { fp: { size: 1, mtimeMs: 1 }, info: { id: sid } },
          [forkFile]: { fp: { size: 1, mtimeMs: 1 }, info: { id: "child-fork" } },
        },
      }));
      globalThis.__piWebScanIndex = new Map([[sessionFile, {}], [forkFile, {}]]);

      const ledgerPath = join(defaultLedgerDir(), `${sid}.json`);
      mkdirSync(defaultLedgerDir(), { recursive: true });
      writeFileSync(ledgerPath, JSON.stringify({
        version: 1,
        entries: [{ key: "m1:abc", block: '<openviking-context><memory uri="viking://user/alice/m">x</memory></openviking-context>' }],
      }));

      const pi = makeFakePi();
      await openvikingExtension(pi);

      const branch = [{ id: "u1", message: { role: "user", content: "Delete me after committing." } }];
      const notifications = [];
      const shutdownCalls = [];
      const ctx = makeCtx({ cwd: tmp, sessionId: sid, sessionFile, branch, notifications, shutdownCalls });

      await pi.emit("session_start", { reason: "startup" }, ctx);
      await pi.commands.get("vd").handler("", ctx);

      assert.equal(shutdownCalls.length, 1);
      assert.equal(existsSync(sessionFile), false, ".jsonl must be deleted by /vd");
      assert.equal(existsSync(captureStatePath({ ovHome }, sid)), false, "hook-state must be deleted by /vd");
      assert.equal(existsSync(ledgerPath), false, "recall-ledger must be deleted by /vd");
      assert.equal(globalThis.__piWebScanIndex.has(sessionFile), false);
      assert.equal(globalThis.__piWebScanIndex.has(forkFile), true);

      // Sibling fork reparented cleanly to grandParentFile
      const forkLines = readFileSync(forkFile, "utf8").split("\n");
      assert.equal(JSON.parse(forkLines[0]).parentSession, grandParentFile);
      assert.equal(forkLines[1], '{"type":"message"}');

      // State & index pruned
      const savedState = JSON.parse(readFileSync(uiStatePath, "utf8"));
      assert.equal(savedState.sessions[sid], undefined);
      assert.deepEqual(savedState.sessions.keep, { archivedAt: 1700000000001 });
      assert.equal(savedState.readAt, undefined);
      const savedIndex = JSON.parse(readFileSync(indexPath, "utf8"));
      assert.equal(savedIndex.entries[sessionFile], undefined);
      assert.ok(savedIndex.entries[forkFile]);

      // Server session MUST NOT be deleted (async QueueFS memory extraction needs it)
      assert.equal(state.requests.some((r) => r.method === "DELETE"), false);
      assert.equal(state.requests.filter((r) => r.url.includes(`/sessions/pi-${sid}/commit`)).length, 1);

      // session_shutdown must NOT recreate hook-state / recall-ledger or double-commit
      const countBeforeShutdown = state.requests.length;
      await pi.emit("session_shutdown", {}, ctx);
      assert.equal(state.requests.length, countBeforeShutdown);
      assert.equal(existsSync(captureStatePath({ ovHome }, sid)), false);
      assert.equal(existsSync(ledgerPath), false);
    });
  } finally {
    server.close();
  }
});

// 3. Fail-safe on server 503 (pending backlog)
test("3. /va and /vd abort cleanly on server 503 without archiving, deleting, or shutting down", async () => {
  const { server } = makeMockServer("503");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await withIsolatedEnv(async ({ tmp, ovHome, agentDir }) => {
      const port = server.address().port;
      writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));

      const sid = "sess-503";
      const sessionFile = join(agentDir, "sessions", "--proj--", `2026-12-16_${sid}.jsonl`);
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid }) + "\n");
      const uiStatePath = join(agentDir, "pi-web-session-state.json");
      const initialState = JSON.stringify({ version: 1, revision: 3, sessions: { [sid]: { pinnedAt: 123 } }, projects: {} });
      writeFileSync(uiStatePath, initialState);

      const pi = makeFakePi();
      await openvikingExtension(pi);

      const branch = [{ id: "m1", message: { role: "user", content: "Important memory during outage." } }];
      const notifications = [];
      const shutdownCalls = [];
      const ctx = makeCtx({ cwd: tmp, sessionId: sid, sessionFile, branch, notifications, shutdownCalls });

      await pi.emit("session_start", { reason: "startup" }, ctx);
      await pi.commands.get("va").handler("", ctx);
      await pi.commands.get("vd").handler("", ctx);

      assert.equal(shutdownCalls.length, 0);
      assert.equal(existsSync(sessionFile), true);
      assert.equal(readFileSync(uiStatePath, "utf8"), initialState);
      assert.equal(notifications.filter((n) => n.type === "warning").length, 2);
    });
  } finally {
    server.close();
  }
});

// 4. Fail-safe on 403 (capture_rejected) — cursor must NOT skip rejected turns
test("4. /vd aborts on 403 capture_rejected, preserves .jsonl and cursor, and succeeds after auth recovery", async () => {
  const { server, state } = makeMockServer("403");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await withIsolatedEnv(async ({ tmp, ovHome, agentDir }) => {
      const port = server.address().port;
      writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));

      const sid = "sess-403";
      const sessionFile = join(agentDir, "sessions", "--proj--", `2026-12-16_${sid}.jsonl`);
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid }) + "\n");

      const pi = makeFakePi();
      await openvikingExtension(pi);

      const branch = [
        { id: "m1", message: { role: "user", content: "Turn 1 blocked by 403" } },
        { id: "m2", message: { role: "assistant", content: "Reply 1" } },
      ];
      const notifications = [];
      const shutdownCalls = [];
      const ctx = makeCtx({ cwd: tmp, sessionId: sid, sessionFile, branch, notifications, shutdownCalls });

      await pi.emit("session_start", { reason: "startup" }, ctx);
      await pi.commands.get("vd").handler("", ctx);

      assert.equal(shutdownCalls.length, 0);
      assert.equal(existsSync(sessionFile), true);
      assert.ok(notifications.some((n) => n.type === "warning" && n.msg.includes("capture_rejected")));

      const capState = await readCaptureState({ ovHome }, sid);
      assert.equal(capState.lastTurnId, "", "lastTurnId must NOT advance over rejected turns");

      // Fix auth and retry /vd -> turns are uploaded and session deleted
      state.mode = "ok";
      await pi.commands.get("vd").handler("", ctx);
      assert.equal(shutdownCalls.length, 1);
      assert.equal(existsSync(sessionFile), false);
      assert.equal(state.requests.filter((r) => r.url.includes(`/sessions/pi-${sid}/commit`)).length, 1);
    });
  } finally {
    server.close();
  }
});

// 5. Idle guard
test("5. /va and /vd refuse to run while agent is streaming (ctx.isIdle() === false)", async () => {
  const { server, state } = makeMockServer("ok");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await withIsolatedEnv(async ({ tmp, ovHome, agentDir }) => {
      const port = server.address().port;
      writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));

      const sid = "sess-busy";
      const sessionFile = join(agentDir, "sessions", "--proj--", `2026-12-16_${sid}.jsonl`);
      writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sid }) + "\n");

      const pi = makeFakePi();
      await openvikingExtension(pi);

      const branch = [{ id: "m1", message: { role: "user", content: "Streaming turn" } }];
      const notifications = [];
      const shutdownCalls = [];
      const ctx = makeCtx({ cwd: tmp, sessionId: sid, sessionFile, branch, idle: false, notifications, shutdownCalls });

      await pi.emit("session_start", { reason: "startup" }, ctx);
      await pi.commands.get("viking").handler("", ctx); // wait for startup ensureStarted() to settle
      const reqCountBefore = state.requests.length;
      await pi.commands.get("va").handler("", ctx);
      await pi.commands.get("vd").handler("", ctx);

      assert.equal(state.requests.length, reqCountBefore);
      assert.equal(shutdownCalls.length, 0);
      assert.equal(existsSync(sessionFile), true);
      assert.equal(notifications.filter((n) => n.type === "warning").length, 2);
    });
  } finally {
    server.close();
  }
});

// 6. Path-traversal safety & stale lockfile recovery
test("6. deleteLocalSession refuses paths outside sessions/ or non-.jsonl, and withLockDir recovers stale locks", async () => {
  await withIsolatedEnv(async ({ tmp, agentDir }) => {
    const outsideFile = join(tmp, "outside.jsonl");
    const nonJsonl = join(agentDir, "sessions", "--proj--", "notes.txt");
    writeFileSync(outsideFile, "keep");
    writeFileSync(nonJsonl, "keep");

    const r1 = await deleteLocalSession("s-safe-1", outsideFile, { agentDir });
    const r2 = await deleteLocalSession("s-safe-2", nonJsonl, { agentDir });
    assert.equal(r1.deletedFile, false);
    assert.equal(r2.deletedFile, false);
    assert.equal(existsSync(outsideFile), true);
    assert.equal(existsSync(nonJsonl), true);

    const lockPath = join(agentDir, "pi-web-session-state.json.lock");
    mkdirSync(lockPath, { recursive: true });
    const old = new Date(Date.now() - 20_000);
    utimesSync(lockPath, old, old);

    let ran = false;
    await withLockDir(lockPath, async () => {
      ran = true;
      assert.equal(existsSync(lockPath), true);
    }, { staleMs: 1000, timeoutMs: 2000 });
    assert.equal(ran, true);
    assert.equal(existsSync(lockPath), false);
  });
});

// 7. Empty session (no_server_session) preserves I8 and aliases /viking archive & /viking delete work
test("7. Empty session /va and /viking delete succeed without hitting /commit (I8)", async () => {
  const { server, state } = makeMockServer("ok");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await withIsolatedEnv(async ({ tmp, ovHome, agentDir }) => {
      const port = server.address().port;
      writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));

      const pi = makeFakePi();
      await openvikingExtension(pi);

      // Test /va on empty session 1
      const sid1 = "empty-va";
      const file1 = join(agentDir, "sessions", "--proj--", `2026-12-16_${sid1}.jsonl`);
      writeFileSync(file1, JSON.stringify({ type: "session", id: sid1 }) + "\n");
      const shutdown1 = [];
      const ctx1 = makeCtx({ cwd: tmp, sessionId: sid1, sessionFile: file1, branch: [], shutdownCalls: shutdown1 });
      await pi.emit("session_start", { reason: "startup" }, ctx1);
      await pi.commands.get("va").handler("", ctx1);
      assert.equal(shutdown1.length, 1);
      assert.equal(existsSync(file1), true);
      const saved = JSON.parse(readFileSync(join(agentDir, "pi-web-session-state.json"), "utf8"));
      assert.equal(typeof saved.sessions[sid1]?.archivedAt, "number");

      // Test /viking delete on empty session 2
      const sid2 = "empty-vd";
      const file2 = join(agentDir, "sessions", "--proj--", `2026-12-16_${sid2}.jsonl`);
      writeFileSync(file2, JSON.stringify({ type: "session", id: sid2 }) + "\n");
      const shutdown2 = [];
      const ctx2 = makeCtx({ cwd: tmp, sessionId: sid2, sessionFile: file2, branch: [], shutdownCalls: shutdown2 });
      await pi.emit("session_start", { reason: "new" }, ctx2);
      await pi.commands.get("viking").handler("delete", ctx2);
      assert.equal(shutdown2.length, 1);
      assert.equal(existsSync(file2), false);

      assert.equal(state.requests.some((r) => r.url.includes("/commit")), false);
    });
  } finally {
    server.close();
  }
});
