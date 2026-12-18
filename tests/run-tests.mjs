import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertWorkspaceAllowed,
  extractDshDesktopRoutes,
  loadWorkspaceConfig,
  resolveStageModelConfig,
} from "../server/config.mjs";
import { parseCodexJsonl, parseStructuredOutput } from "../server/codex-runner.mjs";
import { buildDshPatchYaml, parseDshJsonl } from "../server/dsh-runner.mjs";
import {
  auditPathBoundaries,
  auditTestIntegrity,
  captureDirSnapshot,
  checkWorkingTreeClean,
  collectGitChanges,
  detectWorkspaceMode,
  diffDirSnapshots,
  runVerificationCommand,
} from "../server/audit-guard.mjs";
import { writeReviewMarkdown, writeVerifyMarkdown } from "../server/review-renderer.mjs";
import { createStateStore } from "../server/state-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "multi-agent@test.local"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Multi Agent Test"], { cwd: dir, windowsHide: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "tests", "app.test.js"), "test('ok', () => {});\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "chore: initial"], { cwd: dir, windowsHide: true });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim();
}

test("Workspace whitelist, sensitive path guard, and multi-engine preset resolution", () => {
  const ws = makeTempDir("multi-ws-");
  const inside = path.join(ws, "projects", "demo");
  const outside = makeTempDir("multi-out-");
  fs.mkdirSync(inside, { recursive: true });

  const { config } = loadWorkspaceConfig({
    workspaceRoot: ws,
    extraAllowedRootsOverride: [],
  });
  assert.equal(assertWorkspaceAllowed(inside, config), path.resolve(inside));
  assert.throws(() => assertWorkspaceAllowed(outside, config), /outside allowed workspace roots/);
  if (process.platform === "win32") {
    assert.throws(() => assertWorkspaceAllowed("C:\\Windows\\System32", config), /sensitive system/);
  }

  // Codex presets default to gpt-6.3-astra with low/medium reasoning effort
  const codexReview = resolveStageModelConfig(config, { preset: "balanced" }, "review", "codex");
  assert.equal(codexReview.model, "gpt-6.3-astra");
  assert.equal(codexReview.reasoningEffort, "medium");

  const codexVerify = resolveStageModelConfig(config, { preset: "balanced" }, "verify", "codex");
  assert.equal(codexVerify.model, "gpt-6.3-astra");
  assert.equal(codexVerify.reasoningEffort, "low");

  // DSH presets stay pinned to OpenCode Go V4.1 Flash across all presets (no auto-switching)
  const dshBalanced = resolveStageModelConfig(config, { preset: "balanced" }, "implement", "dsh");
  assert.equal(dshBalanced.provider, "opencode-go");
  assert.equal(dshBalanced.model, "opencode-go/deepseek-v4.1-flash");

  const dshDeep = resolveStageModelConfig(config, { preset: "deep" }, "implement", "dsh");
  assert.equal(dshDeep.provider, "opencode-go");
  assert.equal(dshDeep.model, "opencode-go/deepseek-v4.1-flash");

  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("DSH desktop route extractor parses OpenCode Go & DeepSeek models and generates runtime patch YAML", () => {
  const tmp = makeTempDir("dsh-route-");
  const fakeDesktopPatch = path.join(tmp, "cordis.patch.yml");
  fs.writeFileSync(
    fakeDesktopPatch,
    `- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    models:
      - id: deepseek-flash
        name: DeepSeek-V4.1-Flash
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      opencode-go:
        displayName: OpenCode Go
        api: anthropic-messages
        baseURL: https://opencode.ai/inference/anthropic
        apiKeyEnv: OPENCODE_CONSOLE_TOKEN
        models:
          - id: opencode-go/deepseek-v4.1-flash
            name: DeepSeek V4.1 Flash 1214
          - id: opencode-go/deepseek-v4-pro
            name: DeepSeek V4 Pro
`,
    "utf8"
  );

  const routes = extractDshDesktopRoutes(fakeDesktopPatch);
  assert.equal(routes.exists, true);
  assert.ok(routes.rawBlocks.llmPiAi.includes("opencode-go/deepseek-v4.1-flash"));
  assert.equal(routes.providers.length, 2);
  const goProv = routes.providers.find((p) => p.id === "opencode-go");
  assert.equal(goProv.models.length, 2);

  const roPatch = buildDshPatchYaml({
    desktopPatchPath: fakeDesktopPatch,
    provider: "opencode-go",
    model: "opencode-go/deepseek-v4.1-flash",
    reasoningEffort: "medium",
    sandbox: "read-only",
    workDir: tmp,
    useCustomRunner: true,
  });
  assert.ok(roPatch.includes("id: credentials"));
  assert.ok(roPatch.includes('provider: "opencode-go"'));
  assert.ok(roPatch.includes('model: "opencode-go/deepseek-v4.1-flash"'));
  assert.ok(roPatch.includes('policy: "never"'));
  assert.ok(roPatch.includes("id: tool-str-replace-editor"));
  assert.ok(roPatch.includes("id: multi-agent-dsh-runner"));

  const fbPatch = buildDshPatchYaml({
    desktopPatchPath: fakeDesktopPatch,
    provider: "opencode-go",
    model: "opencode-go/deepseek-v4.1-flash",
    sandbox: "workspace-write",
    workDir: tmp,
    useCustomRunner: false,
  });
  assert.ok(!fbPatch.includes("id: multi-agent-dsh-runner"));
  assert.ok(!fbPatch.includes("id: tool-str-replace-editor"));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Dual-mode audit guard: Git 4-category accounting + Non-Git directory snapshot diff", () => {
  // Part A: Git mode
  const repo = makeTempDir("multi-git-");
  const baseCommit = initTempGitRepo(repo);
  assert.equal(detectWorkspaceMode(repo).mode, "git");

  fs.writeFileSync(path.join(repo, "src", "committed.js"), "export const a = 1;\n", "utf8");
  execFileSync("git", ["add", "src/committed.js"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-m", "feat: committed"], { cwd: repo, windowsHide: true });

  fs.writeFileSync(path.join(repo, "src", "staged.js"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["add", "src/staged.js"], { cwd: repo, windowsHide: true });

  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "tests", "app.test.js"), "test.skip('ok', () => {});\n", "utf8");

  fs.mkdirSync(path.join(repo, "frontend"), { recursive: true });
  fs.writeFileSync(path.join(repo, "frontend", "secret.js"), "console.log(1);\n", "utf8");

  const changes = collectGitChanges(repo, { baseCommit });
  assert.equal(changes.totalChangedCount, 5);

  const boundary = auditPathBoundaries(changes.allChangedFiles, {
    allowedPaths: ["src/**", "tests/**"],
    forbiddenPaths: ["frontend/**"],
  });
  assert.equal(boundary.passed, false);
  assert.equal(boundary.violations[0].file, "frontend/secret.js");

  const testIntegrity = auditTestIntegrity(repo, { baseCommit });
  assert.equal(testIntegrity.passed, false);
  assert.equal(testIntegrity.skippedTestAdditions.length, 1);

  fs.rmSync(repo, { recursive: true, force: true });

  // Part B: Non-Git general task mode
  const taskDir = makeTempDir("multi-general-");
  assert.equal(detectWorkspaceMode(taskDir).mode, "general");
  fs.writeFileSync(path.join(taskDir, "notes.md"), "v1\n", "utf8");
  fs.writeFileSync(path.join(taskDir, "obsolete.txt"), "bye\n", "utf8");
  const snap1 = captureDirSnapshot(taskDir);

  fs.writeFileSync(path.join(taskDir, "notes.md"), "v2 updated\n", "utf8");
  fs.writeFileSync(path.join(taskDir, "report.md"), "# Final Report\n", "utf8");
  fs.unlinkSync(path.join(taskDir, "obsolete.txt"));
  const snap2 = captureDirSnapshot(taskDir);

  const diff = diffDirSnapshots(snap1, snap2);
  assert.deepEqual(diff.added, ["report.md"]);
  assert.deepEqual(diff.modified, ["notes.md"]);
  assert.deepEqual(diff.deleted, ["obsolete.txt"]);
  assert.equal(diff.totalChangedCount, 3);

  fs.rmSync(taskDir, { recursive: true, force: true });
});

test("Cleanliness check allows docs/REVIEW.md snapshot when tolerated", () => {
  const repo = makeTempDir("multi-clean-");
  initTempGitRepo(repo);
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "REVIEW.md"), "# Review\n", "utf8");

  assert.equal(checkWorkingTreeClean(repo, { allowDirtyPaths: [] }).isClean, false);
  const tolerated = checkWorkingTreeClean(repo, { allowDirtyPaths: ["docs/REVIEW.md"] });
  assert.equal(tolerated.isClean, true);
  assert.equal(tolerated.tolerated.length, 1);

  fs.rmSync(repo, { recursive: true, force: true });
});

test("Review renderer supports Codex + DSH cross-review append and verify section", () => {
  const repo = makeTempDir("multi-rev-");
  const r1 = writeReviewMarkdown(repo, {
    runId: "run-1",
    round: 1,
    branch: "dual-ai/test",
    baseCommit: "aaa",
    headCommit: "bbb",
    engine: "codex",
    model: "gpt-5.6-sol",
    sessionId: "codex-s1",
    reviewOutput: {
      verdict: "changes_requested",
      summary: "Codex found 1 high issue.",
      findings: [
        {
          id: "REV-001",
          severity: "High",
          file: "src/auth.js",
          line: 42,
          problem: "Missing role check",
          impact: "Privilege escalation",
          suggestion: "Require ADMIN role",
          verification: "Add test",
          status: "Open",
        },
      ],
    },
  });
  assert.equal(r1.counts.High, 1);

  const r2 = writeReviewMarkdown(repo, {
    runId: "run-1",
    round: 1,
    branch: "dual-ai/test",
    baseCommit: "aaa",
    headCommit: "bbb",
    engine: "dsh",
    model: "opencode-go/deepseek-v4.1-flash",
    sessionId: "dsh-s1",
    appendCrossReview: true,
    reviewOutput: {
      verdict: "pass",
      summary: "DSH cross-review confirmed no extra critical issues.",
      findings: [],
    },
  });
  assert.equal(r2.appended, true);

  const md = fs.readFileSync(r1.path, "utf8");
  assert.ok(md.includes("REV-001"));
  assert.ok(md.includes("交叉审查补充"));
  assert.ok(md.includes("opencode-go/deepseek-v4.1-flash"));

  const v1 = writeVerifyMarkdown(repo, {
    runId: "run-1",
    round: 1,
    branch: "dual-ai/test",
    headCommit: "ccc",
    engine: "codex",
    model: "gpt-5.6-sol",
    sessionId: "codex-v1",
    verifyOutput: {
      verdict: "pass",
      summary: "Fixed.",
      resolved_ids: ["REV-001"],
      remaining_findings: [],
      new_regressions: [],
      verification_notes: "All tests pass.",
    },
  });
  assert.equal(v1.verdict, "pass");
  assert.ok(fs.readFileSync(v1.path, "utf8").includes("修复核验"));

  fs.rmSync(repo, { recursive: true, force: true });
});

test("State store enforces per-path write locks while allowing non-overlapping parallel directories", () => {
  const meta = makeTempDir("multi-lock-");
  const store = createStateStore(meta);
  const dirA = path.join(meta, "dirA");
  const dirB = path.join(meta, "dirB");

  store.acquireWriteLock(dirA, { runId: "r1", jobId: "j1", engine: "codex", mode: "implement" });
  // Same directory must throw
  assert.throws(
    () => store.acquireWriteLock(dirA, { runId: "r1", jobId: "j2", engine: "dsh", mode: "implement" }),
    /Write lock active/
  );
  // Different directory succeeds in parallel
  store.acquireWriteLock(dirB, { runId: "r1", jobId: "j2", engine: "dsh", mode: "deliver" });
  assert.equal(store.listActiveLocks().length, 2);

  store.releaseWriteLock(dirA, "j1");
  store.releaseWriteLock(dirB, "j2");
  assert.equal(store.listActiveLocks().length, 0);

  fs.rmSync(meta, { recursive: true, force: true });
});

test("JSONL parsers for Codex and DSH extract telemetry and structured output", () => {
  const codexJsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_999" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"verdict":"pass","summary":"ok","findings":[]}' } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 45 } }),
  ].join("\n");
  const cp = parseCodexJsonl(codexJsonl, "");
  assert.equal(cp.sessionId, "thr_999");
  assert.deepEqual(parseStructuredOutput(cp.lastAgentText), { verdict: "pass", summary: "ok", findings: [] });

  const dshJsonl = [
    JSON.stringify({ type: "session.started", session_id: "session-dsh-1", provider: "opencode-go", model: "opencode-go/deepseek-v4.1-flash" }),
    JSON.stringify({ type: "tool.call", name: "read_file", argumentsPreview: '{"path":"README.md"}' }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 80, output_tokens: 30 } }),
  ].join("\n");
  const dp = parseDshJsonl(dshJsonl, "");
  assert.equal(dp.sawSessionStarted, true);
  assert.equal(dp.sessionId, "session-dsh-1");
  assert.equal(dp.usage.input_tokens, 80);
  assert.equal(dp.recentActivity.length, 3);
});

test("Antigravity PreToolUse hook blocks destructive Git commands and allows safe ones", () => {
  const hookScript = path.join(PLUGIN_ROOT, "hooks", "git-safety-guard.mjs");
  const runHook = (commandLine) => {
    const out = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({
        toolCall: { name: "run_command", args: { CommandLine: commandLine } },
      }),
      encoding: "utf8",
      windowsHide: true,
    });
    return JSON.parse(out);
  };

  assert.equal(runHook("git status").decision, "allow");
  assert.equal(runHook("git reset --hard HEAD~1").decision, "force_ask");
  assert.equal(runHook("git push origin main --force").decision, "force_ask");
});

test("Verification runner captures ground-truth exit codes", async () => {
  const dir = makeTempDir("multi-ver-");
  const okRes = await runVerificationCommand(dir, 'node -e "console.log(\'PASS_MARKER\')"');
  assert.equal(okRes.passed, true);
  assert.equal(okRes.exitCode, 0);
  const failRes = await runVerificationCommand(dir, 'node -e "process.exit(2)"');
  assert.equal(failRes.passed, false);
  assert.equal(failRes.exitCode, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("MCP Server E2E: resources/ui Task Tree + parallel Codex/DSH cross-review + general non-Git delivery", async () => {
  const ws = makeTempDir("multi-e2e-ws-");
  const repo = path.join(ws, "projects", "sample-app");
  initTempGitRepo(repo);

  // Mock Codex CLI
  const mockCodex = path.join(ws, "mock-codex.js");
  fs.writeFileSync(
    mockCodex,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.155.1-mock"); process.exit(0); }
const outIdx = args.indexOf("-o");
const outPath = outIdx >= 0 ? args[outIdx + 1] : "";
await new Promise((r) => { process.stdin.resume(); process.stdin.on("end", r); });
const reviewPayload = {
  verdict: "changes_requested",
  summary: "Mock Codex review completed.",
  findings: [{
    id: "C-1", severity: "Medium", file: "src/app.js", line: 1,
    problem: "Demo finding", impact: "Low", suggestion: "Add doc", verification: "Check", status: "Open"
  }]
};
if (outPath) fs.writeFileSync(outPath, JSON.stringify(reviewPayload), "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-sess-001" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(reviewPayload) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 20 } }));
`,
    "utf8"
  );

  // Mock DSH CLI (reads DSH_MULTI_AGENT_CONFIG like real custom Cordis runner!)
  const mockDsh = path.join(ws, "mock-dsh.js");
  fs.writeFileSync(
    mockDsh,
    `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.1.1-rc.2-mock"); process.exit(0); }
const cfgPath = process.env.DSH_MULTI_AGENT_CONFIG;
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const promptText = fs.readFileSync(cfg.promptPath, "utf8");
const emit = (obj) => {
  const line = JSON.stringify(obj) + "\\n";
  fs.appendFileSync(cfg.eventsPath, line, "utf8");
  process.stdout.write(line);
};
emit({ type: "session.started", session_id: "dsh-sess-001", provider: cfg.provider, model: cfg.model });
if (promptText.includes("Mode: deliver")) {
  fs.writeFileSync(path.join(cfg.cwd, "brief.md"), "# Generated Brief\\nOK\\n", "utf8");
  const deliverPayload = {
    status: "completed",
    summary: "Generated brief.md deliverable.",
    deliverables: [{ path: "brief.md", type: "markdown", description: "Executive brief" }],
    verification_checks: [{ check: "file_exists", passed: true, note: "brief.md created" }],
    risks: []
  };
  fs.writeFileSync(cfg.outputPath, JSON.stringify(deliverPayload), "utf8");
} else {
  const reviewPayload = {
    verdict: "pass",
    summary: "Mock DSH cross-review passed.",
    findings: []
  };
  fs.writeFileSync(cfg.outputPath, JSON.stringify(reviewPayload), "utf8");
}
emit({ type: "turn.completed", usage: { input_tokens: 15, output_tokens: 25 } });
`,
    "utf8"
  );

  const serverScript = path.join(PLUGIN_ROOT, "server", "index.mjs");
  const child = spawn(process.execPath, [serverScript], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      DUAL_AI_WORKSPACE_ROOT: ws,
      MULTI_AGENT_EXTRA_ALLOWED_ROOTS: ws,
      CODEX_ENTRY: mockCodex,
      DSH_ENTRY: mockDsh,
      CODEX_DEFAULT_MODEL: "gpt-6.3-astra",
      DSH_DEFAULT_PROVIDER: "opencode-go",
      DSH_DEFAULT_MODEL: "opencode-go/deepseek-v4.1-flash",
    },
  });

  const pending = new Map();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`RPC timeout on ${method}`)), 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const callToolRaw = async (name, args) => {
    const res = await rpc("tools/call", { name, arguments: args });
    assert.equal(res.result.isError, false, `Tool ${name} errored: ${JSON.stringify(res.result)}`);
    return res.result;
  };
  const callTool = async (name, args) => {
    const raw = await callToolRaw(name, args);
    return JSON.parse(raw.content[0].text);
  };

  try {
    // 1. Handshake & Capabilities
    const initRes = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(initRes.result.serverInfo.name, "multi-agent-bridge");
    assert.ok(initRes.result.capabilities.resources);

    // 2. Resources & MCP App HTML
    const resList = await rpc("resources/list");
    assert.ok(resList.result.resources.some((r) => r.uri === "ui://multi-agent/task-tree.html" && r.mimeType === "text/html;profile=mcp-app"));
    const resRead = await rpc("resources/read", { uri: "ui://multi-agent/task-tree.html" });
    assert.ok(resRead.result.contents[0].text.includes("<!doctype html>"));

    // 3. Tools metadata (entrypoints & app visibility)
    const listRes = await rpc("tools/list");
    const treeTool = listRes.result.tools.find((t) => t.name === "multi_task_tree");
    assert.equal(treeTool._meta.ui.resourceUri, "ui://multi-agent/task-tree.html");
    assert.equal(treeTool._meta["com.google.antigravity/ui"].entrypoints.length, 2);
    const appTool = listRes.result.tools.find((t) => t.name === "app_get_task_tree");
    assert.deepEqual(appTool._meta.ui.visibility, ["app"]);

    // 4. Health check
    const health = await callTool("multi_check_health", {});
    assert.equal(health.ok, true);
    assert.equal(health.checks.dshDefaultModel, "opencode-go/deepseek-v4.1-flash");

    // 5. Git mode parallel cross-review (Codex + DSH concurrently!)
    const gitRun = await callTool("multi_init_run", {
      workspace_path: repo,
      task_summary: "E2E parallel cross review",
      collaboration_mode: "cross_review",
      delivery_type: "code_repo",
      selected_models: { preset: "balanced" },
    });
    assert.equal(gitRun.run.workspaceMode, "git");

    const jCodex = await callTool("multi_start_task", {
      run_id: gitRun.run.runId,
      engine: "codex",
      mode: "review",
      node_id: "rev-codex",
      node_title: "Codex 独立审查",
      objective: "Review src/app.js",
    });
    const jDsh = await callTool("multi_start_task", {
      run_id: gitRun.run.runId,
      engine: "dsh",
      mode: "review",
      node_id: "rev-dsh",
      node_title: "DSH 交叉审查",
      append_cross_review: true,
      objective: "Cross-review src/app.js",
    });

    // Wait for both jobs via batch long-poll
    let polled;
    for (let i = 0; i < 4; i++) {
      polled = await callTool("multi_poll_tasks", {
        job_ids: [jCodex.jobId, jDsh.jobId],
        wait_seconds: 10,
      });
      if (polled.allTerminal) break;
    }
    assert.equal(polled.allTerminal, true);
    assert.equal(polled.jobs.every((j) => j.status === "completed"), true);
    assert.ok(fs.existsSync(path.join(repo, "docs", "REVIEW.md")));

    // Check sidebar Task Tree structuredContent via multi_task_tree & app_get_task_tree
    const treeRaw = await callToolRaw("multi_task_tree", { run_id: gitRun.run.runId });
    assert.equal(treeRaw.structuredContent.hasRun, true);
    assert.equal(treeRaw.structuredContent.nodes.length, 3); // root + rev-codex + rev-dsh

    const appRaw = await callToolRaw("app_get_task_tree", { run_id: gitRun.run.runId });
    assert.equal(appRaw.structuredContent.summary.done, 2);

    // 6. General non-Git delivery mode E2E
    const genDir = path.join(ws, "tasks", "demo-report");
    const genRun = await callTool("multi_init_run", {
      workspace_path: genDir,
      allow_create: true,
      task_summary: "E2E general doc delivery",
      collaboration_mode: "serial",
      delivery_type: "doc_report",
    });
    assert.equal(genRun.run.workspaceMode, "general");

    const jDeliver = await callTool("multi_start_task", {
      run_id: genRun.run.runId,
      engine: "dsh",
      mode: "deliver",
      node_id: "write-brief",
      objective: "Write brief.md report",
    });
    const delPoll = await callTool("multi_poll_tasks", { job_id: jDeliver.jobId, wait_seconds: 10 });
    assert.equal(delPoll.job.status, "completed");
    assert.equal(delPoll.job.provider, "opencode-go");
    assert.equal(delPoll.job.model, "opencode-go/deepseek-v4.1-flash");

    const auditGen = await callTool("multi_audit_changes", {
      run_id: genRun.run.runId,
      expected_artifacts: ["brief.md"],
    });
    assert.equal(auditGen.ok, true);
    assert.equal(auditGen.workspaceMode, "general");
    assert.ok(auditGen.changes.added.includes("brief.md"));
    assert.equal(auditGen.artifactChecks[0].passed, true);
  } finally {
    child.kill();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
