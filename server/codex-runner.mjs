import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CODEX_ENTRY,
  DEFAULT_CODEX_MODEL,
  DEFAULT_NODE_BIN,
} from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = path.join(__dirname, "schemas");

const RATE_LIMIT_RE = /(rate\s*limit|too\s*many\s*requests|usage\s*limit|quota\s*exceeded|\b429\b|try\s*again\s*later)/i;
const MODEL_REJECT_RE = /(model.*not\s*(found|supported|available|allowed)|unsupported\s*model|invalid\s*model|does\s*not\s*exist|access\s*denied.*model|rejected.*model)/i;
const EFFORT_REJECT_RE = /(reasoning[_\s-]*effort|effort.*(unsupported|invalid|not\s*supported))/i;

export function getSchemaPath(mode) {
  if (mode === "implement") return path.join(SCHEMAS_DIR, "implement.schema.json");
  if (mode === "review") return path.join(SCHEMAS_DIR, "review.schema.json");
  if (mode === "verify") return path.join(SCHEMAS_DIR, "verify.schema.json");
  if (mode === "research") return path.join(SCHEMAS_DIR, "research.schema.json");
  if (mode === "deliver") return path.join(SCHEMAS_DIR, "deliver.schema.json");
  return "";
}

export function sandboxForMode(mode, explicitSandbox = "") {
  if (explicitSandbox === "read-only" || explicitSandbox === "workspace-write") {
    return explicitSandbox;
  }
  if (mode === "implement" || mode === "deliver") return "workspace-write";
  return "read-only";
}

export function buildCodexArgs({
  mode,
  sandbox = "",
  repoPath,
  model = DEFAULT_CODEX_MODEL,
  reasoningEffort = "",
  schemaPath = "",
  outputLastMessagePath = "",
  resumeSessionId = "",
  ephemeral = false,
  skipGitRepoCheck = false,
}) {
  const effectiveModel = model || DEFAULT_CODEX_MODEL;

  if (resumeSessionId) {
    const args = ["exec", "resume", "-m", effectiveModel, "-c", 'approval_policy="never"', "--json"];
    if (reasoningEffort) {
      args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
    }
    if (schemaPath) {
      args.push("--output-schema", schemaPath);
    }
    if (outputLastMessagePath) {
      args.push("-o", outputLastMessagePath);
    }
    if (ephemeral) args.push("--ephemeral");
    if (skipGitRepoCheck) args.push("--skip-git-repo-check");
    args.push(resumeSessionId, "-");
    return args;
  }

  const resolvedSandbox = sandboxForMode(mode, sandbox);
  const args = [
    "exec",
    "-C",
    repoPath,
    "-s",
    resolvedSandbox,
    "-m",
    effectiveModel,
    "-c",
    'approval_policy="never"',
    "--json",
  ];
  if (reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
  }
  if (schemaPath) {
    args.push("--output-schema", schemaPath);
  }
  if (outputLastMessagePath) {
    args.push("-o", outputLastMessagePath);
  }
  if (ephemeral) args.push("--ephemeral");
  if (skipGitRepoCheck) args.push("--skip-git-repo-check");
  args.push("-");
  return args;
}

/**
 * Extracts ground-truth telemetry from Codex CLI JSONL stdout + stderr.
 */
export function parseCodexJsonl(jsonlText, stderrText = "") {
  let sessionId = null;
  let rateLimited = false;
  let modelRejected = false;
  let effortRejected = false;
  let lastAgentText = "";
  let usage = null;
  const errors = [];
  const activity = [];
  let eventCount = 0;

  for (const rawLine of String(jsonlText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      if (RATE_LIMIT_RE.test(line)) rateLimited = true;
      if (MODEL_REJECT_RE.test(line)) modelRejected = true;
      if (EFFORT_REJECT_RE.test(line)) effortRejected = true;
      continue;
    }
    eventCount += 1;

    const candidateId =
      evt.thread_id ||
      evt.session_id ||
      evt.thread?.id ||
      evt.session?.id ||
      null;
    if (candidateId && !sessionId) {
      sessionId = String(candidateId);
    }

    if (evt.usage && typeof evt.usage === "object") {
      usage = evt.usage;
    }

    const type = String(evt.type || "");
    if (type.includes("error") || type === "turn.failed" || evt.error) {
      const errMsg =
        typeof evt.error === "string"
          ? evt.error
          : evt.error?.message || evt.message || JSON.stringify(evt);
      errors.push(String(errMsg));
      if (RATE_LIMIT_RE.test(errMsg)) rateLimited = true;
      if (MODEL_REJECT_RE.test(errMsg)) modelRejected = true;
      if (EFFORT_REJECT_RE.test(errMsg)) effortRejected = true;
    }

    const item = evt.item || null;
    if (item && typeof item === "object") {
      const itemType = String(item.type || "");
      if (itemType === "agent_message" && typeof item.text === "string") {
        lastAgentText = item.text;
      } else if (itemType === "command_execution" && item.command) {
        activity.push({
          type: "command",
          status: item.status || type,
          command: String(item.command).slice(0, 160),
          exitCode: item.exit_code ?? null,
        });
      } else if (itemType === "file_change" || itemType === "patch_apply") {
        activity.push({
          type: "file_change",
          status: item.status || type,
          changes: Array.isArray(item.changes)
            ? item.changes.map((c) => c.path || c).slice(0, 10)
            : [],
        });
      }
    } else if (type === "thread.started" || type === "turn.started" || type === "turn.completed") {
      activity.push({ type });
    }
  }

  const stderrStr = String(stderrText || "");
  if (RATE_LIMIT_RE.test(stderrStr)) rateLimited = true;
  if (MODEL_REJECT_RE.test(stderrStr)) modelRejected = true;
  if (EFFORT_REJECT_RE.test(stderrStr)) effortRejected = true;

  return {
    eventCount,
    sessionId,
    rateLimited,
    modelRejected,
    effortRejected,
    usage,
    errors: errors.slice(-10),
    recentActivity: activity.slice(-12),
    lastAgentText,
  };
}

export function parseStructuredOutput(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // fall through
      }
    }
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        // fall through
      }
    }
    return null;
  }
}

export function killProcessTree(pid) {
  if (!pid || typeof pid !== "number") return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // ignore already-exited
  }
}

/**
 * Spawns Codex CLI directly via node.exe -> codex.js (or native executable) with stdin prompt.
 */
export function spawnCodexProcess({
  mode,
  sandbox = "",
  repoPath,
  prompt,
  model = DEFAULT_CODEX_MODEL,
  reasoningEffort = "",
  schemaPath = "",
  jobDir,
  resumeSessionId = "",
  ephemeral = false,
  skipGitRepoCheck = false,
  nodeBin = DEFAULT_NODE_BIN,
  codexEntry = DEFAULT_CODEX_ENTRY,
  onExit,
}) {
  fs.mkdirSync(jobDir, { recursive: true });
  const promptPath = path.join(jobDir, "prompt.txt");
  const eventsPath = path.join(jobDir, "events.jsonl");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMessagePath = path.join(jobDir, "last_message.json");

  fs.writeFileSync(promptPath, String(prompt || ""), "utf8");
  fs.writeFileSync(eventsPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");

  const codexArgs = buildCodexArgs({
    mode,
    sandbox,
    repoPath,
    model,
    reasoningEffort,
    schemaPath,
    outputLastMessagePath: lastMessagePath,
    resumeSessionId,
    ephemeral,
    skipGitRepoCheck,
  });

  const isNativeExecutable = !/\.(m?js|cjs)$/i.test(String(codexEntry || ""));
  const spawnCmd = isNativeExecutable ? codexEntry : nodeBin;
  const spawnArgs = isNativeExecutable ? codexArgs : [codexEntry, ...codexArgs];

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: repoPath,
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      NO_COLOR: "1",
    },
  });

  const eventsStream = fs.createWriteStream(eventsPath, { flags: "a", encoding: "utf8" });
  const stderrStream = fs.createWriteStream(stderrPath, { flags: "a", encoding: "utf8" });

  child.stdout.on("data", (chunk) => {
    eventsStream.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderrStream.write(chunk);
  });

  child.stdin.on("error", () => {
    // Ignore EPIPE if child exits immediately
  });
  child.stdin.end(String(prompt || ""), "utf8");

  let settled = false;
  const finalize = (code, signal, spawnErr = null) => {
    if (settled) return;
    settled = true;
    eventsStream.end(() => {
      stderrStream.end(() => {
        const eventsText = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
        const stderrText = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
        const telemetry = parseCodexJsonl(eventsText, stderrText);
        let rawLastMsg = "";
        if (fs.existsSync(lastMessagePath)) {
          rawLastMsg = fs.readFileSync(lastMessagePath, "utf8");
        }
        if (!rawLastMsg.trim() && telemetry.lastAgentText) {
          rawLastMsg = telemetry.lastAgentText;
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
          });
        }
      });
    });
  };

  child.on("error", (err) => finalize(-1, null, err));
  child.on("close", (code, signal) => finalize(code, signal, null));

  return {
    child,
    pid: child.pid,
    codexArgs,
    files: {
      promptPath,
      eventsPath,
      stderrPath,
      lastMessagePath,
    },
  };
}

/**
 * Synchronous-awaitable lightweight probe for health check & model availability test.
 */
export function runCodexProbe({
  repoPath,
  mode = "review",
  sandbox = "",
  model = DEFAULT_CODEX_MODEL,
  reasoningEffort = "",
  prompt = "Reply with exact text: CODEX_BRIDGE_OK",
  tempDir,
  timeoutMs = 90000,
  nodeBin = DEFAULT_NODE_BIN,
  codexEntry = DEFAULT_CODEX_ENTRY,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let timer = null;
    const handle = spawnCodexProcess({
      mode,
      sandbox,
      repoPath,
      prompt,
      model,
      reasoningEffort,
      schemaPath: "",
      jobDir: tempDir,
      ephemeral: true,
      skipGitRepoCheck: true,
      nodeBin,
      codexEntry,
      onExit: (res) => {
        if (timer) clearTimeout(timer);
        resolve({
          ...res,
          engine: "codex",
          mode,
          sandbox: sandboxForMode(mode, sandbox),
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
        spawnError: `Probe timed out after ${timeoutMs}ms`,
        telemetry: { sessionId: null, rateLimited: false, modelRejected: false, effortRejected: false, errors: ["timeout"] },
        structured: null,
        rawLastMessage: "",
        stderrTail: "",
        engine: "codex",
        mode,
        sandbox: sandboxForMode(mode, sandbox),
        model,
        reasoningEffort: reasoningEffort || null,
        durationMs: Date.now() - startedAt,
        timedOut: true,
      });
    }, timeoutMs);
  });
}
