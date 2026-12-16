import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { clearHttpCaches, createMcpClient, rootKeyHint, toPiResult } from "../lib/http.mjs";

test("Stateless MCP client handles JSON, SSE, protocol negotiation fallback, 403 root hint, and non-retry on tools/call", async () => {
  clearHttpCaches();
  let mode = "sse";
  let toolCalls = 0;
  const seenVersions = [];

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const rpc = JSON.parse(body || "{}");
      const ver = req.headers["mcp-protocol-version"] || "";
      seenVersions.push(ver);

      if (mode === "403") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Forbidden root key" } }));
        return;
      }
      if (mode === "proto-400" && ver === "2025-11-25") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported MCP protocol version" } }));
        return;
      }
      if (rpc.method === "tools/list") {
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools: [{ name: "find", description: "find", inputSchema: { type: "object" } }] },
        });
        if (mode === "sse") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`event: message\ndata: ${payload}\n\n`);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(payload);
        }
        return;
      }
      if (rpc.method === "tools/call") {
        toolCalls += 1;
        if (mode === "call-500") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "internal error" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: `ok:${rpc.params.name}` }], isError: false },
        }));
      }
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const cfg = {
    endpoint: `http://127.0.0.1:${port}`,
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    apiKey: "u.d.s",
    peerId: "",
    timeoutMs: 5000,
    mcpToolCallTimeoutMs: 5000,
  };

  try {
    // 1. SSE response parsing
    const mcp = createMcpClient({ readConfig: () => cfg });
    await mcp.connect(5000);
    assert.equal(mcp.state.connected, true);
    assert.equal(mcp.state.tools[0].name, "find");

    // 2. Successful tools/call
    const ok = await mcp.callTool("find", { query: "x" });
    assert.equal(ok.content[0].text, "ok:find");

    // 3. Protocol version 400 fallback -> 2025-06-18
    clearHttpCaches();
    mode = "proto-400";
    await mcp.connect(5000, { forceRefresh: true });
    assert.equal(mcp.state.connected, true);
    assert.ok(seenVersions.includes("2025-06-18"));

    // 4. Non-retry on tools/call 500 failure
    const beforeCalls = toolCalls;
    mode = "call-500";
    await assert.rejects(() => mcp.callTool("remember", { text: "once" }), /HTTP 500/);
    assert.equal(toolCalls - beforeCalls, 1, "tools/call must never retry on failure");

    // 5. 403 root-key error hint
    clearHttpCaches();
    mode = "403";
    await mcp.connect(5000, { forceRefresh: true });
    assert.equal(mcp.state.connected, false);
    assert.ok(rootKeyHint(mcp.state.error).includes("root key cannot reach /mcp"));

    // 6. AbortSignal cancellation
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await assert.rejects(() => mcp.callTool("find", {}, { signal: ac.signal }));

    // 7. UTF-8 safe truncation over 50KB
    const big = "中".repeat(25000);
    const trunc = toPiResult("read", { content: [{ type: "text", text: big }], isError: false });
    assert.equal(trunc.details.truncated, true);
    assert.equal(trunc.content[0].text.includes("\uFFFD"), false, "broken UTF-8 sequence");
  } finally {
    server.close();
  }
});
