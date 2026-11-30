/**
 * Lazy Prompt v1.0.0 — Official MCP App Frontend (`ui/src/app.js`).
 *
 * Built on `@modelcontextprotocol/ext-apps`:
 * - `app.sendMessage({ role: "user", content: [...] })` dispatches 100% REAL User chat bubbles!
 * - `app.callServerTool` talks to `server/mcp-server.mjs` -> Headless Sidecar bridge (`ConversationService`)
 * - `app.updateModelContext` attaches reusable context pills to the user's next message
 * - `applyDocumentTheme` + `applyHostStyleVariables` keep Light & Dark themes in lockstep
 */

import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const DEFAULT_TIERS = [
  { id: "fast", modelId: "flash_lite", label: "Fast", description: "Fastest, lowest quota" },
  { id: "balanced", modelId: "flash", label: "Balanced", description: "Fast & sharp (default)" },
  { id: "deep", modelId: "pro", label: "Deep", description: "Deeper reasoning" },
];

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.0.0";
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
const MOD_ENTER = IS_MAC ? "⌘↵" : "Ctrl+↵";

const state = {
  connected: false,
  hostCaps: {},
  loading: true,
  refreshing: false,
  error: "",
  backendMode: "sidecar_bridge", // "sidecar_bridge" | "agy_cli" | "needs_sidecar"

  workspace: "",
  workspaceName: "",
  gitSummary: { isGitRepo: false, branch: "", changedCount: 0 },
  session: null,
  followActive: true,
  activeConversationId: "",
  boundConversationId: "",
  hostBoundConversationId: "",
  recentSessions: [],

  prompts: [],
  prefs: {
    tier: "balanced",
    autoSuggest: false,
  },
  tiers: DEFAULT_TIERS,

  // Suggestions
  suggestions: [],
  suggestionsModelId: "",
  suggestionsSessionKey: "",
  suggestionsStepIndex: null,
  suggestionsGeneratedAt: "",
  suggestionsUpdatedAtMs: 0,
  autoStatus: null,
  activeJob: null,
  savedSugIds: new Set(),

  // Saved Prompts UI
  search: "",
  searchOpen: false,
  inputPromptId: "",
  inputValue: "",
  openMenu: null, // { id, placement: "bottom" | "top", top: number | null, bottom: number | null, right: number }
  lastDeleted: null, // { item, index }
  feedbackById: new Map(),

  // Quick Composer & Model Context (hidden unless editing or context attached)
  composerOpen: false,
  composerText: "",
  attachedContext: "",

  // Modals: "editor" | "import" | ""
  modalKind: "",
  modalAnimated: false,
  savingModal: false,
  editorIsNew: true,
  draft: null,
  importText: "",
  importMode: "merge",
};

const app = new App({ name: "Lazy Prompt", version: APP_VERSION }, {});

let receivedInitialToolResult = false;
let initialFetchStarted = false;
let prefsSaveInFlight = 0;
let paneBindingEpoch = 0;
let jobPollToken = 0;
let jobPollTimer = null;
let jobPollInFlight = false;
let sessionPollTimer = null;
let sessionPollInFlight = false;
let toastTimer = null;
let composerFlashTimer = null;
let dragState = null;
let suppressClickUntil = 0;
let shellMounted = false;

// ---------------------------------------------------------------------------
// Monochrome Lucide-Style Inline SVG Icons (zero emojis)
// ---------------------------------------------------------------------------

const ICON_PATHS = {
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  grip: '<circle cx="9" cy="5" r="1.25" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle cx="9" cy="19" r="1.25" fill="currentColor" stroke="none"/><circle cx="15" cy="5" r="1.25" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle cx="15" cy="19" r="1.25" fill="currentColor" stroke="none"/>',
  more: '<circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  "file-json": '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1"/><path d="M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1"/>',
  branch: '<path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  search: '<circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/>',
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  braces: '<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/>',
  undo: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  corner: '<polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
  paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
};

function icon(name, size = 14, cls = "") {
  return `<svg class="i${cls ? ` ${cls}` : ""}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON_PATHS[name] || ""}</svg>`;
}

// ---------------------------------------------------------------------------
// Host Context, Capabilities & MCP Tool Calls
// ---------------------------------------------------------------------------

function extractHostConversationId(ctx) {
  if (!ctx || typeof ctx !== "object") return "";
  const candidates = [
    ctx.conversationId,
    ctx.cascadeId,
    ctx.sessionId,
    ctx.toolInfo?.conversationId,
    ctx.toolInfo?.cascadeId,
  ];
  for (const raw of candidates) {
    if (typeof raw === "string") {
      const clean = raw.trim();
      if (/^[a-zA-Z0-9._-]{1,128}$/.test(clean)) return clean;
    }
  }
  return "";
}

function resetConversationViewState() {
  state.suggestions = [];
  state.suggestionsModelId = "";
  state.suggestionsSessionKey = "";
  state.suggestionsStepIndex = null;
  state.suggestionsGeneratedAt = "";
  state.suggestionsUpdatedAtMs = 0;
  state.autoStatus = null;
  state.activeJob = null;
  stopJobPolling();
  state.savedSugIds.clear();
}

function setFollowActiveMode({ fetchNow = true, userInitiated = false } = {}) {
  if (state.followActive && !state.boundConversationId) return;
  paneBindingEpoch++;
  state.followActive = true;
  state.boundConversationId = "";
  resetConversationViewState();
  render();
  if (fetchNow && state.connected) {
    void fetchDeckState(userInitiated);
  }
}

function switchBoundConversation(nextConvId, { fetchNow = true, userInitiated = false } = {}) {
  const clean = String(nextConvId || "").trim();
  if (!clean) {
    setFollowActiveMode({ fetchNow, userInitiated });
    return;
  }
  if (!state.followActive && clean === state.boundConversationId) return;
  paneBindingEpoch++;
  state.followActive = false;
  state.boundConversationId = clean;
  resetConversationViewState();
  render();
  if (fetchNow && state.connected) {
    void fetchDeckState(userInitiated);
  }
}

function applyHostCtx(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (ctx.theme === "light" || ctx.theme === "dark") {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
  const hostConv = extractHostConversationId(ctx);
  if (hostConv && hostConv !== state.hostBoundConversationId) {
    state.hostBoundConversationId = hostConv;
    switchBoundConversation(hostConv, { fetchNow: true, userInitiated: false });
  }
}

function canSendToHost() {
  return Boolean(state.connected && state.hostCaps?.message);
}

function canUpdateContext() {
  return Boolean(state.connected && state.hostCaps?.updateModelContext);
}

function isHiddenPane() {
  return document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
}

let wasHidden = isHiddenPane();

async function callServer(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  const data = res?.structuredContent ?? {};
  if (res?.isError) {
    const errText =
      data?.error ||
      res?.content?.find((c) => c && c.type === "text")?.text ||
      `Request failed (${name})`;
    throw new Error(errText);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Formatting & UI Utilities
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function basename(p) {
  if (!p) return "Workspace";
  const parts = String(p).replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || "/";
}

function formatDuration(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  if (safe < 1000) return `${safe}ms`;
  const sec = safe / 1000;
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function normalizeTierClient(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (state.tiers.some((t) => t.id === clean)) return clean;
  const byModel = state.tiers.find((t) => t.modelId === clean);
  return byModel ? byModel.id : "balanced";
}

function formatFriendlyModelLabel(modelIdOrTier) {
  const raw = String(modelIdOrTier || state.prefs.tier || "balanced").trim();
  const lower = raw.toLowerCase();
  const tier = state.tiers.find((t) => t.id === lower || t.modelId === lower);
  return tier ? tier.label : raw || "Balanced";
}

function clearToast() {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  const slot = document.getElementById("toast-slot");
  if (slot) slot.innerHTML = "";
}

function showToast(msg, kind = "ok", opts = {}) {
  const el = document.getElementById("toast-slot");
  const ico = kind === "error" ? "alert" : kind === "info" ? "info" : "check";
  const actionHtml =
    opts.actionLabel && opts.dataAction
      ? `<button type="button" class="toast-action" data-action="${escapeHtml(opts.dataAction)}">${escapeHtml(opts.actionLabel)}</button>`
      : "";
  if (el) {
    el.innerHTML = `<div class="toast toast-${kind}" role="status">${icon(ico, 14)}<span>${escapeHtml(msg)}</span>${actionHtml}</div>`;
  }
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  const durationMs = Number(opts.durationMs) > 0 ? Number(opts.durationMs) : 2200;
  toastTimer = window.setTimeout(() => {
    const slot = document.getElementById("toast-slot");
    const t = slot?.querySelector(".toast");
    if (t) {
      t.classList.add("is-leaving");
      window.setTimeout(() => {
        if (slot && slot.contains(t)) slot.innerHTML = "";
      }, 160);
    }
  }, durationMs);
}

function flashCardFeedback(id, label) {
  state.feedbackById.set(id, label);
  render();
  window.setTimeout(() => {
    if (state.feedbackById.get(id) === label) {
      state.feedbackById.delete(id);
      render();
    }
  }, 1500);
}

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// State Sync, Polling & Suggestions
// ---------------------------------------------------------------------------

function applySessionStatus(snap) {
  if (!snap || typeof snap !== "object") return;
  if (typeof snap.workspace === "string") state.workspace = snap.workspace;
  if (typeof snap.workspaceName === "string") state.workspaceName = snap.workspaceName;
  if (snap.gitSummary) state.gitSummary = snap.gitSummary;
  if (typeof snap.backendMode === "string") state.backendMode = snap.backendMode;
  if (typeof snap.activeConversationId === "string") {
    state.activeConversationId = snap.activeConversationId;
  }
  if (Array.isArray(snap.recentSessions)) state.recentSessions = snap.recentSessions;
  state.autoStatus = snap.autoStatus && typeof snap.autoStatus === "object" ? snap.autoStatus : null;

  const prevConv = state.session?.conversationId || "";
  if (snap.session) {
    const nextConv = snap.session.conversationId || "";
    if (prevConv && nextConv && prevConv !== nextConv) {
      state.suggestions = [];
      state.suggestionsModelId = "";
      state.suggestionsSessionKey = "";
      state.suggestionsStepIndex = null;
      state.suggestionsGeneratedAt = "";
      state.suggestionsUpdatedAtMs = 0;
      state.savedSugIds.clear();
      if (state.activeJob && state.activeJob.conversationId !== nextConv) {
        state.activeJob = null;
        stopJobPolling();
      }
    }
    state.session = snap.session;
  }

  const expectedConvId = !state.followActive && state.boundConversationId
    ? state.boundConversationId
    : state.session?.conversationId || "";

  if (snap.latestSuggestions && Array.isArray(snap.latestSuggestions.suggestions)) {
    const incoming = snap.latestSuggestions;
    const convMatches =
      !expectedConvId || !incoming.conversationId || incoming.conversationId === expectedConvId;
    const incomingStep =
      typeof incoming.completedStepIndex === "number" ? incoming.completedStepIndex : null;
    const incomingMs = typeof incoming.updatedAtMs === "number" ? incoming.updatedAtMs : 0;
    const notRegressingStep =
      state.suggestionsStepIndex === null ||
      incomingStep === null ||
      incomingStep >= state.suggestionsStepIndex;
    const isNewer =
      convMatches &&
      notRegressingStep &&
      incoming.suggestions.length > 0 &&
      (state.suggestions.length === 0 ||
        (incomingStep !== null &&
          (state.suggestionsStepIndex === null || incomingStep > state.suggestionsStepIndex)) ||
        (incomingMs > 0 && incomingMs > state.suggestionsUpdatedAtMs) ||
        (incomingMs === 0 &&
          incoming.generatedAt &&
          incoming.generatedAt > state.suggestionsGeneratedAt));
    if (isNewer) {
      state.suggestions = incoming.suggestions;
      state.suggestionsModelId = incoming.modelId || "";
      state.suggestionsSessionKey = incoming.sessionKey || "";
      state.suggestionsStepIndex = incomingStep;
      state.suggestionsGeneratedAt = incoming.generatedAt || "";
      state.suggestionsUpdatedAtMs = incomingMs;
      state.savedSugIds.clear();
      if (state.activeJob?.status === "error") {
        state.activeJob = null;
      }
    }
  }

  if (snap.activeJob && snap.activeJob.status === "running") {
    const isDifferentJob = !state.activeJob || state.activeJob.jobId !== snap.activeJob.jobId;
    state.activeJob = snap.activeJob;
    if (isDifferentJob || jobPollTimer === null) {
      startJobPolling(snap.activeJob.jobId);
    }
  } else if (state.activeJob?.status === "running" && jobPollTimer === null) {
    state.activeJob = null;
  }
}

function applyFullState(snap) {
  if (!snap || typeof snap !== "object") return;
  if (Array.isArray(snap.prompts)) state.prompts = snap.prompts;
  if (Array.isArray(snap.tiers) && snap.tiers.length > 0) {
    state.tiers = snap.tiers;
  }
  if (snap.prefs && prefsSaveInFlight === 0) {
    state.prefs = {
      tier: normalizeTierClient(snap.prefs.tier),
      autoSuggest: Boolean(snap.prefs.autoSuggest),
    };
  }
  applySessionStatus(snap);
  state.loading = false;
  state.error = "";
}

function currentConversationArgs() {
  return !state.followActive && state.boundConversationId
    ? { conversationId: state.boundConversationId }
    : {};
}

async function fetchDeckState(userInitiated = false) {
  if (!state.connected) return;
  initialFetchStarted = true;
  const reqEpoch = paneBindingEpoch;
  const reqFollow = state.followActive;
  const reqConvId = state.boundConversationId;
  if (userInitiated) {
    state.refreshing = true;
    render();
  }
  try {
    const snap = await callServer("deck_state", currentConversationArgs());
    if (
      reqEpoch !== paneBindingEpoch ||
      reqFollow !== state.followActive ||
      (!reqFollow && reqConvId !== state.boundConversationId)
    ) {
      return;
    }
    applyFullState(snap);
  } catch (err) {
    if (reqEpoch !== paneBindingEpoch) return;
    state.loading = false;
    state.error = err?.message || "Failed to load Lazy Prompt";
  } finally {
    if (reqEpoch === paneBindingEpoch) {
      state.refreshing = false;
      render();
    }
  }
}

async function pollSessionStatus() {
  if (
    !state.connected ||
    sessionPollInFlight ||
    jobPollTimer !== null ||
    isHiddenPane() ||
    state.modalKind ||
    dragState
  ) {
    return;
  }
  const reqEpoch = paneBindingEpoch;
  const reqFollow = state.followActive;
  const reqConvId = state.boundConversationId;
  sessionPollInFlight = true;
  try {
    const snap = await callServer("deck_state", currentConversationArgs());
    if (
      reqEpoch !== paneBindingEpoch ||
      reqFollow !== state.followActive ||
      (!reqFollow && reqConvId !== state.boundConversationId)
    ) {
      return;
    }
    if (!dragState) {
      applyFullState(snap);
      render();
    }
  } catch {
    // Non-fatal background poll
  } finally {
    sessionPollInFlight = false;
  }
}

function startSessionPolling() {
  if (sessionPollTimer !== null) return;
  sessionPollTimer = window.setInterval(() => {
    void pollSessionStatus();
  }, 1600);
}

function stopJobPolling() {
  jobPollToken++;
  if (jobPollTimer !== null) {
    window.clearInterval(jobPollTimer);
    jobPollTimer = null;
  }
  jobPollInFlight = false;
}

function startJobPolling(jobId) {
  stopJobPolling();
  const myPollToken = jobPollToken;
  const reqEpoch = paneBindingEpoch;
  const reqFollow = state.followActive;
  const reqConvId = state.boundConversationId;
  let consecutiveErrors = 0;

  jobPollTimer = window.setInterval(() => {
    if (myPollToken !== jobPollToken) return;
    if (jobPollInFlight || !state.connected) return;
    if (
      reqEpoch !== paneBindingEpoch ||
      reqFollow !== state.followActive ||
      (!reqFollow && reqConvId !== state.boundConversationId)
    ) {
      stopJobPolling();
      return;
    }
    jobPollInFlight = true;
    callServer("deck_job", { jobId })
      .then((job) => {
        if (myPollToken !== jobPollToken) return;
        if (
          reqEpoch !== paneBindingEpoch ||
          reqFollow !== state.followActive ||
          (!reqFollow && reqConvId !== state.boundConversationId)
        ) {
          stopJobPolling();
          return;
        }
        consecutiveErrors = 0;
        if (!job || job.status === "not_found") {
          stopJobPolling();
          state.activeJob = null;
          render();
          return;
        }
        if (
          !state.followActive &&
          state.boundConversationId &&
          job.conversationId &&
          job.conversationId !== state.boundConversationId
        ) {
          stopJobPolling();
          return;
        }
        state.activeJob = job;
        if (job.status !== "running") {
          stopJobPolling();
          if (job.status === "done" && Array.isArray(job.suggestions)) {
            const jobStep =
              typeof job.completedStepIndex === "number" ? job.completedStepIndex : null;
            const notRegressing =
              state.suggestionsStepIndex === null ||
              jobStep === null ||
              jobStep >= state.suggestionsStepIndex;
            if (notRegressing) {
              state.suggestions = job.suggestions;
              state.suggestionsModelId = job.modelId || state.prefs.tier;
              state.suggestionsSessionKey = job.sessionKey || state.session?.sessionKey || "";
              state.suggestionsStepIndex = jobStep;
              state.suggestionsUpdatedAtMs = Date.now();
              state.savedSugIds.clear();
            }
          }
          render();
        } else {
          updateSuggestStatusDom();
        }
      })
      .catch(() => {
        if (myPollToken !== jobPollToken) return;
        consecutiveErrors++;
        if (consecutiveErrors >= 3) {
          stopJobPolling();
          if (state.activeJob?.status === "running") {
            state.activeJob = {
              ...state.activeJob,
              status: "error",
              error: "Lost connection while polling suggestions.",
            };
          }
          render();
        }
      })
      .finally(() => {
        if (myPollToken !== jobPollToken) return;
        jobPollInFlight = false;
      });
  }, 280);
}

async function startSuggestFlow() {
  if (!state.connected || state.activeJob?.status === "running") return;
  const reqEpoch = paneBindingEpoch;
  const reqFollow = state.followActive;
  const reqConvId = state.boundConversationId;
  try {
    const job = await callServer("deck_suggest_start", {
      ...currentConversationArgs(),
      tier: state.prefs.tier,
    });
    if (
      reqEpoch !== paneBindingEpoch ||
      reqFollow !== state.followActive ||
      (!reqFollow && reqConvId !== state.boundConversationId)
    ) {
      return;
    }
    if (job?.status === "needs_sidecar") {
      state.backendMode = "needs_sidecar";
      state.activeJob = null;
      render();
      showToast("Toggle Lazy Prompt off/on in Customizations or restart Antigravity", "info");
      return;
    }
    if (
      !state.followActive &&
      state.boundConversationId &&
      job?.conversationId &&
      job.conversationId !== state.boundConversationId
    ) {
      return;
    }
    state.backendMode = job?.backendMode || state.backendMode;
    state.activeJob = job;
    render();
    if (job?.status === "running" && job.jobId) {
      startJobPolling(job.jobId);
    } else if (job?.status === "done" && Array.isArray(job.suggestions)) {
      state.suggestions = job.suggestions;
      state.suggestionsModelId = job.modelId || state.prefs.tier;
      state.suggestionsUpdatedAtMs = Date.now();
      state.savedSugIds.clear();
      render();
    }
  } catch (err) {
    if (reqEpoch !== paneBindingEpoch) return;
    showToast(err?.message || "Couldn’t start reply suggestions", "error");
  }
}

async function savePromptAction(payload) {
  if (!state.connected) return null;
  try {
    const res = await callServer("deck_prompts", payload);
    if (Array.isArray(res?.prompts)) state.prompts = res.prompts;
    render();
    return res;
  } catch (err) {
    showToast(err?.message || "Save failed", "error");
    return null;
  }
}

async function savePrefsPatch(patch) {
  const nextTier = normalizeTierClient(patch.tier ?? state.prefs.tier);
  const nextAuto = patch.autoSuggest ?? state.prefs.autoSuggest;
  state.prefs = {
    tier: nextTier,
    autoSuggest: Boolean(nextAuto),
  };
  render();
  if (!state.connected) return;
  prefsSaveInFlight++;
  try {
    const res = await callServer("deck_prefs", state.prefs);
    if (res?.prefs && prefsSaveInFlight === 1) {
      state.prefs = {
        tier: normalizeTierClient(res.prefs.tier),
        autoSuggest: Boolean(res.prefs.autoSuggest),
      };
    }
    render();
  } catch (err) {
    showToast(err?.message || "Failed to save preference", "error");
  } finally {
    prefsSaveInFlight = Math.max(0, prefsSaveInFlight - 1);
  }
}

// ---------------------------------------------------------------------------
// Export / Import JSON Packs
// ---------------------------------------------------------------------------

async function exportPromptsPack() {
  const pack = {
    name: "agy-lazy-prompt",
    version: 1,
    exportedAt: new Date().toISOString(),
    prompts: state.prompts.map(({ id, title, prompt }) => ({
      id,
      title,
      prompt,
    })),
  };
  const jsonText = JSON.stringify(pack, null, 2) + "\n";
  const filename = "agy-lazy-prompt-prompts.json";

  let downloaded = false;
  try {
    const inIframe = window.parent && window.parent !== window;
    if (!inIframe) {
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      downloaded = true;
    }
  } catch {
    // Sandboxed iframe: clipboard copy handles export cleanly
  }

  const copied = await copyToClipboard(jsonText);
  const n = pack.prompts.length;
  const noun = n === 1 ? "prompt" : "prompts";
  if (downloaded && copied) {
    showToast(`Exported ${n} ${noun} (downloaded & copied)`);
  } else if (downloaded) {
    showToast(`Exported ${n} ${noun}`);
  } else if (copied) {
    showToast(`Copied ${n} ${noun} as JSON`);
  } else {
    showToast("Couldn’t export prompts", "error");
  }
}

function openImportModal() {
  closeItemMenu(false);
  state.modalKind = "import";
  state.modalAnimated = false;
  state.importText = "";
  state.importMode = "merge";
  render();
  document.getElementById("import-json-input")?.focus();
}

// ---------------------------------------------------------------------------
// Quick Composer, Model Context & Real User Chat Bubble Dispatch
// ---------------------------------------------------------------------------

function getComposerEl() {
  return document.getElementById("quick-composer-input");
}

function autosizeComposer() {
  const ta = getComposerEl();
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 128)}px`;
  ta.style.overflowY = ta.scrollHeight > 128 ? "auto" : "hidden";
}

function updateDockHeightVar() {
  const dock = document.querySelector(".dock");
  document.documentElement?.style.setProperty("--dock-h", `${dock ? dock.offsetHeight : 0}px`);
}

function flashComposerBox() {
  const box = getComposerEl()?.closest(".composer");
  if (!box) return;
  box.classList.remove("is-flash");
  void box.offsetWidth;
  box.classList.add("is-flash");
  if (composerFlashTimer !== null) window.clearTimeout(composerFlashTimer);
  composerFlashTimer = window.setTimeout(() => box.classList.remove("is-flash"), 650);
}

function syncComposerDom() {
  const ta = getComposerEl();
  if (!ta) return;
  if (ta.value !== state.composerText) ta.value = state.composerText;
  const hasText = Boolean(state.composerText.trim());
  ta.closest(".composer")?.classList.toggle("has-text", hasText);
  document.querySelectorAll("[data-needs-text]").forEach((btn) => {
    btn.disabled = !hasText;
  });
  autosizeComposer();
  updateDockHeightVar();
}

function setComposerText(text) {
  state.composerText = text;
  syncComposerDom();
}

function closeComposer() {
  if (!state.composerOpen && !state.composerText) return;
  state.composerOpen = false;
  state.composerText = "";
  render();
}

function selectInputTokenInComposer(ta) {
  if (!ta) return false;
  const token = "{{input}}";
  const idx = ta.value.indexOf(token);
  if (idx >= 0) {
    ta.focus();
    ta.setSelectionRange(idx, idx + token.length);
    return true;
  }
  return false;
}

function fillComposer(text, label = "", feedbackId = "") {
  state.composerOpen = true;
  state.composerText = text;
  render();
  syncComposerDom();
  const ta = getComposerEl();
  if (ta) {
    ta.focus();
    if (!selectInputTokenInComposer(ta)) {
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    flashComposerBox();
  }
  if (feedbackId) flashCardFeedback(feedbackId, "Edit");
  else showToast(label ? `Loaded “${label}”` : "Loaded in composer");
}

async function dispatchPromptText(text, feedbackId = "") {
  const cleaned = String(text || "").trim();
  if (!cleaned) {
    showToast("Prompt is empty", "info");
    return false;
  }

  if (!canSendToHost()) {
    const ok = await copyToClipboard(cleaned);
    showToast(ok ? "Copied to clipboard" : "Couldn’t send message to chat", ok ? "ok" : "error");
    return ok;
  }

  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: cleaned }],
    });
    if (res?.isError) {
      throw new Error("Couldn’t send message to chat");
    }
    if (feedbackId) flashCardFeedback(feedbackId, "Sent");
    else showToast("Sent to chat");
    return true;
  } catch {
    showToast("Couldn’t send message to chat", "error");
    return false;
  }
}

function sendComposer() {
  const ta = getComposerEl();
  if (state.composerText.includes("{{input}}")) {
    selectInputTokenInComposer(ta);
    flashComposerBox();
    showToast("Replace {{input}} before sending", "info");
    return;
  }
  const sentText = state.composerText;
  void dispatchPromptText(sentText).then((ok) => {
    if (ok && state.composerText === sentText) closeComposer();
  });
}

async function attachComposerToContext() {
  const ta = getComposerEl();
  if (state.composerText.includes("{{input}}")) {
    selectInputTokenInComposer(ta);
    flashComposerBox();
    showToast("Replace {{input}} before attaching", "info");
    return;
  }
  const rawText = state.composerText;
  const cleaned = rawText.trim();
  if (!cleaned || !canUpdateContext()) return;
  try {
    await app.updateModelContext({
      content: [{ type: "text", text: cleaned }],
    });
    state.attachedContext = cleaned;
    if (state.composerText === rawText) {
      state.composerText = "";
      state.composerOpen = false;
    }
    render();
    showToast("Attached to next message");
  } catch {
    showToast("Couldn’t attach context", "error");
  }
}

async function clearAttachedContext() {
  if (!canUpdateContext()) {
    state.attachedContext = "";
    render();
    return;
  }
  try {
    await app.updateModelContext({ content: [] });
    state.attachedContext = "";
    render();
    showToast("Context cleared", "info");
  } catch {
    showToast("Couldn’t clear context", "error");
  }
}

function sendPromptItem(item) {
  if (item.prompt.includes("{{input}}")) {
    state.inputPromptId = item.id;
    state.inputValue = "";
    render();
    document.getElementById("inline-prompt-input")?.focus();
    return;
  }
  void dispatchPromptText(item.prompt, item.id);
}

// ---------------------------------------------------------------------------
// 3-Action Popover Menu (`Edit & send`, `Edit & save`, `Delete` + `Undo`)
// ---------------------------------------------------------------------------

function closeItemMenu(shouldRender = true) {
  if (!state.openMenu) return;
  state.openMenu = null;
  if (shouldRender) render();
}

function toggleItemMenu(id, triggerEl) {
  if (state.openMenu?.id === id) {
    closeItemMenu(true);
    return;
  }
  const rect = triggerEl.getBoundingClientRect();
  const right = Math.max(8, Math.round(window.innerWidth - rect.right));
  const spaceBelow = window.innerHeight - rect.bottom;
  const flipUp = spaceBelow < 128 && rect.top > spaceBelow;

  state.openMenu = flipUp
    ? {
        id,
        placement: "top",
        top: null,
        bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 4)),
        right,
      }
    : {
        id,
        placement: "bottom",
        top: Math.round(rect.bottom + 4),
        bottom: null,
        right,
      };
  render();
}

function deletePromptWithUndo(id) {
  const idx = state.prompts.findIndex((p) => p.id === id);
  if (idx < 0) return;
  const item = state.prompts[idx];
  state.lastDeleted = { item: { ...item }, index: idx };
  if (state.inputPromptId === id) state.inputPromptId = "";

  state.prompts = state.prompts.filter((p) => p.id !== id);
  render();

  showToast(`Deleted “${item.title}”`, "ok", {
    actionLabel: "Undo",
    dataAction: "undo-delete",
    durationMs: 4200,
  });

  void savePromptAction({ action: "delete", id });
}

function undoLastDelete() {
  if (!state.lastDeleted) return;
  const { item, index } = state.lastDeleted;
  state.lastDeleted = null;
  clearToast();

  if (!state.prompts.some((p) => p.id === item.id)) {
    const copy = [...state.prompts];
    const at = Math.max(0, Math.min(copy.length, index));
    copy.splice(at, 0, item);
    state.prompts = copy;
    render();
  }

  void savePromptAction({
    action: "upsert",
    item: { id: item.id, title: item.title, prompt: item.prompt },
    insertAt: index,
  }).then((res) => {
    if (res) showToast(`Restored “${item.title}”`);
  });
}

// ---------------------------------------------------------------------------
// IME-Safe Region-Diffed DOM Rendering
// ---------------------------------------------------------------------------

const regionCache = new Map();

function setRegion(id, html) {
  const el = document.getElementById(id);
  if (!el) return false;
  if (regionCache.get(id) === html) return false;

  const active = document.activeElement;
  const restoreId = active && active.id && el.contains(active) ? active.id : "";
  let selStart = null;
  let selEnd = null;
  if (restoreId) {
    try {
      selStart = active.selectionStart ?? null;
      selEnd = active.selectionEnd ?? null;
    } catch {}
  }

  el.innerHTML = html;
  regionCache.set(id, html);

  if (restoreId) {
    const next = document.getElementById(restoreId);
    if (next) {
      next.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null) {
        try {
          next.setSelectionRange(selStart, selEnd);
        } catch {}
      }
    }
  }
  return true;
}

function mountShell() {
  const root = document.getElementById("root");
  if (!root) return;
  root.innerHTML = `
    <header id="ctx-region" class="topbar"></header>
    <main class="content">
      <div id="err-region"></div>
      <section id="suggest-region" class="section"></section>
      <section id="prompts-region" class="section"></section>
    </main>
    <div id="dock-region"></div>
    <div id="menu-region"></div>
    <div id="modal-region"></div>
    <div id="drop-line" class="drop-indicator" hidden></div>
    <div id="toast-slot" aria-live="polite"></div>
  `;
  shellMounted = true;
}

function renderTopbarHtml() {
  const g = state.gitSummary || { isGitRepo: false, branch: "", changedCount: 0 };
  const wsDisplay = state.workspaceName || basename(state.workspace);
  const gitHtml = g.isGitRepo
    ? `<span class="ctx-sep" aria-hidden="true"></span>
       <span class="ctx-git" title="${escapeHtml(`${g.branch} · ${g.changedCount > 0 ? `${g.changedCount} changed` : "clean"}`)}">
         ${icon("branch", 12)}
         <span class="ctx-branch">${escapeHtml(g.branch || "HEAD")}</span>
         ${
           g.changedCount > 0
             ? `<span class="ctx-dirty"><span class="dot"></span>${g.changedCount}</span>`
             : `<span class="ctx-clean">${icon("check", 11)}</span>`
         }
       </span>`
    : "";

  const showSessionPicker =
    !state.hostBoundConversationId && state.recentSessions.length > 1;
  const sessionPickerHtml = showSessionPicker
    ? `<select id="session-select" class="ctx-session-select" title="${state.followActive ? "Following active conversation automatically" : "Pinned to selected conversation"}" aria-label="Conversation source">
        <option value="__follow__" ${state.followActive ? "selected" : ""}>${escapeHtml(`Auto · ${wsDisplay}`)}</option>
        ${state.recentSessions
          .map((s) => {
            const ws = s.workspaceName || "Chat";
            const snippet = s.lastUserInputPreview
              ? ` · ${s.lastUserInputPreview.slice(0, 26)}`
              : "";
            const label = `${ws}${snippet}`;
            const sel = !state.followActive && s.conversationId === state.boundConversationId ? "selected" : "";
            return `<option value="${escapeHtml(s.conversationId)}" ${sel}>${escapeHtml(label)}</option>`;
          })
          .join("")}
      </select>`
    : `<span class="ctx-ws" title="${escapeHtml(state.workspace)}">
        ${icon("folder", 12)}
        <span class="ctx-ws-name">${escapeHtml(wsDisplay)}</span>
      </span>`;

  const canPin = !state.hostBoundConversationId && Boolean(state.session?.conversationId || state.boundConversationId);
  const pinBtnHtml = canPin
    ? `<button class="icon-btn icon-btn-sm ${!state.followActive ? "is-pinned" : ""}" data-action="toggle-pin" title="${state.followActive ? "Following active chat (click to pin to this chat)" : "Pinned to this chat (click to follow active chat)"}" aria-label="${state.followActive ? "Pin to this chat" : "Follow active chat"}" aria-pressed="${!state.followActive ? "true" : "false"}">${icon("pin", 12)}</button>`
    : "";

  return `
    <div class="ctxbar">
      ${sessionPickerHtml}
      ${gitHtml}
      <span class="spacer"></span>
      ${pinBtnHtml}
      <button class="icon-btn icon-btn-sm" data-action="refresh" title="Refresh" aria-label="Refresh">${icon("refresh", 13, state.refreshing ? "spin" : "")}</button>
    </div>
  `;
}

function renderSuggestStatusHtml() {
  const job = state.activeJob;
  if (job?.status === "running") {
    const friendly = job.friendlyModel || formatFriendlyModelLabel(job.modelId);
    return `
      <div class="status-row">
        ${icon("loader", 13, "spin")}
        <span class="status-text">Drafting replies · <b>${escapeHtml(friendly)}</b></span>
        <span class="mono muted" id="suggest-elapsed">${escapeHtml(formatDuration(job.elapsedMs))}</span>
        <span class="spacer"></span>
        <button class="btn btn-xs btn-ghost" data-action="suggest-cancel">Cancel</button>
      </div>`;
  }
  const auto = state.autoStatus;
  if (auto?.status === "running") {
    const friendly = auto.friendlyModel || formatFriendlyModelLabel(auto.modelId);
    return `
      <div class="status-row">
        ${icon("loader", 13, "spin")}
        <span class="status-text">Auto-drafting replies · <b>${escapeHtml(friendly)}</b></span>
      </div>`;
  }
  if (state.backendMode === "needs_sidecar") {
    return `
      <div class="banner banner-info">
        ${icon("info", 14)}
        <span class="banner-text">Suggestion service isn’t running yet. Toggle <b>Lazy Prompt</b> off/on in Customizations (or restart Antigravity), then click Recheck.</span>
        <button class="btn btn-xs" data-action="refresh">Recheck</button>
      </div>`;
  }
  if (job?.status === "error" && job.error && job.error !== "Canceled") {
    return `
      <div class="banner banner-error">
        ${icon("alert", 14)}
        <span class="banner-text">${escapeHtml(job.error)}</span>
        <button class="btn btn-xs" data-action="suggest-generate">Retry</button>
      </div>`;
  }
  if (
    auto?.status === "error" &&
    auto.error &&
    auto.updatedAtMs > state.suggestionsUpdatedAtMs
  ) {
    return `
      <div class="banner banner-error">
        ${icon("alert", 14)}
        <span class="banner-text">Auto-suggest failed: ${escapeHtml(auto.error)}</span>
        <button class="btn btn-xs" data-action="suggest-generate">Retry</button>
      </div>`;
  }
  if (
    !state.followActive &&
    !state.hostBoundConversationId &&
    state.boundConversationId &&
    state.activeConversationId &&
    state.activeConversationId !== state.boundConversationId
  ) {
    return `
      <div class="banner banner-info">
        ${icon("pin", 13)}
        <span class="banner-text">Pinned to another chat. Replies won’t switch until unpinned.</span>
        <button class="btn btn-xs" data-action="follow-active">Follow active</button>
      </div>`;
  }
  return "";
}

function updateSuggestStatusDom() {
  const elapsed = document.getElementById("suggest-elapsed");
  if (elapsed && state.activeJob?.status === "running") {
    elapsed.textContent = formatDuration(state.activeJob.elapsedMs);
    return;
  }
  const slot = document.getElementById("suggest-status-slot");
  if (slot) {
    slot.innerHTML = renderSuggestStatusHtml();
    regionCache.delete("suggest-region");
  }
}

function renderSuggestSectionHtml() {
  const isRunning = state.activeJob?.status === "running";
  const isAutoRunning = !isRunning && state.autoStatus?.status === "running";
  const activeTier = normalizeTierClient(state.prefs.tier);
  const canSend = canSendToHost();

  let cardsHtml = "";
  if (isRunning || (isAutoRunning && state.suggestions.length === 0)) {
    cardsHtml = Array.from({ length: 3 })
      .map(
        (_, i) => `
        <div class="skeleton-card" style="animation-delay:${i * 80}ms">
          <div class="sk sk-w40"></div>
          <div class="sk sk-w90"></div>
        </div>`
      )
      .join("");
  } else if (state.suggestions.length > 0) {
    cardsHtml = state.suggestions
      .map((sug, idx) => {
        const isSaved = state.savedSugIds.has(sug.id);
        const fb = state.feedbackById.get(sug.id) || "";
        const id = escapeHtml(sug.id);
        const keyNum = idx < 3 ? idx + 1 : 0;
        const primaryVerb = canSend ? "Click to send" : "Click to copy";
        const keyHint = keyNum
          ? `${primaryVerb} (${keyNum} · ⇧${keyNum} for Edit & send)`
          : primaryVerb;
        const editHint = keyNum ? `Edit & send (⇧${keyNum})` : "Edit & send";
        return `
          <article class="sug-card ${fb ? "is-flash" : ""}" data-sug-index="${idx}">
            <div class="sug-main" role="button" tabindex="0" data-action="sug-send" data-id="${id}" title="${escapeHtml(keyHint)}" aria-label="${escapeHtml(`Send suggestion: ${sug.label}`)}">
              <div class="sug-title-row">
                ${keyNum ? `<kbd class="kbd sug-kbd" aria-hidden="true">${keyNum}</kbd>` : ""}
                <span class="sug-title">${escapeHtml(sug.label)}</span>
                ${fb ? `<span class="flash-chip">${icon("check", 11)}${escapeHtml(fb)}</span>` : ""}
              </div>
              <div class="sug-preview">${escapeHtml(sug.prompt)}</div>
            </div>
            <div class="sug-acts">
              <button class="icon-btn icon-btn-sm" data-action="sug-fill" data-id="${id}" title="${escapeHtml(editHint)}" aria-label="Edit & send">${icon("corner", 13)}</button>
              <button class="icon-btn icon-btn-sm ${isSaved ? "is-saved" : ""}" data-action="sug-save" data-id="${id}" ${isSaved ? "disabled" : ""} title="${isSaved ? "Saved to Saved Prompts" : "Save to Saved Prompts"}" aria-label="${isSaved ? "Saved" : "Save to Saved Prompts"}">
                ${isSaved ? icon("check", 13) : icon("star", 13)}
              </button>
            </div>
          </article>`;
      })
      .join("");
  } else {
    const emptyText = state.session?.hasTranscript
      ? "Click Suggest for 3 context-aware replies, or turn on Auto."
      : "Start a chat or click Suggest for workspace-aware starters.";
    cardsHtml = `
      <div class="sug-empty">
        <span>${emptyText}</span>
      </div>`;
  }

  return `
    <div class="sec-head">
      <div class="sec-title">${icon("sparkles", 14)}<span>Suggested Replies</span></div>
      <div class="sec-actions">
        <label class="toggle" title="Automatically suggest replies whenever an assistant turn finishes">
          <input id="auto-suggest-toggle" type="checkbox" ${state.prefs.autoSuggest ? "checked" : ""} />
          <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
          <span class="toggle-label">Auto</span>
        </label>
        <button class="btn btn-primary btn-xs" data-action="suggest-generate" ${isRunning ? "disabled" : ""} title="Generate reply suggestions">
          ${isRunning ? icon("loader", 12, "spin") : icon("sparkles", 12)}<span>${isRunning ? "Drafting…" : "Suggest"}</span>
        </button>
      </div>
    </div>

    <div class="model-row">
      <div class="seg seg-sm tier-seg" role="radiogroup" aria-label="Suggestion depth">
        ${state.tiers
          .map(
            (t) =>
              `<button type="button" role="radio" aria-checked="${activeTier === t.id}" class="${activeTier === t.id ? "active" : ""}" data-action="set-tier" data-tier="${escapeHtml(t.id)}" title="${escapeHtml(t.description || t.label)}">${escapeHtml(t.label)}</button>`
          )
          .join("")}
      </div>
    </div>

    <div id="suggest-status-slot">${renderSuggestStatusHtml()}</div>
    <div class="list">${cardsHtml}</div>
  `;
}

function getFilteredPrompts() {
  const q = state.search.trim().toLowerCase();
  if (!q) return state.prompts;
  return state.prompts.filter(
    (p) => p.title.toLowerCase().includes(q) || p.prompt.toLowerCase().includes(q)
  );
}

function renderPromptCardHtml(item) {
  const feedback = state.feedbackById.get(item.id) || "";
  const showingInlineInput = state.inputPromptId === item.id;
  const isMenuOpen = state.openMenu?.id === item.id;
  const dragDisabled = Boolean(state.search.trim()) || state.prompts.length <= 1;
  const hasInputVar = item.prompt.includes("{{input}}");
  const canSend = canSendToHost();
  const id = escapeHtml(item.id);
  const preview = item.prompt.replace(/\s+/g, " ").trim() || "(empty prompt)";

  const cardBodyTitle = hasInputVar
    ? canSend
      ? "Click to fill {{input}} and send"
      : "Click to fill {{input}} and copy"
    : canSend
      ? "Click to send"
      : "Click to copy";

  return `
    <article class="card ${feedback ? "is-flash" : ""} ${isMenuOpen ? "is-menu-open" : ""} ${showingInlineInput ? "is-input" : ""}" data-id="${id}">
      <div class="card-row">
        <button type="button" class="card-grip ${dragDisabled ? "is-disabled" : ""}" data-grip-id="${id}" ${dragDisabled ? "disabled" : ""} title="${dragDisabled ? "" : "Drag to reorder"}" aria-label="Drag to reorder" tabindex="-1">${icon("grip", 13)}</button>

        <div class="card-body" role="button" tabindex="0" data-action="item-send" data-id="${id}" title="${escapeHtml(cardBodyTitle)}" aria-label="${escapeHtml(`Send saved prompt: ${item.title}`)}">
          <div class="card-head">
            <span class="card-title">${escapeHtml(item.title)}</span>
            ${hasInputVar ? `<span class="mini-pill">${icon("braces", 10)}input</span>` : ""}
            ${feedback ? `<span class="flash-chip">${icon("check", 11)}${escapeHtml(feedback)}</span>` : ""}
          </div>
          <div class="card-preview">${escapeHtml(preview)}</div>
        </div>

        <div class="card-more-wrap">
          <button type="button" class="icon-btn icon-btn-sm card-more-btn ${isMenuOpen ? "is-open" : ""}" data-action="toggle-item-menu" data-id="${id}" title="More actions" aria-label="${escapeHtml(`More actions for ${item.title}`)}" aria-haspopup="menu" aria-expanded="${isMenuOpen ? "true" : "false"}">${icon("more", 14)}</button>
        </div>
      </div>

      ${
        showingInlineInput
          ? `
        <form class="inline-input" data-form="inline-input" data-id="${id}">
          <label class="input-wrap grow">
            ${icon("braces", 12)}
            <input id="inline-prompt-input" type="text" placeholder="Value for {{input}}…" value="${escapeHtml(state.inputValue)}" autocomplete="off" />
          </label>
          <button type="submit" class="btn btn-primary btn-xs">${icon(canSend ? "send" : "copy", 11)}${canSend ? "Send" : "Copy"}</button>
          <button type="button" class="icon-btn icon-btn-sm" data-action="cancel-inline-input" title="Cancel" aria-label="Cancel">${icon("x", 13)}</button>
        </form>`
          : ""
      }
    </article>`;
}

function renderPromptsListHtml() {
  if (state.loading && state.prompts.length === 0) {
    return Array.from({ length: 3 })
      .map(
        (_, i) => `
        <div class="skeleton-card" style="animation-delay:${i * 80}ms">
          <div class="sk sk-w40"></div>
          <div class="sk sk-w90"></div>
        </div>`
      )
      .join("");
  }

  const filtered = getFilteredPrompts();
  if (filtered.length === 0) {
    if (state.prompts.length === 0) {
      return `
        <div class="empty">
          <div class="empty-title">No saved prompts yet</div>
          <div class="empty-sub">Save your go-to steering prompts for 1-click send or quick edits.</div>
          <div class="row-tight">
            <button class="btn btn-primary btn-xs" data-action="new-item">${icon("plus", 12)}Add prompt</button>
            <button class="btn btn-xs" data-action="reset-defaults">${icon("undo", 12)}Restore defaults</button>
          </div>
        </div>`;
    }
    return `
      <div class="empty">
        <div class="empty-sub">No prompts match “${escapeHtml(state.search.trim())}”.</div>
        <button class="btn btn-xs" data-action="clear-search">Clear search</button>
      </div>`;
  }
  return filtered.map(renderPromptCardHtml).join("");
}

function renderSearchTailHtml() {
  return state.search
    ? `<button class="icon-btn icon-btn-xs" data-action="clear-search" title="Clear" aria-label="Clear">${icon("x", 11)}</button>`
    : `<kbd class="kbd">/</kbd>`;
}

function renderPromptsSectionHtml() {
  const showSearch = state.prompts.length >= 6 || Boolean(state.search) || state.searchOpen;
  return `
    <div class="sec-head">
      <div class="sec-title">${icon("star", 14)}<span>Saved Prompts</span><span class="count">${state.prompts.length}</span></div>
      <div class="sec-actions sec-actions-tight">
        <button class="icon-btn icon-btn-sm" data-action="open-import" title="Import prompts (.json)" aria-label="Import prompts">${icon("upload", 13)}</button>
        <button class="icon-btn icon-btn-sm" data-action="export-prompts" title="Export prompts (.json)" aria-label="Export prompts">${icon("download", 13)}</button>
        <button class="btn btn-xs" data-action="new-item">${icon("plus", 12)}<span>Add</span></button>
      </div>
    </div>
    ${
      showSearch
        ? `<div class="search">
            ${icon("search", 13)}
            <input id="deck-search" type="search" placeholder="Filter saved prompts…" value="${escapeHtml(state.search)}" autocomplete="off" spellcheck="false" aria-label="Filter saved prompts" />
            <span id="deck-search-tail" class="row-tight">${renderSearchTailHtml()}</span>
          </div>`
        : ""
    }
    <div class="list" id="deck-list">${renderPromptsListHtml()}</div>
  `;
}

function renderMenuHtml() {
  const m = state.openMenu;
  if (!m) return "";
  const item = state.prompts.find((p) => p.id === m.id);
  if (!item) {
    state.openMenu = null;
    return "";
  }
  const id = escapeHtml(item.id);
  const posStyle =
    m.placement === "top"
      ? `bottom:${m.bottom}px;right:${m.right}px`
      : `top:${m.top}px;right:${m.right}px`;

  return `
    <div class="menu-popover" role="menu" aria-label="${escapeHtml(`Actions for ${item.title}`)}" data-placement="${m.placement}" data-menu-for="${id}" style="${posStyle}">
      <button type="button" class="menu-item" role="menuitem" data-action="menu-edit-send" data-id="${id}">
        ${icon("corner", 13)}<span>Edit &amp; send</span>
      </button>
      <button type="button" class="menu-item" role="menuitem" data-action="menu-edit-save" data-id="${id}">
        ${icon("pencil", 13)}<span>Edit &amp; save</span>
      </button>
      <div class="menu-sep" role="separator"></div>
      <button type="button" class="menu-item menu-item-danger" role="menuitem" data-action="menu-delete" data-id="${id}">
        ${icon("trash", 13)}<span>Delete</span>
      </button>
    </div>
  `;
}

function renderComposerDockHtml() {
  const showComposer = state.composerOpen || Boolean(state.composerText);
  const showDock = showComposer || Boolean(state.attachedContext);
  if (!showDock) return "";

  const canSend = canSendToHost();
  const canCtx = canUpdateContext();
  const sendControls = canSend
    ? `<kbd class="kbd kbd-hint" title="${IS_MAC ? "Cmd" : "Ctrl"} + Enter to send">${MOD_ENTER}</kbd>
       <button class="btn btn-primary btn-sm" data-action="composer-send" data-needs-text disabled>${icon("send", 13)}Send</button>`
    : `<button class="btn btn-primary btn-sm" data-action="composer-copy" data-needs-text disabled>${icon("copy", 13)}Copy</button>`;

  const ctxPillHtml = state.attachedContext
    ? `<div class="ctx-pill">
         ${icon("paperclip", 12)}
         <span class="ctx-pill-text" title="${escapeHtml(state.attachedContext)}">Context attached: ${escapeHtml(state.attachedContext.replace(/\s+/g, " ").slice(0, 64))}</span>
         <button type="button" class="icon-btn icon-btn-xs" data-action="composer-clear-context" title="Remove attached context" aria-label="Remove attached context">${icon("x", 11)}</button>
       </div>`
    : "";

  const composerHtml = showComposer
    ? `<div class="composer is-open">
        <textarea id="quick-composer-input" rows="1" placeholder="Edit prompt before sending…" aria-label="Edit &amp; send composer"></textarea>
        <div class="composer-bar-wrap">
          <div class="composer-bar">
            <div class="row-tight">
              ${
                canCtx
                  ? `<button class="icon-btn icon-btn-sm" data-action="composer-context" data-needs-text disabled title="Attach to next message context" aria-label="Attach to next message context">${icon("paperclip", 14)}</button>`
                  : ""
              }
              ${
                canSend
                  ? `<button class="icon-btn icon-btn-sm" data-action="composer-copy" data-needs-text disabled title="Copy" aria-label="Copy">${icon("copy", 14)}</button>`
                  : ""
              }
              <button class="icon-btn icon-btn-sm" data-action="composer-clear" title="Close (Esc)" aria-label="Close composer">${icon("x", 14)}</button>
            </div>
            <span class="spacer"></span>
            ${sendControls}
          </div>
        </div>
      </div>`
    : "";

  return `
    <div class="dock">
      ${ctxPillHtml}
      ${composerHtml}
    </div>
  `;
}

function renderModalHtml() {
  if (state.modalKind === "editor" && state.draft) {
    const d = state.draft;

    return `
      <div class="sheet-backdrop" data-action="modal-backdrop">
        <form class="sheet" data-form="item-editor" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
          <header class="sheet-head">
            <span id="sheet-title" class="sheet-title">${state.editorIsNew ? "New saved prompt" : "Edit saved prompt"}</span>
            <button type="button" class="icon-btn icon-btn-sm" data-action="close-modal" title="Close (Esc)" aria-label="Close">${icon("x", 14)}</button>
          </header>
          <div class="sheet-body">
            <div class="field">
              <label for="ed-title">Title</label>
              <input id="ed-title" name="title" class="input" type="text" required placeholder="e.g. Audit uncommitted diff" value="${escapeHtml(d.title)}" autocomplete="off" />
            </div>
            <div class="field">
              <label for="ed-prompt"><span>Prompt</span><span class="hint">Tip: add {{input}} for a fill-in variable</span></label>
              <textarea id="ed-prompt" name="prompt" class="input" rows="5" required placeholder="Enter reusable prompt text…">${escapeHtml(d.prompt)}</textarea>
            </div>
          </div>
          <footer class="sheet-foot">
            <span class="hint keys"><kbd class="kbd">${MOD_ENTER}</kbd> save <kbd class="kbd">esc</kbd> close</span>
            <span class="spacer"></span>
            <button type="button" class="btn btn-sm" data-action="close-modal" ${state.savingModal ? "disabled" : ""}>Cancel</button>
            <button type="submit" class="btn btn-primary btn-sm" ${state.savingModal ? "disabled" : ""}>${state.savingModal ? icon("loader", 13, "spin") : icon("check", 13)}${state.savingModal ? "Saving…" : "Save"}</button>
          </footer>
        </form>
      </div>
    `;
  }

  if (state.modalKind === "import") {
    return `
      <div class="sheet-backdrop" data-action="modal-backdrop">
        <form class="sheet" data-form="import-prompts" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
          <header class="sheet-head">
            <span id="sheet-title" class="sheet-title">Import saved prompts</span>
            <button type="button" class="icon-btn icon-btn-sm" data-action="close-modal" title="Close (Esc)" aria-label="Close">${icon("x", 14)}</button>
          </header>
          <div class="sheet-body">
            <div class="row-tight">
              <button type="button" class="btn btn-xs" data-action="pick-import-file">${icon("file-json", 12)}Choose .json file</button>
              <span class="hint">or paste a Lazy Prompt JSON pack below</span>
            </div>
            <div class="field">
              <label for="import-json-input">JSON prompt pack</label>
              <textarea id="import-json-input" name="json" class="input input-mono" rows="5" required placeholder='{"prompts": [{"title": "Check edge cases", "prompt": "Audit edge cases in touched files."}]}'>${escapeHtml(state.importText)}</textarea>
            </div>
            <div class="field">
              <label>Import mode</label>
              <div class="seg seg-radio" role="radiogroup">
                <label class="seg-opt">
                  <input type="radio" name="mode" value="merge" ${state.importMode === "merge" ? "checked" : ""} />
                  <span>Merge with existing</span>
                </label>
                <label class="seg-opt">
                  <input type="radio" name="mode" value="replace" ${state.importMode === "replace" ? "checked" : ""} />
                  <span>Replace all</span>
                </label>
              </div>
            </div>
          </div>
          <footer class="sheet-foot">
            <span class="hint keys"><kbd class="kbd">${MOD_ENTER}</kbd> import <kbd class="kbd">esc</kbd> close</span>
            <span class="spacer"></span>
            <button type="button" class="btn btn-sm" data-action="close-modal" ${state.savingModal ? "disabled" : ""}>Cancel</button>
            <button type="submit" class="btn btn-primary btn-sm" ${state.savingModal ? "disabled" : ""}>${state.savingModal ? icon("loader", 13, "spin") : icon("upload", 13)}${state.savingModal ? "Importing…" : "Import"}</button>
          </footer>
        </form>
      </div>
    `;
  }

  return "";
}

function markEnterAnimations() {
  const backdrop = document.querySelector(".sheet-backdrop");
  if (backdrop && !state.modalAnimated) {
    state.modalAnimated = true;
    backdrop.classList.add("is-enter");
  }
}

function render() {
  if (!shellMounted) mountShell();
  setRegion("ctx-region", renderTopbarHtml());
  setRegion(
    "err-region",
    state.error
      ? `<div class="banner banner-error">${icon("alert", 14)}<span class="banner-text">${escapeHtml(state.error)}</span><button class="btn btn-xs" data-action="refresh">Retry</button></div>`
      : ""
  );
  setRegion("suggest-region", renderSuggestSectionHtml());
  setRegion("prompts-region", renderPromptsSectionHtml());
  if (setRegion("dock-region", renderComposerDockHtml())) syncComposerDom();
  setRegion("menu-region", renderMenuHtml());
  setRegion("modal-region", renderModalHtml());
  markEnterAnimations();
  updateDockHeightVar();
}

function renderFatalFallback(err) {
  const root = document.getElementById("root");
  if (!root) return;
  const msg = escapeHtml(err?.message || String(err || "Startup failed"));
  root.innerHTML = `
    <main class="content">
      <div class="banner banner-error">
        ${icon("alert", 14)}
        <span class="banner-text">Lazy Prompt couldn’t initialize: ${msg}</span>
        <button class="btn btn-xs" type="button" id="fatal-retry-btn">Retry</button>
      </div>
    </main>
  `;
  document.getElementById("fatal-retry-btn")?.addEventListener("click", () => {
    window.location.reload();
  });
}

// ---------------------------------------------------------------------------
// Pointer-Event Drag-and-Drop Reorder on `.card-grip`
// ---------------------------------------------------------------------------

function finishDrag(ev, canceled = false) {
  if (!dragState) return;
  if (ev && typeof ev.pointerId === "number" && ev.pointerId !== dragState.pointerId) return;

  const ds = dragState;
  dragState = null;

  try {
    ds.grip.releasePointerCapture?.(ds.pointerId);
  } catch {}

  document.body.classList.remove("is-dragging");
  ds.listEl.classList.remove("is-reordering");
  for (const c of ds.cards) {
    c.classList.remove("is-dragging-card");
    c.style.transform = "";
  }
  const dropLine = document.getElementById("drop-line");
  if (dropLine) dropLine.hidden = true;

  if (!ds.started) return;

  suppressClickUntil = Date.now() + 260;
  if (canceled || ds.toIndex === ds.fromIndex) return;

  const nextPrompts = [...state.prompts];
  const curFrom = nextPrompts.findIndex((p) => p.id === ds.id);
  if (curFrom < 0) return;
  const [moved] = nextPrompts.splice(curFrom, 1);
  const boundedTo = Math.max(0, Math.min(nextPrompts.length, ds.toIndex));
  nextPrompts.splice(boundedTo, 0, moved);

  state.prompts = nextPrompts;
  regionCache.delete("prompts-region");
  render();

  void savePromptAction({
    action: "reorder_list",
    orderedIds: nextPrompts.map((p) => p.id),
  });
}

function setupDragReorder(root) {
  root.addEventListener("pointerdown", (ev) => {
    const grip = ev.target.closest?.("[data-grip-id]");
    if (!grip || grip.disabled || grip.classList.contains("is-disabled")) return;
    if (ev.button !== 0) return;
    if (state.search.trim() || state.prompts.length <= 1) return;

    const id = grip.dataset.gripId || "";
    const listEl = document.getElementById("deck-list");
    if (!listEl) return;
    const cards = [...listEl.querySelectorAll(".card[data-id]")];
    const fromIndex = cards.findIndex((c) => c.dataset.id === id);
    if (fromIndex < 0 || cards.length <= 1) return;

    if (state.openMenu) closeItemMenu(true);

    const liveListEl = document.getElementById("deck-list");
    if (!liveListEl) return;
    const liveCards = [...liveListEl.querySelectorAll(".card[data-id]")];
    const liveFrom = liveCards.findIndex((c) => c.dataset.id === id);
    if (liveFrom < 0) return;
    const liveGrip = liveCards[liveFrom].querySelector("[data-grip-id]") || grip;

    ev.preventDefault();
    try {
      liveGrip.setPointerCapture?.(ev.pointerId);
    } catch {}

    const rects = liveCards.map((el) => el.getBoundingClientRect());
    const gap = rects.length > 1 ? Math.max(0, rects[1].top - rects[0].bottom) : 6;
    const shiftPx = rects[liveFrom].height + gap;
    const listRect = liveListEl.getBoundingClientRect();

    dragState = {
      pointerId: ev.pointerId,
      grip: liveGrip,
      listEl: liveListEl,
      cards: liveCards,
      rects,
      gap,
      shiftPx,
      listLeft: listRect.left,
      listWidth: listRect.width,
      id,
      fromIndex: liveFrom,
      toIndex: liveFrom,
      startY: ev.clientY,
      started: false,
    };
  });

  window.addEventListener("pointermove", (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const dy = ev.clientY - dragState.startY;

    if (!dragState.started) {
      if (Math.abs(dy) < 4) return;
      dragState.started = true;
      document.body.classList.add("is-dragging");
      dragState.listEl.classList.add("is-reordering");
      dragState.cards[dragState.fromIndex].classList.add("is-dragging-card");
    }

    ev.preventDefault();
    const { rects, fromIndex, shiftPx, gap, cards } = dragState;
    const draggedCenterY = rects[fromIndex].top + rects[fromIndex].height * 0.5 + dy;

    let toIndex = fromIndex;
    if (dy > 0) {
      for (let i = fromIndex + 1; i < rects.length; i++) {
        if (draggedCenterY > rects[i].top + rects[i].height * 0.5) {
          toIndex = i;
        }
      }
    } else if (dy < 0) {
      for (let i = fromIndex - 1; i >= 0; i--) {
        if (draggedCenterY < rects[i].top + rects[i].height * 0.5) {
          toIndex = i;
        }
      }
    }
    dragState.toIndex = toIndex;

    cards[fromIndex].style.transform = `translateY(${Math.round(dy)}px)`;
    for (let i = 0; i < cards.length; i++) {
      if (i === fromIndex) continue;
      if (fromIndex < toIndex && i > fromIndex && i <= toIndex) {
        cards[i].style.transform = `translateY(${-Math.round(shiftPx)}px)`;
      } else if (toIndex < fromIndex && i >= toIndex && i < fromIndex) {
        cards[i].style.transform = `translateY(${Math.round(shiftPx)}px)`;
      } else {
        cards[i].style.transform = "";
      }
    }

    const dropLine = document.getElementById("drop-line");
    if (dropLine) {
      if (toIndex === fromIndex) {
        dropLine.hidden = true;
      } else {
        const lineY =
          toIndex > fromIndex
            ? rects[toIndex].bottom + gap * 0.5 - 1
            : rects[toIndex].top - gap * 0.5 - 1;
        dropLine.hidden = false;
        dropLine.style.top = `${Math.round(lineY)}px`;
        dropLine.style.left = `${Math.round(dragState.listLeft + 4)}px`;
        dropLine.style.width = `${Math.max(40, Math.round(dragState.listWidth - 8))}px`;
      }
    }
  });

  window.addEventListener("pointerup", (ev) => finishDrag(ev, false));
  window.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
}

// ---------------------------------------------------------------------------
// Events & Keyboard Shortcuts
// ---------------------------------------------------------------------------

function openEditor(item) {
  closeItemMenu(false);
  state.modalKind = "editor";
  state.modalAnimated = false;
  state.editorIsNew = !item;
  state.draft = item
    ? { id: item.id, title: item.title, prompt: item.prompt }
    : { id: "", title: "", prompt: "" };
  render();
  document.getElementById("ed-title")?.focus();
}

function closeModal() {
  state.modalKind = "";
  state.savingModal = false;
  state.draft = null;
  render();
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
}

function checkVisibilityWakeup() {
  const nowHidden = isHiddenPane();
  if (wasHidden && !nowHidden) {
    wasHidden = false;
    void fetchDeckState(false);
  } else {
    wasHidden = nowHidden;
  }
  updateDockHeightVar();
}

function setupEvents() {
  const root = document.getElementById("root");
  const fileInput = document.getElementById("import-file-input");
  if (!root) return;

  setupDragReorder(root);

  window.addEventListener(
    "pointerdown",
    (ev) => {
      if (!state.openMenu) return;
      if (
        ev.target.closest?.(".menu-popover") ||
        ev.target.closest?.('[data-action="toggle-item-menu"]')
      ) {
        return;
      }
      closeItemMenu(true);
    },
    true
  );

  window.addEventListener(
    "scroll",
    () => {
      if (state.openMenu) closeItemMenu(true);
    },
    true
  );

  fileInput?.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      state.importText = text;
      const ta = document.getElementById("import-json-input");
      if (ta) {
        ta.value = text;
        ta.focus();
      }
    } catch {
      showToast("Couldn’t read selected file", "error");
    }
  });

  root.addEventListener("input", (ev) => {
    const target = ev.target;
    if (target.id === "quick-composer-input") {
      state.composerText = target.value;
      syncComposerDom();
      return;
    }
    if (target.id === "inline-prompt-input") {
      state.inputValue = target.value;
      return;
    }
    if (target.id === "import-json-input") {
      state.importText = target.value;
      return;
    }
    if (target.id === "deck-search") {
      state.search = target.value;
      if (state.openMenu) {
        state.openMenu = null;
        setRegion("menu-region", "");
      }
      const tail = document.getElementById("deck-search-tail");
      if (tail) tail.innerHTML = renderSearchTailHtml();
      const list = document.getElementById("deck-list");
      if (list) list.innerHTML = renderPromptsListHtml();
      regionCache.delete("prompts-region");
    }
  });

  root.addEventListener("change", (ev) => {
    const target = ev.target;
    if (target.id === "session-select") {
      if (target.value === "__follow__") {
        setFollowActiveMode({ fetchNow: true, userInitiated: true });
      } else {
        switchBoundConversation(target.value, { fetchNow: true, userInitiated: true });
      }
      return;
    }
    if (target.id === "auto-suggest-toggle") {
      const enabled = Boolean(target.checked);
      void savePrefsPatch({ autoSuggest: enabled });
      showToast(enabled ? "Auto-suggest enabled" : "Auto-suggest paused", "info");
      return;
    }
    if (state.modalKind === "import" && target.name === "mode") {
      state.importMode = target.value === "replace" ? "replace" : "merge";
    }
  });

  window.addEventListener(
    "keydown",
    (ev) => {
      const target = ev.target;
      const mod = ev.metaKey || ev.ctrlKey;
      if (ev.isComposing || ev.keyCode === 229) return;

      if (target?.id === "quick-composer-input" && ev.key === "Enter" && mod) {
        ev.preventDefault();
        if (state.composerText.trim()) {
          if (canSendToHost()) sendComposer();
          else {
            void copyToClipboard(state.composerText).then((ok) =>
              showToast(ok ? "Copied" : "Copy failed", ok ? "ok" : "error")
            );
          }
        }
        return;
      }

      if (state.modalKind && ev.key === "Enter" && mod) {
        const form = document.querySelector(".sheet[data-form]");
        if (form) {
          ev.preventDefault();
          form.requestSubmit();
        }
        return;
      }

      if (state.openMenu && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) {
        const items = [...document.querySelectorAll(".menu-popover .menu-item")];
        if (items.length > 0) {
          ev.preventDefault();
          const cur = items.indexOf(document.activeElement);
          const next =
            ev.key === "ArrowDown"
              ? (cur + 1) % items.length
              : (cur - 1 + items.length) % items.length;
          items[next]?.focus();
          return;
        }
      }

      if (
        !state.modalKind &&
        !state.openMenu &&
        !state.inputPromptId &&
        !mod &&
        !ev.altKey &&
        !isTypingTarget(target) &&
        state.activeJob?.status !== "running" &&
        state.suggestions.length > 0
      ) {
        let slot = -1;
        if (!ev.shiftKey && (ev.key === "1" || ev.key === "2" || ev.key === "3")) {
          slot = Number(ev.key) - 1;
        } else if (ev.shiftKey) {
          if (ev.code === "Digit1" || ev.key === "!") slot = 0;
          else if (ev.code === "Digit2" || ev.key === "@") slot = 1;
          else if (ev.code === "Digit3" || ev.key === "#") slot = 2;
        }
        if (slot >= 0) {
          const sug = state.suggestions[slot];
          if (sug) {
            ev.preventDefault();
            if (ev.shiftKey) {
              fillComposer(sug.prompt, sug.label, sug.id);
            } else {
              void dispatchPromptText(sug.prompt, sug.id);
            }
          }
          return;
        }
      }

      if (
        (ev.key === "Enter" || ev.key === " ") &&
        (target?.classList?.contains("card-body") || target?.classList?.contains("sug-main"))
      ) {
        ev.preventDefault();
        target.click();
        return;
      }

      if (ev.key === "Escape") {
        if (dragState) {
          ev.preventDefault();
          finishDrag(null, true);
        } else if (state.openMenu) {
          ev.preventDefault();
          closeItemMenu(true);
        } else if (state.modalKind) {
          ev.preventDefault();
          closeModal();
        } else if (state.inputPromptId) {
          state.inputPromptId = "";
          render();
        } else if (target?.id === "deck-search" && (state.search || state.searchOpen)) {
          state.search = "";
          state.searchOpen = false;
          render();
        } else if (target?.id === "quick-composer-input" || state.composerOpen) {
          ev.preventDefault();
          closeComposer();
        }
        return;
      }

      if (ev.key === "/" && !mod && !isTypingTarget(target) && !state.modalKind && state.prompts.length > 0) {
        ev.preventDefault();
        if (!document.getElementById("deck-search")) {
          state.searchOpen = true;
          render();
        }
        const search = document.getElementById("deck-search");
        if (search) {
          search.focus();
          search.select();
        }
      }
    },
    true
  );

  root.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const formType = form.dataset.form;

    if (formType === "inline-input") {
      const id = form.dataset.id || "";
      const item = state.prompts.find((p) => p.id === id);
      if (!item) return;
      const val = state.inputValue.trim();
      if (!val) {
        showToast("Enter a value for {{input}}", "info");
        document.getElementById("inline-prompt-input")?.focus();
        return;
      }
      const filled = item.prompt.replaceAll("{{input}}", () => val);
      state.inputPromptId = "";
      state.inputValue = "";
      render();
      void dispatchPromptText(filled, item.id);
      return;
    }

    if (formType === "item-editor" && state.draft) {
      if (state.savingModal) return;
      const fd = new FormData(form);
      const title = String(fd.get("title") || "").trim();
      const prompt = String(fd.get("prompt") || "").trim();
      state.draft = { ...state.draft, title, prompt };
      if (!title) {
        showToast("Title is required", "info");
        document.getElementById("ed-title")?.focus();
        return;
      }
      if (!prompt) {
        showToast("Prompt text is required", "info");
        document.getElementById("ed-prompt")?.focus();
        return;
      }

      const payload = { title, prompt };
      if (state.draft.id) payload.id = state.draft.id;
      const isNew = !state.draft.id;
      state.savingModal = true;
      render();
      void savePromptAction({ action: "upsert", item: payload }).then((res) => {
        state.savingModal = false;
        if (res) {
          closeModal();
          showToast(isNew ? `Added “${title}”` : `Saved “${title}”`);
        } else {
          render();
        }
      });
      return;
    }

    if (formType === "import-prompts") {
      if (state.savingModal) return;
      const fd = new FormData(form);
      const rawJson = String(fd.get("json") || state.importText || "").trim();
      const mode = fd.get("mode") === "replace" ? "replace" : "merge";
      state.importText = rawJson;
      if (!rawJson) {
        showToast("Paste or choose a JSON prompt pack first", "info");
        document.getElementById("import-json-input")?.focus();
        return;
      }
      state.savingModal = true;
      render();
      void savePromptAction({ action: "import", data: rawJson, mode }).then((res) => {
        state.savingModal = false;
        if (res) {
          closeModal();
          const count = Number(res.importedCount) || 0;
          const skipped = Number(res.skippedCount) || 0;
          const suffix = skipped > 0 ? ` (${skipped} skipped: 200 limit)` : "";
          showToast(`Imported ${count} ${count === 1 ? "prompt" : "prompts"}${suffix}`);
        } else {
          render();
        }
      });
    }
  });

  root.addEventListener(
    "click",
    (ev) => {
      if (Date.now() < suppressClickUntil) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    },
    true
  );

  root.addEventListener("click", (ev) => {
    const target = ev.target.closest("[data-action]");
    if (!target || target.disabled) {
      if (state.openMenu && !ev.target.closest?.(".menu-popover")) {
        closeItemMenu(true);
      }
      return;
    }

    const action = target.dataset.action;
    const id = target.dataset.id || "";

    if (
      state.openMenu &&
      action !== "toggle-item-menu" &&
      action !== "menu-edit-send" &&
      action !== "menu-edit-save" &&
      action !== "menu-delete"
    ) {
      closeItemMenu(false);
    }

    if (action === "modal-backdrop") {
      if (ev.target === target) closeModal();
      return;
    }

    switch (action) {
      case "refresh":
        void fetchDeckState(true);
        break;
      case "toggle-pin": {
        if (state.followActive) {
          const targetId = state.session?.conversationId || state.activeConversationId;
          if (targetId) {
            state.followActive = false;
            state.boundConversationId = targetId;
            render();
            showToast("Pinned to this chat", "info");
          }
        } else {
          setFollowActiveMode({ fetchNow: true, userInitiated: true });
          showToast("Following active chat", "info");
        }
        break;
      }
      case "follow-active":
        setFollowActiveMode({ fetchNow: true, userInitiated: true });
        showToast("Following active chat", "info");
        break;
      case "set-tier": {
        const tier = target.dataset.tier;
        if (tier === "fast" || tier === "balanced" || tier === "deep") {
          void savePrefsPatch({ tier });
        }
        break;
      }
      case "suggest-generate":
        void startSuggestFlow();
        break;
      case "suggest-cancel":
        if (state.activeJob?.jobId) {
          const reqEpoch = paneBindingEpoch;
          const cancelId = state.activeJob.jobId;
          void callServer("deck_cancel_job", { jobId: cancelId })
            .then((updated) => {
              if (reqEpoch !== paneBindingEpoch) return;
              state.activeJob = updated;
              stopJobPolling();
              render();
            })
            .catch((err) => showToast(err?.message || "Couldn’t cancel", "error"));
        }
        break;
      case "sug-fill": {
        const sug = state.suggestions.find((s) => s.id === id);
        if (sug) fillComposer(sug.prompt, sug.label, sug.id);
        break;
      }
      case "sug-send": {
        const sug = state.suggestions.find((s) => s.id === id);
        if (sug) void dispatchPromptText(sug.prompt, sug.id);
        break;
      }
      case "sug-save": {
        const sug = state.suggestions.find((s) => s.id === id);
        if (!sug) return;
        state.savedSugIds.add(sug.id);
        render();
        void savePromptAction({
          action: "upsert",
          item: { title: sug.label, prompt: sug.prompt },
        }).then((res) => {
          if (res) {
            showToast(`Saved “${sug.label}”`);
          } else {
            state.savedSugIds.delete(sug.id);
            render();
          }
        });
        break;
      }

      // Saved Prompts + 3-Action Menu + Export / Import
      case "new-item":
        openEditor();
        break;
      case "open-import":
        openImportModal();
        break;
      case "pick-import-file":
        fileInput?.click();
        break;
      case "export-prompts":
        void exportPromptsPack();
        break;
      case "close-modal":
        closeModal();
        break;
      case "clear-search":
        state.search = "";
        state.searchOpen = false;
        render();
        break;
      case "reset-defaults":
        void savePromptAction({ action: "reset_defaults" }).then((res) => {
          if (res) showToast("Restored default prompts");
        });
        break;
      case "item-send": {
        const item = state.prompts.find((p) => p.id === id);
        if (item) sendPromptItem(item);
        break;
      }
      case "toggle-item-menu":
        toggleItemMenu(id, target);
        break;
      case "menu-edit-send": {
        closeItemMenu(false);
        const item = state.prompts.find((p) => p.id === id);
        render();
        if (item) fillComposer(item.prompt, item.title, item.id);
        break;
      }
      case "menu-edit-save": {
        const item = state.prompts.find((p) => p.id === id);
        if (item) openEditor(item);
        else closeItemMenu(true);
        break;
      }
      case "menu-delete":
        closeItemMenu(false);
        deletePromptWithUndo(id);
        break;
      case "undo-delete":
        undoLastDelete();
        break;
      case "cancel-inline-input":
        state.inputPromptId = "";
        render();
        break;

      // Quick Composer
      case "composer-send":
        sendComposer();
        break;
      case "composer-context":
        void attachComposerToContext();
        break;
      case "composer-clear-context":
        void clearAttachedContext();
        break;
      case "composer-copy":
        void copyToClipboard(state.composerText).then((ok) =>
          showToast(ok ? "Copied" : "Copy failed", ok ? "ok" : "error")
        );
        break;
      case "composer-clear":
        closeComposer();
        break;
      default:
        break;
    }
  });

  window.addEventListener("resize", () => {
    if (state.openMenu) closeItemMenu(true);
    checkVisibilityWakeup();
  });
  if (typeof ResizeObserver === "function" && document.documentElement) {
    new ResizeObserver(() => checkVisibilityWakeup()).observe(document.documentElement);
  }
  document.addEventListener("visibilitychange", () => checkVisibilityWakeup());
}

// ---------------------------------------------------------------------------
// MCP App SDK Handshake & Bootstrap
// ---------------------------------------------------------------------------

async function init() {
  setupEvents();
  render();

  // Register SDK notifications BEFORE connect() per MCP Apps spec
  app.ontoolinput = () => {
    if (state.loading) render();
  };

  app.ontoolresult = (result) => {
    const sc = result?.structuredContent;
    if (sc && typeof sc === "object" && Array.isArray(sc.prompts)) {
      receivedInitialToolResult = true;
      applyFullState(sc);
      render();
    } else if (state.connected) {
      void fetchDeckState(false);
    }
  };

  app.ontoolcancelled = () => {
    if (state.loading) {
      void fetchDeckState(false);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostCtx(ctx);
  };

  await app.connect();
  state.connected = true;
  state.hostCaps = app.getHostCapabilities() || {};
  applyHostCtx(app.getHostContext());
  render();

  // If opened without an immediate `ontoolresult` payload, fetch state via `deck_state`
  window.setTimeout(() => {
    if (!receivedInitialToolResult && !initialFetchStarted) {
      void fetchDeckState(false);
    }
  }, 100);

  startSessionPolling();
}

function start() {
  try {
    void init().catch((err) => renderFatalFallback(err));
  } catch (err) {
    renderFatalFallback(err);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}
