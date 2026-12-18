import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function isProcessAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export function createStateStore(metaDir) {
  const runsDir = ensureDir(path.join(metaDir, "runs"));
  const locksDir = ensureDir(path.join(metaDir, "locks"));

  function targetHash(targetPath) {
    const norm = process.platform === "win32"
      ? path.resolve(targetPath).toLowerCase()
      : path.resolve(targetPath);
    return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
  }

  function lockFilePath(targetPath) {
    return path.join(locksDir, `${targetHash(targetPath)}.lock.json`);
  }

  /**
   * Acquires an exclusive write lock for a specific working directory/worktree.
   * Read-only tasks do NOT need an exclusive write lock, enabling safe parallel reviews/research
   * and parallel writes in non-overlapping directories or git worktrees.
   */
  function acquireWriteLock(targetPath, info) {
    const filePath = lockFilePath(targetPath);
    if (fs.existsSync(filePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const ownerAlive = isProcessAlive(existing.ownerPid);
        const childAlive = existing.childPid ? isProcessAlive(existing.childPid) : false;
        if (ownerAlive || childAlive) {
          throw new Error(
            `Write lock active for "${targetPath}" (engine=${existing.engine || "unknown"}, job=${existing.jobId}, mode=${existing.mode}, startedAt=${existing.startedAt}). ` +
            `Wait for it to finish, cancel it, or use a separate directory / git worktree for parallel writes.`
          );
        }
      } catch (err) {
        if (err.message.startsWith("Write lock active")) throw err;
        // Corrupted lock file: safe to overwrite.
      }
    }

    const payload = {
      targetPath: path.resolve(targetPath),
      ownerPid: process.pid,
      childPid: info.childPid || null,
      runId: info.runId,
      jobId: info.jobId,
      engine: info.engine || "codex",
      mode: info.mode,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return payload;
  }

  function updateWriteLock(targetPath, patch) {
    const filePath = lockFilePath(targetPath);
    if (!fs.existsSync(filePath)) return;
    try {
      const current = JSON.parse(fs.readFileSync(filePath, "utf8"));
      fs.writeFileSync(filePath, JSON.stringify({ ...current, ...patch }, null, 2) + "\n", "utf8");
    } catch {
      // ignore
    }
  }

  function releaseWriteLock(targetPath, expectedJobId = null) {
    const filePath = lockFilePath(targetPath);
    if (!fs.existsSync(filePath)) return;
    try {
      if (expectedJobId) {
        const current = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (current.jobId && current.jobId !== expectedJobId) return;
      }
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }

  function listActiveLocks() {
    if (!fs.existsSync(locksDir)) return [];
    const results = [];
    for (const file of fs.readdirSync(locksDir)) {
      if (!file.endsWith(".lock.json")) continue;
      const full = path.join(locksDir, file);
      try {
        const payload = JSON.parse(fs.readFileSync(full, "utf8"));
        const alive = isProcessAlive(payload.ownerPid) || (payload.childPid ? isProcessAlive(payload.childPid) : false);
        if (alive) {
          results.push(payload);
        } else {
          fs.unlinkSync(full);
        }
      } catch {
        // ignore
      }
    }
    return results;
  }

  function runDir(runId) {
    return path.join(runsDir, runId);
  }

  function runStatePath(runId) {
    return path.join(runDir(runId), "state.json");
  }

  function jobDir(runId, jobId) {
    return ensureDir(path.join(runDir(runId), "jobs", jobId));
  }

  function generateRunId(workspacePath) {
    const slug = path.basename(path.resolve(workspacePath)).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "task";
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    return `${slug}-${stamp}-${rand}`;
  }

  function generateJobId(engine, mode) {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    return `${engine}-${mode}-${stamp}-${rand}`;
  }

  function saveRunState(state) {
    ensureDir(runDir(state.runId));
    const updated = {
      ...state,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(runStatePath(state.runId), JSON.stringify(updated, null, 2) + "\n", "utf8");
    return updated;
  }

  function loadRunState(runId) {
    const filePath = runStatePath(runId);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Run not found: ${runId}`);
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }

  function listRuns({ workspacePath = "", limit = 20 } = {}) {
    if (!fs.existsSync(runsDir)) return [];
    const normFilter = workspacePath
      ? (process.platform === "win32" ? path.resolve(workspacePath).toLowerCase() : path.resolve(workspacePath))
      : "";
    const entries = fs.readdirSync(runsDir, { withFileTypes: true });
    const runs = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const stateFile = path.join(runsDir, ent.name, "state.json");
      if (!fs.existsSync(stateFile)) continue;
      try {
        const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        const stPath = st.workspacePath || st.repoPath || "";
        if (normFilter) {
          const stNorm = process.platform === "win32"
            ? path.resolve(stPath).toLowerCase()
            : path.resolve(stPath);
          if (stNorm !== normFilter) continue;
        }
        runs.push(st);
      } catch {
        // skip corrupted
      }
    }
    runs.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return runs.slice(0, limit);
  }

  /**
   * Upserts one or more nodes inside `runState.taskTree.nodes` and persists state.json.
   */
  function upsertTaskNodes(runId, nodesInput = []) {
    const state = loadRunState(runId);
    const tree = state.taskTree && Array.isArray(state.taskTree.nodes)
      ? { ...state.taskTree, nodes: [...state.taskTree.nodes] }
      : { nodes: [] };

    const now = new Date().toISOString();
    for (const patch of nodesInput) {
      if (!patch || !patch.id) continue;
      const idx = tree.nodes.findIndex((n) => n.id === patch.id);
      if (idx >= 0) {
        const prev = tree.nodes[idx];
        const nextStatus = patch.status || prev.status;
        tree.nodes[idx] = {
          ...prev,
          ...patch,
          startedAt:
            patch.startedAt !== undefined
              ? patch.startedAt
              : prev.startedAt || (nextStatus === "running" || nextStatus === "in_progress" ? now : null),
          completedAt:
            patch.completedAt !== undefined
              ? patch.completedAt
              : ["completed", "done", "failed", "cancelled", "skipped"].includes(nextStatus)
                ? (prev.completedAt || now)
                : prev.completedAt || null,
          updatedAt: now,
        };
      } else {
        const status = patch.status || "pending";
        tree.nodes.push({
          id: patch.id,
          parentId: patch.parentId ?? null,
          title: patch.title || patch.id,
          agent: patch.agent || patch.engine || "antigravity",
          engine: patch.engine || patch.agent || "antigravity",
          model: patch.model || null,
          provider: patch.provider || null,
          mode: patch.mode || "task",
          sandbox: patch.sandbox || null,
          status,
          summary: patch.summary || "",
          jobId: patch.jobId || null,
          workDir: patch.workDir || null,
          artifacts: Array.isArray(patch.artifacts) ? patch.artifacts : [],
          changedFiles: Array.isArray(patch.changedFiles) ? patch.changedFiles : [],
          recentActivity: Array.isArray(patch.recentActivity) ? patch.recentActivity : [],
          usage: patch.usage || null,
          error: patch.error || null,
          startedAt: status === "running" || status === "in_progress" ? now : (patch.startedAt || null),
          completedAt: ["completed", "done", "failed", "cancelled", "skipped"].includes(status) ? now : null,
          updatedAt: now,
        });
      }
    }

    return saveRunState({
      ...state,
      taskTree: tree,
    });
  }

  function saveJobMeta(runId, jobId, meta) {
    const dir = jobDir(runId, jobId);
    const filePath = path.join(dir, "meta.json");
    const updated = {
      ...meta,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(filePath, JSON.stringify(updated, null, 2) + "\n", "utf8");
    return updated;
  }

  function loadJobMeta(runId, jobId) {
    const filePath = path.join(runDir(runId), "jobs", jobId, "meta.json");
    if (!fs.existsSync(filePath)) {
      throw new Error(`Job metadata not found: ${runId}/${jobId}`);
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }

  function findJobById(jobId) {
    const runs = listRuns({ limit: 100 });
    for (const run of runs) {
      const candidate = path.join(runDir(run.runId), "jobs", jobId, "meta.json");
      if (fs.existsSync(candidate)) {
        return {
          runId: run.runId,
          runState: run,
          jobMeta: JSON.parse(fs.readFileSync(candidate, "utf8")),
          jobDir: path.dirname(candidate),
        };
      }
    }
    throw new Error(`Job not found: ${jobId}`);
  }

  return {
    runsDir,
    locksDir,
    acquireWriteLock,
    updateWriteLock,
    releaseWriteLock,
    // Backward-compatible aliases
    acquireRepoLock: acquireWriteLock,
    updateRepoLock: updateWriteLock,
    releaseRepoLock: releaseWriteLock,
    listActiveLocks,
    generateRunId,
    generateJobId,
    runDir,
    jobDir,
    saveRunState,
    loadRunState,
    listRuns,
    upsertTaskNodes,
    saveJobMeta,
    loadJobMeta,
    findJobById,
  };
}
