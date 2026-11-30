/**
 * Lazy Prompt v1.0.0 — Headless Sidecar Suggestion Bridge (`sidecars/prompt_deck/main.mjs`).
 *
 * Runs with `"has_web_ui": false` (so zero duplicate UI entries appear in the Side Panel `+` menu)
 * and WITHOUT instantiating `SidecarApp` (which requires `ANTIGRAVITY_SIDECAR_WEB_PORT`).
 *
 * Receives `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` natively from the Antigravity
 * Language Server, binds an authenticated `127.0.0.1:0` loopback bridge (`X-Bridge-Token`),
 * writes `{ port, token, pid, hasLsEnv, updatedAt }` (`0600`) to `~/.config/antigravity-prompt-deck/sidecar-bridge.json`,
 * and executes ephemeral `ConversationService` calls (`CreateConversation` -> `GetConversation` ->
 * read reply -> `DeleteConversation` in `finally`) with startup orphan sweep.
 */

import crypto from "node:crypto";
import http from "node:http";
import {
  CONV_ID_RE,
  hasConversationServiceEnv,
  loadPrefs,
  removeSidecarBridgeIfOwned,
  resolveBrainDir,
  resolveDataDir,
  resolveModelForTier,
  runConversationServiceSuggest,
  sweepOrphanEphemeralConversations,
  writeAutoStatus,
  writeLatestSuggestions,
  writeSidecarBridge,
} from "../../server/core.mjs";

const DATA_DIR = resolveDataDir();
const MAX_BODY_BYTES = 1024 * 1024;

const BRIDGE_TOKEN =
  String(process.env.PROMPT_DECK_BRIDGE_TOKEN || "").trim() ||
  crypto.randomBytes(32).toString("hex");
const REQUESTED_PORT = Number.parseInt(process.env.PROMPT_DECK_BRIDGE_PORT || "0", 10) || 0;

// Log boolean env availability only — never log token or address values.
console.log(
  `[sidecar-bridge] startup env check: hasLsAddress=${Boolean(
    process.env.ANTIGRAVITY_LS_ADDRESS
  )} hasCsrfToken=${Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN)}`
);

const inFlightAutoKeys = new Set();

function verifyBridgeToken(req) {
  const provided = String(req.headers["x-bridge-token"] || "");
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(BRIDGE_TOKEN, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

const server = http.createServer((req, res) => {
  if (!verifyBridgeToken(req)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  const url = new URL(req.url || "/", "http://127.0.0.1");

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      hasLsEnv: hasConversationServiceEnv(),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/suggest") {
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        tooLarge = true;
        sendJson(res, 413, { error: "Request body too large" });
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", async () => {
      if (tooLarge) return;
      try {
        let data;
        try {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          data = JSON.parse(bodyText || "{}");
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }

        if (!hasConversationServiceEnv()) {
          sendJson(res, 503, {
            error: "Antigravity Language Server connection variables are unavailable in sidecar.",
          });
          return;
        }

        const prefs = loadPrefs(DATA_DIR);
        const modelId =
          typeof data.modelId === "string" && data.modelId.trim()
            ? data.modelId.trim()
            : resolveModelForTier(data.tier || prefs.tier);
        const promptText = String(data.promptText || "").trim();
        if (!promptText) {
          sendJson(res, 400, { error: "Missing promptText" });
          return;
        }

        const rawConv = String(data.conversationId || "").trim();
        const conversationId = CONV_ID_RE.test(rawConv) ? rawConv : "";
        const sessionKey = typeof data.sessionKey === "string" ? data.sessionKey : "";
        const completedStepIndex =
          typeof data.completedStepIndex === "number" ? data.completedStepIndex : null;
        const brainDir = resolveBrainDir(
          typeof data.transcriptPathHint === "string" ? data.transcriptPathHint : ""
        );
        const isAuto = Boolean(data.auto);
        const isAsync = Boolean(data.async);

        if (isAuto && sessionKey) {
          if (inFlightAutoKeys.has(sessionKey)) {
            sendJson(res, 202, { accepted: true, deduplicated: true });
            return;
          }
          inFlightAutoKeys.add(sessionKey);
        }

        if (isAsync) {
          const jobId = `bg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
          const startedAt = Date.now();
          if (conversationId) {
            writeAutoStatus(DATA_DIR, {
              conversationId,
              status: "running",
              sessionKey,
              modelId,
              startedAt,
            });
          }
          sendJson(res, 202, { accepted: true, jobId });

          (async () => {
            try {
              const suggestions = await runConversationServiceSuggest({
                modelId,
                promptText,
                brainDir,
                dataDir: DATA_DIR,
              });
              writeLatestSuggestions(DATA_DIR, {
                conversationId,
                sessionKey,
                completedStepIndex,
                modelId,
                suggestions,
              });
              if (conversationId) {
                writeAutoStatus(DATA_DIR, {
                  conversationId,
                  status: "done",
                  sessionKey,
                  modelId,
                  startedAt,
                });
              }
            } catch (err) {
              const errMsg = err?.message || String(err);
              console.warn(`[sidecar-bridge] auto-suggest failed: ${errMsg}`);
              if (conversationId) {
                writeAutoStatus(DATA_DIR, {
                  conversationId,
                  status: "error",
                  sessionKey,
                  modelId,
                  error: errMsg,
                  startedAt,
                });
              }
            } finally {
              if (isAuto && sessionKey) inFlightAutoKeys.delete(sessionKey);
            }
          })();
          return;
        }

        const aborter = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) {
            aborter.abort(new Error("Canceled"));
          }
        });

        try {
          const suggestions = await runConversationServiceSuggest({
            modelId,
            promptText,
            brainDir,
            dataDir: DATA_DIR,
            signal: aborter.signal,
          });
          const saved = writeLatestSuggestions(DATA_DIR, {
            conversationId,
            sessionKey,
            completedStepIndex,
            modelId,
            suggestions,
          });
          if (conversationId) {
            writeAutoStatus(DATA_DIR, {
              conversationId,
              status: "done",
              sessionKey,
              modelId,
            });
          }
          sendJson(res, 200, {
            ok: true,
            modelId,
            suggestions,
            latestSuggestions: saved,
          });
        } catch (err) {
          const status = aborter.signal.aborted ? 499 : 500;
          sendJson(res, status, { error: err?.message || String(err) });
        } finally {
          if (isAuto && sessionKey) inFlightAutoKeys.delete(sessionKey);
        }
      } catch (err) {
        sendJson(res, 500, { error: err?.message || String(err) });
      }
    });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(REQUESTED_PORT, "127.0.0.1", () => {
  const addr = server.address();
  const hasLsEnv = hasConversationServiceEnv();
  writeSidecarBridge(DATA_DIR, {
    port: addr.port,
    token: BRIDGE_TOKEN,
    pid: process.pid,
    hasLsEnv,
  });
  console.log(`[sidecar-bridge] listening on 127.0.0.1:${addr.port} (hasLsEnv=${hasLsEnv})`);
  void sweepOrphanEphemeralConversations(DATA_DIR);
});

function shutdown() {
  removeSidecarBridgeIfOwned(DATA_DIR, process.pid);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
