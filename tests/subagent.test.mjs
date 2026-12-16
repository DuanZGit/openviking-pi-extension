import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBranchTurns } from "../lib/capture.mjs";
import { collectDescendantSessions, activeSubagentCount, deleteLocalSession } from "../lib/session-actions.mjs";

const R = "00000000-0000-7000-8000-000000000001";
const C1 = "00000000-0000-7000-8000-000000000002";
const C2 = "00000000-0000-7000-8000-000000000003";
const hdr = (id) => JSON.stringify({ type: "session", id }) + "\n";
const link = (p) => JSON.stringify({ type: "custom", customType: "pi-web:subagent", data: { parentSessionId: p } }) + "\n";

test("subagent-notification custom_message is captured", () => {
  const t = decodeBranchTurns([{ id: "n1", type: "custom_message", customType: "pi-web:subagent-notification", content: "report body" }]);
  assert.equal(t.length, 1);
  assert.equal(t[0].turnId, "n1");
});

test("descendants collected transitively; /vd cascades", async () => {
  const root = mkdtempSync(join(tmpdir(), "ov-sub-"));
  try {
    const agent = join(root, "agent");
    const dir = join(agent, "sessions", "--x--");
    mkdirSync(dir, { recursive: true });
    const f = (id) => join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
    writeFileSync(f(R), hdr(R));
    writeFileSync(f(C1), hdr(C1) + link(R));
    writeFileSync(f(C2), hdr(C2) + link(C1));
    assert.deepEqual(collectDescendantSessions(dir, R).map((d) => d.id).sort(), [C1, C2]);
    await deleteLocalSession(R, f(R), { agentDir: agent, ovHome: join(root, "ov"), ledgerDir: join(root, "l") });
    assert.equal(existsSync(f(R)) || existsSync(f(C1)) || existsSync(f(C2)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activeSubagentCount sees running descendants", () => {
  globalThis.__piSubagentRuns = new Map([["a", { run: { sessionId: C1, parentSessionId: R } }], ["b", { run: { sessionId: C2, parentSessionId: C1 } }]]);
  try { assert.equal(activeSubagentCount(R), 2); assert.equal(activeSubagentCount("zzz"), 0); }
  finally { delete globalThis.__piSubagentRuns; }
});
