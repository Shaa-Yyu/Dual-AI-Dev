import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_DSH_DESKTOP_PATCH,
  DEFAULT_DSH_ENTRY,
  DEFAULT_DSH_HOME,
  DEFAULT_DSH_MODEL,
  DEFAULT_DSH_PROFILE,
  DEFAULT_DSH_PROVIDER,
  DEFAULT_NODE_BIN,
  extractDshDesktopRoutes,
} from "./config.mjs";
import { killProcessTree, parseStructuredOutput, sandboxForMode } from "./codex-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CUSTOM_RUNNER_PATH = path.join(__dirname, "dsh-cordis-runner", "index.mjs");
const OPENCODE_SHIM_PATH = path.join(__dirname, "dsh-cordis-runner", "opencode-compat-shim.mjs");

const RATE_LIMIT_RE = /(rate\s*limit|too\s*many\s*requests|usage\s*limit|quota\s*exceeded|insufficient.*balance|\b429\b|try\s*again\s*later)/i;
const MODEL_REJECT_RE = /(model.*not\s*(found|supported|available|allowed)|unsupported\s*model|invalid\s*model|unknown\s*provider|provider.*not\s*found|missing_credential|missing\s*credential)/i;

function yamlString(val) {
  return JSON.stringify(String(val ?? ""));
}

/**
 * Inspects `$DSH_HOME/cordis.patch.yml` (home-level patch) to:
 * 1. Detect bare Windows paths in plugin `name` fields (e.g. `opencode-console` written by `@opencode/console`)
 *    that fail under Node ESM (`ERR_UNSUPPORTED_ESM_URL_SCHEME`) and convert them to `file://` URLs at runtime.
 * 2. Detect whether `llm-pi-ai` is already configured at home level (with `isolate: { credentials: "opencode-console" }`).
 */
export function inspectDshHomePatch(dshHome = DEFAULT_DSH_HOME) {
  const homePatchPath = path.join(dshHome, "cordis.patch.yml");
  const result = {
    exists: false,
    hasLlmPiAi: false,
    llmPiAiRow: null,
    windowsPathFixes: [],
  };
  if (!fs.existsSync(homePatchPath)) return result;

  let text = "";
  try {
    text = fs.readFileSync(homePatchPath, "utf8");
  } catch {
    return result;
  }

  result.exists = true;
  if (/"id"\s*:\s*"llm-pi-ai"|id:\s*["']?llm-pi-ai["']?/.test(text)) {
    result.hasLlmPiAi = true;
  }

  // Parse inline JSON llm-pi-ai row if present so we can cleanly add x-opencode-session per job
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- {")) continue;
    try {
      const obj = JSON.parse(trimmed.slice(2));
      if (obj && obj.id === "llm-pi-ai") {
        result.llmPiAiRow = obj;
        break;
      }
    } catch {
      // ignore non-JSON YAML lines
    }
  }

  // Match JSON-style inline patch rows: {"id":"opencode-console","name":"C:\\...","isolate":{...}}
  const jsonEntryRe = /\{[^{}]*"id"\s*:\s*"([^"]+)"\s*,\s*"name"\s*:\s*"([A-Za-z]:\\\\[^"]+)"[^{}]*(?:\{[^{}]*\}[^{}]*)?\}/g;
  let match;
  while ((match = jsonEntryRe.exec(text)) !== null) {
    const rawObj = match[0];
    const id = match[1];
    const unescapedPath = match[2].replace(/\\\\/g, "\\");
    let isolate = null;
    try {
      const parsed = JSON.parse(rawObj);
      if (parsed.isolate && typeof parsed.isolate === "object") {
        isolate = parsed.isolate;
      }
    } catch {
      // ignore
    }
    result.windowsPathFixes.push({
      id,
      rawPath: unescapedPath,
      fileUrl: pathToFileURL(unescapedPath).href,
      isolate,
    });
  }

  // Match YAML-style rows if present
  const yamlEntryRe = /id:\s*["']?([^"'\s#]+)["']?\s*\r?\n\s*name:\s*["']?([A-Za-z]:[\\/][^"'\r\n]+)["']?/g;
  while ((match = yamlEntryRe.exec(text)) !== null) {
    const id = match[1];
    if (result.windowsPathFixes.some((f) => f.id === id)) continue;
    const rawPath = match[2].trim();
    result.windowsPathFixes.push({
      id,
      rawPath,
      fileUrl: pathToFileURL(rawPath).href,
    });
  }

  return result;
}

/**
 * Generates a job-specific DSH `--patch` YAML overlay that:
 * 1. Fixes any bare Windows plugin paths from `$DSH_HOME/cordis.patch.yml` (such as `opencode-console`) into valid `file://` URLs
 * 2. Enables local device credentials store (`credentials: disabled: false`)
 * 3. Preserves home-level `llm-pi-ai` (with `opencode-console` credential isolation) or syncs `llm-pi-ai` from desktop profile
 * 4. Pins `agent-default-model` to the chosen provider / model / reasoningEffort
 * 5. Configures `sandbox-policy`, `approval.policy: never`, and matching `permission.defaultPreset` so headless never hangs or fails validation
 * 6. In read-only modes, disables file-edit tools (`tool-str-replace-editor`)
 * 7. In `custom_runner` mode, swaps `headless-runner` for our JSONL streaming runner; in `standard_headless`, leaves official runner intact
 */
export function buildDshPatchYaml({
  desktopPatchPath = DEFAULT_DSH_DESKTOP_PATCH,
  dshHome = DEFAULT_DSH_HOME,
  provider = DEFAULT_DSH_PROVIDER,
  model = DEFAULT_DSH_MODEL,
  reasoningEffort = "",
  sandbox = "read-only",
  workDir = process.cwd(),
  sessionId = "",
  useCustomRunner = true,
  customRunnerPath = CUSTOM_RUNNER_PATH,
}) {
  const homeInfo = inspectDshHomePatch(dshHome);
  const routes = extractDshDesktopRoutes(desktopPatchPath);
  const effectiveSessionId = sessionId || `session-${randomUUID()}`;
  const sections = [
    "# Auto-generated by multi-agent-bridge (dual-ai-dev v2)",
    "- id: credentials",
    "  disabled: false",
  ];

  // Auto-heal Windows bare paths in home-level cordis.patch.yml (e.g. opencode-console):
  // composeEntries does not override `name` on an existing row, so disable the broken row
  // and mount our tiny compat shim preserving the exact `isolate` realm.
  const shimUrl = pathToFileURL(path.resolve(OPENCODE_SHIM_PATH)).href;
  for (const fix of homeInfo.windowsPathFixes) {
    const insertLines = [
      "",
      `- id: ${yamlString(fix.id)}`,
      "  disabled: true",
      "",
      "- insert:",
      `    - id: ${yamlString(`${fix.id}-esm-fix`)}`,
      `      name: ${yamlString(shimUrl)}`,
      "      config:",
      `        targetPath: ${yamlString(fix.rawPath)}`,
    ];
    if (fix.isolate && typeof fix.isolate === "object") {
      insertLines.push("      isolate:");
      for (const [k, v] of Object.entries(fix.isolate)) {
        insertLines.push(`        ${k}: ${yamlString(v)}`);
      }
    }
    sections.push(insertLines.join("\n"));
  }

  // Inject x-opencode-session header for OpenCode / OpenCode Go providers while preserving isolate realms
  if (homeInfo.llmPiAiRow && homeInfo.llmPiAiRow.config?.providers) {
    const cloned = structuredClone(homeInfo.llmPiAiRow);
    for (const provCfg of Object.values(cloned.config.providers)) {
      if (provCfg && provCfg.headers && Object.keys(provCfg.headers).some((k) => k.toLowerCase() === "x-opencode-plugin")) {
        provCfg.headers["x-opencode-session"] = effectiveSessionId;
      }
    }
    sections.push("", `- ${JSON.stringify(cloned)}`);
  } else if (!homeInfo.hasLlmPiAi && routes.rawBlocks.llmPiAi) {
    const patchedDesktopPi = routes.rawBlocks.llmPiAi.replace(
      /^(\s+)(x-opencode-plugin:\s*.+)$/gm,
      `$1$2\n$1x-opencode-session: ${yamlString(effectiveSessionId)}`
    );
    sections.push("", patchedDesktopPi);
  }

  const defaultModelLines = [
    "",
    "- id: agent-default-model",
    "  config:",
    `    provider: ${yamlString(provider)}`,
    `    model: ${yamlString(model)}`,
  ];
  if (reasoningEffort) {
    defaultModelLines.push(`    reasoningEffort: ${yamlString(reasoningEffort)}`);
  }
  sections.push(defaultModelLines.join("\n"));

  const presetKey = sandbox === "workspace-write" ? "workspace-write" : "read-only";
  sections.push(
    "",
    "- id: sandbox-policy",
    "  config:",
    `    mode: ${yamlString(sandbox)}`,
    `    workspaceRoot: ${yamlString(path.resolve(workDir))}`,
    "",
    "- id: approval",
    "  config:",
    '    policy: "never"',
    "",
    "- id: permission",
    "  config:",
    `    defaultPreset: ${yamlString(presetKey)}`,
    "    presets:",
    "      read-only:",
    "        sandbox: read-only",
    "        approval: never",
    "      workspace-write:",
    "        sandbox: workspace-write",
    "        approval: never",
    "      danger-full-access:",
    "        sandbox: danger-full-access",
    "        approval: never"
  );

  if (sandbox === "read-only") {
    sections.push(
      "",
      "- id: tool-str-replace-editor",
      "  disabled: true"
    );
  }

  if (useCustomRunner) {
    const runnerUrl = pathToFileURL(path.resolve(customRunnerPath)).href;
    sections.push(
      "",
      "- id: headless-startup",
      "  disabled: true",
      "",
      "- id: headless-runner",
      "  disabled: true",
      "",
      "- insert:",
      "    - id: multi-agent-dsh-runner",
      `      name: ${yamlString(runnerUrl)}`
    );
  }

  return sections.join("\n") + "\n";
}

/**
 * Extracts ground-truth telemetry from DSH custom-runner JSONL (or plain stdout fallback) + stderr.
 */
export function parseDshJsonl(jsonlText, stderrText = "") {
  let sessionId = null;
  let rateLimited = false;
  let modelRejected = false;
  let sawSessionStarted = false;
  let lastAgentText = "";
  let usage = null;
  const errors = [];
  const activity = [];
  let eventCount = 0;
  const plainLines = [];

  for (const rawLine of String(jsonlText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      plainLines.push(rawLine);
      if (RATE_LIMIT_RE.test(line)) rateLimited = true;
      if (MODEL_REJECT_RE.test(line)) modelRejected = true;
      continue;
    }
    if (!evt || typeof evt !== "object") continue;
    eventCount += 1;

    const cid = evt.session_id || evt.sessionId || null;
    if (cid && !sessionId) sessionId = String(cid);
    if (evt.usage && typeof evt.usage === "object") usage = evt.usage;

    const type = String(evt.type || "");
    if (type === "session.started") {
      sawSessionStarted = true;
      activity.push({ type: "session.started", model: evt.model, provider: evt.provider });
    } else if (type === "turn.started" || type === "turn.completed" || type === "runner.completed") {
      activity.push({ type });
    } else if (type === "tool.call") {
      activity.push({
        type: "tool",
        name: evt.name || "tool",
        command: String(evt.argumentsPreview || "").slice(0, 140),
      });
    } else if (type === "tool.result") {
      activity.push({
        type: "tool_result",
        name: evt.name || "tool",
        status: evt.isError ? "error" : "ok",
      });
    } else if (type === "assistant.message" && typeof evt.textPreview === "string") {
      lastAgentText = evt.textPreview;
    } else if (type === "error" || evt.error) {
      const msg = typeof evt.message === "string"
        ? evt.message
        : typeof evt.error === "string"
          ? evt.error
          : JSON.stringify(evt);
      errors.push(msg);
      if (RATE_LIMIT_RE.test(msg)) rateLimited = true;
      if (MODEL_REJECT_RE.test(msg)) modelRejected = true;
    }
  }

  if (!lastAgentText && plainLines.length > 0) {
    lastAgentText = plainLines.join("\n").trim();
  }

  const stderrStr = String(stderrText || "");
  if (RATE_LIMIT_RE.test(stderrStr)) rateLimited = true;
  if (MODEL_REJECT_RE.test(stderrStr)) modelRejected = true;

  return {
    eventCount,
    sawSessionStarted,
    sessionId,
    rateLimited,
    modelRejected,
    effortRejected: false,
    usage,
    errors: errors.slice(-10),
    recentActivity: activity.slice(-12),
    lastAgentText,
  };
}

function resolveDshPackageRoot(dshEntry) {
  const norm = path.resolve(dshEntry);
  if (path.basename(path.dirname(norm)).toLowerCase() === "lib") {
    return path.dirname(path.dirname(norm));
  }
  return path.dirname(norm);
}

/**
 * Spawns DeepSeek Harness (`dsh`) with 1+3 fusion mode:
 * - Primary: custom Cordis Runner (`--patch`) for JSONL progress stream + session resume + file prompt
 * - Automatic Fallback: if custom runner fails before `session.started`, retries once with standard `dsh-headless`
 */
export function spawnDshProcess({
  mode,
  sandbox = "",
  workDir,
  prompt,
  provider = DEFAULT_DSH_PROVIDER,
  model = DEFAULT_DSH_MODEL,
  reasoningEffort = "",
  jobDir,
  resumeSessionId = "",
  profile = DEFAULT_DSH_PROFILE,
  desktopPatchPath = DEFAULT_DSH_DESKTOP_PATCH,
  dshHome = DEFAULT_DSH_HOME,
  nodeBin = DEFAULT_NODE_BIN,
  dshEntry = DEFAULT_DSH_ENTRY,
  allowStandardFallback = true,
  forceStandardHeadless = false,
  onExit,
}) {
  fs.mkdirSync(jobDir, { recursive: true });
  const resolvedSandbox = sandboxForMode(mode, sandbox);
  const promptPath = path.join(jobDir, "prompt.txt");
  const eventsPath = path.join(jobDir, "events.jsonl");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMessagePath = path.join(jobDir, "last_message.json");
  const runnerConfigPath = path.join(jobDir, "dsh-runner-config.json");
  const patchPath = path.join(jobDir, "dsh-runtime.patch.yml");

  fs.writeFileSync(promptPath, String(prompt || ""), "utf8");
  fs.writeFileSync(eventsPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");

  const dshPackageRoot = resolveDshPackageRoot(dshEntry);

  const handleState = {
    child: null,
    pid: null,
    usedStandardFallback: Boolean(forceStandardHeadless),
    dshArgs: [],
    files: {
      promptPath,
      eventsPath,
      stderrPath,
      lastMessagePath,
      patchPath,
    },
  };

  const jobSessionId = resumeSessionId || `session-${randomUUID()}`;

  const launch = (useCustomRunner) => {
    const patchYaml = buildDshPatchYaml({
      desktopPatchPath,
      dshHome,
      provider,
      model,
      reasoningEffort,
      sandbox: resolvedSandbox,
      workDir,
      sessionId: jobSessionId,
      useCustomRunner,
    });
    fs.writeFileSync(patchPath, patchYaml, "utf8");

    const env = {
      ...process.env,
      NO_COLOR: "1",
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: "1",
      DSH_PERMISSION_MODE: resolvedSandbox,
    };

    let dshArgs;
    if (useCustomRunner) {
      fs.writeFileSync(
        runnerConfigPath,
        JSON.stringify(
          {
            promptPath,
            outputPath: lastMessagePath,
            eventsPath,
            dshPackageRoot,
            provider,
            model,
            reasoningEffort,
            sessionId: jobSessionId,
            resumeSessionId: resumeSessionId || "",
            cwd: path.resolve(workDir),
          },
          null,
          2
        ),
        "utf8"
      );
      env.DSH_MULTI_AGENT_CONFIG = runnerConfigPath;
      dshArgs = ["--profile", profile, "--patch", patchPath];
    } else {
      delete env.DSH_MULTI_AGENT_CONFIG;
      const rawPrompt = String(prompt || "");
      const taskArg =
        rawPrompt.length <= 5000
          ? rawPrompt
          : `Read the complete task instructions from "${promptPath}" and execute them strictly in working directory "${path.resolve(workDir)}". Return the final answer as instructed in that file.`;
      dshArgs = ["--profile", profile, "--patch", patchPath, taskArg];
    }

    const isNativeExecutable = !/\.(m?js|cjs)$/i.test(String(dshEntry || ""));
    const spawnCmd = isNativeExecutable ? dshEntry : nodeBin;
    const spawnArgs = isNativeExecutable ? dshArgs : [dshEntry, ...dshArgs];

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: workDir,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    handleState.child = child;
    handleState.pid = child.pid;
    handleState.dshArgs = dshArgs;

    const stdoutChunks = [];
    const stderrStream = fs.createWriteStream(stderrPath, { flags: "a", encoding: "utf8" });

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk.toString("utf8"));
      if (!useCustomRunner) {
        fs.appendFileSync(eventsPath, chunk.toString("utf8"), "utf8");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrStream.write(chunk);
    });

    let settled = false;
    const finalize = (code, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      stderrStream.end(() => {
        const eventsText = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
        const stderrText = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
        const combinedOut = stdoutChunks.join("");
        const telemetry = parseDshJsonl(eventsText || combinedOut, stderrText);

        const shouldFallback =
          useCustomRunner &&
          allowStandardFallback &&
          !spawnErr &&
          !signal &&
          code !== 0 &&
          !telemetry.sawSessionStarted &&
          !telemetry.rateLimited &&
          !telemetry.modelRejected;

        if (shouldFallback) {
          handleState.usedStandardFallback = true;
          fs.appendFileSync(
            stderrPath,
            "\n[multi-agent-bridge] Custom DSH runner failed before session start; falling back to standard dsh-headless.\n",
            "utf8"
          );
          fs.writeFileSync(eventsPath, "", "utf8");
          launch(false);
          return;
        }

        let rawLastMsg = "";
        if (fs.existsSync(lastMessagePath)) {
          rawLastMsg = fs.readFileSync(lastMessagePath, "utf8");
        }
        if (!rawLastMsg.trim()) {
          rawLastMsg = useCustomRunner ? telemetry.lastAgentText : combinedOut.trim();
        }

        const structured = parseStructuredOutput(rawLastMsg);
        if (onExit) {
          onExit({
            exitCode: spawnErr ? -1 : (code ?? (signal ? -1 : 0)),
            signal: signal || null,
            spawnError: spawnErr ? String(spawnErr.message || spawnErr) : null,
            telemetry,
            structured,
            rawLastMessage: rawLastMsg,
            stderrTail: stderrText.slice(-3000),
            usedStandardFallback: handleState.usedStandardFallback,
          });
        }
      });
    };

    child.on("error", (err) => finalize(-1, null, err));
    child.on("close", (code, signal) => finalize(code, signal, null));
  };

  launch(!forceStandardHeadless);
  return handleState;
}

/**
 * Lightweight live probe for DeepSeek Harness health check (e.g. testing opencode-go/deepseek-v4.1-flash).
 */
export function runDshProbe({
  workDir,
  mode = "review",
  sandbox = "",
  provider = DEFAULT_DSH_PROVIDER,
  model = DEFAULT_DSH_MODEL,
  reasoningEffort = "",
  prompt = "Do not run tools or modify files. Reply with exact text: DSH_BRIDGE_OK",
  tempDir,
  timeoutMs = 90000,
  profile = DEFAULT_DSH_PROFILE,
  desktopPatchPath = DEFAULT_DSH_DESKTOP_PATCH,
  dshHome = DEFAULT_DSH_HOME,
  nodeBin = DEFAULT_NODE_BIN,
  dshEntry = DEFAULT_DSH_ENTRY,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let timer = null;
    const resolvedSandbox = sandboxForMode(mode, sandbox);
    const handle = spawnDshProcess({
      mode,
      sandbox: resolvedSandbox,
      workDir,
      prompt,
      provider,
      model,
      reasoningEffort,
      jobDir: tempDir,
      profile,
      desktopPatchPath,
      dshHome,
      nodeBin,
      dshEntry,
      onExit: (res) => {
        if (timer) clearTimeout(timer);
        resolve({
          ...res,
          engine: "dsh",
          mode,
          sandbox: resolvedSandbox,
          provider,
          model,
          reasoningEffort: reasoningEffort || null,
          durationMs: Date.now() - startedAt,
          timedOut: false,
        });
      },
    });

    timer = setTimeout(() => {
      killProcessTree(handle.pid);
      resolve({
        exitCode: -1,
        signal: "TIMEOUT",
        spawnError: `DSH probe timed out after ${timeoutMs}ms`,
        telemetry: { sessionId: null, rateLimited: false, modelRejected: false, effortRejected: false, errors: ["timeout"] },
        structured: null,
        rawLastMessage: "",
        stderrTail: "",
        usedStandardFallback: handle.usedStandardFallback,
        engine: "dsh",
        mode,
        sandbox: resolvedSandbox,
        provider,
        model,
        reasoningEffort: reasoningEffort || null,
        durationMs: Date.now() - startedAt,
        timedOut: true,
      });
    }, timeoutMs);
  });
}
