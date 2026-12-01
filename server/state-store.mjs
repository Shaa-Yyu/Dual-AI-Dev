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

  function repoHash(repoPath) {
    const norm = process.platform === "win32"
      ? path.resolve(repoPath).toLowerCase()
      : path.resolve(repoPath);
    return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
  }

  function lockFilePath(repoPath) {
    return path.join(locksDir, `${repoHash(repoPath)}.lock.json`);
  }

  function acquireRepoLock(repoPath, info) {
    const filePath = lockFilePath(repoPath);
    if (fs.existsSync(filePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const ownerAlive = isProcessAlive(existing.ownerPid);
        const childAlive = existing.childPid ? isProcessAlive(existing.childPid) : false;
        if (ownerAlive || childAlive) {
          throw new Error(
            `Serial lock active for repository "${repoPath}" (job=${existing.jobId}, mode=${existing.mode}, startedAt=${existing.startedAt}). ` +
            `Wait for it to finish or cancel it before starting another Codex task.`
          );
        }
      } catch (err) {
        if (err.message.startsWith("Serial lock active")) throw err;
        // Corrupted lock file: safe to overwrite.
      }
    }

    const payload = {
      repoPath: path.resolve(repoPath),
      ownerPid: process.pid,
      childPid: info.childPid || null,
      runId: info.runId,
      jobId: info.jobId,
      mode: info.mode,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return payload;
  }

  function updateRepoLock(repoPath, patch) {
    const filePath = lockFilePath(repoPath);
    if (!fs.existsSync(filePath)) return;
    try {
      const current = JSON.parse(fs.readFileSync(filePath, "utf8"));
      fs.writeFileSync(filePath, JSON.stringify({ ...current, ...patch }, null, 2) + "\n", "utf8");
    } catch {
      // ignore
    }
  }

  function releaseRepoLock(repoPath, expectedJobId = null) {
    const filePath = lockFilePath(repoPath);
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

  function runDir(runId) {
    return path.join(runsDir, runId);
  }

  function runStatePath(runId) {
    return path.join(runDir(runId), "state.json");
  }

  function jobDir(runId, jobId) {
    return ensureDir(path.join(runDir(runId), "jobs", jobId));
  }

  function generateRunId(repoPath) {
    const slug = path.basename(path.resolve(repoPath)).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "repo";
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    return `${slug}-${stamp}-${rand}`;
  }

  function generateJobId(mode) {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    return `${mode}-${stamp}-${rand}`;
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

  function listRuns({ repoPath = "", limit = 20 } = {}) {
    if (!fs.existsSync(runsDir)) return [];
    const normFilter = repoPath
      ? (process.platform === "win32" ? path.resolve(repoPath).toLowerCase() : path.resolve(repoPath))
      : "";
    const entries = fs.readdirSync(runsDir, { withFileTypes: true });
    const runs = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const stateFile = path.join(runsDir, ent.name, "state.json");
      if (!fs.existsSync(stateFile)) continue;
      try {
        const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (normFilter) {
          const stNorm = process.platform === "win32"
            ? path.resolve(st.repoPath || "").toLowerCase()
            : path.resolve(st.repoPath || "");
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
    acquireRepoLock,
    updateRepoLock,
    releaseRepoLock,
    generateRunId,
    generateJobId,
    runDir,
    jobDir,
    saveRunState,
    loadRunState,
    listRuns,
    saveJobMeta,
    loadJobMeta,
    findJobById,
  };
}
