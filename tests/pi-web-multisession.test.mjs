import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearConfigCache } from "../lib/config.mjs";
import { clearHttpCaches } from "../lib/http.mjs";
import { clearRecallCaches } from "../lib/recall.mjs";
import openvikingExtension from "../index.ts";

test("pi-web multi-session: 25 concurrent sessions share 1 MCP tools/list, 0 GET /mcp SSE, 0 exit listeners", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-multi-"));
  let getMcpCount = 0;
  let listToolsCalls = 0;
  let profileReads = 0;
  let skillsGets = 0;

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url === "/mcp") {
        if (req.method === "GET") {
          getMcpCount += 1;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end();
          return;
        }
        const rpc = JSON.parse(body || "{}");
        if (rpc.method === "tools/list") listToolsCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              { name: "read", description: "read", inputSchema: { type: "object", properties: {} } },
              { name: "search", description: "search", inputSchema: { type: "object", properties: {} } },
              { name: "session_history", description: "history", inputSchema: { type: "object", properties: { action: { type: "string" } } } },
            ],
          },
        }));
        return;
      }
      if (req.url.startsWith("/api/v1/content/read")) {
        profileReads += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: "# Alice\n- Prefers minimal clean code." }));
        return;
      }
      if (req.url.startsWith("/api/v1/skills")) {
        skillsGets += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: { skills: [] } }));
        return;
      }
      if (req.url.startsWith("/api/v1/fs/ls")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", result: [] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", result: {} }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const origHome = process.env.OPENVIKING_HOME;
  const exitListenersBefore = process.listenerCount("exit");

  try {
    clearHttpCaches();
    clearRecallCaches();
    clearConfigCache();

    const ovHome = join(tmp, "ov");
    mkdirSync(ovHome, { recursive: true });
    writeFileSync(join(ovHome, "ovcli.conf"), JSON.stringify({
      url: `http://127.0.0.1:${port}`,
      api_key: "multi.test.key",
      plugin: { pi: { recallDedupTurns: 8 } },
    }));
    process.env.OPENVIKING_HOME = ovHome;

    const sessions = [];
    for (let i = 0; i < 25; i++) {
      const handlers = new Map();
      const tools = [];
      const pi = {
        on(evt, fn) {
          if (!handlers.has(evt)) handlers.set(evt, []);
          handlers.get(evt).push(fn);
        },
        registerTool(def) { tools.push(def); },
        registerCommand() {},
        appendEntry() {},
        async emit(evt, payload, ctx) {
          for (const fn of handlers.get(evt) || []) await fn(payload, ctx);
        },
        tools,
      };
      await openvikingExtension(pi);
      sessions.push({
        pi,
        ctx: {
          cwd: tmp,
          sessionManager: {
            getSessionId: () => `web-tab-${i}`,
            getBranch: () => [],
            buildContextEntries: () => [],
          },
        },
      });
    }

    // Start all 25 sessions simultaneously as pi-web does
    await Promise.all(sessions.map(async (s) => {
      await s.pi.emit("session_start", { reason: "startup" }, s.ctx);
      await s.pi.emit("before_agent_start", { systemPrompt: "sys", prompt: "hi" }, s.ctx);
    }));

    assert.equal(getMcpCount, 0, "MUST open 0 GET /mcp SSE streams");
    assert.equal(listToolsCalls, 1, "25 concurrent sessions must share 1 tools/list call");
    assert.equal(profileReads, 1, "25 concurrent sessions must share 1 profile read");
    assert.equal(skillsGets, 1, "25 concurrent sessions must share 1 skills read");
    for (const s of sessions) assert.equal(s.pi.tools.length, 3);

    // Ref-counted marker: close 24 sessions -> marker MUST remain active!
    for (let i = 0; i < 24; i++) {
      await sessions[i].pi.emit("session_shutdown", {}, sessions[i].ctx);
    }
    assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "marker dropped prematurely while 1 session remains live");
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__.count, 1);

    // Close final session -> marker cleaned up cleanly
    await sessions[24].pi.emit("session_shutdown", {}, sessions[24].ctx);
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined);
    assert.equal(process.listenerCount("exit"), exitListenersBefore, "leaked process exit listeners");
  } finally {
    if (origHome === undefined) delete process.env.OPENVIKING_HOME;
    else process.env.OPENVIKING_HOME = origHome;
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
