#!/usr/bin/env node
/**
 * Diagnostic health check for OpenViking pi/pi-web extension & server integration.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.mjs";
import { createMcpClient, ovRequest, rootKeyHint } from "../lib/http.mjs";
import { defaultLedgerDir } from "../lib/recall.mjs";

const EXT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function maskKey(key) {
  if (!key) return "(unset)";
  const parts = String(key).split(".");
  if (parts.length === 3) {
    try {
      const acc = Buffer.from(parts[0], "base64url").toString("utf8");
      const usr = Buffer.from(parts[1], "base64url").toString("utf8");
      const sec = parts[2];
      return `account=${acc} user=${usr} secret=${sec.slice(0, 4)}…${sec.slice(-4)}`;
    } catch {
      // fall through
    }
  }
  return `${key.slice(0, 4)}…${key.slice(-4)} (${key.length} chars)`;
}

export async function runDoctor({ cwd = process.cwd(), json = false, offline = false } = {}) {
  const findings = [];
  const pass = (msg) => findings.push({ level: "pass", msg });
  const warn = (msg) => findings.push({ level: "warn", msg });
  const fail = (msg) => findings.push({ level: "fail", msg });

  const cfg = loadConfig(cwd);
  const pkg = JSON.parse(readFileSync(join(EXT_DIR, "package.json"), "utf8"));

  // 1. Extension & duplicate registration check
  pass(`extension v${pkg.version} (${EXT_DIR}), zero npm dependencies`);
  const settingsPath = join(homedir(), ".pi", "agent", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
      const pkgs = Array.isArray(settings.packages) ? settings.packages : [];
      if (pkgs.some((p) => String(p).includes("extensions/openviking"))) {
        fail("settings.json lists extensions/openviking under packages (causes duplicate loading!)");
      } else {
        pass("settings.json clean (no duplicate extensions/openviking package entry)");
      }
    } catch {
      warn("could not parse ~/.pi/agent/settings.json");
    }
  }

  // 2. Config file & permissions check
  if (existsSync(cfg.cliConfigPath)) {
    const mode = (statSync(cfg.cliConfigPath).mode & 0o777).toString(8);
    if (mode === "600") pass(`ovcli.conf mode 600 (${cfg.cliConfigPath})`);
    else warn(`ovcli.conf permissions are ${mode}, expected 600`);
  } else {
    fail(`ovcli.conf missing at ${cfg.cliConfigPath}`);
  }

  if (cfg.sessionHistoryPointer && cfg.mcpToolAllow.length > 0 && !cfg.mcpToolAllow.includes("session_history")) {
    warn("sessionHistoryPointer=true while mcpToolAllow omits 'session_history'");
  } else {
    pass(`config resolved: url=${cfg.endpoint}, key=${maskKey(cfg.apiKey)}, peer=${cfg.peerId || "(user)"}, dedup=${cfg.recallDedupTurns}, threshold=${cfg.scoreThreshold}`);
  }

  // 3. CLI version alignment
  let cliVer = "";
  try {
    cliVer = execFileSync("ov", ["--version"], { encoding: "utf8", env: { ...process.env, PATH: `${join(homedir(), ".local/bin")}:${process.env.PATH}` } }).trim();
  } catch {
    cliVer = "";
  }

  let serverVer = "";
  if (!offline) {
    const t0 = Date.now();
    const health = await ovRequest(cfg, "/health", { method: "GET" }, { timeoutMs: 5000 });
    const rtt = Date.now() - t0;
    if (!health.ok) {
      fail(`server unreachable at ${cfg.endpoint}: ${health.error?.message || `HTTP ${health.status}`}`);
    } else {
      serverVer = String(health.result?.version || "");
      pass(`/health OK (${rtt}ms, version=${serverVer}, auth_mode=${health.result?.auth_mode})`);
      if (cliVer && serverVer && !cliVer.includes(serverVer)) {
        warn(`CLI (${cliVer}) and server (${serverVer}) versions differ`);
      } else if (cliVer) {
        pass(`CLI aligned: ${cliVer}`);
      }

      const ready = await ovRequest(cfg, "/ready", { method: "GET" }, { timeoutMs: 5000 });
      if (ready.ok && ready.result?.status === "ready") {
        pass(`/ready OK: ${Object.keys(ready.result.checks || {}).join(", ")}`);
      } else {
        fail(`/ready degraded: ${JSON.stringify(ready.result || ready.error)}`);
      }

      const status = await ovRequest(cfg, "/api/v1/system/status", { method: "GET" }, { timeoutMs: 5000 });
      if (status.ok) pass(`auth verified (user=${status.result?.user || "?"})`);
      else fail(`auth rejected (/api/v1/system/status → HTTP ${status.status})`);

      const mcp = createMcpClient({ readConfig: () => cfg });
      await mcp.connect(5000);
      if (mcp.state.connected) {
        const allow = cfg.mcpToolAllow.length ? new Set(cfg.mcpToolAllow) : null;
        const active = allow ? mcp.state.tools.filter((t) => allow.has(t.name)) : mcp.state.tools;
        pass(`stateless POST /mcp OK: ${mcp.state.tools.length} server tools, ${active.length} active after mcpToolAllow`);
      } else {
        fail(`POST /mcp failed: ${mcp.state.error}${rootKeyHint(mcp.state.error)}`);
      }

      const q0 = Date.now();
      const ctx = await ovRequest(cfg, "/api/v1/search/search", {
        method: "POST",
        body: JSON.stringify({ query: "OpenViking doctor probe", mode: "context", purpose: "coding", query_expansion: cfg.recallQueryExpansion, score_threshold: cfg.scoreThreshold }),
      }, { timeoutMs: 10000 });
      const qMs = Date.now() - q0;
      if (ctx.ok) {
        pass(`context search probe OK (${qMs}ms, rerank=${Boolean(ctx.result?.stats?.rerank?.used)})`);
      } else {
        fail(`context search probe failed: HTTP ${ctx.status}`);
      }
    }
  }

  // 4. Local queues & ledgers
  const ledgerDir = defaultLedgerDir();
  const ledgers = existsSync(ledgerDir) ? readdirSync(ledgerDir).filter((n) => n.endsWith(".json")).length : 0;
  const pendingDir = join(cfg.ovHome, "pending");
  const pending = existsSync(pendingDir) ? readdirSync(pendingDir).filter((n) => n.endsWith(".json")).length : 0;
  pass(`local state: ${ledgers} recall ledger(s), ${pending} pending queue item(s)`);

  const summary = {
    failures: findings.filter((f) => f.level === "fail").length,
    warnings: findings.filter((f) => f.level === "warn").length,
    findings,
  };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`OpenViking pi Extension Doctor v${pkg.version}\n`);
    for (const f of findings) {
      const icon = f.level === "pass" ? "✓" : f.level === "warn" ? "⚠" : "✗";
      console.log(`  ${icon} ${f.msg}`);
    }
    console.log(`\nSummary: ${summary.failures} failure(s), ${summary.warnings} warning(s)`);
  }
  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = new Set(process.argv.slice(2));
  const res = await runDoctor({ json: args.has("--json"), offline: args.has("--offline") });
  process.exitCode = res.failures > 0 ? 1 : 0;
}
