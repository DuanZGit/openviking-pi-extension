import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearConfigCache, loadConfig } from "../lib/config.mjs";
import { applyQueryFilters } from "../lib/guards.mjs";
import {
  buildCapturePayload,
  chunkPayloads,
  decodeBranchTurns,
  readCaptureState,
  stripInjectedContext,
} from "../lib/capture.mjs";
import { buildExcludeUris, RecallLedger, RecallManager } from "../lib/recall.mjs";
import { compileValidator } from "../lib/schema.mjs";

function makeRng(seed = 0x20261216) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randWord(rng, len = 6) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789_-";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

// P1: recallDedupTurns === 0 MUST disable client dedup (regression e1bca5a)
test("P1: recallDedupTurns === 0 strictly disables client URI dedup across 100 configs", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-p1-"));
  try {
    const ovHome = join(tmp, "ov");
    const rng = makeRng(101);
    for (let i = 0; i < 100; i++) {
      clearConfigCache();
      const confPath = join(tmp, `ovcli-${i}.json`);
      writeFileSync(confPath, JSON.stringify({
        url: "http://127.0.0.1:1933",
        api_key: "test.key.val",
        plugin: { pi: { recallDedupTurns: 0, recallExcludeUris: ["viking://user/alice/skills"] } },
      }));
      const cfg = loadConfig(tmp, { OPENVIKING_HOME: ovHome, OPENVIKING_CLI_CONFIG_FILE: confPath });
      assert.equal(cfg.recallDedupTurns, 0);

      const ledger = new RecallLedger(join(tmp, `ledger-${i}`));
      const rm = new RecallManager(ledger);
      rm.openLedger(`sess-${i}`);
      const uri = `viking://user/alice/memories/events/${randWord(rng)}.md`;
      rm.setBlock(`<openviking-context>\n<memory uri="${uri}">fact</memory>\n</openviking-context>`);
      rm.injectRecall([{ role: "user", content: "hello world" }], () => `e-${i}`);

      const excluded = rm.excludeUris(cfg);
      assert.deepEqual(excluded, ["viking://user/alice/skills"]);
      assert.equal(excluded.includes(uri), false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// P2: buildExcludeUris(base, recent, 200) ALWAYS <= 200 unique URIs & retains base priority
test("P2: buildExcludeUris respects maxItems=200, uniqueness, and base priority over 200 trials", () => {
  const rng = makeRng(202);
  for (let t = 0; t < 200; t++) {
    const baseLen = Math.floor(rng() * 120);
    const recentLen = Math.floor(rng() * 350);
    const base = Array.from({ length: baseLen }, (_, i) =>
      rng() < 0.2 ? `viking://base/${i % 10}` : `viking://base/${randWord(rng, 8)}`
    );
    const recent = Array.from({ length: recentLen }, (_, i) =>
      rng() < 0.25 ? pick(rng, base.length ? base : ["viking://x"]) : `viking://rec/${i}-${randWord(rng, 6)}`
    );
    const out = buildExcludeUris(base, recent, 200);
    assert.ok(out.length <= 200, `length ${out.length} > 200`);
    assert.equal(new Set(out).size, out.length, "contains duplicates");
    const uniqBase = [...new Set(base.filter(Boolean))];
    for (const b of uniqBase.slice(0, 200)) {
      assert.ok(out.includes(b), `missing base uri ${b}`);
    }
  }
});

// P3: Branch capture cursor monotonicity & zero-duplicate idempotency
test("P3: decodeBranchTurns monotonic & idempotent across 100 random incremental branch growths", () => {
  const rng = makeRng(303);
  for (let t = 0; t < 100; t++) {
    const n = 5 + Math.floor(rng() * 25);
    const branch = [];
    for (let i = 0; i < n; i++) {
      const role = pick(rng, ["user", "assistant", "toolResult"]);
      branch.push({
        id: `entry-${i}`,
        message: role === "toolResult"
          ? { role, toolCallId: `tc-${i}`, toolName: "bash", content: [{ type: "text", text: `output ${randWord(rng, 10)}` }] }
          : { role, content: `Discuss project architecture detail ${randWord(rng, 12)}` },
      });
    }

    let cursor = { lastTurnId: "", capturedTurnIds: [] };
    const collectedKeys = [];
    for (let cut = 1; cut <= n; cut += 1 + Math.floor(rng() * 3)) {
      const slice = branch.slice(0, Math.min(n, cut));
      const fresh = decodeBranchTurns(slice, cursor, { captureAssistantTurns: true });
      for (const item of fresh) {
        assert.equal(collectedKeys.includes(item.key), false, `duplicate turn key ${item.key}`);
        collectedKeys.push(item.key);
      }
      if (fresh.length) {
        cursor = {
          lastTurnId: fresh[fresh.length - 1].turnId,
          capturedTurnIds: [...cursor.capturedTurnIds, ...fresh.map((x) => x.key)],
        };
      }
      // Immediate repeat of identical slice MUST yield 0 fresh turns
      assert.deepEqual(decodeBranchTurns(slice, cursor, { captureAssistantTurns: true }), []);
    }
    // Final full sweep
    const tail = decodeBranchTurns(branch, cursor, { captureAssistantTurns: true });
    for (const item of tail) assert.equal(collectedKeys.includes(item.key), false);
  }
});

// P4: Anti-backflow left-inverse + idempotency + prompt-cache stability
test("P4: stripInjectedContext is idempotent & left-inverse; injectRecall is byte-identical on repeat", () => {
  const rng = makeRng(404);
  for (let t = 0; t < 120; t++) {
    const userText = `Real user message #${t}: ${randWord(rng, 15)}\nwith second line`;
    const block = `<openviking-context>\nRelevant context from OpenViking.\n<memory uri="viking://user/alice/memories/${randWord(rng)}.md">fact</memory>\n</openviking-context>`;
    const injected = `${block}\n${userText}`;

    assert.equal(stripInjectedContext(injected), userText);
    assert.equal(stripInjectedContext(stripInjectedContext(injected)), userText);

    const rm = new RecallManager(null);
    rm.setBlock(block);
    const msgs = [
      { role: "user", content: [{ type: "text", text: userText }] },
    ];
    rm.injectRecall(msgs);
    const once = JSON.stringify(msgs);
    rm.injectRecall(msgs);
    const twice = JSON.stringify(msgs);
    assert.equal(once, twice, "second injectRecall mutated already-injected message");
  }
});

// P5: toolResult content block array preservation (no [object Object], #8263)
test("P5: buildCapturePayload preserves multi-block toolResult text without [object Object]", () => {
  const rng = makeRng(505);
  for (let t = 0; t < 100; t++) {
    const pieces = Array.from({ length: 1 + Math.floor(rng() * 5) }, () => `line-${randWord(rng, 10)}`);
    const blocks = pieces.map((text) => ({ type: "text", text }));
    const payload = buildCapturePayload({
      role: "toolResult",
      toolCallId: `id-${t}`,
      toolName: "read",
      content: blocks,
    }, { captureAssistantTurns: true });

    assert.ok(payload);
    assert.equal(payload.parts[0].type, "tool");
    assert.equal(payload.parts[0].tool_output.includes("[object Object]"), false);
    for (const p of pieces) {
      assert.ok(payload.parts[0].tool_output.includes(p));
    }
  }
});

// P6: applyQueryFilters drop/substitute/keep + invalid regex resilience
test("P6: applyQueryFilters handles d/s/k rules and malformed regex safely across 100 trials", () => {
  const rng = makeRng(606);
  const rules = [
    "d|^\\s*【系统恢复】|",
    "s|secret-[a-z0-9]+|[REDACTED]|gi",
    "d|[unclosed-invalid-regex|",
    "k|^[a-zA-Z0-9\\s\\[\\]\\-_]+$|",
  ];
  assert.equal(applyQueryFilters("【系统恢复】后台重启完成", rules), "");
  assert.equal(applyQueryFilters("  【系统恢复】  hello", rules), "");

  for (let t = 0; t < 100; t++) {
    const raw = `check secret-${randWord(rng, 6)} token ${randWord(rng, 5)}`;
    const out = applyQueryFilters(raw, rules);
    assert.equal(/secret-/i.test(out), false);
    assert.ok(out.includes("[REDACTED]"));
  }
});

// P7: Zero-dep JSON Schema validator soundness across valid & invalid payloads
test("P7: compileValidator accurately validates required, types, ranges, enums, and nested objects", () => {
  const schema = {
    type: "object",
    required: ["uri", "limit"],
    additionalProperties: false,
    properties: {
      uri: { type: "string", minLength: 5 },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      mode: { enum: ["list", "context"] },
      tags: { type: "array", maxItems: 3, items: { type: "string" } },
      nested: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
  };
  const validate = compileValidator(schema);
  const rng = makeRng(707);

  for (let t = 0; t < 100; t++) {
    const validObj = {
      uri: `viking://${randWord(rng, 6)}`,
      limit: 1 + Math.floor(rng() * 50),
      mode: pick(rng, ["list", "context"]),
      tags: Array.from({ length: Math.floor(rng() * 4) }, () => randWord(rng, 4)),
      nested: rng() < 0.5 ? null : "ok",
    };
    assert.equal(validate(validObj).valid, true);

    // Mutate one constraint to verify rejection
    const bad = structuredClone(validObj);
    const fault = t % 5;
    if (fault === 0) delete bad.uri;
    else if (fault === 1) bad.limit = 999;
    else if (fault === 2) bad.mode = "invalid_mode";
    else if (fault === 3) bad.extraKey = 123;
    else bad.tags = ["a", "b", "c", "d"];
    assert.equal(validate(bad).valid, false, `fault=${fault} should have failed`);
  }
});

// P8: Concurrent async RecallLedger flush safety, MAX_ENTRIES bound, & corruption recovery
test("P8: RecallLedger survives 20 concurrent async flushes without ENOENT and recovers from corruption", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-p8-"));
  try {
    const ledgerDir = join(tmp, "ledgers");
    const ledger = new RecallLedger(ledgerDir);
    ledger.open("concurrent-sess");

    await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        for (let j = 0; j < 30; j++) {
          ledger.record(`id-${idx}-${j}:abc`, `<openviking-context><memory uri="viking://m/${idx}/${j}">x</memory></openviking-context>`);
        }
        await ledger.flush();
      }),
    );

    assert.ok(ledger.entries.size <= 500, `entries exceeded 500: ${ledger.entries.size}`);

    // Re-open from disk and verify valid JSON integrity
    const reopened = new RecallLedger(ledgerDir);
    reopened.open("concurrent-sess");
    assert.equal(reopened.entries.size, ledger.entries.size);

    // Corrupt file recovery
    writeFileSync(reopened.filePath(), "{not valid json!!!");
    const recovered = new RecallLedger(ledgerDir);
    recovered.open("concurrent-sess");
    assert.equal(recovered.isOpen, true);
    assert.equal(recovered.entries.size, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// P9: v1->v2 hook-state migration prevents replaying historical turns from legacy sessions
test("P9: v1->v2 hook-state migration reads nested cursor & emits only post-cutpoint turns across 50 trials", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-p9-"));
  try {
    const rng = makeRng(909);
    const hookStateDir = join(tmp, "hook-state", "pi");
    mkdirSync(hookStateDir, { recursive: true });

    for (let t = 0; t < 50; t++) {
      const n = 4 + Math.floor(rng() * 20);
      const cut = 1 + Math.floor(rng() * n); // 1 <= cut <= n
      const branch = [];
      for (let i = 0; i < n; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        branch.push({
          id: `turn-${t}-${i}`,
          message: { role, content: `Substantive technical note ${randWord(rng, 10)}` },
        });
      }
      const prefix = branch.slice(0, cut);
      const preTurns = decodeBranchTurns(prefix, {}, { captureAssistantTurns: true });
      const lastTurnId = preTurns[preTurns.length - 1].turnId;
      const capturedTurnIds = preTurns.map((x) => x.key);

      const sid = `v1-sess-${t}`;
      writeFileSync(join(hookStateDir, `${sid}.json`), JSON.stringify({
        version: 1,
        historyPointerSent: true,
        lastSessionStartAt: Date.now() - 10000,
        capturedSinceCommit: 0,
        cursor: {
          lastTurnId,
          capturedTurnIds,
        },
      }));

      const state = await readCaptureState({ ovHome: tmp, hookStateDir }, sid);
      assert.equal(state.lastTurnId, lastTurnId);
      assert.deepEqual(state.capturedTurnIds, capturedTurnIds);
      assert.equal(state.hasServerSession, true);

      const fresh = decodeBranchTurns(branch, state, { captureAssistantTurns: true });
      const expectedTailIds = branch.slice(cut).map((e) => e.id);
      assert.deepEqual(fresh.map((x) => x.turnId), expectedTailIds);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// P10: Byte-capped & count-capped chunkPayloads preserves order and enforces both bounds
test("P10: chunkPayloads enforces count & byte bounds and preserves exact FIFO order over 100 trials", () => {
  const rng = makeRng(1010);
  for (let t = 0; t < 100; t++) {
    const maxItems = 1 + Math.floor(rng() * 15);
    const maxBytes = 1024 + Math.floor(rng() * 64 * 1024);
    const count = Math.floor(rng() * 50);
    const payloads = [];
    for (let i = 0; i < count; i++) {
      // Mix tiny (50B) and oversized (> maxBytes) payloads
      const textLen = rng() < 0.08 ? maxBytes + 1000 : 20 + Math.floor(rng() * 4000);
      payloads.push({
        role: i % 2 === 0 ? "user" : "assistant",
        turn_id: `t-${t}-${i}`,
        parts: [{ type: "text", text: "x".repeat(textLen) }],
      });
    }

    const chunks = chunkPayloads(payloads, maxItems, maxBytes);
    assert.deepEqual(chunks.flat(), payloads, "flattened chunks do not match original payloads in order");
    for (const chunk of chunks) {
      assert.ok(chunk.length >= 1 && chunk.length <= maxItems, `chunk length ${chunk.length} out of [1, ${maxItems}]`);
      if (chunk.length > 1) {
        const bytes = Buffer.byteLength(JSON.stringify(chunk));
        assert.ok(bytes <= maxBytes, `multi-item chunk bytes ${bytes} > ${maxBytes}`);
      }
    }
  }
});
