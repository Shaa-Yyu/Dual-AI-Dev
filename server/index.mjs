#!/usr/bin/env node
/**
 * Multi-Agent Bridge MCP Server (`multi-agent-bridge`, dual-ai-dev v2.0)
 * Bridges Antigravity (Gemini) <-> Local Codex CLI + Local DeepSeek Harness (`dsh`) with:
 * - Dual-mode workspace support (Git repositories + General non-Git task directories)
 * - Controlled parallelism: concurrent read-only tasks, per-path / git-worktree write locks, batch long-poll
 * - DeepSeek Harness 1+3 fusion runner syncing desktop OpenCode Go routes (default: opencode-go/deepseek-v4.1-flash)
 * - Unified Task Tree state + Antigravity Sidebar MCP App (`ui://multi-agent/task-tree.html`)
 * - Deterministic docs/REVIEW.md rendering (single & Codex × DSH cross-review)
 * - Real exit-code verification runner & dual-mode change auditing
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertWorkspaceAllowed,
  DEFAULT_CODEX_ENTRY,
  DEFAULT_CODEX_MODEL,
  DEFAULT_DSH_DESKTOP_PATCH,
  DEFAULT_DSH_ENTRY,
  DEFAULT_DSH_HOME,
  DEFAULT_DSH_MODEL,
  DEFAULT_DSH_PROFILE,
  DEFAULT_DSH_PROVIDER,
  DEFAULT_GIT_BIN,
  DEFAULT_NODE_BIN,
  DEFAULT_WORKSPACE_ROOT,
  extractDshDesktopRoutes,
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
  parseDshJsonl,
  runDshProbe,
  spawnDshProcess,
} from "./dsh-runner.mjs";
import {
  auditPathBoundaries,
  auditTestIntegrity,
  captureDirSnapshot,
  checkWorkingTreeClean,
  collectGitChanges,
  detectWorkspaceMode,
  diffDirSnapshots,
  ensureTaskWorktree,
  getDiffSnippet,
  getGitRepoInfo,
  runVerificationCommand,
} from "./audit-guard.mjs";
import { McpStdioServer } from "./mcp-stdio.mjs";
import { writeReviewMarkdown, writeVerifyMarkdown } from "./review-renderer.mjs";
import { createStateStore } from "./state-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://multi-agent/task-tree.html";
const DEFAULT_APP_HTML_PATH = path.join(__dirname, "assets", "task-tree.html");

function parseCliArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : "";
}

const DATA_DIR = parseCliArg("--data-dir") || path.join(os.tmpdir(), "multi-agent-dev-data");
// jobId -> { engine, child, pid, workDir, lockTarget, runId, nodeId, eventsPath, stderrPath, waiters: Set<fn> }
const activeJobs = new Map();

function getRuntime() {
  const loaded = loadWorkspaceConfig({
    workspaceRoot: DEFAULT_WORKSPACE_ROOT,
    fallbackDataDir: DATA_DIR,
  });
  const store = createStateStore(loaded.metaDir);
  return { ...loaded, store };
}

function readTaskTreeAppHtml() {
  const customPath = process.env.MULTI_AGENT_APP_HTML || DEFAULT_APP_HTML_PATH;
  if (fs.existsSync(customPath)) {
    return fs.readFileSync(customPath, "utf8");
  }
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>多 Agent 任务树</title></head>
<body style="font-family:system-ui,sans-serif;padding:16px;">
  <h3>多 Agent 任务树 UI 资源尚未构建</h3>
  <p>请在插件源码目录 <code>ui/</code> 中运行 <code>npm run build</code> 以生成 <code>server/assets/task-tree.html</code>。</p>
</body>
</html>`;
}

function buildLiveProgress(engine, jobDir) {
  const eventsPath = path.join(jobDir, "events.jsonl");
  const stderrPath = path.join(jobDir, "stderr.log");
  const eventsText = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
  const stderrText = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
  return engine === "dsh"
    ? parseDshJsonl(eventsText, stderrText)
    : parseCodexJsonl(eventsText, stderrText);
}

function buildHandoffPrompt({
  engine,
  mode,
  sandbox,
  workspaceMode,
  runState,
  workDir,
  objective,
  allowedPaths = [],
  forbiddenPaths = [],
  acceptanceCriteria = [],
  extraInstructions = "",
  diffSnippet = "",
  reviewContent = "",
  verificationSummary = "",
  schemaPath = "",
}) {
  const engineName = engine === "dsh" ? "DeepSeek Harness (DSH)" : "Codex CLI";
  const isReadOnly = sandbox === "read-only";
  const lines = [
    `# Multi-Agent 协作交接块（Engine: ${engineName} | Mode: ${mode} | Sandbox: ${sandbox}）`,
    "",
    `工作模式：${workspaceMode === "git" ? "Git 代码仓库" : "通用任务工作目录"}`,
    `工作目录：${workDir}`,
    `协作模式：${runState.collaborationMode || "serial"}`,
    `交付方式：${runState.deliveryType || "code_repo"}`,
  ];

  if (workspaceMode === "git") {
    lines.push(
      `当前分支：${runState.branch || "-"}`,
      `基准 Commit：${runState.baseCommit || "(none)"}`,
      `最近 Commit：${runState.latestCommit || runState.baseCommit || "(none)"}`
    );
  }

  lines.push(
    `当前阶段：${runState.stage || "active"}`,
    `本次目标：${objective}`,
    `允许修改范围：${!isReadOnly ? (allowedPaths.length ? allowedPaths.join(", ") : "限定在当前工作目录及任务约定范围内") : "只读模式（严禁修改任何文件）"}`,
    `禁止修改范围：${forbiddenPaths.length ? forbiddenPaths.join(", ") : (!isReadOnly ? "不得越权改动无关模块或工作目录外文件" : "全部文件（只读）")}`,
    `验收标准：${acceptanceCriteria.length ? acceptanceCriteria.join("；") : "符合仓库/任务既有规范与真实核验"}`,
    "",
    "## 必读要求",
    "1. 请先检查当前工作目录的真实文件与状态（如存在 AGENTS.md、docs/PLAN.md 或参考资料请优先读取），不得臆测。",
    "2. 严禁通过删除测试、跳过测试、伪造数据或屏蔽错误来制造通过假象。",
    "3. 最终回复必须严格输出合法 JSON（不要在 JSON 外包裹多余解释），严格满足下方 Schema 约定。"
  );

  if (mode === "implement") {
    lines.push(
      "4. 如发现必须推翻重要技术方案的重大架构问题，请不要擅自大改，直接返回 status=\"architecture_blocked\" 并填写 architecture_concerns 供人类决策。",
      "5. 直接在允许范围内修改文件并运行相关测试，但不要执行 git commit / git push / git reset 等写 Git 历史命令。"
    );
  } else if (mode === "deliver") {
    lines.push(
      "4. 请在当前工作目录按交付方式产出真实文件（如文档、PPT、HTML、脚本或表格），并在 deliverables 中列出每个产物的相对路径、类型与说明。",
      "5. 如需视觉/脚本核验，请在 verification_checks 中如实记录已执行的检查项与真实结果。"
    );
  } else if (mode === "research") {
    lines.push(
      "4. 你处于只读调研模式：不要修改工作区文件。",
      "5. 所有关键结论必须附带具体文件/路径/来源证据（evidence），并明确列出待确认的 open_questions。"
    );
  } else if (mode === "review") {
    lines.push(
      "4. 你处于只读审查模式：不要修改任何文件（docs/REVIEW.md 会由外部桥接器根据你的结构化 findings 自动生成）。",
      "5. 只报告有真实代码与行号依据的问题（file + line），按 Critical / High / Medium / Low 准确分级，status 初始均为 Open。"
    );
  } else if (mode === "verify") {
    lines.push(
      "4. 你处于只读核验模式：不要修改任何文件，不要重复全量项目审查。",
      "5. 只针对最新修复的 Git Diff、docs/REVIEW.md 待关闭问题、真实测试结果及是否引入新回归进行核验。"
    );
  }

  // Embed explicit JSON schema for DSH (and as reinforcement for Codex)
  if (schemaPath && fs.existsSync(schemaPath)) {
    const schemaText = fs.readFileSync(schemaPath, "utf8").trim();
    lines.push(
      "",
      "## 最终输出 JSON Schema（严格遵守，最终消息仅输出符合该 Schema 的 JSON 对象）",
      "```json",
      schemaText,
      "```"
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
      fn(jobId);
    } catch {
      // ignore
    }
  }
  entry.waiters.clear();
}

function resolveSnapshotPath(runDir, name) {
  return path.join(runDir, `${name}.json`);
}

function loadJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function buildTaskTreePayload(runtime, runId = "") {
  const { config, store } = runtime;
  const recentRuns = store.listRuns({ limit: 15 });
  let selectedRun = null;

  if (runId) {
    try {
      selectedRun = store.loadRunState(runId);
    } catch {
      selectedRun = null;
    }
  }
  if (!selectedRun && recentRuns.length > 0) {
    selectedRun = recentRuns[0];
  }

  if (!selectedRun) {
    return {
      hasRun: false,
      workspaceRoot: config.workspaceRoot,
      activeLocks: store.listActiveLocks(),
      recentRuns: [],
      run: null,
      nodes: [],
      deliveryChecklist: [],
      verifications: [],
      summary: { total: 0, running: 0, done: 0, pending: 0, blocked: 0, failed: 0 },
    };
  }

  const rawNodes = Array.isArray(selectedRun.taskTree?.nodes) ? selectedRun.taskTree.nodes : [];
  const enrichedNodes = rawNodes.map((node) => {
    const out = { ...node };
    if (node.jobId) {
      const liveEntry = activeJobs.get(node.jobId);
      const jobDir = path.join(store.runDir(selectedRun.runId), "jobs", node.jobId);
      if (liveEntry) {
        const progress = buildLiveProgress(liveEntry.engine, jobDir);
        out.status = "running";
        out.liveProgress = {
          eventCount: progress.eventCount,
          sessionId: progress.sessionId,
          usage: progress.usage,
          recentActivity: progress.recentActivity,
          errors: progress.errors,
        };
        if (progress.recentActivity?.length) {
          out.recentActivity = progress.recentActivity;
        }
        if (progress.usage) {
          out.usage = progress.usage;
        }
      } else {
        const jobMeta = loadJsonIfExists(path.join(jobDir, "meta.json"));
        if (jobMeta) {
          out.engine = jobMeta.engine || out.engine;
          out.provider = jobMeta.provider || out.provider;
          out.model = jobMeta.model || out.model;
          out.sandbox = jobMeta.sandbox || out.sandbox;
          out.sessionId = jobMeta.sessionId || out.sessionId || null;
          out.usage = jobMeta.usage || out.usage || null;
          out.error = jobMeta.error || out.error || null;
          out.durationMs =
            jobMeta.startedAt && jobMeta.completedAt
              ? Math.max(0, Date.parse(jobMeta.completedAt) - Date.parse(jobMeta.startedAt))
              : out.durationMs || null;
          if (jobMeta.recentActivity?.length) {
            out.recentActivity = jobMeta.recentActivity;
          }
        }
      }
    }
    return out;
  });

  const summary = { total: enrichedNodes.length, running: 0, done: 0, pending: 0, blocked: 0, failed: 0 };
  for (const n of enrichedNodes) {
    if (n.status === "running" || n.status === "in_progress") summary.running += 1;
    else if (n.status === "done" || n.status === "completed") summary.done += 1;
    else if (n.status === "blocked") summary.blocked += 1;
    else if (n.status === "failed" || n.status === "cancelled") summary.failed += 1;
    else summary.pending += 1;
  }

  return {
    hasRun: true,
    workspaceRoot: config.workspaceRoot,
    activeLocks: store.listActiveLocks(),
    recentRuns: recentRuns.map((r) => ({
      runId: r.runId,
      taskSummary: r.taskSummary,
      workspacePath: r.workspacePath || r.repoPath,
      workspaceMode: r.workspaceMode || "git",
      collaborationMode: r.collaborationMode || "serial",
      deliveryType: r.deliveryType || "code_repo",
      branch: r.branch || null,
      status: r.status,
      stage: r.stage,
      updatedAt: r.updatedAt,
    })),
    run: {
      runId: selectedRun.runId,
      taskSummary: selectedRun.taskSummary,
      workspacePath: selectedRun.workspacePath || selectedRun.repoPath,
      workspaceMode: selectedRun.workspaceMode || "git",
      collaborationMode: selectedRun.collaborationMode || "serial",
      deliveryType: selectedRun.deliveryType || "code_repo",
      branch: selectedRun.branch || null,
      baseCommit: selectedRun.baseCommit || null,
      latestCommit: selectedRun.latestCommit || null,
      stage: selectedRun.stage,
      status: selectedRun.status,
      reviewRounds: selectedRun.reviewRounds || 0,
      selectedModels: selectedRun.selectedModels || {},
      blocker: selectedRun.blocker || null,
      updatedAt: selectedRun.updatedAt,
    },
    nodes: enrichedNodes,
    deliveryChecklist: Array.isArray(selectedRun.deliveryChecklist) ? selectedRun.deliveryChecklist : [],
    verifications: Array.isArray(selectedRun.verifications) ? selectedRun.verifications.slice(-10) : [],
    summary,
  };
}

function startAgentJobInternal({
  runtime,
  runState,
  engine,
  mode,
  sandboxOverride = "",
  objective,
  targetSubdir = "",
  worktreeBranch = "",
  nodeId = "",
  nodeTitle = "",
  parentNodeId = "root",
  allowedPaths = [],
  forbiddenPaths = [],
  acceptanceCriteria = [],
  extraInstructions = "",
  providerOverride = "",
  modelOverride = "",
  reasoningEffortOverride = undefined,
  resumeSessionId = "",
  includeDiff = true,
  allowDirtyPaths = [],
  appendCrossReview = false,
  forceStandardHeadless = false,
}) {
  const { config, store } = runtime;
  const baseWorkspacePath = assertWorkspaceAllowed(runState.workspacePath || runState.repoPath, config);
  const workspaceMode = runState.workspaceMode || detectWorkspaceMode(baseWorkspacePath).mode;
  const resolvedSandbox = sandboxForMode(mode, sandboxOverride);
  const isWriteTask = resolvedSandbox === "workspace-write";

  let effectiveWorkDir = baseWorkspacePath;
  let worktreeInfo = null;

  if (worktreeBranch) {
    if (workspaceMode !== "git") {
      throw new Error("worktree_branch is only supported when workspaceMode is 'git'.");
    }
    const slug = worktreeBranch.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
    const worktreeRoot = path.join(config.workspaceRoot, ".dual-ai", "worktrees", runState.runId, slug);
    worktreeInfo = ensureTaskWorktree(baseWorkspacePath, worktreeBranch, worktreeRoot);
    effectiveWorkDir = worktreeInfo.worktreeDir;
  } else if (targetSubdir) {
    const candidate = path.resolve(baseWorkspacePath, targetSubdir);
    effectiveWorkDir = assertWorkspaceAllowed(candidate, config, { allowCreate: isWriteTask });
  }

  let gitInfo = null;
  if (workspaceMode === "git") {
    gitInfo = getGitRepoInfo(effectiveWorkDir);
    if (!worktreeInfo) {
      const defaultTolerated = ["docs/REVIEW.md"];
      const tolerated = [...new Set([...defaultTolerated, ...allowDirtyPaths])];
      // Enforce clean working tree for Git handoffs unless caller explicitly tolerates paths
      const cleanCheck = checkWorkingTreeClean(effectiveWorkDir, {
        allowDirtyPaths: isWriteTask ? allowDirtyPaths : tolerated,
      });
      if (!cleanCheck.isClean) {
        throw new Error(
          `Working tree is not clean before starting ${engine} (${mode}). ` +
          `Commit or clean these files first (no auto-stash), or pass worktree_branch / allow_dirty_paths: ` +
          cleanCheck.blocking.map((b) => `${b.code} ${b.path}`).join("; ")
        );
      }
    }
  }

  const stageModel = resolveStageModelConfig(config, runState.selectedModels, mode, engine);
  const provider = engine === "dsh"
    ? (providerOverride || stageModel.provider || config.dsh.defaultProvider || DEFAULT_DSH_PROVIDER)
    : "codex";
  const model = modelOverride || stageModel.model || (engine === "dsh" ? DEFAULT_DSH_MODEL : DEFAULT_CODEX_MODEL);
  const reasoningEffort =
    reasoningEffortOverride !== undefined ? reasoningEffortOverride : stageModel.reasoningEffort;

  const jobId = store.generateJobId(engine, mode);
  const jobDir = store.jobDir(runState.runId, jobId);
  const effectiveNodeId = nodeId || `job-${jobId}`;

  // Controlled parallelism: only write tasks acquire an exclusive lock on effectiveWorkDir
  let lockTarget = null;
  if (isWriteTask) {
    lockTarget = effectiveWorkDir;
    store.acquireWriteLock(lockTarget, {
      runId: runState.runId,
      jobId,
      engine,
      mode,
    });
  }

  const beforeHead = gitInfo?.headCommit || null;
  const beforeSnapshot = workspaceMode === "general" ? captureDirSnapshot(effectiveWorkDir) : null;
  if (beforeSnapshot) {
    fs.writeFileSync(path.join(jobDir, "before-snapshot.json"), JSON.stringify(beforeSnapshot, null, 2), "utf8");
  }

  const reviewPath = path.join(effectiveWorkDir, "docs", "REVIEW.md");
  const reviewContent =
    (mode === "verify" || mode === "review") && fs.existsSync(reviewPath)
      ? fs.readFileSync(reviewPath, "utf8").slice(0, 16000)
      : "";

  const diffBase = mode === "verify"
    ? (runState.lastReviewedCommit || runState.baseCommit || "")
    : (runState.baseCommit || "");

  const diffSnippet =
    workspaceMode === "git" && includeDiff && (mode === "review" || mode === "verify")
      ? getDiffSnippet(effectiveWorkDir, { baseCommit: diffBase, maxChars: 24000 })
      : "";

  const verifications = Array.isArray(runState.verifications) ? runState.verifications.slice(-5) : [];
  const verificationSummary = verifications.length
    ? verifications
        .map((v) => `- \`${v.command}\` => exitCode=${v.exitCode} (${v.passed ? "PASS" : "FAIL"}, ${v.durationMs}ms)`)
        .join("\n")
    : "";

  const schemaPath = getSchemaPath(mode);

  const prompt = buildHandoffPrompt({
    engine,
    mode,
    sandbox: resolvedSandbox,
    workspaceMode,
    runState: {
      ...runState,
      branch: gitInfo?.branch || runState.branch || null,
      latestCommit: beforeHead,
    },
    workDir: effectiveWorkDir,
    objective,
    allowedPaths,
    forbiddenPaths,
    acceptanceCriteria,
    extraInstructions,
    diffSnippet,
    reviewContent,
    verificationSummary,
    schemaPath,
  });

  const initialMeta = {
    jobId,
    runId: runState.runId,
    nodeId: effectiveNodeId,
    engine,
    provider,
    model,
    reasoningEffort: reasoningEffort || null,
    mode,
    sandbox: resolvedSandbox,
    workspaceMode,
    workDir: effectiveWorkDir,
    worktreeBranch: worktreeBranch || null,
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
    usedEffortFallback: false,
    usedStandardFallback: false,
    usage: null,
    structured: null,
    changeAudit: null,
    gitAudit: null,
    reviewReport: null,
    error: null,
  };
  store.saveJobMeta(runState.runId, jobId, initialMeta);

  // Immediately reflect this job inside the Run's Task Tree
  store.upsertTaskNodes(runState.runId, [
    {
      id: effectiveNodeId,
      parentId: parentNodeId ?? "root",
      title: nodeTitle || `[${engine.toUpperCase()} · ${mode}] ${objective.slice(0, 48)}`,
      agent: engine,
      engine,
      provider,
      model,
      mode,
      sandbox: resolvedSandbox,
      status: "running",
      summary: objective,
      jobId,
      workDir: effectiveWorkDir,
      error: null,
    },
  ]);

  const handleJobCompletion = (res, effortFallbackUsed = false) => {
    const currentRun = store.loadRunState(runState.runId);

    // Compute ground-truth change audit (Git or Non-Git Snapshot)
    let changeAudit;
    let changedFilesForNode = [];
    let currentHead = beforeHead;
    let currentBranch = gitInfo?.branch || currentRun.branch || null;

    if (workspaceMode === "git") {
      const changes = collectGitChanges(effectiveWorkDir, {
        baseCommit: currentRun.baseCommit || beforeHead || "",
      });
      const stepChanges = collectGitChanges(effectiveWorkDir, {
        baseCommit: beforeHead || "",
      });
      currentHead = changes.headCommit;
      currentBranch = changes.branch;

      const boundaryAudit = isWriteTask
        ? auditPathBoundaries(stepChanges.allChangedFiles, {
            allowedPaths,
            forbiddenPaths,
          })
        : auditPathBoundaries(stepChanges.allChangedFiles, {
            allowedPaths: [],
            forbiddenPaths: ["**"],
            ignorePaths: ["docs/REVIEW.md"],
          });

      const testAudit = isWriteTask
        ? auditTestIntegrity(effectiveWorkDir, { baseCommit: beforeHead || "" })
        : { passed: true, deletedTestFiles: [], skippedTestAdditions: [] };

      changedFilesForNode = stepChanges.allChangedFiles;
      changeAudit = {
        mode: "git",
        baseCommit: currentRun.baseCommit,
        stepBaseCommit: beforeHead,
        headCommit: changes.headCommit,
        branch: changes.branch,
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
    } else {
      const afterSnapshot = captureDirSnapshot(effectiveWorkDir);
      fs.writeFileSync(path.join(jobDir, "after-snapshot.json"), JSON.stringify(afterSnapshot, null, 2), "utf8");
      const diff = diffDirSnapshots(beforeSnapshot, afterSnapshot);
      const boundaryAudit = isWriteTask
        ? auditPathBoundaries(diff.allChangedFiles, { allowedPaths, forbiddenPaths })
        : auditPathBoundaries(diff.allChangedFiles, {
            allowedPaths: [],
            forbiddenPaths: ["**"],
            ignorePaths: ["docs/REVIEW.md"],
          });

      changedFilesForNode = diff.allChangedFiles;
      changeAudit = {
        mode: "general",
        workDir: effectiveWorkDir,
        stepChanges: diff,
        boundaryAudit,
        testIntegrityAudit: { passed: true, deletedTestFiles: [], skippedTestAdditions: [] },
      };
    }

    let status = "completed";
    let errorMessage = null;
    let reviewReport = null;

    if (res.spawnError) {
      status = "failed";
      errorMessage = res.spawnError;
    } else if (res.telemetry?.rateLimited) {
      status = "blocked";
      errorMessage = `${engine} rate limit or quota limit reached. Switch model/preset or resume later.`;
    } else if (res.telemetry?.modelRejected) {
      status = "blocked";
      errorMessage = `${engine} model "${model}" (provider="${provider}") was rejected or missing credentials.`;
    } else if (res.exitCode !== 0) {
      status = "failed";
      errorMessage = `${engine} exited with code ${res.exitCode}. ${(res.telemetry?.errors || []).join(" | ") || String(res.stderrTail || "").slice(-400)}`;
    } else if (!res.structured && (mode === "review" || mode === "verify")) {
      status = "failed";
      errorMessage = `${engine} exited 0 but did not produce valid structured JSON matching ${mode} schema.`;
    } else {
      if (mode === "implement" && res.structured?.status === "architecture_blocked") {
        status = "blocked";
        errorMessage = `${engine} flagged major architecture concerns requiring human decision.`;
      } else if (res.structured?.status === "blocked") {
        status = "blocked";
        errorMessage = res.structured.summary || `${engine} reported a blocker during ${mode}.`;
      } else if (mode === "review" && res.structured) {
        const round = appendCrossReview
          ? Math.max(1, currentRun.reviewRounds || 1)
          : (currentRun.reviewRounds || 0) + 1;
        reviewReport = writeReviewMarkdown(baseWorkspacePath, {
          runId: currentRun.runId,
          round,
          branch: currentBranch || "-",
          baseCommit: currentRun.baseCommit || "-",
          headCommit: currentHead || "-",
          engine,
          model,
          sessionId: res.telemetry?.sessionId || null,
          reviewOutput: res.structured,
          appendCrossReview,
        });
        if (res.structured.verdict === "blocked") {
          status = "blocked";
          errorMessage = res.structured.summary || `${engine} review reported a blocker.`;
        }
      } else if (mode === "verify" && res.structured) {
        const round = Math.max(1, currentRun.reviewRounds || 1);
        reviewReport = writeVerifyMarkdown(baseWorkspacePath, {
          runId: currentRun.runId,
          round,
          branch: currentBranch || "-",
          headCommit: currentHead || "-",
          engine,
          model,
          sessionId: res.telemetry?.sessionId || null,
          verifyOutput: res.structured,
        });
        if (res.structured.verdict === "blocked") {
          status = "blocked";
          errorMessage = res.structured.summary || `${engine} verification reported a blocker.`;
        }
      }
    }

    if (!changeAudit.boundaryAudit.passed && status === "completed") {
      status = "blocked";
      errorMessage =
        `Path boundary violation detected (${changeAudit.boundaryAudit.violations.length} file(s)): ` +
        changeAudit.boundaryAudit.violations.map((v) => `${v.file} (${v.reason})`).join(", ");
    }

    if (!changeAudit.testIntegrityAudit.passed && status === "completed") {
      status = "blocked";
      errorMessage =
        `Test integrity violation detected: deleted=${changeAudit.testIntegrityAudit.deletedTestFiles.join(",") || "none"}, ` +
        `skipAdditions=${changeAudit.testIntegrityAudit.skippedTestAdditions.length}`;
    }

    const finalMeta = {
      ...initialMeta,
      pid: activeJobs.get(jobId)?.pid || initialMeta.pid,
      status,
      completedAt: new Date().toISOString(),
      exitCode: res.exitCode,
      signal: res.signal,
      sessionId: res.telemetry?.sessionId || null,
      rateLimited: Boolean(res.telemetry?.rateLimited),
      modelRejected: Boolean(res.telemetry?.modelRejected),
      effortRejected: Boolean(res.telemetry?.effortRejected),
      usedEffortFallback: effortFallbackUsed,
      usedStandardFallback: Boolean(res.usedStandardFallback),
      usage: res.telemetry?.usage || null,
      eventCount: res.telemetry?.eventCount || 0,
      recentActivity: res.telemetry?.recentActivity || [],
      structured: res.structured || null,
      rawLastMessagePreview: String(res.rawLastMessage || "").slice(0, 1600),
      stderrTail: res.stderrTail || "",
      changeAudit,
      gitAudit: workspaceMode === "git" ? changeAudit : null,
      reviewReport,
      error: errorMessage,
    };
    store.saveJobMeta(runState.runId, jobId, finalMeta);

    // Refresh durable run state safely (supporting concurrent jobs in the same run)
    const latestRun = store.loadRunState(runState.runId);
    const nextSessions = { ...(latestRun.sessions || latestRun.codexSessions || {}) };
    if (finalMeta.sessionId) {
      nextSessions[`${engine}_${mode}`] = finalMeta.sessionId;
    }

    const nextActiveJobIds = (Array.isArray(latestRun.activeJobIds) ? latestRun.activeJobIds : [])
      .filter((id) => id !== jobId);

    const nextCompleted = Array.isArray(latestRun.completedSteps) ? [...latestRun.completedSteps] : [];
    if (status === "completed") {
      nextCompleted.push({
        stage: `${engine}_${mode}`,
        engine,
        mode,
        jobId,
        nodeId: effectiveNodeId,
        headCommit: currentHead,
        at: finalMeta.completedAt,
      });
    }

    const runBlocker = status === "completed"
      ? (nextActiveJobIds.length === 0 ? null : latestRun.blocker)
      : {
          stage: `${engine}_${mode}`,
          engine,
          jobId,
          nodeId: effectiveNodeId,
          reason: errorMessage,
          rateLimited: finalMeta.rateLimited,
          modelRejected: finalMeta.modelRejected,
          at: finalMeta.completedAt,
        };

    const nextRunStatus =
      nextActiveJobIds.length > 0
        ? "running"
        : status === "completed"
          ? "active"
          : status;

    store.saveRunState({
      ...latestRun,
      branch: currentBranch || latestRun.branch,
      latestCommit: currentHead || latestRun.latestCommit,
      lastReviewedCommit: mode === "review" && currentHead ? currentHead : latestRun.lastReviewedCommit,
      reviewRounds:
        mode === "review" && status === "completed" && !appendCrossReview
          ? (latestRun.reviewRounds || 0) + 1
          : (latestRun.reviewRounds || 0),
      stage: status === "completed" ? `${engine}_${mode}_done` : latestRun.stage,
      status: nextRunStatus,
      activeJobId: nextActiveJobIds[0] || null,
      activeJobIds: nextActiveJobIds,
      sessions: nextSessions,
      completedSteps: nextCompleted,
      blocker: runBlocker,
      jobs: [
        ...(latestRun.jobs || []).filter((j) => j.jobId !== jobId),
        {
          jobId,
          nodeId: effectiveNodeId,
          engine,
          provider,
          model,
          mode,
          sandbox: resolvedSandbox,
          status,
          sessionId: finalMeta.sessionId,
          exitCode: finalMeta.exitCode,
          completedAt: finalMeta.completedAt,
        },
      ],
    });

    // Update linked node in the Task Tree
    const deliverablePaths = Array.isArray(finalMeta.structured?.deliverables)
      ? finalMeta.structured.deliverables.map((d) => d.path).filter(Boolean)
      : [];
    const nodeArtifacts = Array.from(
      new Set([
        ...deliverablePaths,
        ...(reviewReport?.relativePath ? [reviewReport.relativePath] : []),
      ])
    );

    store.upsertTaskNodes(runState.runId, [
      {
        id: effectiveNodeId,
        status: status === "completed" ? "done" : status,
        summary: finalMeta.structured?.summary || finalMeta.error || objective,
        changedFiles: changedFilesForNode,
        artifacts: nodeArtifacts,
        recentActivity: finalMeta.recentActivity,
        usage: finalMeta.usage,
        error: finalMeta.error,
        completedAt: finalMeta.completedAt,
      },
    ]);

    if (lockTarget) {
      store.releaseWriteLock(lockTarget, jobId);
    }
    notifyWaiters(jobId);
    activeJobs.delete(jobId);
  };

  // Register active job on runState immediately
  const latestBeforeSpawn = store.loadRunState(runState.runId);
  const activeIds = Array.from(new Set([...(latestBeforeSpawn.activeJobIds || []), jobId]));
  store.saveRunState({
    ...latestBeforeSpawn,
    branch: gitInfo?.branch || latestBeforeSpawn.branch,
    latestCommit: beforeHead || latestBeforeSpawn.latestCommit,
    stage: `${engine}_${mode}_running`,
    status: "running",
    activeJobId: jobId,
    activeJobIds: activeIds,
    blocker: null,
  });

  if (engine === "codex") {
    const launchCodex = (effortToUse, isFallback = false) => {
      const proc = spawnCodexProcess({
        mode,
        sandbox: resolvedSandbox,
        repoPath: effectiveWorkDir,
        prompt,
        model,
        reasoningEffort: effortToUse,
        schemaPath,
        jobDir,
        resumeSessionId,
        skipGitRepoCheck: workspaceMode !== "git",
        onExit: (res) => {
          if (!isFallback && effortToUse && res.exitCode !== 0 && res.telemetry?.effortRejected) {
            process.stderr.write(`[multi-agent-bridge] Codex reasoning_effort "${effortToUse}" rejected; retrying without it.\n`);
            launchCodex("", true);
            return;
          }
          handleJobCompletion(res, isFallback);
        },
      });

      if (lockTarget) store.updateWriteLock(lockTarget, { childPid: proc.pid });
      store.saveJobMeta(runState.runId, jobId, {
        ...initialMeta,
        pid: proc.pid,
        reasoningEffort: effortToUse || null,
        usedEffortFallback: isFallback,
      });

      const entry = activeJobs.get(jobId) || { waiters: new Set() };
      entry.engine = "codex";
      entry.child = proc.child;
      entry.pid = proc.pid;
      entry.workDir = effectiveWorkDir;
      entry.lockTarget = lockTarget;
      entry.runId = runState.runId;
      entry.nodeId = effectiveNodeId;
      entry.eventsPath = proc.files.eventsPath;
      entry.stderrPath = proc.files.stderrPath;
      activeJobs.set(jobId, entry);
    };

    launchCodex(reasoningEffort, false);
  } else {
    const proc = spawnDshProcess({
      mode,
      sandbox: resolvedSandbox,
      workDir: effectiveWorkDir,
      prompt,
      provider,
      model,
      reasoningEffort,
      jobDir,
      resumeSessionId,
      profile: config.dsh?.profile || DEFAULT_DSH_PROFILE,
      desktopPatchPath: config.dsh?.desktopPatchPath || DEFAULT_DSH_DESKTOP_PATCH,
      dshHome: DEFAULT_DSH_HOME,
      nodeBin: DEFAULT_NODE_BIN,
      dshEntry: DEFAULT_DSH_ENTRY,
      forceStandardHeadless,
      onExit: (res) => {
        handleJobCompletion(res, false);
      },
    });

    if (lockTarget) store.updateWriteLock(lockTarget, { childPid: proc.pid });
    store.saveJobMeta(runState.runId, jobId, {
      ...initialMeta,
      pid: proc.pid,
    });

    const entry = activeJobs.get(jobId) || { waiters: new Set() };
    entry.engine = "dsh";
    entry.child = proc.child;
    entry.pid = proc.pid;
    entry.workDir = effectiveWorkDir;
    entry.lockTarget = lockTarget;
    entry.runId = runState.runId;
    entry.nodeId = effectiveNodeId;
    entry.eventsPath = proc.files.eventsPath;
    entry.stderrPath = proc.files.stderrPath;
    activeJobs.set(jobId, entry);
  }

  return {
    jobId,
    runId: runState.runId,
    nodeId: effectiveNodeId,
    engine,
    provider,
    model,
    reasoningEffort: reasoningEffort || null,
    mode,
    sandbox: resolvedSandbox,
    workspaceMode,
    workDir: effectiveWorkDir,
    worktreeBranch: worktreeBranch || null,
    branch: gitInfo?.branch || null,
    beforeHead,
    status: "running",
  };
}

function cancelJobInternal(runtime, jobId) {
  const { store } = runtime;
  const live = activeJobs.get(jobId);
  if (live) {
    killProcessTree(live.pid);
    if (live.lockTarget) {
      store.releaseWriteLock(live.lockTarget, jobId);
    }
    const jobMeta = store.loadJobMeta(live.runId, jobId);
    const cancelledMeta = {
      ...jobMeta,
      status: "cancelled",
      completedAt: new Date().toISOString(),
      error: "Cancelled by orchestrator or user.",
    };
    store.saveJobMeta(live.runId, jobId, cancelledMeta);

    const runState = store.loadRunState(live.runId);
    const remainingActive = (runState.activeJobIds || []).filter((id) => id !== jobId);
    store.saveRunState({
      ...runState,
      status: remainingActive.length > 0 ? "running" : "active",
      activeJobId: remainingActive[0] || null,
      activeJobIds: remainingActive,
    });
    if (live.nodeId) {
      store.upsertTaskNodes(live.runId, [
        {
          id: live.nodeId,
          status: "cancelled",
          error: "Cancelled by orchestrator or user.",
          completedAt: cancelledMeta.completedAt,
        },
      ]);
    }
    notifyWaiters(jobId);
    activeJobs.delete(jobId);
    return { ok: true, jobId, status: "cancelled" };
  }

  const located = store.findJobById(jobId);
  if (located.jobMeta.status === "running") {
    if (located.jobMeta.pid) killProcessTree(located.jobMeta.pid);
    if (located.jobMeta.workDir) store.releaseWriteLock(located.jobMeta.workDir, jobId);
    store.saveJobMeta(located.runId, jobId, {
      ...located.jobMeta,
      status: "cancelled",
      completedAt: new Date().toISOString(),
      error: "Cancelled (recovered stale job).",
    });
    if (located.jobMeta.nodeId) {
      store.upsertTaskNodes(located.runId, [
        {
          id: located.jobMeta.nodeId,
          status: "cancelled",
          error: "Cancelled (recovered stale job).",
        },
      ]);
    }
    return { ok: true, jobId, status: "cancelled", recoveredStale: true };
  }

  return {
    ok: true,
    jobId,
    status: located.jobMeta.status,
    note: "Job was already in a terminal state.",
  };
}

// ============================================================================
// MCP Server Registration
// ============================================================================

const server = new McpStdioServer({
  name: "multi-agent-bridge",
  version: "2.0.0",
});

// UI Resource for Antigravity Sidebar Task Tree MCP App
server.registerResource(
  {
    uri: APP_URI,
    name: "Multi-Agent Task Tree",
    description: "Interactive Antigravity sidebar task tree displaying Codex, DeepSeek Harness, and Antigravity subtasks and live progress.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readTaskTreeAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

// 1. multi_check_health
server.registerTool(
  {
    name: "multi_check_health",
    title: "检查多 Agent 桥接健康状态",
    description:
      "Inspect local Multi-Agent runtime (Node, Git, Codex CLI, DeepSeek Harness CLI, desktop OpenCode Go routes, workspace roots) and optionally run live probes on Codex and/or DeepSeek Harness (default opencode-go/deepseek-v4.1-flash).",
    inputSchema: {
      type: "object",
      properties: {
        probe_live: {
          type: "boolean",
          description: "Run actual live exec probe(s) to verify login state, OpenCode Go credentials, and model availability.",
        },
        engines: {
          type: "array",
          items: { type: "string", enum: ["codex", "dsh"] },
          description: "Engines to live-probe when probe_live=true (default: ['codex', 'dsh']).",
        },
        codex_model: {
          type: "string",
          description: "Codex model to probe (defaults to configured codex.defaultModel).",
        },
        dsh_provider: {
          type: "string",
          description: "DSH provider to probe (defaults to configured dsh.defaultProvider, e.g. opencode-go).",
        },
        dsh_model: {
          type: "string",
          description: "DSH model to probe (defaults to configured dsh.defaultModel, e.g. opencode-go/deepseek-v4.1-flash).",
        },
        reasoning_effort: {
          type: "string",
          description: "Optional reasoning effort to probe (low, medium, high).",
        },
        test_sandboxes: {
          type: "boolean",
          description: "When probe_live=true, probe both read-only and workspace-write modes.",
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
    const { config, configPath, store } = runtime;
    const desktopRoutes = extractDshDesktopRoutes(config.dsh?.desktopPatchPath || DEFAULT_DSH_DESKTOP_PATCH);

    const checks = {
      nodeBin: DEFAULT_NODE_BIN,
      nodeVersion: process.version,
      gitBin: DEFAULT_GIT_BIN,
      codexEntry: DEFAULT_CODEX_ENTRY,
      codexEntryExists: fs.existsSync(DEFAULT_CODEX_ENTRY),
      dshEntry: DEFAULT_DSH_ENTRY,
      dshEntryExists: fs.existsSync(DEFAULT_DSH_ENTRY),
      dshHome: DEFAULT_DSH_HOME,
      dshProfile: config.dsh?.profile || DEFAULT_DSH_PROFILE,
      dshDesktopPatchExists: desktopRoutes.exists,
      dshDesktopProviders: desktopRoutes.providers.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        modelCount: p.models.length,
      })),
      workspaceRoot: config.workspaceRoot,
      workspaceExists: fs.existsSync(config.workspaceRoot),
      extraAllowedRoots: config.extraAllowedRoots,
      configPath,
      codexDefaultModel: config.codex.defaultModel,
      dshDefaultProvider: config.dsh.defaultProvider,
      dshDefaultModel: config.dsh.defaultModel,
      activeLockCount: store.listActiveLocks().length,
      taskTreeUiBuilt: fs.existsSync(DEFAULT_APP_HTML_PATH),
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
      const isNative = !/\.(m?js|cjs)$/i.test(String(DEFAULT_CODEX_ENTRY || ""));
      checks.codexVersion = execFileSync(
        isNative ? DEFAULT_CODEX_ENTRY : DEFAULT_NODE_BIN,
        isNative ? ["--version"] : [DEFAULT_CODEX_ENTRY, "--version"],
        { encoding: "utf8", windowsHide: true }
      ).trim();
    } catch (err) {
      checks.codexVersion = `ERROR: ${err.message}`;
    }

    try {
      const isNative = !/\.(m?js|cjs)$/i.test(String(DEFAULT_DSH_ENTRY || ""));
      checks.dshVersion = execFileSync(
        isNative ? DEFAULT_DSH_ENTRY : DEFAULT_NODE_BIN,
        isNative ? ["--version"] : [DEFAULT_DSH_ENTRY, "--version"],
        { encoding: "utf8", windowsHide: true }
      ).trim();
    } catch (err) {
      checks.dshVersion = `ERROR: ${err.message}`;
    }

    if (!args.probe_live) {
      return {
        ok: checks.codexEntryExists && checks.dshEntryExists && checks.workspaceExists,
        checks,
      };
    }

    const targetEngines = Array.isArray(args.engines) && args.engines.length
      ? args.engines
      : ["codex", "dsh"];
    const modes = args.test_sandboxes ? ["review", "implement"] : ["review"];
    const probeRoot = path.join(runtime.metaDir, "probes", `probe-${Date.now()}`);
    fs.mkdirSync(probeRoot, { recursive: true });

    const probes = [];
    for (const eng of targetEngines) {
      for (const mode of modes) {
        const targetWorkdir = path.join(probeRoot, `work-${eng}-${mode}`);
        const logDir = path.join(probeRoot, `logs-${eng}-${mode}`);
        fs.mkdirSync(targetWorkdir, { recursive: true });
        fs.mkdirSync(logDir, { recursive: true });

        if (eng === "codex") {
          const probeModel = args.codex_model || config.codex.defaultModel || DEFAULT_CODEX_MODEL;
          const probePrompt =
            mode === "implement"
              ? 'Create a file named probe.txt containing "CODEX_WRITE_OK" in the current working directory, then reply with exact text: CODEX_BRIDGE_OK'
              : "Do not modify any files. Reply with exact text: CODEX_BRIDGE_OK";

          const res = await runCodexProbe({
            repoPath: targetWorkdir,
            mode,
            model: probeModel,
            reasoningEffort: args.reasoning_effort || "",
            prompt: probePrompt,
            tempDir: logDir,
          });

          const writeVerified = mode === "implement" ? fs.existsSync(path.join(targetWorkdir, "probe.txt")) : null;
          const passed = res.exitCode === 0 && String(res.rawLastMessage || "").includes("CODEX_BRIDGE_OK") && (mode !== "implement" || writeVerified);
          probes.push({
            engine: "codex",
            mode,
            sandbox: res.sandbox,
            model: probeModel,
            exitCode: res.exitCode,
            passed,
            writeVerified,
            sessionId: res.telemetry?.sessionId || null,
            rateLimited: Boolean(res.telemetry?.rateLimited),
            modelRejected: Boolean(res.telemetry?.modelRejected),
            durationMs: res.durationMs,
            replyPreview: String(res.rawLastMessage || "").trim().slice(0, 300),
            errors: res.telemetry?.errors || [],
            stderrTail: String(res.stderrTail || "").slice(-500),
          });
        } else {
          const probeProvider = args.dsh_provider || config.dsh.defaultProvider || DEFAULT_DSH_PROVIDER;
          const probeModel = args.dsh_model || config.dsh.defaultModel || DEFAULT_DSH_MODEL;
          const probePrompt =
            mode === "implement"
              ? 'Create a file named probe.txt containing "DSH_WRITE_OK" in the current working directory, then reply with exact text: DSH_BRIDGE_OK'
              : "Do not run tools or modify any files. Reply with exact text: DSH_BRIDGE_OK";

          const res = await runDshProbe({
            workDir: targetWorkdir,
            mode,
            provider: probeProvider,
            model: probeModel,
            reasoningEffort: args.reasoning_effort || "",
            prompt: probePrompt,
            tempDir: logDir,
            profile: config.dsh?.profile || DEFAULT_DSH_PROFILE,
            desktopPatchPath: config.dsh?.desktopPatchPath || DEFAULT_DSH_DESKTOP_PATCH,
          });

          const writeVerified = mode === "implement" ? fs.existsSync(path.join(targetWorkdir, "probe.txt")) : null;
          const passed = res.exitCode === 0 && String(res.rawLastMessage || "").includes("DSH_BRIDGE_OK") && (mode !== "implement" || writeVerified);
          probes.push({
            engine: "dsh",
            mode,
            sandbox: res.sandbox,
            provider: probeProvider,
            model: probeModel,
            usedStandardFallback: Boolean(res.usedStandardFallback),
            exitCode: res.exitCode,
            passed,
            writeVerified,
            sessionId: res.telemetry?.sessionId || null,
            rateLimited: Boolean(res.telemetry?.rateLimited),
            modelRejected: Boolean(res.telemetry?.modelRejected),
            durationMs: res.durationMs,
            replyPreview: String(res.rawLastMessage || "").trim().slice(0, 300),
            errors: res.telemetry?.errors || [],
            stderrTail: String(res.stderrTail || "").slice(-500),
          });
        }
      }
    }

    if (args.register_if_passed) {
      let dirty = false;
      for (const p of probes) {
        if (!p.passed) continue;
        if (p.engine === "codex") {
          const exists = (config.codex.verifiedModels || []).some((m) => (typeof m === "string" ? m : m.id) === p.model);
          if (!exists) {
            config.codex.verifiedModels.push({
              id: p.model,
              verifiedAt: new Date().toISOString(),
              notes: "Verified via multi_check_health live probe",
            });
            dirty = true;
          }
        } else if (p.engine === "dsh") {
          const exists = (config.dsh.verifiedModels || []).some((m) => m.id === p.model && m.provider === p.provider);
          if (!exists) {
            config.dsh.verifiedModels.push({
              provider: p.provider,
              id: p.model,
              verifiedAt: new Date().toISOString(),
              notes: "Verified via multi_check_health live probe",
            });
            dirty = true;
          }
        }
      }
      if (dirty) saveWorkspaceConfig(configPath, config);
    }

    return {
      ok: probes.every((p) => p.passed),
      checks,
      probes,
    };
  }
);

// 2. multi_workspace_config
server.registerTool(
  {
    name: "multi_workspace_config",
    title: "读取或更新多 Agent 工作区配置",
    description:
      "Read or update Multi-Agent workspace configuration (allowed roots, Codex & DSH presets, live desktop OpenCode Go model catalog) and list existing runs for resume.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "get",
            "list_runs",
            "set_default_model",
            "set_default_preset",
            "add_verified_model",
            "add_allowed_root",
            "remove_allowed_root",
          ],
          description: "Operation to perform (default: get).",
        },
        engine: { type: "string", enum: ["codex", "dsh"] },
        provider: { type: "string" },
        model: { type: "string" },
        notes: { type: "string" },
        preset: { type: "string", enum: ["economy", "balanced", "deep"] },
        root_path: { type: "string" },
        workspace_path: { type: "string" },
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
        runs: store.listRuns({ workspacePath: args.workspace_path || "", limit: 20 }),
      };
    }

    if (action === "set_default_model") {
      if (!args.model) throw new Error("model is required");
      const eng = args.engine || "codex";
      if (eng === "dsh") {
        if (args.provider) config.dsh.defaultProvider = args.provider;
        config.dsh.defaultModel = args.model;
      } else {
        config.codex.defaultModel = args.model;
      }
      saveWorkspaceConfig(configPath, config);
      return { ok: true, config };
    }

    if (action === "set_default_preset") {
      if (!args.preset) throw new Error("preset is required");
      config.defaultPreset = args.preset;
      if (config.codex.presets[args.preset]) config.codex.defaultPreset = args.preset;
      if (config.dsh.presets[args.preset]) config.dsh.defaultPreset = args.preset;
      saveWorkspaceConfig(configPath, config);
      return { ok: true, config };
    }

    if (action === "add_verified_model") {
      if (!args.model) throw new Error("model is required");
      const eng = args.engine || "codex";
      if (eng === "dsh") {
        const provider = args.provider || config.dsh.defaultProvider;
        const list = Array.isArray(config.dsh.verifiedModels) ? config.dsh.verifiedModels : [];
        const idx = list.findIndex((m) => m.id === args.model && m.provider === provider);
        const item = { provider, id: args.model, verifiedAt: new Date().toISOString(), notes: args.notes || "Verified by user" };
        if (idx >= 0) list[idx] = item;
        else list.push(item);
        config.dsh.verifiedModels = list;
      } else {
        const list = Array.isArray(config.codex.verifiedModels) ? config.codex.verifiedModels : [];
        const idx = list.findIndex((m) => (typeof m === "string" ? m : m.id) === args.model);
        const item = { id: args.model, verifiedAt: new Date().toISOString(), notes: args.notes || "Verified by user" };
        if (idx >= 0) list[idx] = item;
        else list.push(item);
        config.codex.verifiedModels = list;
      }
      saveWorkspaceConfig(configPath, config);
      return { ok: true, config };
    }

    if (action === "add_allowed_root") {
      if (!args.root_path) throw new Error("root_path is required");
      const resolved = path.resolve(args.root_path);
      const set = new Set([...(config.extraAllowedRoots || []), resolved]);
      config.extraAllowedRoots = Array.from(set);
      saveWorkspaceConfig(configPath, config);
      return { ok: true, extraAllowedRoots: config.extraAllowedRoots };
    }

    if (action === "remove_allowed_root") {
      if (!args.root_path) throw new Error("root_path is required");
      const target = path.resolve(args.root_path).toLowerCase();
      config.extraAllowedRoots = (config.extraAllowedRoots || []).filter(
        (r) => path.resolve(r).toLowerCase() !== target
      );
      saveWorkspaceConfig(configPath, config);
      return { ok: true, extraAllowedRoots: config.extraAllowedRoots };
    }

    const desktopRoutes = extractDshDesktopRoutes(config.dsh?.desktopPatchPath || DEFAULT_DSH_DESKTOP_PATCH);
    return {
      configPath,
      config,
      dshDesktopCatalog: {
        sourcePath: desktopRoutes.sourcePath,
        exists: desktopRoutes.exists,
        providers: desktopRoutes.providers.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          models: p.models.map((m) => ({ id: m.id, name: m.name })),
        })),
      },
      recentRuns: store.listRuns({ limit: 8 }).map((r) => ({
        runId: r.runId,
        taskSummary: r.taskSummary,
        workspacePath: r.workspacePath || r.repoPath,
        workspaceMode: r.workspaceMode || "git",
        collaborationMode: r.collaborationMode || "serial",
        deliveryType: r.deliveryType || "code_repo",
        branch: r.branch || null,
        stage: r.stage,
        status: r.status,
        updatedAt: r.updatedAt,
      })),
    };
  }
);

// 3. multi_init_run
server.registerTool(
  {
    name: "multi_init_run",
    title: "初始化或续跑多 Agent 协同任务",
    description:
      "Create or resume a durable Multi-Agent run in either Git mode (branch + baseCommit) or General task mode (directory snapshot). Locks user-selected models, collaboration mode, delivery type, and initial Task Tree.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_path: {
          type: "string",
          description: "Absolute path to the Git repo or general task folder inside allowed workspace roots.",
        },
        repo_path: {
          type: "string",
          description: "Alias for workspace_path.",
        },
        allow_create: {
          type: "boolean",
          description: "Create workspace_path automatically if it does not exist yet (useful for new general tasks under DualAI\\tasks\\<slug>).",
        },
        run_id: {
          type: "string",
          description: "Optional existing run_id to resume or update.",
        },
        task_summary: {
          type: "string",
          description: "Confirmed requirement and goal summary.",
        },
        collaboration_mode: {
          type: "string",
          enum: ["serial", "parallel", "cross_review"],
          description: "Chosen collaboration pattern (default: serial).",
        },
        delivery_type: {
          type: "string",
          enum: ["code_repo", "ppt_html", "doc_report", "mixed"],
          description: "Chosen delivery format (default: auto by workspaceMode).",
        },
        delivery_checklist: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              done: { type: "boolean" },
              artifactPath: { type: "string" },
            },
          },
          description: "Structured acceptance checklist items for the delivery format.",
        },
        selected_models: {
          type: "object",
          description: "User-confirmed models: { preset, geminiNote, codex: {...}, dsh: { provider, model, stages } }.",
        },
        initial_nodes: {
          type: "array",
          items: { type: "object" },
          description: "Optional initial subtask nodes for the sidebar Task Tree.",
        },
        require_clean: {
          type: "boolean",
          description: "For new Git runs, reject starting if working tree has uncommitted changes (default: true).",
        },
        stage: { type: "string" },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { config, store } = runtime;
    const rawPath = args.workspace_path || args.repo_path;
    const workspacePath = assertWorkspaceAllowed(rawPath, config, { allowCreate: Boolean(args.allow_create) });
    const detected = detectWorkspaceMode(workspacePath);
    const workspaceMode = detected.mode;

    let gitInfo = null;
    if (workspaceMode === "git") {
      gitInfo = getGitRepoInfo(workspacePath);
    }

    if (args.run_id) {
      const existing = store.loadRunState(args.run_id);
      const updated = store.saveRunState({
        ...existing,
        workspacePath,
        repoPath: workspacePath,
        workspaceMode,
        branch: gitInfo?.branch || existing.branch || null,
        latestCommit: gitInfo?.headCommit || existing.latestCommit || null,
        taskSummary: args.task_summary || existing.taskSummary,
        collaborationMode: args.collaboration_mode || existing.collaborationMode || "serial",
        deliveryType: args.delivery_type || existing.deliveryType || (workspaceMode === "git" ? "code_repo" : "doc_report"),
        deliveryChecklist: Array.isArray(args.delivery_checklist) ? args.delivery_checklist : existing.deliveryChecklist,
        selectedModels: args.selected_models || existing.selectedModels,
        stage: args.stage || existing.stage,
      });
      if (Array.isArray(args.initial_nodes) && args.initial_nodes.length) {
        store.upsertTaskNodes(updated.runId, args.initial_nodes);
      }
      return { ok: true, resumed: true, run: store.loadRunState(updated.runId), gitInfo };
    }

    const requireClean = args.require_clean !== false;
    if (workspaceMode === "git" && requireClean && !gitInfo.isClean) {
      throw new Error(
        `Git repository "${workspacePath}" has uncommitted changes (${gitInfo.dirtyCount} item(s)). ` +
        `Commit/clean them or pass require_clean=false explicitly (never auto-stashing).`
      );
    }

    const runId = store.generateRunId(workspacePath);
    const deliveryType = args.delivery_type || (workspaceMode === "git" ? "code_repo" : "doc_report");
    const defaultChecklist = buildDefaultDeliveryChecklist(deliveryType);
    const now = new Date().toISOString();

    const rootNode = {
      id: "root",
      parentId: null,
      title: args.task_summary || path.basename(workspacePath),
      agent: "antigravity",
      engine: "antigravity",
      model: args.selected_models?.geminiNote || "Gemini (Antigravity)",
      mode: "orchestrate",
      status: "in_progress",
      summary: `协作模式: ${args.collaboration_mode || "serial"} | 交付方式: ${deliveryType}`,
      artifacts: [],
      changedFiles: [],
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };

    const state = store.saveRunState({
      runId,
      workspacePath,
      repoPath: workspacePath,
      workspaceMode,
      branch: gitInfo?.branch || null,
      baseCommit: gitInfo?.headCommit || null,
      latestCommit: gitInfo?.headCommit || null,
      lastReviewedCommit: null,
      taskSummary: args.task_summary || "",
      collaborationMode: args.collaboration_mode || "serial",
      deliveryType,
      deliveryChecklist: Array.isArray(args.delivery_checklist) ? args.delivery_checklist : defaultChecklist,
      selectedModels: args.selected_models || { preset: config.defaultPreset || "balanced" },
      stage: args.stage || "phase0_confirmed",
      status: "active",
      reviewRounds: 0,
      activeJobId: null,
      activeJobIds: [],
      sessions: {},
      completedSteps: [],
      verifications: [],
      jobs: [],
      blocker: null,
      taskTree: { nodes: [rootNode] },
      createdAt: now,
    });

    if (workspaceMode === "general") {
      const baseSnap = captureDirSnapshot(workspacePath);
      fs.writeFileSync(resolveSnapshotPath(store.runDir(runId), "base-snapshot"), JSON.stringify(baseSnap, null, 2), "utf8");
    }

    if (Array.isArray(args.initial_nodes) && args.initial_nodes.length) {
      store.upsertTaskNodes(runId, args.initial_nodes);
    }

    return {
      ok: true,
      resumed: false,
      run: store.loadRunState(runId),
      gitInfo,
    };
  }
);

function buildDefaultDeliveryChecklist(deliveryType) {
  if (deliveryType === "code_repo") {
    return [
      { id: "chk-branch", label: "独立任务分支与变更范围审计通过", done: false, artifactPath: "" },
      { id: "chk-tests", label: "实跑构建/测试/Lint 退出码为 0（防删测试门禁通过）", done: false, artifactPath: "" },
      { id: "chk-review", label: "独立/交叉只读代码审查完成并落盘 docs/REVIEW.md", done: false, artifactPath: "docs/REVIEW.md" },
    ];
  }
  if (deliveryType === "ppt_html") {
    return [
      { id: "chk-artifact", label: "PPT / HTML 交互页面主产物已生成并可打开", done: false, artifactPath: "" },
      { id: "chk-browser", label: "已通过 browser 子代理实渲染截屏验收（无重叠/溢出/破版）", done: false, artifactPath: "" },
      { id: "chk-review", label: "内容结构与交互逻辑交叉核验完成", done: false, artifactPath: "" },
    ];
  }
  if (deliveryType === "doc_report") {
    return [
      { id: "chk-doc", label: "目标格式文档/报告（Markdown / Word / PDF / 表格）已落盘", done: false, artifactPath: "" },
      { id: "chk-sources", label: "来源引用、数据口径与文件路径核验完成", done: false, artifactPath: "" },
      { id: "chk-cross", label: "多 Agent 交叉审校与排版质量检查完成", done: false, artifactPath: "" },
    ];
  }
  return [
    { id: "chk-artifacts", label: "全部约定交付产物已落盘且路径可访问", done: false, artifactPath: "" },
    { id: "chk-verify", label: "实跑核验与视觉/内容交叉审查均已通过", done: false, artifactPath: "" },
  ];
}

// 4. multi_task_tree (MCP App Sidebar & Global Entrypoint!)
server.registerTool(
  {
    name: "multi_task_tree",
    title: "多 Agent 任务树",
    description:
      "Open or update the Antigravity sidebar Multi-Agent Task Tree panel. Upserts hierarchical task nodes (Antigravity/Codex/DSH), updates delivery checklist items or run status, and renders the live visual tree.",
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "多 Agent 任务树" },
          { type: "global", title: "多 Agent 任务树" },
        ],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Optional run_id (defaults to the most recently updated run).",
        },
        upsert_nodes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              parentId: { type: ["string", "null"] },
              title: { type: "string" },
              agent: { type: "string" },
              engine: { type: "string" },
              provider: { type: "string" },
              model: { type: "string" },
              mode: { type: "string" },
              sandbox: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "running", "done", "completed", "blocked", "failed", "cancelled", "skipped"],
              },
              summary: { type: "string" },
              artifacts: { type: "array", items: { type: "string" } },
              changedFiles: { type: "array", items: { type: "string" } },
              error: { type: ["string", "null"] },
            },
            required: ["id"],
          },
          description: "Nodes to create or update in the hierarchical task tree.",
        },
        delivery_checklist: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              done: { type: "boolean" },
              artifactPath: { type: "string" },
            },
          },
          description: "Optional updated delivery acceptance checklist.",
        },
        run_status: {
          type: "string",
          enum: ["active", "running", "completed", "blocked", "failed"],
        },
        stage: { type: "string" },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { store } = runtime;
    let targetRunId = args.run_id || "";

    if (!targetRunId) {
      const latest = store.listRuns({ limit: 1 });
      if (latest.length > 0) targetRunId = latest[0].runId;
    }

    if (targetRunId) {
      if (Array.isArray(args.upsert_nodes) && args.upsert_nodes.length > 0) {
        store.upsertTaskNodes(targetRunId, args.upsert_nodes);
      }
      if (args.delivery_checklist || args.run_status || args.stage) {
        const cur = store.loadRunState(targetRunId);
        store.saveRunState({
          ...cur,
          ...(Array.isArray(args.delivery_checklist) ? { deliveryChecklist: args.delivery_checklist } : {}),
          ...(args.run_status ? { status: args.run_status } : {}),
          ...(args.stage ? { stage: args.stage } : {}),
        });
      }
    }

    const payload = buildTaskTreePayload(runtime, targetRunId);
    const conciseText = payload.hasRun
      ? `Task Tree [${payload.run.runId}] (${payload.run.status}): total=${payload.summary.total}, running=${payload.summary.running}, done=${payload.summary.done}, blocked=${payload.summary.blocked}, failed=${payload.summary.failed}`
      : "No Multi-Agent runs recorded yet. Call multi_init_run to start a task.";

    return {
      content: [{ type: "text", text: conciseText }],
      structuredContent: payload,
      isError: false,
    };
  }
);

// 5. multi_start_task
server.registerTool(
  {
    name: "multi_start_task",
    title: "派发 Codex 或 DeepSeek Harness 子任务",
    description:
      "Start an asynchronous Codex CLI or DeepSeek Harness (dsh) subtask (implement / review / verify / research / deliver). Read-only tasks run concurrently; write tasks acquire per-directory locks (use target_subdir or worktree_branch for parallel writes). Automatically updates the linked Task Tree node.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run ID returned by multi_init_run." },
        engine: {
          type: "string",
          enum: ["codex", "dsh"],
          description: "Target external agent engine: 'codex' (OpenAI Codex CLI) or 'dsh' (DeepSeek Harness).",
        },
        mode: {
          type: "string",
          enum: ["implement", "review", "verify", "research", "deliver"],
          description: "Task execution mode.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description: "Optional explicit sandbox override (defaults to workspace-write for implement/deliver, read-only for review/verify/research).",
        },
        objective: { type: "string", description: "Clear task objective." },
        target_subdir: {
          type: "string",
          description: "Optional relative subdirectory under workspace_path to scope execution and write locking for parallel subtasks.",
        },
        worktree_branch: {
          type: "string",
          description: "Optional Git branch name to spin up an isolated git worktree for parallel code writes.",
        },
        node_id: { type: "string", description: "Task Tree node ID to bind this job to." },
        node_title: { type: "string", description: "Human-readable title shown in the sidebar Task Tree." },
        parent_node_id: { type: "string", description: "Parent node ID in the Task Tree (default: 'root')." },
        allowed_paths: { type: "array", items: { type: "string" } },
        forbidden_paths: { type: "array", items: { type: "string" } },
        acceptance_criteria: { type: "array", items: { type: "string" } },
        extra_instructions: { type: "string" },
        provider: { type: "string", description: "Optional DSH provider override (e.g. 'opencode-go', 'deepseek-account')." },
        model: { type: "string", description: "Optional model override (e.g. 'gpt-6.3-astra' or 'opencode-go/deepseek-v4.1-flash')." },
        reasoning_effort: { type: "string", enum: ["", "low", "medium", "high"] },
        resume_session_id: { type: "string", description: "Optional previous Codex/DSH session ID to resume." },
        include_diff: { type: "boolean" },
        allow_dirty_paths: { type: "array", items: { type: "string" } },
        append_cross_review: {
          type: "boolean",
          description: "When true in mode='review', appends this engine's findings as a cross-review section to existing docs/REVIEW.md instead of overwriting.",
        },
      },
      required: ["run_id", "engine", "mode", "objective"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const runState = runtime.store.loadRunState(args.run_id);
    return startAgentJobInternal({
      runtime,
      runState,
      engine: args.engine,
      mode: args.mode,
      sandboxOverride: args.sandbox || "",
      objective: args.objective,
      targetSubdir: args.target_subdir || "",
      worktreeBranch: args.worktree_branch || "",
      nodeId: args.node_id || "",
      nodeTitle: args.node_title || "",
      parentNodeId: args.parent_node_id ?? "root",
      allowedPaths: args.allowed_paths || [],
      forbiddenPaths: args.forbidden_paths || [],
      acceptanceCriteria: args.acceptance_criteria || [],
      extraInstructions: args.extra_instructions || "",
      providerOverride: args.provider || "",
      modelOverride: args.model || "",
      reasoningEffortOverride: args.reasoning_effort,
      resumeSessionId: args.resume_session_id || "",
      includeDiff: args.include_diff !== false,
      allowDirtyPaths: args.allow_dirty_paths || [],
      appendCrossReview: Boolean(args.append_cross_review),
    });
  }
);

// 6. multi_poll_tasks
server.registerTool(
  {
    name: "multi_poll_tasks",
    title: "并发长轮询多 Agent 任务状态",
    description:
      "Long-poll one or multiple async Codex/DSH jobs (up to 55s). Returns early as soon as ANY watched job completes, blocks, or fails, including live activity, change audit, and review report metadata.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "List of job IDs to poll concurrently.",
        },
        job_id: {
          type: "string",
          description: "Convenience single job ID (merged with job_ids).",
        },
        wait_seconds: {
          type: "number",
          description: "Maximum seconds to wait for any job to finish (1..55, default: 50).",
        },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { store } = runtime;
    const ids = Array.from(
      new Set([
        ...(Array.isArray(args.job_ids) ? args.job_ids : []),
        ...(args.job_id ? [args.job_id] : []),
      ].filter(Boolean))
    );
    if (!ids.length) {
      throw new Error("Provide job_ids (array) or job_id (string).");
    }

    const waitMs = Math.max(1, Math.min(55, Number(args.wait_seconds ?? 50))) * 1000;
    const runningEntries = ids.map((id) => ({ id, entry: activeJobs.get(id) })).filter((x) => x.entry);

    if (runningEntries.length > 0) {
      await new Promise((resolve) => {
        let done = false;
        const cleanup = [];
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          for (const fn of cleanup) fn();
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        for (const { entry } of runningEntries) {
          entry.waiters.add(finish);
          cleanup.push(() => entry.waiters.delete(finish));
        }
      });
    }

    const jobs = [];
    for (const id of ids) {
      const located = store.findJobById(id);
      const { jobMeta, jobDir } = located;
      if (activeJobs.has(id)) {
        const live = buildLiveProgress(jobMeta.engine || "codex", jobDir);
        jobs.push({
          ...jobMeta,
          status: "running",
          elapsedMs: Date.now() - Date.parse(jobMeta.startedAt),
          liveProgress: {
            eventCount: live.eventCount,
            sessionId: live.sessionId,
            rateLimited: live.rateLimited,
            modelRejected: live.modelRejected,
            usage: live.usage,
            errors: live.errors,
            recentActivity: live.recentActivity,
          },
        });
      } else {
        jobs.push(jobMeta);
      }
    }

    const anyRunning = jobs.some((j) => j.status === "running");
    const allTerminal = !anyRunning;

    return {
      allTerminal,
      anyRunning,
      jobs,
      // Single-job convenience mirror when polling 1 job
      ...(jobs.length === 1 ? { job: jobs[0] } : {}),
    };
  }
);

// 7. multi_cancel_task
server.registerTool(
  {
    name: "multi_cancel_task",
    title: "中止运行中的子 Agent 任务",
    description: "Terminate a running Codex or DeepSeek Harness job process tree, release its write lock, and mark its Task Tree node cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID to cancel." },
      },
      required: ["job_id"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    return cancelJobInternal(runtime, args.job_id);
  }
);

// 8. multi_audit_changes
server.registerTool(
  {
    name: "multi_audit_changes",
    title: "执行双模式变更与边界审计",
    description:
      "Audit workspace changes in either Git mode (4-category diff + path boundaries + anti-test-deletion) or General task mode (directory snapshot diff + path boundaries + deliverable existence check).",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        workspace_path: { type: "string" },
        base_commit: { type: "string" },
        allowed_paths: { type: "array", items: { type: "string" } },
        forbidden_paths: { type: "array", items: { type: "string" } },
        ignore_paths: { type: "array", items: { type: "string" } },
        expected_artifacts: {
          type: "array",
          items: { type: "string" },
          description: "Optional relative file paths whose existence and non-empty size will be verified.",
        },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { config, store } = runtime;
    let runState = null;
    if (args.run_id) {
      runState = store.loadRunState(args.run_id);
    }

    const rawPath = args.workspace_path || runState?.workspacePath || runState?.repoPath;
    const workspacePath = assertWorkspaceAllowed(rawPath, config);
    const workspaceMode = runState?.workspaceMode || detectWorkspaceMode(workspacePath).mode;

    const artifactChecks = (args.expected_artifacts || []).map((rel) => {
      const full = path.resolve(workspacePath, rel);
      const exists = fs.existsSync(full);
      let size = 0;
      if (exists) {
        try {
          size = fs.statSync(full).size;
        } catch {
          size = 0;
        }
      }
      return { path: rel, exists, size, passed: exists && size > 0 };
    });

    if (workspaceMode === "git") {
      const baseCommit = args.base_commit || runState?.baseCommit || "";
      const changes = collectGitChanges(workspacePath, { baseCommit });
      const boundaryAudit = auditPathBoundaries(changes.allChangedFiles, {
        allowedPaths: args.allowed_paths || [],
        forbiddenPaths: args.forbidden_paths || [],
        ignorePaths: args.ignore_paths || ["docs/REVIEW.md"],
      });
      const testIntegrityAudit = auditTestIntegrity(workspacePath, { baseCommit });
      const artifactsPassed = artifactChecks.every((a) => a.passed);

      return {
        ok: boundaryAudit.passed && testIntegrityAudit.passed && artifactsPassed,
        workspaceMode: "git",
        changes,
        boundaryAudit,
        testIntegrityAudit,
        artifactChecks,
      };
    }

    const baseSnap = runState
      ? loadJsonIfExists(resolveSnapshotPath(store.runDir(runState.runId), "base-snapshot"))
      : null;
    const currentSnap = captureDirSnapshot(workspacePath);
    const changes = baseSnap
      ? diffDirSnapshots(baseSnap, currentSnap)
      : {
          added: Object.keys(currentSnap.files).sort(),
          modified: [],
          deleted: [],
          allChangedFiles: Object.keys(currentSnap.files).sort(),
          totalChangedCount: Object.keys(currentSnap.files).length,
        };
    const boundaryAudit = auditPathBoundaries(changes.allChangedFiles, {
      allowedPaths: args.allowed_paths || [],
      forbiddenPaths: args.forbidden_paths || [],
      ignorePaths: args.ignore_paths || [],
    });
    const artifactsPassed = artifactChecks.every((a) => a.passed);

    return {
      ok: boundaryAudit.passed && artifactsPassed,
      workspaceMode: "general",
      changes,
      boundaryAudit,
      testIntegrityAudit: { passed: true, deletedTestFiles: [], skippedTestAdditions: [] },
      artifactChecks,
    };
  }
);

// 9. multi_run_verification
server.registerTool(
  {
    name: "multi_run_verification",
    title: "实跑验证命令并记录真实退出码",
    description:
      "Execute an actual build, test, lint, script, or deliverable verification command inside the allowed workspace and record its ground-truth exit code and logs into the run state.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        workspace_path: { type: "string" },
        target_subdir: { type: "string" },
        command: { type: "string", description: "Command to execute." },
        timeout_seconds: { type: "number", description: "Timeout in seconds (default: 300)." },
      },
      required: ["command"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const { config, store } = runtime;
    let runState = null;
    if (args.run_id) {
      runState = store.loadRunState(args.run_id);
    }
    const base = args.workspace_path || runState?.workspacePath || runState?.repoPath;
    const target = args.target_subdir ? path.resolve(base, args.target_subdir) : base;
    const workDir = assertWorkspaceAllowed(target, config);

    const timeoutMs = Math.max(5, Math.min(1800, Number(args.timeout_seconds ?? 300))) * 1000;
    const result = await runVerificationCommand(workDir, args.command, { timeoutMs });
    const record = { ...result, workDir, at: new Date().toISOString() };

    if (runState) {
      const latest = store.loadRunState(runState.runId);
      store.saveRunState({
        ...latest,
        verifications: [...(latest.verifications || []), record],
      });
    }

    return record;
  }
);

// ============================================================================
// App-Only Tools (Hidden from Model; Called only by the Sidebar Task Tree UI)
// ============================================================================

server.registerTool(
  {
    name: "app_get_task_tree",
    title: "Get Task Tree Snapshot (App Only)",
    description: "App-only refresh endpoint for the sidebar Task Tree MCP App.",
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
      },
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const payload = buildTaskTreePayload(runtime, args.run_id || "");
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: false,
    };
  }
);

server.registerTool(
  {
    name: "app_cancel_job",
    title: "Cancel Job (App Only)",
    description: "App-only cancel endpoint triggered from the sidebar Task Tree UI.",
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        run_id: { type: "string" },
      },
      required: ["job_id"],
    },
  },
  async (args) => {
    const runtime = getRuntime();
    const cancelRes = cancelJobInternal(runtime, args.job_id);
    const payload = buildTaskTreePayload(runtime, args.run_id || "");
    return {
      content: [{ type: "text", text: JSON.stringify({ cancelRes, ...payload }) }],
      structuredContent: { cancelRes, ...payload },
      isError: false,
    };
  }
);

server.start();
