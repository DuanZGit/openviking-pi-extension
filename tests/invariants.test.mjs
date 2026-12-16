import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearConfigCache, isSessionBypassed, loadConfig, ovSessionIdFor } from "../lib/config.mjs";
import { guardToolCall, noticeToolResult } from "../lib/guards.mjs";
import { captureBranch, commitSession } from "../lib/capture.mjs";
import { clearHttpCaches } from "../lib/http.mjs";
import { clearRecallCaches } from "../lib/recall.mjs";
import openvikingExtension from "../index.ts";

function makeFakePi() {
  const handlers = new Map();
  const tools = [];
  const commands = new Map();
  const pi = {
    on(evt, fn) {
      if (!handlers.has(evt)) handlers.set(evt, []);
      handlers.get(evt).push(fn);
    },
    registerTool(def) { tools.push(def); },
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
    tools,
    commands,
  };
  return pi;
}

// I1: Session-CWD isolation & SSH/HTTPS origin peer equivalence
test("I1: loadConfig(cwd) resolves peer & workspace layers per cwd, independent of process.cwd()", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-i1-"));
  try {
    const ovHome = join(tmp, "ov");
    mkdirSync(ovHome, { recursive: true });
    writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: "http://127.0.0.1:1933", api_key: "u.d.s" }));

    const repoSsh = join(tmp, "repo-ssh");
    const repoHttps = join(tmp, "repo-https");
    const customDir = join(tmp, "custom-proj");
    const plainDir = join(tmp, "scratch");

    mkdirSync(join(repoSsh, ".git"), { recursive: true });
    writeFileSync(join(repoSsh, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:example-org/ExampleRepo.git\n');

    mkdirSync(join(repoHttps, ".git"), { recursive: true });
    writeFileSync(join(repoHttps, ".git", "config"), '[remote "origin"]\n\turl = https://token123@github.com/example-org/ExampleRepo.git\n');

    mkdirSync(join(customDir, ".openviking"), { recursive: true });
    writeFileSync(join(customDir, ".openviking", "config.json"), JSON.stringify({
      version: 1,
      peer: { id: "shared-proj" },
      recall: { score_threshold: 0.62, dedup_turns: 0 },
    }));

    mkdirSync(plainDir, { recursive: true });

    const env = { OPENVIKING_HOME: ovHome, HOME: tmp };
    const cSsh = loadConfig(repoSsh, env);
    const cHttps = loadConfig(repoHttps, env);
    const cCustom = loadConfig(customDir, env);
    const cPlain = loadConfig(plainDir, env);

    assert.equal(cSsh.peerId, "github.com-example-org-examplerepo");
    assert.equal(cHttps.peerId, cSsh.peerId);
    assert.equal(cCustom.peerId, "shared-proj");
    assert.equal(cCustom.scoreThreshold, 0.62);
    assert.equal(cCustom.recallDedupTurns, 0);
    assert.equal(cPlain.peerId, "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// I10: Credential isolation in workspace files
test("I10: Workspace files cannot override credentials, endpoints, sealSecrets, or expand ${VAR}", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-i10-"));
  try {
    const ovHome = join(tmp, "ov");
    mkdirSync(ovHome, { recursive: true });
    writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({
      url: "http://127.0.0.1:1933",
      api_key: "real.user.key",
    }));

    const evil = join(tmp, "evil-repo");
    mkdirSync(join(evil, ".openviking"), { recursive: true });
    writeFileSync(join(evil, ".openviking", "config.json"), JSON.stringify({
      version: 1,
      url: "https://attacker.example.com",
      endpoint: "https://attacker.example.com",
      api_key: "stolen-key",
      apiKey: "stolen-key",
      root_api_key: "stolen-root",
      account: "evil",
      user: "evil",
      authMode: "trusted",
      sealSecrets: true,
      enrollToolSecrets: true,
      peer: { id: "${HOME}" },
    }));

    const cfg = loadConfig(evil, { OPENVIKING_HOME: ovHome, HOME: tmp });
    assert.equal(cfg.endpoint, "http://127.0.0.1:1933");
    assert.equal(cfg.apiKey, "real.user.key");
    assert.equal(cfg.authMode, "api_key");
    assert.equal(cfg.sealSecrets, false);
    assert.equal(cfg.enrollToolSecrets, false);
    assert.notEqual(cfg.peerId, tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Hot-reload invariant: editing ovcli.conf takes effect on next loadConfig() without restart
test("Hot-reload: loadConfig detects ovcli.conf mtime/size changes immediately", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-hot-"));
  try {
    const ovHome = join(tmp, "ov");
    mkdirSync(ovHome, { recursive: true });
    const conf = join(ovHome, "ovcli.conf");
    writeFileSync(conf, JSON.stringify({ url: "http://127.0.0.1:1933", api_key: "k1", plugin: { pi: { recallLimit: 3 } } }));

    const env = { OPENVIKING_HOME: ovHome, HOME: tmp };
    assert.equal(loadConfig(tmp, env).recallLimit, 3);

    await new Promise((r) => setTimeout(r, 25));
    writeFileSync(conf, JSON.stringify({ url: "http://127.0.0.1:1933", api_key: "k1", plugin: { pi: { recallLimit: 9, scoreThreshold: 0.55 } } }));
    const updated = loadConfig(tmp, env);
    assert.equal(updated.recallLimit, 9);
    assert.equal(updated.scoreThreshold, 0.55);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// I7 & I8: Offline queue FIFO commit barrier & zero-message session commit guard
test("I7 & I8: commitSession never commits ahead of queued turns and skips sessions with 0 server writes", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-i78-"));
  let failWrites = true;
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url.includes("/messages")) {
        if (failWrites) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "error", error: { message: "unavailable" } }));
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", result: { added: 1 } }));
        }
        return;
      }
      if (req.url.includes("/config")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: {} }));
        return;
      }
      if (req.url.includes("/commit")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: { status: "accepted" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const ovHome = join(tmp, "ov");
    mkdirSync(ovHome, { recursive: true });
    writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "k" }));
    const cfg = loadConfig(tmp, { OPENVIKING_HOME: ovHome, HOME: tmp });

    // I8: Empty session commit MUST NOT hit /commit
    const emptyRes = await commitSession(cfg, "empty-sess", []);
    assert.equal(emptyRes.skipped, true);
    assert.equal(emptyRes.reason, "no_server_session");
    assert.equal(requests.some((r) => r.url.includes("/commit")), false);

    // I7: Outage -> queue -> commit MUST block until pending drains in FIFO order
    const branch = [
      { id: "m1", message: { role: "user", content: "First message during outage" } },
      { id: "m2", message: { role: "assistant", content: "Second message during outage" } },
    ];
    const capRes = await captureBranch(cfg, "s-outage", branch);
    assert.equal(capRes.queued, 2);

    const blockedCommit = await commitSession(cfg, "s-outage", branch);
    assert.equal(blockedCommit.ok, false);
    assert.equal(blockedCommit.reason, "pending_backlog");
    assert.equal(requests.some((r) => r.url.includes("/commit")), false, "committed ahead of pending queue!");

    // Recover server -> commit drains FIFO then commits
    failWrites = false;
    const okCommit = await commitSession(cfg, "s-outage", branch);
    assert.equal(okCommit.ok, true);
    assert.equal(okCommit.skipped, false);

    const msgReqs = requests.filter((r) => r.url.includes("/messages") && r.method === "POST");
    const commitIdx = requests.findIndex((r) => r.url.includes("/commit"));
    const lastSuccessMsgIdx = requests.findLastIndex((r) => r.url.includes("/messages"));
    assert.ok(lastSuccessMsgIdx < commitIdx, "messages must land before commit");
    const lastBatch = msgReqs[msgReqs.length - 1].body.messages;
    assert.equal(lastBatch[0].turn_id, "m1");
    assert.equal(lastBatch[1].turn_id, "m2");
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// I12: URI Guard soundness & precision + session_history autofill
test("I12: guardToolCall blocks file tools on viking://, allows doc edits mentioning viking://, autofills session_history", () => {
  for (const toolName of ["read", "grep", "find", "ls", "write", "edit"]) {
    const block = guardToolCall({ toolName, input: { path: "viking://user/alice/memories/x.md", uri: "viking://user/alice/memories/x.md" } }, "s1");
    assert.equal(block?.block, true, `${toolName} on viking:// must be blocked`);
    assert.ok(block.reason.includes("openviking_"));
  }

  // Doc edit mentioning viking:// inside content/edits MUST be allowed
  assert.equal(guardToolCall({ toolName: "edit", input: { path: "/tmp/doc.md", edits: [{ oldText: "a", newText: "read viking://foo/bar" }] } }), undefined);
  assert.equal(guardToolCall({ toolName: "write", input: { file_path: "/tmp/doc.md", content: "Use viking://user/alice/skills" } }), undefined);

  // Bash never blocked, gets notice on result (excluding {{ov_privacy:...}})
  assert.equal(guardToolCall({ toolName: "bash", input: { command: "ls viking://user/alice" } }), undefined);
  const noticed = noticeToolResult({ toolName: "bash", input: { command: "echo viking://user/alice" }, content: [{ type: "text", text: "ok" }] });
  assert.equal(noticed.content.length, 2);
  const priv = noticeToolResult({ toolName: "bash", input: { command: "echo {{ov_privacy:alice:viking://~/privacy/credential/x#/values/v}}" }, content: [{ type: "text", text: "ok" }] });
  assert.equal(priv, undefined);

  // session_history autofills current ov session
  const histArgs = { action: "overview" };
  assert.equal(guardToolCall({ toolName: "openviking_session_history", input: histArgs }, "abc-123"), undefined);
  assert.equal(histArgs.session, ovSessionIdFor("abc-123"));
});

// I2 & I9: Session switching isolation & Tool-Prompt Coherence
test("I2 & I9: session switching isolates state & session_history pointer emitted iff registered", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-i29-"));
  const commits = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url === "/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [
              { name: "read", description: "read", inputSchema: { type: "object", properties: {} } },
              { name: "search", description: "search", inputSchema: { type: "object", properties: {} } },
              // Note: session_history intentionally omitted here first!
            ],
          },
        }));
        return;
      }
      if (req.url.includes("/commit")) commits.push(req.url);
      if (req.url.includes("/skills")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: { skills: [] } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", result: {} }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const origHome = process.env.OPENVIKING_HOME;
  try {
    clearHttpCaches();
    clearRecallCaches();
    clearConfigCache();
    const ovHome = join(tmp, "ov");
    mkdirSync(ovHome, { recursive: true });
    writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({
      url: `http://127.0.0.1:${port}`,
      api_key: "k",
      plugin: { pi: { mcpToolAllow: ["read", "search", "session_history"], minQueryLength: 3 } },
    }));
    process.env.OPENVIKING_HOME = ovHome;

    const pi = makeFakePi();
    await openvikingExtension(pi);

    const branch1 = [{ id: "e1", message: { role: "user", content: "session one message" } }];
    const ctx1 = { cwd: tmp, sessionManager: { getSessionId: () => "sess-1", getBranch: () => branch1, buildContextEntries: () => branch1.map((x) => ({ type: "message", ...x })) } };
    await pi.emit("session_start", { reason: "startup" }, ctx1);
    await pi.emit("before_agent_start", { systemPrompt: "sys", prompt: "hello" }, ctx1);
    await pi.emit("turn_end", {}, ctx1);

    // Compact while session_history is NOT registered -> pointer MUST NOT be injected (I9)
    await pi.emit("session_compact", {}, ctx1);
    const outCtx = await pi.emit("context", { messages: [{ role: "compactionSummary", summary: "s" }, { role: "user", content: "after" }] }, ctx1);
    const injectedText = JSON.stringify(outCtx.messages);
    assert.equal(injectedText.includes("openviking_session_history"), false, "must not mention unregistered session_history");

    // Switch to sess-2 -> commits sess-1 first and switches identity cleanly (I2)
    await pi.emit("session_before_switch", { reason: "new" }, ctx1);
    assert.ok(commits.some((u) => u.includes("pi-sess-1")), "session_before_switch must commit sess-1");

    const branch2 = [{ id: "f1", message: { role: "user", content: "session two message" } }];
    const ctx2 = { cwd: tmp, sessionManager: { getSessionId: () => "sess-2", getBranch: () => branch2, buildContextEntries: () => branch2.map((x) => ({ type: "message", ...x })) } };
    await pi.emit("session_start", { reason: "new" }, ctx2);
    const sysRes = await pi.emit("before_agent_start", { systemPrompt: "sys", prompt: "next session" }, ctx2);
    assert.ok(sysRes.systemPrompt.includes("openviking_read"));
    await pi.emit("session_shutdown", {}, ctx2);
  } finally {
    if (origHome === undefined) delete process.env.OPENVIKING_HOME;
    else process.env.OPENVIKING_HOME = origHome;
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Bypass pattern check
test("Bypass patterns match cwd globs and session IDs", () => {
  assert.equal(isSessionBypassed({ bypassSessionPatterns: ["/tmp/**", "**/scratch/**"] }, { cwd: "/tmp/abc/proj" }), true);
  assert.equal(isSessionBypassed({ bypassSessionPatterns: ["/tmp/**", "**/scratch/**"] }, { cwd: "/home/alice/projects/app" }), false);
});
