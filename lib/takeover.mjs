/**
 * Lean optional archive-based compaction takeover (`takeoverEnabled: true`).
 * When `takeoverEnabled` is false (default), this module does zero work.
 */
import { ovSessionIdFor } from "./config.mjs";
import { ovRequest } from "./http.mjs";
import { buildCapturePayload, commitSession, estimatePayloadTokens } from "./capture.mjs";
import { estimateTokens } from "./recall.mjs";

const ENTRY_TYPE = "ov-takeover";

function stripFrontmatter(text) {
  const m = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return text;
  return text.slice(m[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
}

function countUserTurns(messages) {
  return (messages || []).filter((m) => m?.role === "user").length;
}

function findBoundaryIndex(messages, keepTurns) {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      seen++;
      if (seen >= keepTurns) return i;
    }
  }
  return -1;
}

function countKeptMessages(branchSlice, cfg) {
  let count = 0;
  for (const e of branchSlice) {
    if (e?.message && buildCapturePayload(e.message, cfg)) count++;
  }
  return count;
}

export function createTakeoverManager({ pi, cfg, getPiSessionId, syncBranch }) {
  const state = {
    coveredThroughEntryId: "",
    coveredUserTurns: 0,
    overview: "",
    pendingTokens: 0,
    lastSeenUserTurns: 0,
    archiveUri: "",
    pendingArchive: null,
    lastFailure: "",
  };
  let committing = false;

  function persist() {
    if (typeof pi?.appendEntry !== "function") return;
    pi.appendEntry(ENTRY_TYPE, { ...state });
  }

  function restore(branch) {
    for (let i = (branch || []).length - 1; i >= 0; i--) {
      const e = branch[i];
      if (e?.type === "custom" && e.customType === ENTRY_TYPE && e.data) {
        Object.assign(state, {
          coveredThroughEntryId: typeof e.data.coveredThroughEntryId === "string" ? e.data.coveredThroughEntryId : "",
          coveredUserTurns: Number(e.data.coveredUserTurns) || 0,
          overview: typeof e.data.overview === "string" ? e.data.overview : "",
          pendingTokens: Number(e.data.pendingTokens) || 0,
          lastSeenUserTurns: Number(e.data.lastSeenUserTurns) || 0,
          archiveUri: typeof e.data.archiveUri === "string" ? e.data.archiveUri : "",
          pendingArchive: e.data.pendingArchive || null,
        });
        break;
      }
    }
  }

  async function readArchiveOverview(archiveUri) {
    const base = String(archiveUri || "").trim().replace(/\/+$/, "");
    if (!base) return null;
    const res = await ovRequest(cfg, `/api/v1/content/read?uri=${encodeURIComponent(`${base}/.overview.md`)}`, { method: "GET" }, { timeoutMs: 5000 });
    if (!res.ok || typeof res.result !== "string") return null;
    const body = stripFrontmatter(res.result).trim();
    return body || null;
  }

  async function pollArchiveOverview(archiveUri, deadlineMs) {
    const maxPolls = Number(cfg.takeoverOverviewPollMax) || 15;
    const pollMs = Number(cfg.takeoverOverviewPollMs) || 2000;
    for (let i = 0; i < maxPolls; i++) {
      const ov = await readArchiveOverview(archiveUri);
      if (ov) return ov;
      if (Date.now() + pollMs >= deadlineMs) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return null;
  }

  async function commitAndAdvance(getBranch, { deadline = Date.now() + 25000, keepRecentTurns = cfg.takeoverKeepRecentTurns } = {}) {
    if (!cfg.takeoverEnabled || committing) return false;
    const piSid = getPiSessionId();
    if (!piSid) return false;
    committing = true;
    try {
      const branch = getBranch();
      const syncRes = await syncBranch(branch);
      if (!syncRes.allDelivered) {
        state.lastFailure = "pending messages still undelivered";
        return false;
      }
      const userEntries = branch.filter((e) => e?.message?.role === "user");
      if (userEntries.length <= keepRecentTurns) {
        state.lastFailure = "nothing to archive yet";
        return false;
      }
      const boundaryIdx = keepRecentTurns > 0
        ? branch.findIndex((e) => e === userEntries[userEntries.length - keepRecentTurns])
        : branch.length;
      if (boundaryIdx <= 0) {
        state.lastFailure = "nothing before boundary";
        return false;
      }
      const keepCount = keepRecentTurns > 0 ? countKeptMessages(branch.slice(boundaryIdx), cfg) : 0;
      const committed = await commitSession(cfg, piSid, null, {
        keepRecentCount: keepCount,
        enableWorkingMemory: true,
        force: true,
        assumeSessionExists: true,
        timeoutMs: Math.max(5000, deadline - Date.now()),
      });
      if (!committed.ok) {
        state.lastFailure = committed.reason || "commit failed";
        return false;
      }
      const archiveUri = committed.result?.archive_uri;
      const throughId = branch[boundaryIdx - 1]?.id || "";
      if (!archiveUri || !throughId) {
        state.pendingTokens = 0;
        return false;
      }
      state.pendingArchive = { archiveUri, throughEntryId: throughId, coveredUserTurns: userEntries.length - keepRecentTurns };
      persist();
      const overview = await pollArchiveOverview(archiveUri, deadline);
      if (!overview) {
        state.pendingTokens = 0;
        return false;
      }
      state.overview = overview;
      state.coveredThroughEntryId = throughId;
      state.coveredUserTurns = state.pendingArchive.coveredUserTurns;
      state.archiveUri = archiveUri;
      state.pendingArchive = null;
      state.pendingTokens = 0;
      persist();
      return true;
    } finally {
      committing = false;
    }
  }

  async function resumePending(getBranch, { deadline = Date.now() + 15000 } = {}) {
    if (!cfg.takeoverEnabled || !state.pendingArchive) return;
    const ov = await readArchiveOverview(state.pendingArchive.archiveUri);
    if (ov && Date.now() <= deadline) {
      const branch = getBranch();
      if (branch.some((e) => e?.id === state.pendingArchive.throughEntryId)) {
        state.overview = ov;
        state.coveredThroughEntryId = state.pendingArchive.throughEntryId;
        state.coveredUserTurns = state.pendingArchive.coveredUserTurns;
        state.archiveUri = state.pendingArchive.archiveUri;
      }
      state.pendingArchive = null;
      persist();
    }
  }

  function transformContext(messages, branch) {
    state.lastSeenUserTurns = countUserTurns(messages);
    if (!cfg.takeoverEnabled || !state.overview || !state.coveredThroughEntryId) return messages;
    const through = (branch || []).findIndex((e) => e?.id === state.coveredThroughEntryId);
    if (through < 0) return messages;
    const cut = findBoundaryIndex(messages, Math.max(1, state.lastSeenUserTurns - state.coveredUserTurns));
    if (cut <= 0) return messages;

    const budget = Number(cfg.takeoverOverviewBudget) || 3000;
    let ov = state.overview;
    if (estimateTokens(ov) > budget) {
      ov = `${ov.slice(0, budget * 3)}\n...`;
    }
    const ts = Number(messages[cut]?.timestamp || Date.now()) - 1;
    const summaryMsg = {
      role: "user",
      content: [{ type: "text", text: `[OpenViking Session Context]\n${ov}\n\nUse \`openviking_session_history\` with session="${ovSessionIdFor(getPiSessionId())}" for verbatim earlier details.` }],
      timestamp: ts,
    };
    return [summaryMsg, ...messages.slice(cut)];
  }

  return {
    state,
    restore,
    resumePending,
    transformContext,
    commitAndAdvance,
    async onTurnSynced(deltaTokens, getBranch, opts) {
      if (!cfg.takeoverEnabled) return;
      state.pendingTokens += deltaTokens;
      if (state.pendingTokens >= cfg.takeoverTokenThreshold) {
        await commitAndAdvance(getBranch, opts);
      }
    },
    async handleBeforeCompact(prep, getBranch, opts) {
      if (!cfg.takeoverEnabled) return undefined;
      const ok = await commitAndAdvance(getBranch, { ...opts, keepRecentTurns: 0 });
      if (!ok || !prep.firstKeptEntryId || !state.overview) return undefined;
      return {
        compaction: {
          summary: state.overview,
          firstKeptEntryId: prep.firstKeptEntryId,
          tokensBefore: prep.tokensBefore ?? 0,
        },
      };
    },
    async shutdown() {
      const sid = getPiSessionId();
      if (sid) await commitSession(cfg, sid, null, { timeoutMs: 2500 });
    },
  };
}
