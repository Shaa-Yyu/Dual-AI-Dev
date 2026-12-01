#!/usr/bin/env node
/**
 * dual-ai-dev MCP Server (`codex-bridge`)
 * Bridges Antigravity (Gemini) <-> Local Codex CLI with:
 * - Isolated Dual-AI shared workspace whitelist (configured via DUAL_AI_WORKSPACE_ROOT)
 * - Pre-start configurable model & preset management (default: gpt-5.6-sol)
 * - Async start / long-poll / cancel lifecycle with durable resume state
 * - Read-only Codex review + deterministic bridge rendering of docs/REVIEW.md
 * - 4-category Git change accounting, path boundary audit, anti-test-deletion check
 * - Real exit-code verification runner
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertRepoAllowed,
  DEFAULT_CODEX_ENTRY,
  DEFAULT_CODEX_MODEL,
  DEFAULT_GIT_BIN,
  DEFAULT_NODE_BIN,
  DEFAULT_WORKSPACE_ROOT,
  loadWorkspaceConfig,
  resolveStageModelConfig,
  saveWorkspaceConfig,
} from "./config.mjs";
import {
  getSchemaPath,
  killProcessTree,
  parseCodexJsonl,
  runCodexProbe,
  sandboxForMode,
  spawnCodexProcess,
} from "./codex-runner.mjs";
import {
  auditPathBoundaries,
  auditTestIntegrity,
  checkWorkingTreeClean,
  collectGitChanges,
  getDiffSnippet,
  getGitRepoInfo,
  runVerificationCommand,
} from "./git-guard.mjs";
import { McpStdioServer } from "./mcp-stdio.mjs";
import { writeReviewMarkdown, writeVerifyMarkdown } from "./review-renderer.mjs";
import { createStateStore } from "./state-store.mjs";

function parseCliArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : "";
}

const DATA_DIR = parseCliArg("--data-dir") || path.join(os.tmpdir(), "dual-ai-dev-data");
const activeJobs = new Map(); // jobId -> { child, pid, repoPath, runId, donePromise, waiters: Set<fn> }

function getRuntime() {
  const loaded = loadWorkspaceConfig({
    workspaceRoot: DEFAULT_WORKSPACE_ROOT,
    fallbackDataDir: DATA_DIR,
  });
  const store = createStateStore(loaded.metaDir);
  return { ...loaded, store };
}

function buildHandoffPrompt({
  mode,
  runState,
  objective,
  allowedPaths = [],
  forbiddenPaths = [],
  acceptanceCriteria = [],
  extraInstructions = "",
  diffSnippet = "",
  reviewContent = "",
  verificationSummary = "",
}) {
  const lines = [
    `# Dual-AI 协作交接块（Mode: ${mode}）`,
    "",
    `当前分支：${runState.branch}`,
    `基准 Commit：${runState.baseCommit || "(none)"}`,
    `最近 Commit：${runState.latestCommit || runState.baseCommit || "(none)"}`,
    `当前阶段：${runState.stage}`,
    `本次目标：${objective}`,
    `允许修改范围：${mode === "implement" ? (allowedPaths.length ? allowedPaths.join(", ") : "按任务与 PLAN.md 约定") : "只读模式（严禁修改任何文件）"}`,
    `禁止修改范围：${forbiddenPaths.length ? forbiddenPaths.join(", ") : (mode === "implement" ? "不得越权改动无关模块" : "全部文件（只读）")}`,
    `验收标准：${acceptanceCriteria.length ? acceptanceCriteria.join("；") : "符合仓库既有测试、静态检查与项目规范"}`,
    "",
    "## 必读要求",
    "1. 请先检查当前仓库的真实代码与 Git 状态，读取根目录 AGENTS.md、docs/PLAN.md 及相关源码（如存在），不得仅凭口头摘要臆测。",
    "2. 严禁通过删除测试、跳过测试或屏蔽错误来制造通过假象。",
    "3. 必须严格按照指定的 JSON Schema 返回最终结构化结果。",
  ];

  if (mode === "implement") {
    lines.push(
      "4. 先检查 PLAN.md / 数据模型 / 现有实现；如发现必须推翻重要技术方案的重大架构问题，请不要擅自大改，直接返回 status=\"architecture_blocked\" 并填写 architecture_concerns 供人类开发者决策。",
      "5. 请直接在工作区修改允许范围内的文件并运行相关测试，但不要执行 git commit / git push / git reset 等写 Git 历史命令（交由外部审计门禁通过后统一提交）。"
    );
  } else if (mode === "review") {
    lines.push(
      "4. 你处于只读审查模式：不要修改任何文件（docs/REVIEW.md 会由外部桥接器根据你的结构化 findings 自动生成）。",
      "5. 只报告有真实代码与行号依据的问题（file + line），不制造无意义的纯代码风格挑刺；按 Critical / High / Medium / Low 准确分级，status 初始均为 Open。"
    );
  } else if (mode === "verify") {
    lines.push(
      "4. 你处于只读核验模式：不要修改任何文件，不要重复全量项目审查。",
      "5. 只针对最新修复的 Git Diff、docs/REVIEW.md 中待关闭问题清单、真实测试结果以及是否引入新回归进行核验。"
    );
  }

  if (extraInstructions) {
    lines.push("", "## 补充说明", extraInstructions);
  }
  if (reviewContent) {
    lines.push("", "## 当前 docs/REVIEW.md 内容", "```markdown", reviewContent, "```");
  }
  if (verificationSummary) {
    lines.push("", "## 实跑验证命令结果（真实退出码与日志）", verificationSummary);
  }
  if (diffSnippet) {
    lines.push("", "## 本次待审查/核验 Git Diff 摘要", "```diff", diffSnippet, "```");
  }

  return lines.join("\n");
}

function notifyWaiters(jobId) {
  const entry = activeJobs.get(jobId);
  if (!entry) return;
  for (const fn of entry.waiters) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  entry.waiters.clear();
}

function startCodexJobInternal({
  runtime,
  runState,
  mode,
  objective,
  allowedPaths = [],
  forbiddenPaths = [],
  acceptanceCriteria = [],
  extraInstructions = "",
  modelOverride = "",
  reasoningEffortOverride = undefined,
  resumeSessionId = "",
  includeDiff = true,
  allowDirtyPaths = [],
}) {
  const { config, store } = runtime;
  const repoPath = assertRepoAllowed(runState.repoPath, config);
  const gitInfo = getGitRepoInfo(repoPath);

  const defaultTolerated = ["docs/REVIEW.md"];
  const tolerated = [...new Set([...defaultTolerated, ...allowDirtyPaths])];

  // For implement/review/verify, ensure working tree cleanliness according to handoff discipline
  const cleanCheck = checkWorkingTreeClean(repoPath, {
    allowDirtyPaths: mode === "implement" ? [] : tolerated,
  });
  if (!cleanCheck.isClean) {
    throw new Error(
      `Working tree is not clean before starting Codex (${mode}). ` +
      `Commit or clean these files first (no auto-stash): ` +
      cleanCheck.blocking.map((b) => `${b.code} ${b.path}`).join("; ")
    );
  }

  const stageModel = resolveStageModelConfig(config, runState.selectedModels, mode);
  const model = modelOverride || stageModel.model || DEFAULT_CODEX_MODEL;
  const reasoningEffort =
    reasoningEffortOverride !== undefined ? reasoningEffortOverride : stageModel.reasoningEffort;

  const jobId = store.generateJobId(mode);
  const jobDir = store.jobDir(runState.runId, jobId);

  store.acquireRepoLock(repoPath, {
    runId: runState.runId,
    jobId,
    mode,
  });

  const beforeHead = gitInfo.headCommit;
  const reviewPath = path.join(repoPath, "docs", "REVIEW.md");
  const reviewContent =
    (mode === "verify" || mode === "review") && fs.existsSync(reviewPath)
      ? fs.readFileSync(reviewPath, "utf8").slice(0, 16000)
      : "";

  const diffBase = mode === "verify"
    ? (runState.lastReviewedCommit || runState.baseCommit || "")
    : (runState.baseCommit || "");

  const diffSnippet =
    includeDiff && (mode === "review" || mode === "verify")
      ? getDiffSnippet(repoPath, { baseCommit: diffBase, maxChars: 24000 })
      : "";

  const verifications = Array.isArray(runState.verifications) ? runState.verifications.slice(-5) : [];
  const verificationSummary = verifications.length
    ? verifications
        .map((v) => `- \`${v.command}\` => exitCode=${v.exitCode} (${v.passed ? "PASS" : "FAIL"}, ${v.durationMs}ms)`)
        .join("\n")
    : "";

  const prompt = buildHandoffPrompt({
    mode,
    runState: {
      ...runState,
      branch: gitInfo.branch,
      latestCommit: beforeHead,
    },
    objective,
    allowedPaths,
    forbiddenPaths,
    acceptanceCriteria,
    extraInstructions,
    diffSnippet,
    reviewContent,
    verificationSummary,
  });

  const schemaPath = getSchemaPath(mode);

  const initialMeta = {
    jobId,
    runId: runState.runId,
    repoPath,
    mode,
    sandbox: sandboxForMode(mode),
    model,
    reasoningEffort: reasoningEffort || null,
    resumeSessionId: resumeSessionId || null,
    status: "running",
    startedAt: new Date().toISOString(),
    completedAt: null,
    beforeHead,
    allowedPaths,
    forbiddenPaths,
    objective,
    pid: null,
    exitCode: null,
    sessionId: null,
    rateLimited: false,
    modelRejected: false,
    effortRejected: false,
    usage: null,
    structured: null,
    gitAudit: null,
    reviewReport: null,
    error: null,
    usedEffortFallback: false,
  };
  store.saveJobMeta(runState.runId, jobId, initialMeta);

  const launchAttempt = (effortToUse, isFallback = false) => {
    const proc = spawnCodexProcess({
      mode,
      repoPath,
      prompt,
      model,
      reasoningEffort: effortToUse,
      schemaPath,
      jobDir,
      resumeSessionId,
      onExit: (res) => {
        // Automatic one-time fallback if server rejects model_reasoning_effort
        if (!isFallback && effortToUse && res.exitCode !== 0 && res.telemetry?.effortRejected) {
          process.stderr.write(`[codex-bridge] reasoning_effort "${effortToUse}" rejected; retrying without reasoning_effort.\n`);
          launchAttempt("", true);
          return;
        }

        const currentRun = store.loadRunState(runState.runId);
        const changes = collectGitChanges(repoPath, { baseCommit: currentRun.baseCommit || beforeHead || "" });
        const stepChanges = collectGitChanges(repoPath, { baseCommit: beforeHead || "" });

        const boundaryAudit =
          mode === "implement"
            ? auditPathBoundaries(stepChanges.allChangedFiles, {
                allowedPaths,
                forbiddenPaths,
              })
            : auditPathBoundaries(stepChanges.allChangedFiles, {
                allowedPaths: [],
                forbiddenPaths: ["**"],
                ignorePaths: ["docs/REVIEW.md"],
              });

        const testAudit = mode === "implement"
          ? auditTestIntegrity(repoPath, { baseCommit: beforeHead || "" })
          : { passed: true, deletedTestFiles: [], skippedTestAdditions: [] };

        const gitAudit = {
          baseCommit: currentRun.baseCommit,
          stepBaseCommit: beforeHead,
          headCommit: changes.headCommit,
          stepChanges: {
            committed: stepChanges.committed,
            staged: stepChanges.staged,
            unstaged: stepChanges.unstaged,
            untracked: stepChanges.untracked,
            allChangedFiles: stepChanges.allChangedFiles,
          },
          runTotalChangedCount: changes.totalChangedCount,
          boundaryAudit,
          testIntegrityAudit: testAudit,
        };

        let status = "completed";
        let errorMessage = null;
        let reviewReport = null;

        if (res.spawnError) {
          status = "failed";
          errorMessage = res.spawnError;
        } else if (res.telemetry.rateLimited) {
          status = "blocked";
          errorMessage = "Codex rate limit or quota limit reached. Resume after quota resets.";
        } else if (res.telemetry.modelRejected) {
          status = "blocked";
          errorMessage = `Codex model "${model}" was rejected by the server under the current login state.`;
        } else if (res.exitCode !== 0) {
          status = "failed";
          errorMessage = `Codex exited with code ${res.exitCode}. ${res.telemetry.errors.join(" | ") || res.stderrTail.slice(-400)}`;
        } else if (!res.structured) {
          status = "failed";
          errorMessage = "Codex exited 0 but did not produce valid structured JSON matching the schema.";
        } else {
          if (mode === "implement" && res.structured.status === "architecture_blocked") {
            status = "blocked";
            errorMessage = "Codex flagged major architecture concerns requiring human decision.";
          } else if (mode === "implement" && res.structured.status === "blocked") {
            status = "blocked";
            errorMessage = res.structured.summary || "Codex reported a blocker during implementation.";
          } else if (mode === "review") {
            const round = (currentRun.reviewRounds || 0) + 1;
            reviewReport = writeReviewMarkdown(repoPath, {
              runId: currentRun.runId,
              round,
              branch: changes.branch,
              baseCommit: currentRun.baseCommit,
              headCommit: changes.headCommit,
              model,
              sessionId: res.telemetry.sessionId,
              reviewOutput: res.structured,
            });
            if (res.structured.verdict === "blocked") {
              status = "blocked";
              errorMessage = res.structured.summary || "Codex review reported a blocker.";
            }
          } else if (mode === "verify") {
            const round = Math.max(1, currentRun.reviewRounds || 1);
            reviewReport = writeVerifyMarkdown(repoPath, {
              runId: currentRun.runId,
              round,
              branch: changes.branch,
              headCommit: changes.headCommit,
              model,
              sessionId: res.telemetry.sessionId,
              verifyOutput: res.structured,
            });
            if (res.structured.verdict === "blocked") {
              status = "blocked";
              errorMessage = res.structured.summary || "Codex verification reported a blocker.";
            }
          }
        }

        if (!boundaryAudit.passed && status === "completed") {
          status = "blocked";
          errorMessage =
            `Path boundary violation detected (${boundaryAudit.violations.length} file(s)): ` +
            boundaryAudit.violations.map((v) => `${v.file} (${v.reason})`).join(", ");
        }

        if (!testAudit.passed && status === "completed") {
          status = "blocked";
          errorMessage =
            `Test integrity violation detected: deleted=${testAudit.deletedTestFiles.join(",") || "none"}, ` +
            `skipAdditions=${testAudit.skippedTestAdditions.length}`;
        }

        const finalMeta = {
          ...initialMeta,
          pid: proc.pid,
          status,
          completedAt: new Date().toISOString(),
          exitCode: res.exitCode,
          signal: res.signal,
          sessionId: res.telemetry.sessionId,
          rateLimited: res.telemetry.rateLimited,
          modelRejected: res.telemetry.modelRejected,
          effortRejected: res.telemetry.effortRejected,
          usedEffortFallback: isFallback,
          usage: res.telemetry.usage,
          eventCount: res.telemetry.eventCount,
          recentActivity: res.telemetry.recentActivity,
          structured: res.structured,
          rawLastMessagePreview: String(res.rawLastMessage || "").slice(0, 1200),
          stderrTail: res.stderrTail,
          gitAudit,
          reviewReport,
          error: errorMessage,
        };
        store.saveJobMeta(runState.runId, jobId, finalMeta);

        // Update durable run state
        const nextSessions = { ...(currentRun.codexSessions || {}) };
        if (res.telemetry.sessionId) {
          nextSessions[mode] = res.telemetry.sessionId;
        }
        const nextCompleted = Array.isArray(currentRun.completedSteps) ? [...currentRun.completedSteps] : [];
        if (status === "completed") {
          nextCompleted.push({
            stage: `codex_${mode}`,
            jobId,
            headCommit: changes.headCommit,
            at: new Date().toISOString(),
          });
        }

        const nextStage =
          status === "completed"
            ? (mode === "implement"
                ? "phase2_codex_done"
                : mode === "review"
                  ? "phase4_review_done"
                  : "phase6_verify_done")
            : currentRun.stage;

        store.saveRunState({
          ...currentRun,
          branch: changes.branch,
          latestCommit: changes.headCommit,
          lastReviewedCommit: mode === "review" ? changes.headCommit : currentRun.lastReviewedCommit,
          reviewRounds: mode === "review" && status === "completed"
            ? (currentRun.reviewRounds || 0) + 1
            : (currentRun.reviewRounds || 0),
          stage: nextStage,
          status: status === "completed" ? "active" : status,
          activeJobId: null,
          codexSessions: nextSessions,
          completedSteps: nextCompleted,
          blocker: status === "completed" ? null : {
            stage: `codex_${mode}`,
            jobId,
            reason: errorMessage,
            rateLimited: res.telemetry.rateLimited,
            modelRejected: res.telemetry.modelRejected,
            at: new Date().toISOString(),
          },
          jobs: [
            ...(currentRun.jobs || []).filter((j) => j.jobId !== jobId),
            {
              jobId,
              mode,
              model,
              status,
              sessionId: res.telemetry.sessionId,
              exitCode: res.exitCode,
              completedAt: finalMeta.completedAt,
            },
          ],
        });

        store.releaseRepoLock(repoPath, jobId);
        notifyWaiters(jobId);
        activeJobs.delete(jobId);
      },
    });

    store.updateRepoLock(repoPath, { childPid: proc.pid });
    store.saveJobMeta(runState.runId, jobId, {
      ...initialMeta,
      pid: proc.pid,
      reasoningEffort: effortToUse || null,
      usedEffortFallback: isFallback,
    });

    const entry = activeJobs.get(jobId) || { waiters: new Set() };
    entry.child = proc.child;
    entry.pid = proc.pid;
    entry.repoPath = repoPath;
    entry.runId = runState.runId;
    entry.eventsPath = proc.files.eventsPath;
    entry.stderrPath = proc.files.stderrPath;
    activeJobs.set(jobId, entry);
  };

  // Persist active job on runState immediately
  store.saveRunState({
    ...runState,
    branch: gitInfo.branch,
    latestCommit: beforeHead,
    stage: mode === "implement" ? "phase2_codex_running" : mode === "review" ? "phase4_review_running" : "phase6_verify_running",
    status: "running",
    activeJobId: jobId,
    blocker: null,
  });

  launchAttempt(reasoningEffort, false);

  return {
    jobId,
    runId: runState.runId,
    mode,
    sandbox: sandboxForMode(mode),
    model,
    reasoningEffort: reasoningEffort || null,
    branch: gitInfo.branch,
    beforeHead,
    status: "running",
  };
}

function buildLiveProgress(jobId, jobDir) {
  const eventsPath = path.join(jobDir, "events.jsonl");
  const stderrPath = path.join(jobDir, "stderr.log");
  const eventsText = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
  const stderrText = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
  return parseCodexJsonl(eventsText, stderrText);
}

const server = new McpStdioServer({
  name: "dual-ai-codex-bridge",
  version: "1.0.0",
});

// 1. codex_check_health
server.registerTool(
  {
    name: "codex_check_health",
    description:
      "Inspect local dual-ai-dev runtime (Node, Git, Codex CLI, workspace root, verified models) and optionally run live Codex probes in read-only and/or workspace-write sandbox modes.",
    inputSchema: {
      type: "object",
      properties: {
        probe_live: {
          type: "boolean",
          description: "Run an actual live Codex exec probe to verify login state and model availability from this MCP process.",
        },
        model: {
          type: "string",
          description: "Model to probe (defaults to configured defaultModel, e.g. gpt-5.6-sol).",
        },
        reasoning_effort: {
          type: "string",
          description: "Optional reasoning effort to probe (low, medium, high).",
        },
        test_sandboxes: {
          type: "boolean",
          description: "When probe_live=true, probe both read-only and workspace-write modes in a temporary directory inside the shared workspace.",
        },
        register_if_passed: {
          type: "boolean",
          description: "If live probe succeeds for a new model, add it to config.json verifiedModels.",
        },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { config, configPath } = runtime;

    const checks = {
      nodeBin: DEFAULT_NODE_BIN,
      nodeVersion: process.version,
      gitBin: DEFAULT_GIT_BIN,
      codexEntry: DEFAULT_CODEX_ENTRY,
      codexEntryExists: fs.existsSync(DEFAULT_CODEX_ENTRY),
      workspaceRoot: config.workspaceRoot,
      workspaceExists: fs.existsSync(config.workspaceRoot),
      configPath,
      defaultModel: config.codex.defaultModel,
      verifiedModels: config.codex.verifiedModels,
    };

    try {
      checks.gitVersion = execFileSync(DEFAULT_GIT_BIN, ["--version"], {
        encoding: "utf8",
        windowsHide: true,
      }).trim();
    } catch (err) {
      checks.gitVersion = `ERROR: ${err.message}`;
    }

    try {
      checks.codexVersion = execFileSync(DEFAULT_NODE_BIN, [DEFAULT_CODEX_ENTRY, "--version"], {
        encoding: "utf8",
        windowsHide: true,
      }).trim();
    } catch (err) {
      checks.codexVersion = `ERROR: ${err.message}`;
    }

    if (!args.probe_live) {
      return { ok: checks.codexEntryExists && checks.workspaceExists, checks };
    }

    const probeModel = args.model || config.codex.defaultModel || DEFAULT_CODEX_MODEL;
    const probeEffort = args.reasoning_effort || "";
    const probeRoot = path.join(runtime.metaDir, "probes", `probe-${Date.now()}`);
    fs.mkdirSync(probeRoot, { recursive: true });

    const modes = args.test_sandboxes ? ["review", "implement"] : ["review"];
    const probes = [];

    for (const mode of modes) {
      const targetWorkdir = path.join(probeRoot, `work-${mode}`);
      const logDir = path.join(probeRoot, `logs-${mode}`);
      fs.mkdirSync(targetWorkdir, { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });

      const probePrompt =
        mode === "implement"
          ? 'Create a file named probe.txt containing "CODEX_WRITE_OK" in the current working directory, then reply with exact text: CODEX_BRIDGE_OK'
          : 'Do not modify any files. Reply with exact text: CODEX_BRIDGE_OK';

      const res = await runCodexProbe({
        repoPath: targetWorkdir,
        mode,
        model: probeModel,
        reasoningEffort: probeEffort,
        prompt: probePrompt,
        tempDir: logDir,
      });

      const writeVerified =
        mode === "implement"
          ? fs.existsSync(path.join(targetWorkdir, "probe.txt"))
          : null;

      probes.push({
        mode,
        sandbox: res.sandbox,
        model: probeModel,
        reasoningEffort: probeEffort || null,
        exitCode: res.exitCode,
        passed: res.exitCode === 0 && String(res.rawLastMessage || "").includes("CODEX_BRIDGE_OK"),
        writeVerified,
        sessionId: res.telemetry?.sessionId || null,
        rateLimited: Boolean(res.telemetry?.rateLimited),
        modelRejected: Boolean(res.telemetry?.modelRejected),
        effortRejected: Boolean(res.telemetry?.effortRejected),
        durationMs: res.durationMs,
        replyPreview: String(res.rawLastMessage || "").trim().slice(0, 300),
        errors: res.telemetry?.errors || [],
        stderrTail: String(res.stderrTail || "").slice(-600),
      });
    }

    const allPassed = probes.every((p) => p.passed);
    if (allPassed && args.register_if_passed) {
      const exists = (config.codex.verifiedModels || []).some(
        (m) => (typeof m === "string" ? m : m.id) === probeModel
      );
      if (!exists) {
        config.codex.verifiedModels.push({
          id: probeModel,
          verifiedAt: new Date().toISOString(),
          notes: "Verified via codex_check_health live probe",
        });
        saveWorkspaceConfig(configPath, config);
      }
    }

    return {
      ok: allPassed,
      checks,
      probes,
    };
  }
);

// 2. codex_workspace_config
server.registerTool(
  {
    name: "codex_workspace_config",
    description:
      "Read or update Dual-AI shared workspace configuration (verified models, presets, allowed roots) and list existing runs for resume.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["get", "set_default_model", "set_default_preset", "add_verified_model", "list_runs"],
          description: "Operation to perform (default: get).",
        },
        model: { type: "string" },
        notes: { type: "string" },
        preset: { type: "string", enum: ["economy", "balanced", "deep"] },
        repo_path: { type: "string" },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { config, configPath, store } = runtime;
    const action = args.action || "get";

    if (action === "list_runs") {
      return {
        workspaceRoot: config.workspaceRoot,
        runs: store.listRuns({ repoPath: args.repo_path || "", limit: 20 }),
      };
    }

    if (action === "set_default_model") {
      if (!args.model) throw new Error("model is required");
      config.codex.defaultModel = args.model;
      saveWorkspaceConfig(configPath, config);
      return { ok: true, config };
    }

    if (action === "set_default_preset") {
      if (!args.preset || !config.codex.presets[args.preset]) {
        throw new Error(`Invalid preset: ${args.preset}`);
      }
      config.codex.defaultPreset = args.preset;
      saveWorkspaceConfig(configPath, config);
      return { ok: true, config };
    }

    if (action === "add_verified_model") {
      if (!args.model) throw new Error("model is required");
      const list = Array.isArray(config.codex.verifiedModels) ? config.codex.verifiedModels : [];
      const idx = list.findIndex((m) => (typeof m === "string" ? m : m.id) === args.model);
      const item = {
        id: args.model,
        verifiedAt: new Date().toISOString(),
        notes: args.notes || "Verified by user",
      };
      if (idx >= 0) list[idx] = item;
      else list.push(item);
      config.codex.verifiedModels = list;
      saveWorkspaceConfig(configPath, config);
      return { ok: true, config };
    }

    return {
      configPath,
      config,
      recentRuns: store.listRuns({ limit: 5 }).map((r) => ({
        runId: r.runId,
        repoPath: r.repoPath,
        branch: r.branch,
        stage: r.stage,
        status: r.status,
        updatedAt: r.updatedAt,
      })),
    };
  }
);

// 3. codex_init_run
server.registerTool(
  {
    name: "codex_init_run",
    description:
      "Create or update a durable Dual-AI workflow run for a repository inside the shared workspace. Locks in user-selected models, records branch and base_commit, and validates Git state.",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: {
          type: "string",
          description: "Absolute path to the Git repository inside the configured Dual-AI shared workspace.",
        },
        run_id: {
          type: "string",
          description: "Optional existing run_id to resume or update model selection.",
        },
        task_summary: {
          type: "string",
          description: "Brief description of the confirmed requirement/task.",
        },
        selected_models: {
          type: "object",
          description: "User-confirmed model selection: { preset, geminiNote, stages: { implement, review, verify } }.",
        },
        require_clean: {
          type: "boolean",
          description: "Reject starting if working tree has uncommitted changes (default: true for new runs).",
        },
        stage: {
          type: "string",
          description: "Optional stage label to set/update.",
        },
      },
      required: ["repo_path"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { config, store } = runtime;
    const repoPath = assertRepoAllowed(args.repo_path, config);
    const gitInfo = getGitRepoInfo(repoPath);

    if (args.run_id) {
      const existing = store.loadRunState(args.run_id);
      const updated = store.saveRunState({
        ...existing,
        repoPath,
        branch: gitInfo.branch,
        latestCommit: gitInfo.headCommit,
        taskSummary: args.task_summary || existing.taskSummary,
        selectedModels: args.selected_models
          ? { ...(existing.selectedModels || {}), ...args.selected_models }
          : existing.selectedModels,
        stage: args.stage || existing.stage,
      });
      return { ok: true, resumed: true, run: updated };
    }

    const requireClean = args.require_clean !== false;
    if (requireClean && !gitInfo.isClean) {
      throw new Error(
        `Repository "${repoPath}" has uncommitted changes (${gitInfo.dirtyCount} entries). ` +
        `Please commit or clean them manually before starting a new Dual-AI run (never auto-stash): ` +
        gitInfo.dirtyLines.slice(0, 10).join("; ")
      );
    }

    const runId = store.generateRunId(repoPath);
    const preset = args.selected_models?.preset || config.codex.defaultPreset || "balanced";
    const resolvedModels = {
      preset,
      geminiNote: args.selected_models?.geminiNote || config.codex.presets?.[preset]?.geminiRecommendation || "",
      stages: {
        implement: resolveStageModelConfig(config, args.selected_models, "implement"),
        review: resolveStageModelConfig(config, args.selected_models, "review"),
        verify: resolveStageModelConfig(config, args.selected_models, "verify"),
      },
    };

    const run = store.saveRunState({
      runId,
      repoPath,
      branch: gitInfo.branch,
      baseCommit: gitInfo.headCommit,
      latestCommit: gitInfo.headCommit,
      lastReviewedCommit: null,
      taskSummary: args.task_summary || "",
      selectedModels: resolvedModels,
      stage: args.stage || "phase0_confirmed",
      status: "active",
      activeJobId: null,
      reviewRounds: 0,
      maxReviewRounds: config.maxReviewRounds || 2,
      codexSessions: {},
      completedSteps: [],
      verifications: [],
      jobs: [],
      blocker: null,
      createdAt: new Date().toISOString(),
    });

    return { ok: true, resumed: false, run };
  }
);

// 4. codex_start_task
server.registerTool(
  {
    name: "codex_start_task",
    description:
      "Start an asynchronous Codex CLI task (implement in workspace-write, or review/verify in read-only). Always follow immediately with codex_poll_task in a loop until completion or blockage.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Durable run_id from codex_init_run." },
        mode: { type: "string", enum: ["implement", "review", "verify"] },
        objective: { type: "string", description: "Clear task goal for Codex." },
        allowed_paths: { type: "array", items: { type: "string" } },
        forbidden_paths: { type: "array", items: { type: "string" } },
        acceptance_criteria: { type: "array", items: { type: "string" } },
        extra_instructions: { type: "string" },
        model: { type: "string", description: "Optional explicit model override for this job." },
        reasoning_effort: { type: "string", description: "Optional reasoning effort override (low, medium, high, or empty string)." },
        resume_session_id: { type: "string", description: "Optional Codex session ID to resume (e.g. from Phase 4 review)." },
        include_diff: { type: "boolean", description: "Include Git diff snippet in review/verify prompt (default: true)." },
      },
      required: ["run_id", "mode", "objective"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const runState = runtime.store.loadRunState(args.run_id);
    const result = startCodexJobInternal({
      runtime,
      runState,
      mode: args.mode,
      objective: args.objective,
      allowedPaths: args.allowed_paths || [],
      forbiddenPaths: args.forbidden_paths || [],
      acceptanceCriteria: args.acceptance_criteria || [],
      extraInstructions: args.extra_instructions || "",
      modelOverride: args.model || "",
      reasoningEffortOverride: args.reasoning_effort,
      resumeSessionId: args.resume_session_id || "",
      includeDiff: args.include_diff !== false,
    });
    return result;
  }
);

// 5. codex_poll_task
server.registerTool(
  {
    name: "codex_poll_task",
    description:
      "Long-poll a running Codex job (default wait 50s, max 60s) and return either live progress or the final completed/blocked/failed result including CLI-derived session_id, Git 4-category audit, and rendered docs/REVIEW.md info.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "job_id returned by codex_start_task." },
        wait_seconds: {
          type: "number",
          description: "Seconds to long-poll before returning interim status (default: 50, max: 60).",
        },
      },
      required: ["job_id"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const waitSec = Math.min(60, Math.max(0, Number(args.wait_seconds ?? 50)));
    const entry = activeJobs.get(args.job_id);

    if (entry && waitSec > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          entry.waiters.delete(onDone);
          resolve();
        }, waitSec * 1000);
        const onDone = () => {
          clearTimeout(timer);
          resolve();
        };
        entry.waiters.add(onDone);
      });
    }

    const found = runtime.store.findJobById(args.job_id);
    const meta = found.jobMeta;

    if (meta.status === "running") {
      const stillActive = activeJobs.has(args.job_id);
      const live = buildLiveProgress(args.job_id, found.jobDir);
      return {
        jobId: meta.jobId,
        runId: meta.runId,
        mode: meta.mode,
        model: meta.model,
        status: stillActive ? "running" : "interrupted",
        startedAt: meta.startedAt,
        sessionId: live.sessionId,
        eventCount: live.eventCount,
        recentActivity: live.recentActivity,
        rateLimited: live.rateLimited,
        modelRejected: live.modelRejected,
        hint: stillActive
          ? "Job still running. Call codex_poll_task again until status is completed, blocked, or failed."
          : "Process is no longer active in this MCP server (likely server restarted). Inspect run state or start a resumed job.",
      };
    }

    return {
      jobId: meta.jobId,
      runId: meta.runId,
      mode: meta.mode,
      sandbox: meta.sandbox,
      model: meta.model,
      reasoningEffort: meta.reasoningEffort,
      usedEffortFallback: meta.usedEffortFallback,
      status: meta.status,
      exitCode: meta.exitCode,
      sessionId: meta.sessionId,
      rateLimited: meta.rateLimited,
      modelRejected: meta.modelRejected,
      usage: meta.usage,
      startedAt: meta.startedAt,
      completedAt: meta.completedAt,
      structured: meta.structured,
      reviewReport: meta.reviewReport,
      gitAudit: meta.gitAudit,
      error: meta.error,
      stderrTail: meta.status === "completed" ? undefined : meta.stderrTail,
    };
  }
);

// 6. codex_cancel_task
server.registerTool(
  {
    name: "codex_cancel_task",
    description: "Terminate a running Codex job and release its serial repository lock.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
      },
      required: ["job_id"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const entry = activeJobs.get(args.job_id);
    if (entry) {
      killProcessTree(entry.pid);
      runtime.store.releaseRepoLock(entry.repoPath, args.job_id);
      activeJobs.delete(args.job_id);
    }

    const found = runtime.store.findJobById(args.job_id);
    const updatedMeta = runtime.store.saveJobMeta(found.runId, args.job_id, {
      ...found.jobMeta,
      status: "cancelled",
      completedAt: new Date().toISOString(),
      error: "Cancelled by user/orchestrator.",
    });

    const run = runtime.store.loadRunState(found.runId);
    runtime.store.saveRunState({
      ...run,
      status: "blocked",
      activeJobId: null,
      blocker: {
        stage: `codex_${updatedMeta.mode}`,
        jobId: args.job_id,
        reason: "Cancelled by user/orchestrator.",
        at: new Date().toISOString(),
      },
    });

    return { ok: true, jobId: args.job_id, status: "cancelled" };
  }
);

// 7. codex_audit_git
server.registerTool(
  {
    name: "codex_audit_git",
    description:
      "Perform complete 4-category Git change accounting (committed, staged, unstaged, untracked) relative to base_commit, plus path boundary audit and anti-test-deletion/weakening check.",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: { type: "string" },
        run_id: { type: "string", description: "Optional run_id to pull repo_path and base_commit automatically." },
        base_commit: { type: "string" },
        allowed_paths: { type: "array", items: { type: "string" } },
        forbidden_paths: { type: "array", items: { type: "string" } },
        ignore_paths: { type: "array", items: { type: "string" } },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    let repoPath = args.repo_path || "";
    let baseCommit = args.base_commit || "";

    if (args.run_id) {
      const run = runtime.store.loadRunState(args.run_id);
      if (!repoPath) repoPath = run.repoPath;
      if (!baseCommit) baseCommit = run.baseCommit || "";
    }

    repoPath = assertRepoAllowed(repoPath, runtime.config);
    const changes = collectGitChanges(repoPath, { baseCommit });
    const boundaryAudit = auditPathBoundaries(changes.allChangedFiles, {
      allowedPaths: args.allowed_paths || [],
      forbiddenPaths: args.forbidden_paths || [],
      ignorePaths: args.ignore_paths || [],
    });
    const testIntegrityAudit = auditTestIntegrity(repoPath, { baseCommit });

    return {
      ok: boundaryAudit.passed && testIntegrityAudit.passed,
      changes,
      boundaryAudit,
      testIntegrityAudit,
    };
  }
);

// 8. codex_run_verification
server.registerTool(
  {
    name: "codex_run_verification",
    description:
      "Run real verification commands (build/test/lint) inside the target repo and record ground-truth exit codes and log tails into the durable run state.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        repo_path: { type: "string" },
        commands: {
          type: "array",
          items: { type: "string" },
          description: "Ordered list of shell commands to execute and verify.",
        },
        stop_on_failure: {
          type: "boolean",
          description: "Stop executing subsequent commands if one exits non-zero (default: true).",
        },
        timeout_seconds: {
          type: "number",
          description: "Per-command timeout in seconds (default: 300).",
        },
      },
      required: ["commands"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    let repoPath = args.repo_path || "";
    let runState = null;

    if (args.run_id) {
      runState = runtime.store.loadRunState(args.run_id);
      if (!repoPath) repoPath = runState.repoPath;
    }

    repoPath = assertRepoAllowed(repoPath, runtime.config);
    const stopOnFailure = args.stop_on_failure !== false;
    const timeoutMs = Math.max(5, Number(args.timeout_seconds || 300)) * 1000;

    const results = [];
    let allPassed = true;

    for (const cmd of args.commands || []) {
      const res = await runVerificationCommand(repoPath, cmd, { timeoutMs });
      results.push(res);
      if (!res.passed) {
        allPassed = false;
        if (stopOnFailure) break;
      }
    }

    if (runState) {
      const fresh = runtime.store.loadRunState(runState.runId);
      const gitInfo = getGitRepoInfo(repoPath);
      const nextVerifications = [
        ...(fresh.verifications || []),
        ...results.map((r) => ({
          command: r.command,
          exitCode: r.exitCode,
          passed: r.passed,
          durationMs: r.durationMs,
          headCommit: gitInfo.headCommit,
          at: new Date().toISOString(),
        })),
      ].slice(-30);
      runtime.store.saveRunState({
        ...fresh,
        latestCommit: gitInfo.headCommit,
        verifications: nextVerifications,
      });
    }

    return {
      ok: allPassed,
      allPassed,
      results,
    };
  }
);

server.start();
