#!/usr/bin/env node
/**
 * Lazy Prompt v1.0.0 — Zero-Dependency MCP App Server (`server/mcp-server.mjs`).
 *
 * Implements JSON-RPC 2.0 over stdio (Node >= 22, 0 runtime npm dependencies):
 * - Exposes ONLY 1 model-visible tool (`open_prompt_deck`) with `aux_pane` & `global`
 *   entrypoints pointing at `ui://prompt-deck/app.html` (`text/html;profile=mcp-app`).
 * - Exposes 6 app-only tools (`_meta: { ui: { visibility: ["app"] } }`):
 *   `deck_state`, `deck_prompts`, `deck_prefs`, `deck_suggest_start`, `deck_job`, `deck_cancel_job`.
 * - Dispatches suggestion runs through the Headless Sidecar loopback bridge
 *   (`ConversationService` + `DeleteConversation` in `finally`), with optional `agy` CLI
 *   fallback and ZERO sidebar-polluting `host_new_chat` fallback.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONV_ID_RE,
  PLUGIN_VERSION,
  SUGGEST_TIERS,
  buildSuggestionPrompt,
  callSidecarBridgeSuggest,
  detectBackendMode,
  findAgyBinary,
  formatFriendlyModelLabel,
  getGitContextExcerpt,
  getGitSummary,
  inspectConversationTranscript,
  listRecentSessions,
  loadPrefs,
  loadPrompts,
  mutatePrompts,
  readActiveSession,
  readAutoStatus,
  readLatestSuggestions,
  readSessionRecord,
  resolveBrainDir,
  resolveDataDir,
  resolveModelForTier,
  resolveWorkspacePath,
  runAgyCliSuggest,
  savePrefs,
  writeAutoStatus,
  writeLatestSuggestions,
} from "./core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_URI = "ui://prompt-deck/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const SUPPORTED_PROTOCOLS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

function getAppHtmlPath() {
  const override = String(process.env.PROMPT_DECK_APP_HTML || "").trim();
  if (override) return path.resolve(override);
  return path.resolve(__dirname, "../ui/dist/app.html");
}

function readAppHtml() {
  const filePath = getAppHtmlPath();
  return fs.readFileSync(filePath, "utf8");
}

// ---------------------------------------------------------------------------
// Async Suggestion Jobs (`deck_suggest_start` / `deck_job` / `deck_cancel_job`)
// ---------------------------------------------------------------------------

const jobs = new Map();
const jobAborts = new Map();

function serializeJob(job) {
  if (!job) return null;
  const end = job.finishedAt ?? Date.now();
  return {
    jobId: job.jobId,
    conversationId: job.conversationId || "",
    modelId: job.modelId,
    friendlyModel: formatFriendlyModelLabel(job.modelId),
    backendMode: job.backendMode || "sidecar_bridge",
    sessionKey: job.sessionKey || "",
    completedStepIndex: job.completedStepIndex ?? null,
    status: job.status,
    suggestions: Array.isArray(job.suggestions) ? job.suggestions : [],
    error: job.error || "",
    elapsedMs: Math.max(0, end - job.startedAt),
  };
}

function getRunningJobForConversation(conversationId = "") {
  const target = String(conversationId || "").trim();
  let latest = null;
  for (const job of jobs.values()) {
    if (job.status !== "running") continue;
    if ((job.conversationId || "") !== target) continue;
    if (!latest || job.startedAt > latest.startedAt) latest = job;
  }
  return latest;
}

function pruneJobs() {
  if (jobs.size <= 24) return;
  const sorted = [...jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
  for (const j of sorted) {
    if (jobs.size <= 16) break;
    if (j.status !== "running") jobs.delete(j.jobId);
  }
}

function cancelJobById(jobId) {
  const job = jobs.get(String(jobId || "").trim());
  if (!job) return { status: "not_found", jobId: String(jobId || "") };
  if (job.status === "running") {
    job.status = "error";
    job.error = "Canceled";
    job.finishedAt = Date.now();
    const aborter = jobAborts.get(job.jobId);
    if (aborter) {
      aborter.abort(new Error("Canceled"));
      jobAborts.delete(job.jobId);
    }
  }
  return serializeJob(job);
}

async function buildDeckSnapshot(args = {}) {
  const dataDir = resolveDataDir();
  const prompts = loadPrompts(dataDir);
  const prefs = loadPrefs(dataDir);
  const activeSession = readActiveSession(dataDir);
  const explicitConv =
    typeof args?.conversationId === "string" && CONV_ID_RE.test(args.conversationId.trim())
      ? args.conversationId.trim()
      : "";
  const sessionRecord = explicitConv ? readSessionRecord(dataDir, explicitConv) : activeSession;
  const conversationId = explicitConv || sessionRecord?.conversationId || "";
  const transcriptHint = sessionRecord?.transcriptPath || "";

  const brainDir = resolveBrainDir(transcriptHint);
  const workspace = sessionRecord
    ? await resolveWorkspacePath("", sessionRecord)
    : explicitConv
      ? ""
      : await resolveWorkspacePath("", null);
  const gitSummary = workspace ? await getGitSummary(workspace) : { isGitRepo: false, branch: "", changedCount: 0 };
  const transcript = inspectConversationTranscript(
    brainDir,
    conversationId,
    dataDir,
    8,
    transcriptHint
  );
  const backendMode = await detectBackendMode(dataDir);
  const latestSuggestions = readLatestSuggestions(dataDir, conversationId);
  const autoStatus = readAutoStatus(dataDir, conversationId);
  const activeJob = serializeJob(getRunningJobForConversation(conversationId));
  const recentSessions = listRecentSessions(dataDir, 10);

  return {
    prompts,
    prefs,
    tiers: SUGGEST_TIERS,
    backendMode,
    workspace,
    workspaceName: workspace ? path.basename(workspace) : "",
    gitSummary,
    activeConversationId: activeSession?.conversationId || "",
    recentSessions,
    session: {
      hasSession: Boolean(conversationId) && (transcript.hasTranscript || Boolean(sessionRecord)),
      conversationId,
      sessionKey: transcript.sessionKey || (conversationId ? `${conversationId}:init` : ""),
      hasTranscript: transcript.hasTranscript,
      turnCompleted: transcript.turnCompleted,
      completedStepIndex: transcript.completedStepIndex,
      lastUserInput: transcript.lastUserInput || sessionRecord?.lastUserInput || "",
      lastAssistantReply: transcript.lastAssistantReply,
      recentTurnCount: transcript.recentTurnCount,
    },
    latestSuggestions,
    autoStatus,
    activeJob,
  };
}

async function startSuggestJob(args = {}) {
  const dataDir = resolveDataDir();
  const explicitConv =
    typeof args?.conversationId === "string" && CONV_ID_RE.test(args.conversationId.trim())
      ? args.conversationId.trim()
      : "";
  const sessionRecord = explicitConv
    ? readSessionRecord(dataDir, explicitConv)
    : readActiveSession(dataDir);
  const conversationId = explicitConv || sessionRecord?.conversationId || "";

  const existingRunning = getRunningJobForConversation(conversationId);
  if (existingRunning) {
    return serializeJob(existingRunning);
  }

  // Reserve the running job slot synchronously BEFORE any `await` so concurrent manual starts
  // for the same conversation never spawn overlapping suggestion runs.
  const prefs = loadPrefs(dataDir);
  const modelId = resolveModelForTier(args?.tier || prefs.tier);
  const jobId = `sug-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const job = {
    jobId,
    conversationId,
    modelId,
    backendMode: "sidecar_bridge",
    sessionKey: conversationId ? `${conversationId}:manual` : "",
    completedStepIndex: null,
    status: "running",
    suggestions: [],
    error: "",
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(jobId, job);
  pruneJobs();

  const aborter = new AbortController();
  jobAborts.set(jobId, aborter);

  let backendMode;
  try {
    backendMode = await detectBackendMode(dataDir);
  } catch (err) {
    jobs.delete(jobId);
    jobAborts.delete(jobId);
    throw err;
  }

  if (job.status !== "running") {
    return serializeJob(job);
  }

  if (backendMode === "needs_sidecar") {
    jobs.delete(jobId);
    jobAborts.delete(jobId);
    return {
      status: "needs_sidecar",
      backendMode: "needs_sidecar",
      error:
        "Background suggestion service is not running yet. Toggle Lazy Prompt off and back on in Customizations (or restart Antigravity), then retry.",
    };
  }

  job.backendMode = backendMode;

  const transcriptHint = sessionRecord?.transcriptPath || "";
  const brainDir = resolveBrainDir(transcriptHint);
  const workspace = sessionRecord
    ? await resolveWorkspacePath("", sessionRecord)
    : explicitConv
      ? ""
      : await resolveWorkspacePath("", null);
  const transcript = inspectConversationTranscript(
    brainDir,
    conversationId,
    dataDir,
    8,
    transcriptHint
  );
  const gitExcerpt = workspace ? await getGitContextExcerpt(workspace) : "";

  if (job.status !== "running") {
    return serializeJob(job);
  }

  job.sessionKey = transcript.sessionKey || (conversationId ? `${conversationId}:manual` : "");
  job.completedStepIndex = transcript.completedStepIndex;

  const promptText = buildSuggestionPrompt({
    turns: transcript.turns,
    lastUserInput: transcript.lastUserInput || sessionRecord?.lastUserInput || "",
    gitExcerpt,
    workspace,
  });

  (async () => {
    try {
      let suggestions = [];
      if (backendMode === "sidecar_bridge") {
        const res = await callSidecarBridgeSuggest(dataDir, {
          modelId,
          promptText,
          conversationId,
          sessionKey: job.sessionKey,
          completedStepIndex: job.completedStepIndex,
          transcriptPathHint: transcriptHint,
          auto: false,
          async: false,
          signal: aborter.signal,
        });
        suggestions = Array.isArray(res?.suggestions) ? res.suggestions : [];
      } else {
        const agyBin = findAgyBinary();
        suggestions = await runAgyCliSuggest({
          agyBin,
          modelId,
          promptText,
          cwd: workspace,
          dataDir,
          signal: aborter.signal,
        });
        writeLatestSuggestions(dataDir, {
          conversationId,
          sessionKey: job.sessionKey,
          completedStepIndex: job.completedStepIndex,
          modelId,
          suggestions,
        });
        if (conversationId) {
          writeAutoStatus(dataDir, {
            conversationId,
            status: "done",
            sessionKey: job.sessionKey,
            modelId,
          });
        }
      }

      if (job.status !== "running") return;
      job.suggestions = suggestions;
      job.status = "done";
      job.finishedAt = Date.now();
    } catch (err) {
      if (job.status !== "running") return;
      job.status = "error";
      job.error = err?.message || String(err);
      job.finishedAt = Date.now();
    } finally {
      jobAborts.delete(jobId);
    }
  })();

  return serializeJob(job);
}

// ---------------------------------------------------------------------------
// Tool Definitions (1 Model-Visible Entry Tool + 6 App-Only Tools)
// ---------------------------------------------------------------------------

const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
};

const TOOLS = [
  {
    name: "open_prompt_deck",
    title: "Lazy Prompt",
    description:
      "Open Lazy Prompt in the side pane for phase-aware AI reply suggestions, 1-click saved prompts, and the Quick Composer.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Lazy Prompt" },
          { type: "global", title: "Lazy Prompt" },
        ],
      },
    },
  },
  {
    name: "deck_state",
    title: "Lazy Prompt State",
    description: "Read current Lazy Prompt state, saved prompts, session status, and suggestions.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: "deck_prompts",
    title: "Lazy Prompt Saved Prompts",
    description: "Create, update, delete, drag-reorder, import, or export saved prompts.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        id: { type: "string" },
        insertAt: { type: "number" },
        toIndex: { type: "number" },
        direction: { type: "string" },
        orderedIds: { type: "array", items: { type: "string" } },
        item: { type: "object" },
        mode: { type: "string" },
        data: {},
      },
      required: ["action"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "deck_prefs",
    title: "Lazy Prompt Preferences",
    description: "Update suggestion tier (fast/balanced/deep) or Auto-Suggest preference.",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "string" },
        autoSuggest: { type: "boolean" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "deck_suggest_start",
    title: "Start Lazy Prompt Suggestions",
    description: "Start an ephemeral phase-aware reply suggestion job.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        tier: { type: "string" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "deck_job",
    title: "Poll Lazy Prompt Suggestion Job",
    description: "Poll the status of a running reply suggestion job.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
      },
      required: ["jobId"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: "deck_cancel_job",
    title: "Cancel Lazy Prompt Suggestion Job",
    description: "Cancel an in-flight reply suggestion job and clean up its ephemeral session.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
      },
      required: ["jobId"],
    },
    _meta: APP_ONLY_META,
  },
];

function toolSuccess(structuredContent, textSummary = "ok") {
  return {
    content: [{ type: "text", text: textSummary }],
    structuredContent,
  };
}

function toolError(message) {
  return {
    isError: true,
    content: [{ type: "text", text: String(message || "Tool error") }],
    structuredContent: { error: String(message || "Tool error") },
  };
}

async function handleCallTool(name, args = {}) {
  const dataDir = resolveDataDir();

  switch (name) {
    case "open_prompt_deck": {
      // Keep the model-visible trajectory result minimal; the UI fetches full state
      // via the app-only `deck_state` tool after connecting.
      return toolSuccess({ ok: true, opened: true }, "Opened Lazy Prompt in the side pane.");
    }
    case "deck_state": {
      const snap = await buildDeckSnapshot(args);
      return toolSuccess(snap);
    }
    case "deck_prompts": {
      const result = mutatePrompts(dataDir, args);
      return toolSuccess(result);
    }
    case "deck_prefs": {
      const prefs = savePrefs(dataDir, args);
      return toolSuccess({ prefs });
    }
    case "deck_suggest_start": {
      const job = await startSuggestJob(args);
      return toolSuccess(job);
    }
    case "deck_job": {
      const jobId = String(args?.jobId || "").trim();
      const job = jobs.get(jobId);
      if (!job) return toolSuccess({ status: "not_found", jobId });
      return toolSuccess(serializeJob(job));
    }
    case "deck_cancel_job": {
      const canceled = cancelJobById(args?.jobId);
      return toolSuccess(canceled);
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Stdio Dispatcher (Newline-Delimited + Content-Length Compatible)
// ---------------------------------------------------------------------------

let useContentLengthFraming = false;

function writeRpcMessage(obj) {
  const json = JSON.stringify(obj);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id, result) {
  writeRpcMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeRpcMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message: String(message || "Internal error") },
  });
}

async function dispatchRpc(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

  // Notifications carry no `id`
  if (msg.id === undefined || msg.id === null) {
    return;
  }

  const { id, method, params } = msg;

  try {
    switch (method) {
      case "initialize": {
        const requested = String(params?.protocolVersion || "");
        const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : "2025-03-26";
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: "prompt-deck",
            version: PLUGIN_VERSION,
          },
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case "tools/call": {
        const toolName = String(params?.name || "");
        const toolArgs =
          params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        try {
          const result = await handleCallTool(toolName, toolArgs);
          sendResult(id, result);
        } catch (err) {
          if (err?.code === -32602) {
            sendError(id, -32602, err.message);
          } else {
            sendResult(id, toolError(err?.message || String(err)));
          }
        }
        return;
      }
      case "resources/list": {
        sendResult(id, {
          resources: [
            {
              uri: APP_URI,
              name: "Lazy Prompt",
              description: "Lazy Prompt interactive Side Pane UI",
              mimeType: APP_MIME,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }
      case "resources/templates/list": {
        sendResult(id, { resourceTemplates: [] });
        return;
      }
      case "resources/read": {
        const uri = String(params?.uri || "");
        if (uri !== APP_URI) {
          sendError(id, -32602, `Resource not found: ${uri}`);
          return;
        }
        const html = readAppHtml();
        sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

let rawBuffer = Buffer.alloc(0);

function drainStdioBuffer() {
  while (rawBuffer.length > 0) {
    // Support optional LSP-style Content-Length headers if used by a client
    const headerPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString("ascii");
    if (/^Content-Length:/i.test(headerPreview)) {
      useContentLengthFraming = true;
      const sepIdx = rawBuffer.indexOf("\r\n\r\n");
      if (sepIdx < 0) return;
      const headerStr = rawBuffer.subarray(0, sepIdx).toString("ascii");
      const match = headerStr.match(/Content-Length:\s*(\d+)/i);
      const len = match ? Number.parseInt(match[1], 10) : 0;
      const total = sepIdx + 4 + len;
      if (rawBuffer.length < total) return;
      const bodyStr = rawBuffer.subarray(sepIdx + 4, total).toString("utf8");
      rawBuffer = rawBuffer.subarray(total);
      try {
        void dispatchRpc(JSON.parse(bodyStr));
      } catch {}
      continue;
    }

    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx < 0) return;
    const line = rawBuffer.subarray(0, nlIdx).toString("utf8").trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      void dispatchRpc(JSON.parse(line));
    } catch {}
  }
}

process.stdin.on("data", (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainStdioBuffer();
});

process.stdin.on("end", () => {
  process.exit(0);
});
