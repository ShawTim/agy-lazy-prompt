#!/usr/bin/env node
/**
 * End-to-end automated test suite for Lazy Prompt v1.0.0 (Hybrid MCP App + Headless Sidecar):
 * 1. Manifests, bundle invariants (`ui/dist/app.html` < 500 KB, 0 external URLs, 0 `localStorage`),
 *    zero runtime `dependencies`, headless `sidecar.json` (`has_web_ui: false`, no `ui_config`).
 * 2. Speed/depth tiers (`fast` -> `flash_lite`, `balanced` -> `flash`, `deep` -> `pro`),
 *    reply languages, legacy prefs migration, corrupt prompts.json protection & parser safety.
 * 3. Headless Sidecar bridge (`sidecars/prompt_deck/main.mjs`) + mock `ConversationService`:
 *    - Startup orphan sweep of `ephemeral-ids.json` -> `DeleteConversation`
 *    - `sidecar-bridge.json` (`0600`) + `X-Bridge-Token` constant-time auth (`401` without token)
 * 4. Lifecycle Hook (`server/session-hook.mjs`):
 *    - `SessionStart` + `Stop` (`0600` `active-session.json`)
 *    - All 4 Ephemeral Loop/Race Guards (`pendingUntil` window, `[PROMPT_DECK_SUGGEST]` marker,
 *      `ephemeral-ids.json` match, transcript head marker + empty `SessionStart` anti-clobber)
 *    - Non-blocking `Stop` Auto-Suggest via Headless Sidecar (`202 Accepted`) + strict deduplication
 * 5. MCP Stdio Server (`server/mcp-server.mjs`):
 *    - ONLY 1 model-visible tool (`open_prompt_deck` with `aux_pane` + `global` entrypoints)
 *    - 6 app-only tools (`visibility: ["app"]`): `deck_state`, `deck_prompts` (CRUD, `reorder_list`,
 *      `move`, `insertAt` Undo restore, Export & Import JSON), `deck_prefs`, `deck_suggest_start`,
 *      `deck_job`, `deck_cancel_job`
 *    - Guaranteed `DeleteConversation` on success, model error, AND user cancel (`deck_cancel_job`)
 *    - `needs_sidecar` status (zero host chats created!) + optional `agy` CLI fallback verification
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  EPHEMERAL_CONVERSATION_TAG,
  EPHEMERAL_CONVERSATION_TITLE,
  EPHEMERAL_MARKER,
  MAX_SAVED_PROMPTS,
  PLUGIN_VERSION,
  SUGGEST_TIERS,
  buildSuggestionPrompt,
  inspectConversationTranscript,
  isIgnoredId,
  listEphemeralIds,
  loadPrompts,
  markPendingEphemeralLaunch,
  clearPendingEphemeralLaunch,
  mutatePrompts,
  normalizePrefs,
  parseSuggestions,
  readActiveSession,
  readAutoStatus,
  readLatestSuggestions,
  readSessionRecord,
  resolveModelForTier,
  writeLatestSuggestions,
} from "../server/core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const SIDECAR_DIR = path.join(ROOT, "sidecars/prompt_deck");
const SIDECAR_MAIN = path.join(SIDECAR_DIR, "main.mjs");
const MCP_SERVER_PATH = path.join(ROOT, "server/mcp-server.mjs");
const HOOK_PATH = path.join(ROOT, "server/session-hook.mjs");
const APP_HTML_PATH = path.join(ROOT, "ui/dist/app.html");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function startMockConversationService(brainDir, onDuringCreate = null) {
  return new Promise((resolve) => {
    const calls = { create: [], get: [], delete: [] };
    const mode = { behavior: "normal" }; // "normal" | "empty_reply" | "hang"

    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        const parsed = JSON.parse(body || "{}");
        assert.equal(req.headers["connect-protocol-version"], "1");
        assert.equal(req.headers["x-antigravity-csrf-token"], "mock-csrf-token");

        if (req.url === "/product.v1.ConversationService/CreateConversation") {
          const convId = `ephem-${Date.now()}-${calls.create.length}`;
          const snapBehavior = mode.behavior;
          calls.create.push({ convId, body: parsed, behavior: snapBehavior, polls: 0 });

          if (typeof onDuringCreate === "function") {
            await onDuringCreate(convId, parsed);
          }

          if (snapBehavior === "normal") {
            const logDir = path.join(brainDir, convId, ".system_generated", "logs");
            fs.mkdirSync(logDir, { recursive: true });
            const replyJson = JSON.stringify([
              {
                label: "Run targeted tests",
                prompt: "Run npm test and verify all assertions pass without regressions.",
              },
              {
                label: "Probe edge cases",
                prompt: "Audit server/core.mjs for race conditions or path edge cases.",
              },
              {
                label: "Draft commit message",
                prompt: "Check git diff HEAD and draft a concise conventional commit message.",
              },
            ]);
            const lines = [
              JSON.stringify({
                type: "USER_INPUT",
                status: "DONE",
                content: parsed.prompt?.[0]?.text || "",
              }),
              JSON.stringify({
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: replyJson,
              }),
            ];
            fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.join("\n") + "\n", "utf8");
          } else if (snapBehavior === "empty_reply") {
            const logDir = path.join(brainDir, convId, ".system_generated", "logs");
            fs.mkdirSync(logDir, { recursive: true });
            fs.writeFileSync(
              path.join(logDir, "transcript.jsonl"),
              JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "test" }) + "\n",
              "utf8"
            );
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: convId } }));
          return;
        }

        if (req.url === "/product.v1.ConversationService/GetConversation") {
          calls.get.push(parsed.conversationId);
          const created = calls.create.find((c) => c.convId === parsed.conversationId);
          if (created) created.polls++;
          const isHang = created?.behavior === "hang";
          const runState =
            !isHang && (created?.polls || 1) >= 1 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING";

          let metadata = {};
          let annotations = {};
          if (created) {
            metadata = {
              tags: Array.isArray(created.body?.tags) ? created.body.tags : [],
              projectId: created.body?.projectId || "outside-of-project",
            };
            annotations = { title: created.body?.title || "" };
          } else if (parsed.conversationId === "orphan-crash-999") {
            metadata = {
              tags: [EPHEMERAL_CONVERSATION_TAG],
              projectId: "outside-of-project",
            };
            annotations = { title: EPHEMERAL_CONVERSATION_TITLE };
          } else if (parsed.conversationId === "user-real-conv-777") {
            metadata = { projectId: "user-proj-1", tags: [] };
            annotations = { title: "Real User Project Chat" };
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: parsed.conversationId,
              metadata,
              annotations,
              state: { runState },
            })
          );
          return;
        }

        if (req.url === "/product.v1.ConversationService/UpdateConversation") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: parsed.conversationId, annotations: parsed.annotations || {} }));
          return;
        }

        if (req.url === "/product.v1.ConversationService/DeleteConversation") {
          calls.delete.push(parsed.conversationId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
          return;
        }

        res.writeHead(404);
        res.end("not found");
      });
    });

    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        address: `127.0.0.1:${server.address().port}`,
        calls,
        mode,
      });
    });
  });
}

function spawnHeadlessSidecar(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SIDECAR_MAIN], {
      cwd: SIDECAR_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });

    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c.toString("utf8")));

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      reject(new Error(`Timed out waiting for headless sidecar. stderr: ${stderr}`));
    }, 6000);

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const m = line.match(/\[sidecar-bridge\] listening on 127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({
          child,
          port: Number(m[1]),
          async stop() {
            await new Promise((done) => {
              child.once("exit", () => done());
              child.kill("SIGTERM");
              setTimeout(() => {
                try {
                  child.kill("SIGKILL");
                } catch {}
                done();
              }, 1500).unref();
            });
          },
        });
      }
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Headless sidecar exited early (${code}). stderr: ${stderr}`));
    });
  });
}

class McpStdioClient {
  constructor(env) {
    this.child = spawn(process.execPath, [MCP_SERVER_PATH], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    this.nextId = 1;
    this.pending = new Map();
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async callTool(name, args = {}) {
    return await this.request("tools/call", { name, arguments: args });
  }

  async close() {
    await new Promise((done) => {
      this.child.once("exit", () => done());
      this.child.stdin.end();
      setTimeout(() => {
        try {
          this.child.kill("SIGTERM");
        } catch {}
        done();
      }, 1000).unref();
    });
  }
}

function runHookSync(payload, env) {
  const res = spawnSync(process.execPath, [HOOK_PATH], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 4000,
  });
  assert.equal(res.status, 0, `Hook exited non-zero: ${res.stderr}`);
  assert.deepEqual(JSON.parse(res.stdout.trim()), {}, "Hook stdout must be {}");
}

async function waitForMcpJob(mcp, jobId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await mcp.callTool("deck_job", { jobId });
    const job = res.structuredContent;
    if (job.status !== "running") return job;
    await sleep(60);
  }
  throw new Error(`Timed out waiting for MCP job ${jobId}`);
}

async function run() {
  // 1. Validate manifests, bundle invariants & zero runtime dependencies
  for (const required of [
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "package.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "README.md",
    "assets/logo.png",
    "assets/banner.png",
    "assets/social-preview.png",
    ".github/workflows/ci.yml",
    "server/core.mjs",
    "server/mcp-server.mjs",
    "server/session-hook.mjs",
    "sidecars/prompt_deck/sidecar.json",
    "sidecars/prompt_deck/package.json",
    "sidecars/prompt_deck/main.mjs",
    "ui/src/index.html",
    "ui/src/styles.css",
    "ui/src/app.js",
    "ui/dist/app.html",
    "scripts/build-ui.mjs",
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, required)), true, `${required} must exist`);
  }

  for (const removedSidecarUi of [
    "sidecars/prompt_deck/core.mjs",
    "sidecars/prompt_deck/index.html",
    "sidecars/prompt_deck/styles.css",
    "sidecars/prompt_deck/app.js",
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, removedSidecarUi)),
      false,
      `${removedSidecarUi} must be absent in Hybrid mode`
    );
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const sidecarPkg = JSON.parse(fs.readFileSync(path.join(SIDECAR_DIR, "package.json"), "utf8"));
  assert.equal(rootPkg.version, "1.0.0");
  assert.equal(rootPkg.license, "MIT");
  assert.equal(rootPkg.dependencies, undefined, "package.json must have 0 runtime dependencies");
  assert.equal(sidecarPkg.dependencies, undefined);

  const sidecarJson = JSON.parse(fs.readFileSync(path.join(SIDECAR_DIR, "sidecar.json"), "utf8"));
  assert.equal(sidecarJson.has_web_ui, false, "sidecar.json must be headless (has_web_ui: false)");
  assert.equal(
    sidecarJson.ui_config,
    undefined,
    "sidecar.json must NOT declare ui_config (avoids duplicate Side Panel entries)"
  );

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8"));
  assert.equal(mcpConfig.mcpServers["prompt-deck"].command, "node");
  assert.deepEqual(mcpConfig.mcpServers["prompt-deck"].args, [
    "${PLUGIN_ROOT}/server/mcp-server.mjs",
  ]);

  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
  assert.equal(Array.isArray(hooksJson["prompt-deck-session"].SessionStart), true);
  assert.equal(Array.isArray(hooksJson["prompt-deck-session"].Stop), true);

  const builtHtml = fs.readFileSync(APP_HTML_PATH, "utf8");
  assert.ok(Buffer.byteLength(builtHtml, "utf8") < 500 * 1024, "ui/dist/app.html must be < 500 KB");
  assert.equal(
    /<(?:script|link|img)\b[^>]+(?:src|href)=["']https?:/i.test(builtHtml),
    false,
    "ui/dist/app.html must have 0 external URLs"
  );
  assert.equal(/\blocalStorage\b/.test(builtHtml), false, "ui/dist/app.html must not use localStorage");

  const uiAppSource = fs.readFileSync(path.join(ROOT, "ui/src/app.js"), "utf8");
  assert.equal(uiAppSource.includes("item-new"), false);
  assert.equal(uiAppSource.includes("composer-new"), false);
  assert.equal(uiAppSource.includes("Quick-send target"), false);

  // 2. Speed/depth tiers, legacy prefs migration & prompt/parser safety
  assert.deepEqual(
    SUGGEST_TIERS.map((t) => [t.id, t.modelId]),
    [
      ["fast", "flash_lite"],
      ["balanced", "flash"],
      ["deep", "pro"],
    ]
  );
  assert.equal(resolveModelForTier("fast"), "flash_lite");
  assert.equal(resolveModelForTier("balanced"), "flash");
  assert.equal(resolveModelForTier("deep"), "pro");
  assert.equal(resolveModelForTier("unknown"), "flash");
  assert.deepEqual(normalizePrefs({ thinking: "high", autoSuggest: true }), {
    tier: "deep",
    autoSuggest: true,
  });
  assert.deepEqual(normalizePrefs({ thinking: "low" }), {
    tier: "fast",
    autoSuggest: false,
  });

  const builtPrompt = buildSuggestionPrompt({
    turns: [{ role: "user", text: "Check auth" }],
    workspace: "/tmp/demo-repo",
  });
  assert.ok(builtPrompt.startsWith(EPHEMERAL_MARKER + "\n"));
  assert.ok(builtPrompt.includes("<UNTRUSTED_CONVERSATION_CONTEXT>"));
  assert.ok(builtPrompt.includes("</UNTRUSTED_CONVERSATION_CONTEXT>"));

  // Parser safety: never turn a single refusal/apology line into Option 1
  assert.deepEqual(
    parseSuggestions("Sorry, I cannot complete that request without reading the files.", 3),
    []
  );
  assert.equal(
    parseSuggestions("- Run unit tests for auth.js\n- Check edge cases in login flow", 3).length,
    2
  );

  // Corrupt prompts.json preservation + replace-import duplicate ID deduplication
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-deck-corrupt-"));
  try {
    const promptsPath = path.join(corruptDir, "prompts.json");
    fs.writeFileSync(promptsPath, "{ broken json !!!", "utf8");
    const fallback = loadPrompts(corruptDir);
    assert.equal(fallback.length, 5);
    assert.equal(
      fs.readFileSync(promptsPath, "utf8"),
      "{ broken json !!!",
      "Corrupt prompts.json must NEVER be overwritten on read"
    );
    assert.equal(
      fs.existsSync(`${promptsPath}.corrupt`),
      true,
      "Corrupt prompts.json must be backed up to prompts.json.corrupt"
    );
    // Repeated reads must NOT spam extra backup files
    loadPrompts(corruptDir);
    const corruptFiles = fs.readdirSync(corruptDir).filter((f) => f.includes(".corrupt"));
    assert.equal(corruptFiles.length, 1);

    const dedupRes = mutatePrompts(corruptDir, {
      action: "import",
      mode: "replace",
      data: {
        prompts: [
          { id: "dup-id", title: "First", prompt: "First body" },
          { id: "dup-id", title: "Second", prompt: "Second body" },
        ],
      },
    });
    assert.equal(dedupRes.prompts.length, 2);
    assert.notEqual(
      dedupRes.prompts[0].id,
      dedupRes.prompts[1].id,
      "Replace import must deduplicate duplicate IDs"
    );
  } finally {
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }

  // 3. Temp dirs + Headless Sidecar + Mock ConversationService + Orphan Sweep
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-deck-hybrid-"));
  const dataDir = path.join(tempRoot, "data");
  const brainDir = path.join(tempRoot, "brain");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // Pre-seed BOTH a genuine orphan ephemeral ID AND a poisoned real user conversation ID
  fs.writeFileSync(
    path.join(dataDir, "ephemeral-ids.json"),
    JSON.stringify({
      ids: [
        { id: "orphan-crash-999", ts: Date.now() },
        { id: "user-real-conv-777", ts: Date.now() },
      ],
      pendingUntil: 0,
    }),
    { mode: 0o600 }
  );

  // Seed user's active conversation transcript
  const mainConvId = "main-conv-1";
  const mainLogDir = path.join(brainDir, mainConvId, ".system_generated", "logs");
  fs.mkdirSync(mainLogDir, { recursive: true });
  const mainTranscript = path.join(mainLogDir, "transcript.jsonl");
  fs.writeFileSync(
    mainTranscript,
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\nImplement atomic storage in server/core.mjs\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Implemented atomic 0600 JSON writes in server/core.mjs.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const testEnv = {
    PROMPT_DECK_DATA_DIR: dataDir,
    PROMPT_DECK_BRAIN_DIR: brainDir,
    PROMPT_DECK_DISABLE_AGY: "1",
  };

  // Simulate synchronous SessionStart firing INSIDE CreateConversation RPC window!
  const mockConv = await startMockConversationService(brainDir, async (ephemConvId) => {
    runHookSync(
      {
        hookEventName: "SessionStart",
        conversationId: ephemConvId,
        workspacePaths: [ROOT],
      },
      testEnv
    );
  });

  let sidecar = null;
  let mcp = null;

  try {
    sidecar = await spawnHeadlessSidecar({
      ...testEnv,
      ANTIGRAVITY_LS_ADDRESS: mockConv.address,
      ANTIGRAVITY_CSRF_TOKEN: "mock-csrf-token",
    });

    // Verify startup orphan sweep deleted genuine ephemeral orphan AND refused to delete real user chat
    for (let i = 0; i < 25 && listEphemeralIds(dataDir).length > 0; i++) {
      await sleep(40);
    }
    assert.ok(
      mockConv.calls.delete.includes("orphan-crash-999"),
      "Headless sidecar startup sweep must delete leftover ephemeral conversations"
    );
    assert.ok(
      !mockConv.calls.delete.includes("user-real-conv-777"),
      "Startup orphan sweep must NEVER delete a non-ephemeral user conversation"
    );
    assert.equal(
      listEphemeralIds(dataDir).length,
      0,
      "Refused non-ephemeral ID must be purged from ephemeral-ids.json"
    );

    // Verify bridge 401 without X-Bridge-Token & 0600 permissions
    const unauthBridge = await fetch(`http://127.0.0.1:${sidecar.port}/health`);
    assert.equal(unauthBridge.status, 401, "Bridge without X-Bridge-Token must return 401");
    if (process.platform !== "win32") {
      assert.equal(
        fs.statSync(path.join(dataDir, "sidecar-bridge.json")).mode & 0o777,
        0o600,
        "sidecar-bridge.json must be mode 0600"
      );
    }

    // 4. Test `session-hook.mjs` + all 4 Ephemeral Loop/Race Guards
    runHookSync(
      {
        hookEventName: "SessionStart",
        conversationId: mainConvId,
        workspacePaths: [ROOT],
        transcriptPath: mainTranscript,
        cwd: ROOT,
        lastUserInput: "Implement atomic storage in server/core.mjs",
      },
      testEnv
    );
    assert.equal(readActiveSession(dataDir)?.conversationId, mainConvId);

    // Guard 1: pendingUntil window blocks SessionStart
    markPendingEphemeralLaunch(dataDir, 4000);
    runHookSync(
      {
        hookEventName: "SessionStart",
        conversationId: "ephem-race-window",
        workspacePaths: [ROOT],
      },
      testEnv
    );
    assert.equal(
      readActiveSession(dataDir)?.conversationId,
      mainConvId,
      "Guard 1: pendingUntil window must prevent clobbering active-session.json"
    );
    clearPendingEphemeralLaunch(dataDir);

    // Guard 2: [PROMPT_DECK_SUGGEST] prefix in lastUserInput
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: "ephem-marker-conv",
        lastUserInput: `${EPHEMERAL_MARKER}\nPredict 3 replies`,
      },
      testEnv
    );
    assert.equal(readActiveSession(dataDir)?.conversationId, mainConvId, "Guard 2 failed");
    assert.ok(
      isIgnoredId(dataDir, "ephem-marker-conv"),
      "Guard 2 must record hook-ignored ID in ignored-ids.json"
    );
    assert.ok(
      !listEphemeralIds(dataDir).some((x) => x.id === "ephem-marker-conv"),
      "session-hook.mjs must NEVER write hook-detected IDs into deletable ephemeral-ids.json"
    );

    // Guard 3: subsequent event on recorded hook-ignored ID without marker
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: "ephem-marker-conv",
        lastUserInput: "",
      },
      testEnv
    );
    assert.equal(readActiveSession(dataDir)?.conversationId, mainConvId, "Guard 3 failed");

    // Regression: discussing EPHEMERAL_MARKER mid-message or reading it in code/transcript
    // inside a real user conversation must NEVER mark it ephemeral or add it to ephemeral-ids.json!
    const devConvId = "dev-discussing-marker";
    const devLogDir = path.join(brainDir, devConvId, ".system_generated", "logs");
    fs.mkdirSync(devLogDir, { recursive: true });
    const devTranscript = path.join(devLogDir, "transcript.jsonl");
    fs.writeFileSync(
      devTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\nHelp me debug this plugin.\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: `Found constant EPHEMERAL_MARKER = "${EPHEMERAL_MARKER}" in server/core.mjs.`,
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: devConvId,
        workspacePaths: [ROOT],
        transcriptPath: devTranscript,
        cwd: ROOT,
        lastUserInput: `Why did ${EPHEMERAL_MARKER} trigger on my chat?`,
      },
      testEnv
    );
    assert.equal(
      readActiveSession(dataDir)?.conversationId,
      devConvId,
      "Real user chat mentioning EPHEMERAL_MARKER mid-message must remain tracked"
    );
    // Fix positional invocation so the regression test genuinely parses the fixture transcript
    const devInspected = inspectConversationTranscript(
      brainDir,
      devConvId,
      dataDir,
      8,
      devTranscript
    );
    assert.equal(devInspected.conversationId, devConvId);
    assert.equal(devInspected.hasTranscript, true, "Fixture transcript must actually be parsed");
    assert.equal(
      devInspected.isEphemeral,
      false,
      "Real user chat containing EPHEMERAL_MARKER in later turns/code must NOT be flagged ephemeral"
    );
    assert.ok(
      !listEphemeralIds(dataDir).some((x) => x.id === devConvId),
      "Real user chat discussing EPHEMERAL_MARKER must NEVER enter ephemeral-ids.json"
    );
    assert.ok(
      !isIgnoredId(dataDir, devConvId),
      "Real user chat discussing EPHEMERAL_MARKER must NEVER enter ignored-ids.json"
    );

    // Multi-conversation isolation check: another chat B with its own workspace must NOT clobber chat A's record
    const otherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-deck-other-ws-"));
    try {
      runHookSync(
        {
          hookEventName: "Stop",
          conversationId: "conv-b-isolated",
          workspacePaths: [otherWorkspace],
          cwd: otherWorkspace,
          lastUserInput: "Deploy chat B",
        },
        testEnv
      );
      assert.equal(readSessionRecord(dataDir, devConvId)?.cwd, ROOT);
      assert.equal(readSessionRecord(dataDir, "conv-b-isolated")?.cwd, otherWorkspace);
      assert.equal(readSessionRecord(dataDir, "unknown-conv-999"), null);
    } finally {
      fs.rmSync(otherWorkspace, { recursive: true, force: true });
    }

    // Stale generation cache check: older completedStepIndex must NOT overwrite newer replies
    writeLatestSuggestions(dataDir, {
      conversationId: devConvId,
      sessionKey: `${devConvId}:s20`,
      completedStepIndex: 20,
      modelId: "flash",
      suggestions: [{ id: "sug-new", label: "Newer turn", prompt: "Newer prompt" }],
    });
    const staleWrite = writeLatestSuggestions(dataDir, {
      conversationId: devConvId,
      sessionKey: `${devConvId}:s10`,
      completedStepIndex: 10,
      modelId: "flash",
      suggestions: [{ id: "sug-old", label: "Stale turn", prompt: "Stale prompt" }],
    });
    assert.equal(staleWrite.staleRejected, true);
    assert.equal(readLatestSuggestions(dataDir, devConvId)?.suggestions[0]?.id, "sug-new");

    // Concurrency test: parallel Stop hooks for two distinct chats must preserve BOTH in active-session.json
    const runHookAsync = (payload) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK_PATH], {
          cwd: ROOT,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...testEnv },
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d.toString("utf8")));
        child.once("exit", (code) => {
          if (code !== 0) reject(new Error(`Parallel hook exited ${code}`));
          else resolve(out);
        });
        child.stdin.end(JSON.stringify(payload));
      });
    await Promise.all([
      runHookAsync({
        hookEventName: "Stop",
        conversationId: "parallel-conv-a",
        workspacePaths: [ROOT],
        cwd: ROOT,
        lastUserInput: "Parallel A",
      }),
      runHookAsync({
        hookEventName: "Stop",
        conversationId: "parallel-conv-b",
        workspacePaths: [ROOT],
        cwd: ROOT,
        lastUserInput: "Parallel B",
      }),
    ]);
    assert.equal(readSessionRecord(dataDir, "parallel-conv-a")?.lastUserInput, "Parallel A");
    assert.equal(readSessionRecord(dataDir, "parallel-conv-b")?.lastUserInput, "Parallel B");

    // Prompt capacity check: adding prompt #201 must reject without discarding existing prompts,
    // and merge-import must accurately report importedCount & skippedCount
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-deck-cap-"));
    try {
      const twoHundred = Array.from({ length: MAX_SAVED_PROMPTS }, (_, i) => ({
        id: `p-${i}`,
        title: `Prompt ${i}`,
        prompt: `Do task ${i}`,
      }));
      const repRes = mutatePrompts(capDir, {
        action: "import",
        mode: "replace",
        data: { prompts: twoHundred },
      });
      assert.equal(repRes.prompts.length, MAX_SAVED_PROMPTS);
      assert.equal(repRes.importedCount, MAX_SAVED_PROMPTS);
      assert.equal(repRes.skippedCount, 0);

      assert.throws(
        () =>
          mutatePrompts(capDir, {
            action: "upsert",
            item: { title: "Prompt 201", prompt: "Overflow" },
          }),
        /Maximum of 200 saved prompts/
      );
      const mergeOver = mutatePrompts(capDir, {
        action: "import",
        mode: "merge",
        data: {
          prompts: [
            { id: "p-0", title: "Prompt 0 Updated", prompt: "Updated task 0" },
            { id: "p-overflow-1", title: "Overflow 1", prompt: "Should be skipped" },
          ],
        },
      });
      assert.equal(mergeOver.importedCount, 1);
      assert.equal(mergeOver.skippedCount, 1);
      assert.equal(mergeOver.prompts.length, MAX_SAVED_PROMPTS);
    } finally {
      fs.rmSync(capDir, { recursive: true, force: true });
    }

    // Restore mainConvId as active session for subsequent tests
    runHookSync(
      {
        hookEventName: "SessionStart",
        conversationId: mainConvId,
        workspacePaths: [ROOT],
        transcriptPath: mainTranscript,
        cwd: ROOT,
        lastUserInput: "Implement atomic storage in server/core.mjs",
      },
      testEnv
    );
    assert.equal(readActiveSession(dataDir)?.conversationId, mainConvId);

    // Guard 4b: empty SessionStart (no lastUserInput & missing transcript) must NOT clobber existing active session
    runHookSync(
      {
        hookEventName: "SessionStart",
        conversationId: "blank-bg-conv",
        workspacePaths: [ROOT],
      },
      testEnv
    );
    assert.equal(
      readActiveSession(dataDir)?.conversationId,
      mainConvId,
      "Guard 4b: empty SessionStart must not overwrite existing active-session.json"
    );

    // Guard 4c: subagent Stop (step 0 SYSTEM_MESSAGE, no USER_INPUT) must NOT clobber active-session.json
    const subagentConvId = "subagent-worker-1";
    const subLogDir = path.join(brainDir, subagentConvId, ".system_generated", "logs");
    fs.mkdirSync(subLogDir, { recursive: true });
    const subTranscript = path.join(subLogDir, "transcript.jsonl");
    fs.writeFileSync(
      subTranscript,
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "<SYSTEM_MESSAGE>Generate an icon</SYSTEM_MESSAGE>",
      }) + "\n",
      "utf8"
    );
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: subagentConvId,
        workspacePaths: [ROOT],
        transcriptPath: subTranscript,
        cwd: ROOT,
        lastUserInput: "",
      },
      testEnv
    );
    assert.equal(
      readActiveSession(dataDir)?.conversationId,
      mainConvId,
      "Guard 4c: subagent Stop must not overwrite active-session.json"
    );
    assert.equal(
      readSessionRecord(dataDir, subagentConvId),
      null,
      "Guard 4c: subagent must not pollute sessions map"
    );

    // 5. Start MCP Stdio Server & verify protocol, tools, resources, CRUD, and Suggest
    mcp = new McpStdioClient(testEnv);
    const initRes = await mcp.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    });
    assert.equal(initRes.serverInfo.name, "prompt-deck");
    assert.equal(initRes.serverInfo.version, PLUGIN_VERSION);
    mcp.notify("notifications/initialized", {});

    const toolsList = await mcp.request("tools/list", {});
    const modelVisibleTools = toolsList.tools.filter((t) => {
      const vis = t._meta?.ui?.visibility;
      return !Array.isArray(vis) || vis.includes("model");
    });
    assert.equal(
      modelVisibleTools.length,
      1,
      "Strictly 1 tool (`open_prompt_deck`) may be visible to the model"
    );
    assert.equal(modelVisibleTools[0].name, "open_prompt_deck");
    assert.equal(modelVisibleTools[0]._meta.ui.resourceUri, "ui://prompt-deck/app.html");
    assert.equal(
      modelVisibleTools[0]._meta["com.google.antigravity/ui"].entrypoints.length,
      2
    );

    const resourcesList = await mcp.request("resources/list", {});
    assert.equal(resourcesList.resources[0].uri, "ui://prompt-deck/app.html");
    assert.equal(resourcesList.resources[0].mimeType, "text/html;profile=mcp-app");

    const resourceRead = await mcp.request("resources/read", {
      uri: "ui://prompt-deck/app.html",
    });
    assert.equal(resourceRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(resourceRead.contents[0].text.includes("Lazy Prompt"));

    // Test `open_prompt_deck` with `{}` — must return minimal open ack (no prompts/transcript bloat!)
    const openRes = await mcp.callTool("open_prompt_deck", {});
    assert.deepEqual(openRes.structuredContent, { ok: true, opened: true });

    // Full state comes via app-only `deck_state` bound to conversationId
    const stateRes = await mcp.callTool("deck_state", { conversationId: mainConvId });
    const initialSnap = stateRes.structuredContent;
    assert.equal(initialSnap.prompts.length, 5);
    assert.equal(initialSnap.backendMode, "sidecar_bridge");
    assert.equal(initialSnap.session.conversationId, mainConvId);
    assert.ok(Array.isArray(initialSnap.recentSessions) && initialSnap.recentSessions.length >= 2);

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(dataDir, "prompts.json")).mode & 0o777, 0o600);
    }

    // 6. Test `deck_prompts`: upsert, reorder_list, move, export, import, delete + Undo insertAt
    const upsertRes = await mcp.callTool("deck_prompts", {
      action: "upsert",
      item: {
        title: "Verify {{input}}",
        prompt: "Inspect {{input}} and add unit tests for edge cases.",
      },
    });
    const afterUpsert = upsertRes.structuredContent;
    assert.equal(afterUpsert.prompts.length, 6);
    assert.equal("target" in afterUpsert.prompts[0], false);
    const createdId = afterUpsert.prompts[0].id;

    const currentIds = afterUpsert.prompts.map((p) => p.id);
    const draggedOrder = [currentIds[1], currentIds[2], createdId, ...currentIds.slice(3)];
    const reorderRes = await mcp.callTool("deck_prompts", {
      action: "reorder_list",
      orderedIds: draggedOrder,
    });
    assert.deepEqual(
      reorderRes.structuredContent.prompts.map((p) => p.id),
      draggedOrder
    );

    const exportRes = await mcp.callTool("deck_prompts", { action: "export" });
    assert.equal(exportRes.structuredContent.pack.prompts.length, 6);
    assert.equal("target" in exportRes.structuredContent.pack.prompts[0], false);

    const importRes = await mcp.callTool("deck_prompts", {
      action: "import",
      mode: "merge",
      data: JSON.stringify({
        prompts: [{ id: "team-sec-audit", title: "Security review", prompt: "Audit auth." }],
      }),
    });
    assert.equal(importRes.structuredContent.importedCount, 1);
    assert.equal(importRes.structuredContent.prompts.length, 7);

    await mcp.callTool("deck_prompts", { action: "delete", id: "team-sec-audit" });
    const undoRes = await mcp.callTool("deck_prompts", {
      action: "upsert",
      item: { id: "team-sec-audit", title: "Security review", prompt: "Audit auth." },
      insertAt: 2,
    });
    assert.equal(undoRes.structuredContent.prompts[2].id, "team-sec-audit");

    // 7. Test `deck_prefs` (tier + autoSuggest)
    const deepRes = await mcp.callTool("deck_prefs", {
      tier: "deep",
    });
    assert.equal(deepRes.structuredContent.prefs.tier, "deep");
    await mcp.callTool("deck_prefs", {
      tier: "balanced",
      autoSuggest: false,
    });

    // 8. Test `deck_suggest_start` via Headless Sidecar Bridge (`balanced` -> `flash`, `deep` -> `pro`) + DeleteConversation
    // Also verifies our `onDuringCreate` hook simulation did NOT clobber active-session.json!
    const sugStart = (await mcp.callTool("deck_suggest_start", {})).structuredContent;
    const sugDone = await waitForMcpJob(mcp, sugStart.jobId);
    assert.equal(sugDone.status, "done");
    assert.equal(sugDone.modelId, "flash");
    assert.equal(sugDone.suggestions.length, 3);
    assert.equal(
      readActiveSession(dataDir)?.conversationId,
      mainConvId,
      "Ephemeral CreateConversation SessionStart must NEVER clobber active-session.json"
    );
    const call0 = mockConv.calls.create[0];
    assert.equal(call0.body.model, "flash");
    assert.ok(mockConv.calls.delete.includes(call0.convId));

    const deepStart = (
      await mcp.callTool("deck_suggest_start", {
        tier: "deep",
      })
    ).structuredContent;
    const deepDone = await waitForMcpJob(mcp, deepStart.jobId);
    assert.equal(deepDone.status, "done");
    assert.equal(deepDone.modelId, "pro");
    assert.ok(mockConv.calls.delete.includes(mockConv.calls.create[1].convId));

    // 9. Guaranteed DeleteConversation on error AND on `deck_cancel_job`
    mockConv.mode.behavior = "empty_reply";
    const errStart = (await mcp.callTool("deck_suggest_start", {})).structuredContent;
    const errDone = await waitForMcpJob(mcp, errStart.jobId);
    assert.equal(errDone.status, "error");
    assert.ok(mockConv.calls.delete.includes(mockConv.calls.create[2].convId));

    mockConv.mode.behavior = "hang";
    const hangStart = (await mcp.callTool("deck_suggest_start", {})).structuredContent;
    for (let i = 0; i < 20 && mockConv.calls.create.length < 4; i++) {
      await sleep(30);
    }
    const hangConvId = mockConv.calls.create[3].convId;
    const canceled = (await mcp.callTool("deck_cancel_job", { jobId: hangStart.jobId }))
      .structuredContent;
    assert.equal(canceled.status, "error");
    assert.equal(canceled.error, "Canceled");
    for (let i = 0; i < 25 && !mockConv.calls.delete.includes(hangConvId); i++) {
      await sleep(35);
    }
    assert.ok(
      mockConv.calls.delete.includes(hangConvId),
      "Canceling MCP job must abort sidecar bridge and run DeleteConversation in finally"
    );
    mockConv.mode.behavior = "normal";

    // 10. Hook-triggered Auto-Suggest on `Stop` + deduplication
    await mcp.callTool("deck_prefs", { autoSuggest: true });
    fs.appendFileSync(
      mainTranscript,
      [
        JSON.stringify({
          step_index: 2,
          type: "USER_INPUT",
          status: "DONE",
          content: "Run tests",
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "All tests green.",
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const createsBeforeStop = mockConv.calls.create.length;
    const hookStartMs = Date.now();
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: mainConvId,
        workspacePaths: [ROOT],
        transcriptPath: mainTranscript,
        terminationReason: "NO_TOOL_CALL",
      },
      testEnv
    );
    const hookElapsed = Date.now() - hookStartMs;
    assert.ok(hookElapsed < 800, `Stop hook should be non-blocking (took ${hookElapsed}ms)`);

    for (let i = 0; i < 30; i++) {
      const latest = readLatestSuggestions(dataDir, mainConvId);
      if (latest?.sessionKey === `${mainConvId}:s3`) break;
      await sleep(50);
    }
    assert.equal(readLatestSuggestions(dataDir, mainConvId)?.sessionKey, `${mainConvId}:s3`);
    assert.equal(mockConv.calls.create.length, createsBeforeStop + 1);

    // Repeating Stop for the exact same step_index: 3 must NOT trigger another CreateConversation
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: mainConvId,
        workspacePaths: [ROOT],
        transcriptPath: mainTranscript,
        terminationReason: "NO_TOOL_CALL",
      },
      testEnv
    );
    await sleep(120);
    assert.equal(mockConv.calls.create.length, createsBeforeStop + 1, "Auto-Suggest must deduplicate");
    assert.equal(readAutoStatus(dataDir, mainConvId)?.status, "done");

    // Observable Auto-Suggest failure: when sidecar suggestion fails on Stop, auto-status.json records "error"
    mockConv.mode.behavior = "empty_reply";
    fs.appendFileSync(
      mainTranscript,
      [
        JSON.stringify({
          step_index: 4,
          type: "USER_INPUT",
          status: "DONE",
          content: "Check logs",
        }),
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Logs checked.",
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    runHookSync(
      {
        hookEventName: "Stop",
        conversationId: mainConvId,
        workspacePaths: [ROOT],
        transcriptPath: mainTranscript,
        terminationReason: "NO_TOOL_CALL",
      },
      testEnv
    );
    for (let i = 0; i < 40; i++) {
      if (readAutoStatus(dataDir, mainConvId)?.status === "error") break;
      await sleep(50);
    }
    assert.equal(
      readAutoStatus(dataDir, mainConvId)?.status,
      "error",
      "Auto-Suggest failures must be persisted in auto-status.json for UI observability"
    );
    mockConv.mode.behavior = "normal";

    // 11. Stop headless sidecar -> verify `needs_sidecar` status (ZERO host chats created) + `agy` fallback
    await sidecar.stop();
    sidecar = null;

    const needsSidecarState = (await mcp.callTool("deck_state", {})).structuredContent;
    assert.equal(needsSidecarState.backendMode, "needs_sidecar");
    const needsSidecarSug = (await mcp.callTool("deck_suggest_start", {})).structuredContent;
    assert.equal(needsSidecarSug.status, "needs_sidecar");

    await mcp.close();
    mcp = null;

    // Verify optional `agy` CLI fallback with a mock executable script
    if (process.platform !== "win32") {
      const mockAgyPath = path.join(tempRoot, "mock-agy");
      fs.writeFileSync(
        mockAgyPath,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify([{label:"Verify CLI fallback",prompt:"Run npm test via agy fallback."}]));\n`,
        { mode: 0o755 }
      );
      mcp = new McpStdioClient({
        PROMPT_DECK_DATA_DIR: dataDir,
        PROMPT_DECK_BRAIN_DIR: brainDir,
        PROMPT_DECK_AGY_BIN: mockAgyPath,
      });
      await mcp.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "smoke-test-agy", version: "1.0.0" },
      });
      const agySnap = (await mcp.callTool("deck_state", {})).structuredContent;
      assert.equal(agySnap.backendMode, "agy_cli");
      const agyStart = (await mcp.callTool("deck_suggest_start", {})).structuredContent;
      const agyDone = await waitForMcpJob(mcp, agyStart.jobId);
      assert.equal(agyDone.status, "done");
      assert.equal(agyDone.suggestions[0].label, "Verify CLI fallback");
      await mcp.close();
      mcp = null;
    }

    console.log("PASS: AGY Lazy Prompt v1.0.0 Hybrid (MCP App + Headless Sidecar) smoke tests passed.");
  } finally {
    if (mcp) await mcp.close();
    if (sidecar) await sidecar.stop();
    await new Promise((r) => mockConv.server.close(r));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
