/**
 * OpenViking Extension for pi & pi-web (v2.1.0)
 *
 * Enforces all multi-session, cwd-isolation, prompt-cache, and tool-coherence invariants:
 *  - Dynamic `ctx.cwd` + hot-reloaded `loadConfig(cwd)` per session & turn (I1)
 *  - Session switch / resume / startup identity isolation (I2)
 *  - Ref-counted `globalThis.__OPENVIKING_PI_EXTENSION__` marker (I11)
 *  - Coherent MCP tool list & `openviking_session_history` pointer (I9)
 *  - Stateless Streamable HTTP MCP with process-wide 60s tool cache (0 SSE streams)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isSessionBypassed, loadConfig, ovSessionIdFor } from "./lib/config.mjs";
import { createMcpClient, ovRequest, rootKeyHint } from "./lib/http.mjs";
import { compileValidator } from "./lib/schema.mjs";
import { createSealAdapter, guardToolCall, noticeToolResult } from "./lib/guards.mjs";
import { captureBranch, commitSession } from "./lib/capture.mjs";
import { EMPTY_RECALL_HINT, fetchSessionOpening, RecallLedger, RecallManager, recallForPrompt } from "./lib/recall.mjs";
import { activeSubagentCount, archiveLocalSession, deleteLocalSession } from "./lib/session-actions.mjs";
import { createTakeoverManager } from "./lib/takeover.mjs";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const EXT_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(EXTENSION_DIR, "package.json"), "utf8")).version || "2.0.1";
  } catch {
    return "2.0.1";
  }
})();
const HANDLER_BUDGET_MS = 25_000;
const HANDSHAKE_BUDGET_MS = 5_000;
const SHUTDOWN_BUDGET_MS = 2_800;

function retainGlobalMarker(marker: symbol): () => void {
  const g = globalThis as any;
  const set: Set<symbol> = (g.__OPENVIKING_PI_EXTENSIONS__ ??= new Set());
  set.add(marker);
  g.__OPENVIKING_PI_EXTENSION__ = { dir: EXTENSION_DIR, count: set.size };
  return () => {
    set.delete(marker);
    if (set.size === 0) {
      delete g.__OPENVIKING_PI_EXTENSION__;
    } else {
      g.__OPENVIKING_PI_EXTENSION__ = { dir: EXTENSION_DIR, count: set.size };
    }
  };
}

function historyNote(ovSid: string): string {
  return `Earlier conversation details from this session are archived in OpenViking (session="${ovSid}"). Use \`openviking_session_history\` when you need verbatim prior context.`;
}

function registerFilteredTools(pi: ExtensionAPI, mcp: ReturnType<typeof createMcpClient>, allowList: string[]): string[] {
  const allow = Array.isArray(allowList) && allowList.length > 0 ? new Set(allowList) : null;
  const catalogue = allow ? mcp.state.tools.filter((t: any) => allow.has(t.name)) : mcp.state.tools;
  return catalogue.map((tool: any) => {
    const name = `openviking_${tool.name}`;
    const validate = compileValidator(tool.inputSchema || {});
    pi.registerTool({
      name,
      label: `OpenViking ${tool.name}`,
      description: String(tool.description || tool.title || `OpenViking ${tool.name}`).trim(),
      parameters: tool.inputSchema,
      prepareArguments(args: unknown) {
        const res = validate(args);
        if (!res.valid) throw new Error(`Invalid arguments for ${name}: ${res.errorMessage}`);
        return args;
      },
      async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) {
        return mcp.callTool(tool.name, params, { signal });
      },
    } as any);
    return name;
  });
}

function tellUser(ctx: any, msg: string): void {
  if (ctx?.hasUI) ctx.ui.notify(msg, "error");
  else process.stderr.write(`${msg}\n`);
}

function updateStatus(
  ctx: any,
  added: number,
  ovSid: string | null,
  cfg: any,
  takeoverState: any,
  toolsReady: boolean,
): void {
  const setter = ctx?.ui?.setStatus;
  if (typeof setter !== "function") return;
  const threshold = cfg.takeoverEnabled ? cfg.takeoverTokenThreshold : cfg.commitTokenThreshold;
  const pending = cfg.takeoverEnabled && takeoverState
    ? ` · ctx ${takeoverState.coveredUserTurns ?? 0} · ~${takeoverState.pendingTokens ?? 0}/${threshold}`
    : ` · ✎ ${threshold}`;
  const tools = cfg.mcpEnabled !== false && !toolsReady ? " · tools ✗" : "";
  try {
    setter("openviking", `OV${tools} · ↩${added}${pending} · ${ovSid ? ovSid.slice(0, 12) : "none"}`);
  } catch {
    // ignore UI variations
  }
}

export default async function openvikingExtension(pi: ExtensionAPI) {
  const initCfg = loadConfig(process.cwd());
  if (!initCfg.enabled) return;

  const mcpEnabled = initCfg.mcpEnabled !== false;
  if (mcpEnabled) {
    pi.on("resources_discover", async () => ({ skillPaths: [join(EXTENSION_DIR, "skills")] }));
  }

  const marker = Symbol("openviking-pi-instance");
  const releaseMarker = retainGlobalMarker(marker);
  const recall = new RecallManager(initCfg.recallLedger ? new RecallLedger() : null);

  let activeCwd = process.cwd();
  let piSessionId = "";
  let ovSessionId: string | null = null;
  let bypassed = false;
  let started = false;
  let closed = false;
  let startPromise: Promise<void> | null = null;
  let opening = "";
  let pendingPrompt: string | null = null;
  let compactedInRun = false;
  let toolsRegistered = false;
  let toolsReady = false;
  let toolFailureNotified = false;
  const toolNames: string[] = [];
  const finalizedSessions = new Set<string>();

  const getCfg = (ctx?: any) => {
    const cwd = ctx?.cwd || activeCwd || process.cwd();
    activeCwd = cwd;
    const cfg = loadConfig(cwd);
    if (cfg.takeoverEnabled) {
      cfg.resumeArchiveInject = false;
      cfg.commitTokenThreshold = 0;
      cfg.commitIdleSeconds = 0;
    }
    return cfg;
  };

  const branchOf = (ctx: any): any[] =>
    typeof ctx?.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];

  const mcp = mcpEnabled ? createMcpClient({ readConfig: () => getCfg() }) : null;

  const seal = initCfg.sealSecrets === true
    ? createSealAdapter({
      fetchJSON: (path: string, init?: any, opts?: any) => ovRequest(getCfg(), path, init, opts),
      enrollToolSecrets: initCfg.enrollToolSecrets === true,
      ownToolNames: () => toolNames,
      tell: tellUser,
    })
    : null;

  const syncForTakeover = async (branch: any[]) => {
    if (!piSessionId) return { added: 0, tokens: 0, allDelivered: false };
    return captureBranch(getCfg(), piSessionId, branch, { deadlineMs: Date.now() + HANDLER_BUDGET_MS });
  };

  const takeover = createTakeoverManager({
    pi,
    cfg: initCfg,
    getPiSessionId: () => piSessionId,
    syncBranch: syncForTakeover,
  });

  function adoptTools(ctx: any, cfg: any): void {
    if (!mcp || closed || toolsRegistered) return;
    if (mcp.state.connected) {
      toolNames.push(...registerFilteredTools(pi, mcp, cfg.mcpToolAllow));
      toolsRegistered = true;
      toolsReady = toolNames.length > 0;
      return;
    }
    if (!toolFailureNotified && cfg.logLevel !== "silent") {
      toolFailureNotified = true;
      ctx?.ui?.notify?.(
        `OpenViking: no tools this session — ${mcp.state.error || "handshake failed"}${rootKeyHint(mcp.state.error)}`,
        "warning",
      );
    }
  }

  function resetForSession(sid: string, cwd: string): void {
    piSessionId = sid;
    ovSessionId = sid ? ovSessionIdFor(sid) : null;
    activeCwd = cwd;
    started = false;
    startPromise = null;
    opening = "";
    pendingPrompt = null;
    compactedInRun = false;
    recall.invalidate();
    if (sid) recall.openLedger(sid);
  }

  async function ensureStarted(ctx: any): Promise<void> {
    const cwd = ctx?.cwd || activeCwd || process.cwd();
    const sid = ctx?.sessionManager?.getSessionId?.() || "";
    if (sid && sid !== piSessionId) {
      resetForSession(sid, cwd);
    } else if (cwd !== activeCwd) {
      activeCwd = cwd;
    }
    if (started || closed) return;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const cfg = getCfg(ctx);
      if (isSessionBypassed(cfg, { cwd, sessionId: piSessionId })) {
        bypassed = true;
        started = true;
        return;
      }
      bypassed = false;
      if (piSessionId) recall.openLedger(piSessionId);
      const branch = branchOf(ctx);
      if (cfg.takeoverEnabled) takeover.restore(branch);

      const [openBlock] = await Promise.all([
        fetchSessionOpening(cfg).catch(() => ""),
        mcp ? mcp.connect(HANDSHAKE_BUDGET_MS) : Promise.resolve(null),
      ]);
      if (closed) return;
      opening = openBlock || "";
      adoptTools(ctx, cfg);
      updateStatus(ctx, 0, ovSessionId, cfg, takeover.state, toolsReady);
      started = true;
    })().finally(() => {
      startPromise = null;
    });

    return startPromise;
  }

  pi.on("session_start", async (event, ctx) => {
    const cwd = ctx?.cwd || process.cwd();
    const sid = ctx?.sessionManager?.getSessionId?.() || "";
    if (sid !== piSessionId) resetForSession(sid, cwd);
    if ((event as any)?.reason === "resume" && sid) {
      // keep opening/status fresh without blocking startup
    }
    void ensureStarted(ctx).catch(() => {});
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    if (!piSessionId || bypassed || closed || finalizedSessions.has(piSessionId)) return;
    const cfg = getCfg(ctx);
    if (!cfg.autoCapture || cfg.takeoverEnabled) return;
    await commitSession(cfg, piSessionId, branchOf(ctx), {
      boundary: "end",
      deadlineMs: Date.now() + SHUTDOWN_BUDGET_MS,
      timeoutMs: SHUTDOWN_BUDGET_MS,
    }).catch(() => {});
  });

  pi.on("session_tree", async (_event, ctx) => {
    pendingPrompt = null;
    recall.invalidate();
    const cfg = getCfg(ctx);
    if (cfg.takeoverEnabled) takeover.restore(branchOf(ctx));
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const wasStarted = started;
    compactedInRun = false;
    await ensureStarted(ctx);
    if (!started || bypassed || closed) return;

    const cfg = getCfg(ctx);
    if (mcp && wasStarted && !toolsRegistered) {
      await mcp.connect(HANDSHAKE_BUDGET_MS);
      adoptTools(ctx, cfg);
      updateStatus(ctx, 0, ovSessionId, cfg, takeover.state, toolsReady);
    }

    if (cfg.takeoverEnabled) {
      await takeover.resumePending(() => branchOf(ctx), { deadline: Date.now() + HANDLER_BUDGET_MS });
    }

    pendingPrompt = (event as any).messageType === "custom" ? null : (event as any).prompt ?? null;
    recall.invalidate();

    const parts: string[] = [];
    if (opening) parts.push(opening);
    if (toolNames.length) {
      parts.push(`OpenViking tools (use these for viking:// URIs): ${toolNames.join(", ")}.`);
      parts.push(
        "OpenViking holds this user's own saved history (past sessions, decisions, lessons, troubleshooting). " +
          'Injected context is only a hint: before answering a question that may depend on what the user said or hit before, call openviking_search with the user\'s message verbatim (mode="context").',
      );
    }
    if (!parts.length) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${parts.join("\n\n")}` };
  });

  if (seal) {
    pi.on("input", async (event, ctx) => seal.onInput(event, ctx));
    pi.on("before_agent_start", async (event) => seal.onBeforeAgentStart(event));
  }

  pi.on("context", async (event, ctx) => {
    if (!started || bypassed || closed) return;
    const cfg = getCfg(ctx);

    if (pendingPrompt !== null) {
      const prompt = pendingPrompt;
      pendingPrompt = null;
      const excludeUris = recall.excludeUris(cfg);
      const res = await recallForPrompt(cfg, piSessionId, prompt, excludeUris, { budgetMs: HANDLER_BUDGET_MS });
      recall.setBlock(res.block || null);
      recall.setEmptyHint(
        !res.block && cfg.recallEmptyHint && (res.stage === "context" || res.stage === "find") ? EMPTY_RECALL_HINT : null,
      );
    }

    const sm = ctx?.sessionManager as any;
    const entries = typeof sm?.buildContextEntries === "function" ? sm.buildContextEntries() : [];
    const userEntryIds = entries
      .filter((e: any) => e?.type === "message" && e.message?.role === "user")
      .map((e: any) => (typeof e.id === "string" ? e.id : undefined));

    const messageIds = new WeakMap<object, string>();
    let userIdx = 0;
    for (const msg of event.messages as any[]) {
      if (msg?.role !== "user") continue;
      const eid = userEntryIds[userIdx++];
      if (eid && typeof msg === "object") messageIds.set(msg, eid);
    }

    const baseMessages = cfg.takeoverEnabled
      ? takeover.transformContext(event.messages as any[], branchOf(ctx))
      : event.messages;
    const messages = recall.injectRecall(baseMessages, (m: any) => messageIds.get(m) ?? null);

    if (compactedInRun && cfg.sessionHistoryPointer && ovSessionId && toolNames.includes("openviking_session_history")) {
      const at = messages.findIndex((m: any) => m?.role === "compactionSummary") + 1;
      messages.splice(at, 0, {
        role: "user",
        content: [{ type: "text", text: historyNote(ovSessionId) }],
        timestamp: Date.now(),
      });
    }
    return { messages };
  });

  pi.on("tool_call", async (event) => guardToolCall(event, piSessionId));
  if (seal) pi.on("tool_call", async (event) => seal.onToolCall(event));

  if (seal) pi.on("tool_result", async (event) => seal.onToolResult(event));
  pi.on("tool_result", async (event) => noticeToolResult(event));

  pi.on("turn_end", async (_event, ctx) => {
    if (!started || bypassed || closed || !piSessionId || finalizedSessions.has(piSessionId)) return;
    const cfg = getCfg(ctx);
    if (!cfg.autoCapture) return;

    const deadline = Date.now() + HANDLER_BUDGET_MS;
    const branch = branchOf(ctx);
    const res = await captureBranch(cfg, piSessionId, branch, { deadlineMs: deadline });
    if (cfg.takeoverEnabled) {
      await takeover.onTurnSynced(res.tokens, () => branchOf(ctx), { deadline });
    }
    updateStatus(ctx, res.added, ovSessionId, cfg, takeover.state, toolsReady);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!started || bypassed || closed || !piSessionId || finalizedSessions.has(piSessionId)) return;
    const cfg = getCfg(ctx);
    if (!cfg.autoCapture) return;

    if (cfg.takeoverEnabled) {
      const prep = (event as any)?.preparation ?? {};
      return takeover.handleBeforeCompact(
        { firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore ?? 0 },
        () => branchOf(ctx),
        { deadline: Date.now() + HANDLER_BUDGET_MS },
      );
    }

    if (cfg.autoCommitOnCompact !== false) {
      await commitSession(cfg, piSessionId, branchOf(ctx), {
        boundary: "compact",
        deadlineMs: Date.now() + HANDLER_BUDGET_MS,
      }).catch(() => {});
    }
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!started || bypassed || closed) return;
    compactedInRun = true;
    const cfg = getCfg(ctx);
    opening = await fetchSessionOpening(cfg, { forceRefresh: true }).catch(() => opening);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    closed = true;
    releaseMarker();
    mcp?.close();
    if (!piSessionId || bypassed || finalizedSessions.has(piSessionId)) return;
    const cfg = getCfg(ctx);
    if (!cfg.autoCapture) return;

    if (cfg.takeoverEnabled) {
      await takeover.shutdown().catch(() => {});
      return;
    }
    await commitSession(cfg, piSessionId, branchOf(ctx), {
      boundary: "end",
      deadlineMs: Date.now() + SHUTDOWN_BUDGET_MS,
      timeoutMs: SHUTDOWN_BUDGET_MS,
    }).catch(() => {});
  });

  async function runFinalizeCommand(mode: "archive" | "delete", ctx: any): Promise<void> {
    if (closed) return;
    await ensureStarted(ctx);
    if (closed || bypassed || !piSessionId) {
      ctx?.ui?.notify?.(`OpenViking: ${bypassed ? "bypassed in this directory" : "not started"}`, "warning");
      return;
    }
    if (typeof ctx?.isIdle === "function" && !ctx.isIdle()) {
      ctx?.ui?.notify?.(
        `OpenViking: wait for the current response to finish before running /${mode === "delete" ? "vd" : "va"}`,
        "warning",
      );
      return;
    }

    const activeSubs = activeSubagentCount(piSessionId);
    if (activeSubs > 0) {
      ctx?.ui?.notify?.(
        `OpenViking: ${activeSubs} background subagent(s) still running or pending delivery; wait before /${mode === "delete" ? "vd" : "va"}`,
        "warning",
      );
      return;
    }
    const sm = ctx?.sessionManager as any;
    const hdr = typeof sm?.getEntries === "function" ? sm.getEntries() : [];
    if (hdr.some((e: any) => e?.type === "custom" && (e.customType === "pi-web:subagent" || e.customType === "pi-web:side"))) {
      ctx?.ui?.notify?.("OpenViking: this is a subagent/side session; run /va or /vd in the main session", "warning");
      return;
    }

    const cfg = getCfg(ctx);
    const res = await commitSession(cfg, piSessionId, branchOf(ctx), {
      force: true,
      forceCapture: true,
      strictCapture: true,
      keepRecentCount: 0,
      timeoutMs: 30_000,
    });
    if (!res.ok) {
      ctx?.ui?.notify?.(
        `OpenViking: commit failed (${res.reason || "queued"}) — session NOT ${mode === "delete" ? "deleted" : "archived"}`,
        "warning",
      );
      return;
    }

    finalizedSessions.add(piSessionId);
    const sessionFile = ctx?.sessionManager?.getSessionFile?.() || null;

    try {
      if (mode === "archive") {
        await archiveLocalSession(piSessionId);
        ctx?.ui?.notify?.(
          res.skipped
            ? "OpenViking: nothing new to commit — session archived"
            : "OpenViking: memory committed & session archived",
          "info",
        );
      } else {
        recall.invalidate();
        const ledger: any = recall.ledger;
        if (ledger) {
          ledger.dirty = false;
          ledger.sessionId = null;
          await ledger._flushing?.catch?.(() => {});
        }
        await deleteLocalSession(piSessionId, sessionFile, { ovHome: cfg.ovHome });
        ctx?.ui?.notify?.(
          res.skipped
            ? "OpenViking: nothing new to commit — local session deleted"
            : "OpenViking: memory committed & local session deleted",
          "info",
        );
      }
    } catch (err: any) {
      finalizedSessions.delete(piSessionId);
      ctx?.ui?.notify?.(
        `OpenViking: memory committed, but local ${mode} failed: ${err?.message || String(err)}`,
        "warning",
      );
      return;
    }

    ctx?.shutdown?.();
  }

  pi.registerCommand("va", {
    description: "吸收当前会话记忆到 OpenViking 并归档会话",
    handler: async (_args, ctx) => runFinalizeCommand("archive", ctx),
  });

  pi.registerCommand("vd", {
    description: "吸收当前会话记忆到 OpenViking 并删除本地会话",
    handler: async (_args, ctx) => runFinalizeCommand("delete", ctx),
  });

  pi.registerCommand("viking", {
    description: "OpenViking status and manual ops: commit | archive (/va) | delete (/vd)",
    handler: async (args, ctx) => {
      await ensureStarted(ctx);
      if (!started || bypassed || !piSessionId) {
        ctx.ui.notify(`OpenViking: ${bypassed ? "bypassed in this directory" : "not started"}`, "warning");
        return;
      }
      const sub = args?.trim() || "";
      if (sub === "archive") return runFinalizeCommand("archive", ctx);
      if (sub === "delete") return runFinalizeCommand("delete", ctx);

      const cfg = getCfg(ctx);
      if (sub === "commit") {
        if (cfg.takeoverEnabled) {
          const ok = await takeover.commitAndAdvance(() => branchOf(ctx));
          ctx.ui.notify(
            ok ? "OpenViking: committed successfully" : `OpenViking: commit skipped/failed — ${takeover.state.lastFailure}`,
            ok ? "info" : "warning",
          );
          return;
        }
        const res = await commitSession(cfg, piSessionId, branchOf(ctx), { force: true, forceCapture: true });
        if (res.ok && !res.skipped) {
          ctx.ui.notify("OpenViking: committed successfully", "info");
        } else if (res.skipped) {
          ctx.ui.notify(`OpenViking: ${res.reason === "no_server_session" ? "nothing captured yet" : "nothing new to commit"}`, "info");
        } else {
          ctx.ui.notify(`OpenViking: commit deferred/failed — ${res.reason || "queued"}`, "warning");
        }
        return;
      }
      const toolsInfo = !mcp
        ? "tools: disabled"
        : toolNames.length
          ? `tools: ${toolNames.length}`
          : `tools: none (${mcp.state.error || "pending"})`;
      ctx.ui.notify(`OpenViking v${EXT_VERSION}: session ${ovSessionId ?? "none"} | peer=${cfg.peerId || "(user)"} | ${toolsInfo}`, "info");
    },
  });
}
