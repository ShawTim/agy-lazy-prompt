#!/usr/bin/env node
/**
 * Lazy Prompt v1.0.0 — Fast Non-Blocking Lifecycle Hook (`server/session-hook.mjs`).
 *
 * Handles flat `SessionStart` and `Stop` events (`hooks.json`):
 * - Completes in <25ms and always returns `{}` on stdout so it never blocks the agent loop.
 * - Enforces all 4 Ephemeral Loop/Race Guards so internal `[PROMPT_DECK_SUGGEST]` runs
 *   NEVER overwrite `active-session.json` or trigger recursive Auto-Suggest:
 *   1. `pendingUntil` launch window (`isPendingEphemeralLaunch`)
 *   2. `[PROMPT_DECK_SUGGEST]` marker in `lastUserInput`
 *   3. `ephemeral-ids.json` ID match (`isEphemeralId`)
 *   4. `transcript.jsonl` head check + never clobbering `active-session.json` on empty `SessionStart`
 * - On `Stop` when `prefs.autoSuggest === true`: triggers a fire-and-forget `202 Accepted`
 *   suggestion run on the Headless Sidecar bridge (or detached `agy` worker fallback),
 *   strictly deduplicated by `sessionKey`.
 */

import fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CONV_ID_RE,
  buildSuggestionPrompt,
  callSidecarBridgeSuggest,
  findAgyBinary,
  getGitContextExcerpt,
  inspectConversationTranscript,
  isEphemeralId,
  isEphemeralPromptText,
  isIgnoredId,
  isPendingEphemeralLaunch,
  isSubagentTranscript,
  loadPrefs,
  probeSidecarBridge,
  readActiveSession,
  readLatestSuggestions,
  recordIgnoredId,
  resolveBrainDir,
  resolveDataDir,
  resolveModelForTier,
  resolveWorkspacePath,
  runAgyCliSuggest,
  transcriptHasEphemeralMarker,
  writeActiveSession,
  writeAutoStatus,
  writeLatestSuggestions,
} from "./core.mjs";

const __filename = fileURLToPath(import.meta.url);

async function runDetachedAgyWorker(encodedArg) {
  const dataDir = resolveDataDir();
  let payload = {};
  const startedAt = Date.now();
  try {
    const raw = typeof encodedArg === "string" && encodedArg.trim() ? encodedArg : await readStdinFast(1500);
    payload = JSON.parse(raw || "{}");
    const agyBin = findAgyBinary();
    if (!agyBin || !payload.promptText) return;
    if (payload.conversationId) {
      writeAutoStatus(dataDir, {
        conversationId: payload.conversationId,
        status: "running",
        sessionKey: payload.sessionKey || "",
        modelId: payload.modelId || "",
        startedAt,
      });
    }
    const suggestions = await runAgyCliSuggest({
      agyBin,
      modelId: payload.modelId,
      promptText: payload.promptText,
      cwd: payload.workspace,
      dataDir,
    });
    writeLatestSuggestions(dataDir, {
      conversationId: payload.conversationId || "",
      sessionKey: payload.sessionKey || "",
      completedStepIndex:
        typeof payload.completedStepIndex === "number" ? payload.completedStepIndex : null,
      modelId: payload.modelId || "",
      suggestions,
    });
    if (payload.conversationId) {
      writeAutoStatus(dataDir, {
        conversationId: payload.conversationId,
        status: "done",
        sessionKey: payload.sessionKey || "",
        modelId: payload.modelId || "",
        startedAt,
      });
    }
  } catch (err) {
    if (payload?.conversationId) {
      writeAutoStatus(dataDir, {
        conversationId: payload.conversationId,
        status: "error",
        sessionKey: payload.sessionKey || "",
        modelId: payload.modelId || "",
        error: err?.message || String(err),
        startedAt,
      });
    }
  }
}

function readStdinFast(maxWaitMs = 250) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let out = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(finish, maxWaitMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (out.length < 256 * 1024) out += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function isEmptyFile(filePath) {
  if (!filePath || typeof filePath !== "string") return true;
  try {
    const stat = fs.statSync(filePath);
    return !stat.isFile() || stat.size === 0;
  } catch {
    return true;
  }
}

async function handleHookStdin() {
  const raw = await readStdinFast();
  if (!raw.trim()) {
    process.stdout.write("{}\n");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const dataDir = resolveDataDir();
  const conversationId = String(payload?.conversationId || "").trim();
  if (!CONV_ID_RE.test(conversationId)) {
    process.stdout.write("{}\n");
    return;
  }

  const hookEventName = String(payload?.hookEventName || "").trim();
  const lastUserInput = String(payload?.lastUserInput || "");
  const transcriptPath = String(payload?.transcriptPath || "").trim();
  const workspacePaths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  const cwd = String(payload?.cwd || "").trim();
  const terminationReason = String(payload?.terminationReason || "").trim();

  // Guard 2: explicit ephemeral marker prefix at start of lastUserInput
  // NOTE: record only in `ignored-ids.json` (NEVER `ephemeral-ids.json`, so hooks can never trigger DeleteConversation)
  if (isEphemeralPromptText(lastUserInput)) {
    recordIgnoredId(dataDir, conversationId);
    process.stdout.write("{}\n");
    return;
  }

  // Guard 3: conversationId already known to be ephemeral (owned by CreateConversation) or hook-ignored
  if (isEphemeralId(dataDir, conversationId) || isIgnoredId(dataDir, conversationId)) {
    process.stdout.write("{}\n");
    return;
  }

  // Guard 1: pending CreateConversation / agy launch window on SessionStart
  if (hookEventName === "SessionStart" && isPendingEphemeralLaunch(dataDir)) {
    process.stdout.write("{}\n");
    return;
  }

  const brainDir = resolveBrainDir(transcriptPath);

  // Guard 4a: conversation's FIRST USER_INPUT starts with [PROMPT_DECK_SUGGEST]
  if (transcriptHasEphemeralMarker(transcriptPath, brainDir, conversationId)) {
    recordIgnoredId(dataDir, conversationId);
    process.stdout.write("{}\n");
    return;
  }

  // Guard 4c: skip background subagents / system workers (step 0 is SYSTEM_MESSAGE with no USER_INPUT).
  // Provisional skip only (do NOT permanently record in ignored-ids.json in case a chat later gets USER_INPUT).
  if (!lastUserInput.trim() && isSubagentTranscript(transcriptPath, brainDir, conversationId)) {
    process.stdout.write("{}\n");
    return;
  }

  // Guard 4b: never clobber an existing active-session.json on an empty SessionStart
  // (where neither lastUserInput nor a non-empty transcript exists yet)
  if (hookEventName === "SessionStart" && !lastUserInput.trim() && isEmptyFile(transcriptPath)) {
    const existingSession = readActiveSession(dataDir);
    if (existingSession?.conversationId && existingSession.conversationId !== conversationId) {
      process.stdout.write("{}\n");
      return;
    }
  }

  const activeRecord = writeActiveSession(dataDir, {
    conversationId,
    workspacePaths,
    transcriptPath,
    cwd,
    lastUserInput,
    hookEventName,
  });

  // Trigger non-blocking Auto-Suggest on normal turn completion (`Stop`)
  if (
    hookEventName === "Stop" &&
    terminationReason !== "USER_CANCELED" &&
    terminationReason !== "ERROR"
  ) {
    const prefs = loadPrefs(dataDir);
    if (prefs.autoSuggest) {
      const tr = inspectConversationTranscript(
        brainDir,
        conversationId,
        dataDir,
        8,
        transcriptPath
      );
      if (!tr.isEphemeral) {
        const sessionKey = tr.sessionKey || `${conversationId}:stop`;
        const cached = readLatestSuggestions(dataDir, conversationId);
        const alreadyDone =
          cached && cached.sessionKey === sessionKey && cached.suggestions.length > 0;

        if (!alreadyDone) {
          const modelId = resolveModelForTier(prefs.tier);
          const workspace = await resolveWorkspacePath(workspacePaths, activeRecord);
          const gitExcerpt = await Promise.race([
            getGitContextExcerpt(workspace),
            new Promise((r) => setTimeout(() => r(""), 280)),
          ]);
          const promptText = buildSuggestionPrompt({
            turns: tr.turns,
            lastUserInput: tr.lastUserInput || activeRecord?.lastUserInput || "",
            gitExcerpt,
            workspace,
          });

          const { ready: sidecarReady, bridge } = await probeSidecarBridge(dataDir, 250);
          if (sidecarReady && bridge) {
            await callSidecarBridgeSuggest(dataDir, {
              modelId,
              promptText,
              conversationId,
              sessionKey,
              completedStepIndex: tr.completedStepIndex,
              transcriptPathHint: transcriptPath,
              auto: true,
              async: true,
              bridge,
              signal: AbortSignal.timeout(800),
            }).catch((err) => {
              writeAutoStatus(dataDir, {
                conversationId,
                status: "error",
                sessionKey,
                modelId,
                error: err?.message || "Failed to dispatch auto-suggest to sidecar.",
              });
            });
          } else if (findAgyBinary()) {
            const workerPayload = JSON.stringify({
              conversationId,
              sessionKey,
              completedStepIndex: tr.completedStepIndex,
              modelId,
              workspace,
              promptText,
            });
            const child = spawn(process.execPath, [__filename, "--bg-agy"], {
              detached: true,
              stdio: ["pipe", "ignore", "ignore"],
              windowsHide: true,
              env: process.env,
            });
            child.stdin?.on("error", () => {});
            child.stdin?.end(workerPayload);
            child.unref();
          }
        }
      }
    }
  }

  process.stdout.write("{}\n");
}

if (process.argv[2] === "--bg-agy") {
  runDetachedAgyWorker(process.argv[3]).finally(() => process.exit(0));
} else {
  handleHookStdin()
    .catch(() => {
      try {
        process.stdout.write("{}\n");
      } catch {}
    })
    .finally(() => process.exit(0));
}
