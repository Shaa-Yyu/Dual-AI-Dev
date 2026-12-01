import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertRepoAllowed,
  loadWorkspaceConfig,
  resolveStageModelConfig,
} from "../server/config.mjs";
import { parseCodexJsonl, parseStructuredOutput } from "../server/codex-runner.mjs";
import {
  auditPathBoundaries,
  auditTestIntegrity,
  checkWorkingTreeClean,
  collectGitChanges,
  runVerificationCommand,
} from "../server/git-guard.mjs";
import { writeReviewMarkdown, writeVerifyMarkdown } from "../server/review-renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "dual-ai@test.local"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Dual AI Test"], { cwd: dir, windowsHide: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "tests", "app.test.js"), "test('ok', () => {});\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "chore: initial"], { cwd: dir, windowsHide: true });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim();
}

test("Workspace whitelist enforces configured DualAI-Workspace boundary", () => {
  const ws = makeTempDir("dual-ai-ws-");
  const inside = path.join(ws, "projects", "demo");
  const outside = makeTempDir("dual-ai-out-");
  fs.mkdirSync(inside, { recursive: true });

  const { config } = loadWorkspaceConfig({ workspaceRoot: ws });
  assert.equal(assertRepoAllowed(inside, config), path.resolve(inside));
  assert.throws(() => assertRepoAllowed(outside, config), /outside allowed Dual-AI workspace roots/);

  const stageCfg = resolveStageModelConfig(config, { preset: "balanced" }, "review");
  assert.equal(stageCfg.model, "gpt-5.6-sol");
  assert.equal(stageCfg.reasoningEffort, "high");

  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("Git guard collects all 4 change categories, checks boundaries, and detects test deletion/skip", () => {
  const repo = makeTempDir("dual-ai-git-");
  const baseCommit = initTempGitRepo(repo);

  // 1. Committed change
  fs.writeFileSync(path.join(repo, "src", "committed.js"), "export const a = 1;\n", "utf8");
  execFileSync("git", ["add", "src/committed.js"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-m", "feat: committed"], { cwd: repo, windowsHide: true });

  // 2. Staged change
  fs.writeFileSync(path.join(repo, "src", "staged.js"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["add", "src/staged.js"], { cwd: repo, windowsHide: true });

  // 3. Unstaged modification + skip addition in test file
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "tests", "app.test.js"), "test.skip('ok', () => {});\n", "utf8");

  // 4. Untracked file (in forbidden area)
  fs.mkdirSync(path.join(repo, "frontend"), { recursive: true });
  fs.writeFileSync(path.join(repo, "frontend", "secret.js"), "console.log(1);\n", "utf8");

  const changes = collectGitChanges(repo, { baseCommit });
  assert.deepEqual(changes.committed, ["src/committed.js"]);
  assert.deepEqual(changes.staged, ["src/staged.js"]);
  assert.ok(changes.unstaged.includes("src/app.js"));
  assert.ok(changes.unstaged.includes("tests/app.test.js"));
  assert.deepEqual(changes.untracked, ["frontend/secret.js"]);
  assert.equal(changes.totalChangedCount, 5);

  const boundary = auditPathBoundaries(changes.allChangedFiles, {
    allowedPaths: ["src/**", "tests/**"],
    forbiddenPaths: ["frontend/**"],
  });
  assert.equal(boundary.passed, false);
  assert.equal(boundary.violations.length, 1);
  assert.equal(boundary.violations[0].file, "frontend/secret.js");
  assert.equal(boundary.violations[0].reason, "matches_forbidden_path");

  const testIntegrity = auditTestIntegrity(repo, { baseCommit });
  assert.equal(testIntegrity.passed, false);
  assert.equal(testIntegrity.skippedTestAdditions.length, 1);

  fs.rmSync(repo, { recursive: true, force: true });
});

test("Cleanliness check allows docs/REVIEW.md snapshot when tolerated", () => {
  const repo = makeTempDir("dual-ai-clean-");
  initTempGitRepo(repo);
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "REVIEW.md"), "# Review\n", "utf8");

  const strict = checkWorkingTreeClean(repo, { allowDirtyPaths: [] });
  assert.equal(strict.isClean, false);

  const tolerated = checkWorkingTreeClean(repo, { allowDirtyPaths: ["docs/REVIEW.md"] });
  assert.equal(tolerated.isClean, true);
  assert.equal(tolerated.tolerated.length, 1);

  fs.rmSync(repo, { recursive: true, force: true });
});

test("Review renderer writes V1.1 8-column docs/REVIEW.md and appends verify section", () => {
  const repo = makeTempDir("dual-ai-rev-");
  const reviewRes = writeReviewMarkdown(repo, {
    runId: "demo-run-1",
    round: 1,
    branch: "dual-ai/test",
    baseCommit: "aaa111",
    headCommit: "bbb222",
    model: "gpt-5.6-sol",
    sessionId: "sess-123",
    reviewOutput: {
      verdict: "changes_requested",
      summary: "Found 1 high severity issue.",
      findings: [
        {
          id: "REV-001",
          severity: "High",
          file: "src/auth.js",
          line: 42,
          problem: "Missing role check",
          impact: "Privilege escalation",
          suggestion: "Require ADMIN role",
          verification: "Add unauthorized role test",
          status: "Open",
        },
      ],
    },
  });

  assert.equal(reviewRes.counts.High, 1);
  const md1 = fs.readFileSync(reviewRes.path, "utf8");
  assert.ok(md1.includes("| ID | Severity | File | Problem | Impact | Suggestion | Verification | Status |"));
  assert.ok(md1.includes("`src/auth.js:42`"));
  assert.ok(md1.includes("REV-001"));

  const verifyRes = writeVerifyMarkdown(repo, {
    runId: "demo-run-1",
    round: 1,
    branch: "dual-ai/test",
    headCommit: "ccc333",
    model: "gpt-5.6-sol",
    sessionId: "sess-456",
    verifyOutput: {
      verdict: "pass",
      summary: "All findings fixed.",
      resolved_ids: ["REV-001"],
      remaining_findings: [],
      new_regressions: [],
      verification_notes: "Tests exit code 0.",
    },
  });
  assert.equal(verifyRes.verdict, "pass");
  const md2 = fs.readFileSync(verifyRes.path, "utf8");
  assert.ok(md2.includes("阶段 6 修复核验"));
  assert.ok(md2.includes("`REV-001`"));

  fs.rmSync(repo, { recursive: true, force: true });
});

test("JSONL parser extracts session_id, rate limits, model rejections, and structured output", () => {
  const jsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_abc_999" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"verdict":"pass","summary":"ok","findings":[]}' } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 45 } }),
  ].join("\n");

  const parsed = parseCodexJsonl(jsonl, "");
  assert.equal(parsed.sessionId, "thr_abc_999");
  assert.equal(parsed.rateLimited, false);
  assert.equal(parsed.modelRejected, false);
  assert.equal(parsed.usage.input_tokens, 120);
  assert.deepEqual(parseStructuredOutput(parsed.lastAgentText), { verdict: "pass", summary: "ok", findings: [] });

  const rl = parseCodexJsonl('{"type":"error","message":"429 Too Many Requests: usage limit reached"}', "");
  assert.equal(rl.rateLimited, true);

  const mr = parseCodexJsonl("", "Error: unsupported model gpt-6.1-sol");
  assert.equal(mr.modelRejected, true);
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
  assert.equal(runHook("git commit -m 'feat: ok'").decision, "allow");
  assert.equal(runHook("git reset --hard HEAD~1").decision, "force_ask");
  assert.equal(runHook("git push origin main --force").decision, "force_ask");
  assert.equal(runHook("git branch -D feature-x").decision, "force_ask");
});

test("Verification runner captures ground-truth exit codes", async () => {
  const dir = makeTempDir("dual-ai-ver-");
  const okRes = await runVerificationCommand(dir, "node -e \"console.log('PASS_MARKER')\"");
  assert.equal(okRes.passed, true);
  assert.equal(okRes.exitCode, 0);
  assert.ok(okRes.stdoutTail.includes("PASS_MARKER"));

  const failRes = await runVerificationCommand(dir, "node -e \"process.exit(2)\"");
  assert.equal(failRes.passed, false);
  assert.equal(failRes.exitCode, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("MCP Stdio Server end-to-end handshake + mock Codex review writes docs/REVIEW.md", async () => {
  const ws = makeTempDir("dual-ai-e2e-ws-");
  const repo = path.join(ws, "projects", "sample-app");
  initTempGitRepo(repo);

  // Create a mock codex.js that echoes JSONL + structured review output to -o file
  const mockCodex = path.join(ws, "mock-codex.js");
  fs.writeFileSync(
    mockCodex,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.155.1-mock");
  process.exit(0);
}
const outIdx = args.indexOf("-o");
const outPath = outIdx >= 0 ? args[outIdx + 1] : "";
// Drain stdin
await new Promise((r) => { process.stdin.resume(); process.stdin.on("end", r); });
const reviewPayload = {
  verdict: "changes_requested",
  summary: "Mock review completed.",
  findings: [
    {
      id: "R-1",
      severity: "Medium",
      file: "src/app.js",
      line: 1,
      problem: "Demo finding",
      impact: "Low risk",
      suggestion: "Add comment",
      verification: "Inspect file",
      status: "Open"
    }
  ]
};
if (outPath) fs.writeFileSync(outPath, JSON.stringify(reviewPayload), "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: "mock-session-001" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(reviewPayload) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 20 } }));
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
      CODEX_ENTRY: mockCodex,
      CODEX_DEFAULT_MODEL: "gpt-5.6-sol",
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

  const callTool = async (name, args) => {
    const res = await rpc("tools/call", { name, arguments: args });
    assert.equal(res.result.isError, false, `Tool ${name} errored: ${JSON.stringify(res.result)}`);
    return JSON.parse(res.result.content[0].text);
  };

  try {
    const initRes = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(initRes.result.serverInfo.name, "dual-ai-codex-bridge");

    const listRes = await rpc("tools/list");
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("codex_start_task"));
    assert.ok(toolNames.includes("codex_poll_task"));

    const health = await callTool("codex_check_health", {});
    assert.equal(health.ok, true);

    const runInit = await callTool("codex_init_run", {
      repo_path: repo,
      task_summary: "E2E mock review test",
      selected_models: { preset: "balanced" },
    });
    assert.equal(runInit.ok, true);

    const started = await callTool("codex_start_task", {
      run_id: runInit.run.runId,
      mode: "review",
      objective: "Review src/app.js",
    });
    assert.equal(started.mode, "review");
    assert.equal(started.sandbox, "read-only");

    const polled = await callTool("codex_poll_task", {
      job_id: started.jobId,
      wait_seconds: 10,
    });
    assert.equal(polled.status, "completed");
    assert.equal(polled.sessionId, "mock-session-001");
    assert.equal(polled.reviewReport.counts.Medium, 1);
    assert.equal(polled.gitAudit.boundaryAudit.passed, true);
    assert.ok(fs.existsSync(path.join(repo, "docs", "REVIEW.md")));
  } finally {
    child.kill();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
