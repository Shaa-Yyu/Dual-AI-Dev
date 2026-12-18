import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_GIT_BIN } from "./config.mjs";

const execFileAsync = promisify(execFile);

const SNAPSHOT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".dual-ai",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".next",
  "dist",
  "build",
]);

export function toPosixRelPath(filePath) {
  return String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function runGitSync(repoPath, args, gitBin = DEFAULT_GIT_BIN) {
  try {
    const stdout = execFileSync(gitBin, args, {
      cwd: repoPath,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: "" };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || "").trimEnd(),
      stderr: String(err.stderr || err.message || "").trimEnd(),
      code: err.status ?? 1,
    };
  }
}

function splitNonEmptyLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(toPosixRelPath);
}

/**
 * Detects whether a directory belongs to a Git repository ("git") or is a general task folder ("general").
 */
export function detectWorkspaceMode(targetPath, gitBin = DEFAULT_GIT_BIN) {
  const top = runGitSync(targetPath, ["rev-parse", "--show-toplevel"], gitBin);
  if (top.ok && top.stdout.trim()) {
    return {
      mode: "git",
      topLevel: path.resolve(top.stdout.trim()),
    };
  }
  return {
    mode: "general",
    topLevel: path.resolve(targetPath),
  };
}

export function getGitRepoInfo(repoPath, gitBin = DEFAULT_GIT_BIN) {
  const top = runGitSync(repoPath, ["rev-parse", "--show-toplevel"], gitBin);
  if (!top.ok) {
    throw new Error(`Not a valid Git repository: ${repoPath} (${top.stderr})`);
  }
  const branchRes = runGitSync(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"], gitBin);
  const headRes = runGitSync(repoPath, ["rev-parse", "HEAD"], gitBin);
  const shortRes = runGitSync(repoPath, ["rev-parse", "--short", "HEAD"], gitBin);
  const statusRes = runGitSync(repoPath, ["status", "--porcelain"], gitBin);

  const dirtyLines = String(statusRes.stdout || "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  return {
    topLevel: path.resolve(top.stdout.trim()),
    branch: branchRes.ok ? branchRes.stdout.trim() : "HEAD",
    headCommit: headRes.ok ? headRes.stdout.trim() : null,
    headShort: shortRes.ok ? shortRes.stdout.trim() : null,
    hasCommits: headRes.ok,
    isClean: dirtyLines.length === 0,
    dirtyCount: dirtyLines.length,
    dirtyLines,
  };
}

/**
 * Creates or reuses a dedicated git worktree for isolated parallel writes on a Git repository.
 */
export function ensureTaskWorktree(repoPath, branchName, worktreeDir, gitBin = DEFAULT_GIT_BIN) {
  if (fs.existsSync(worktreeDir)) {
    const info = getGitRepoInfo(worktreeDir, gitBin);
    return { created: false, worktreeDir, branch: info.branch, headCommit: info.headCommit };
  }
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });

  const branchExists = runGitSync(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], gitBin).ok;
  const addArgs = branchExists
    ? ["worktree", "add", worktreeDir, branchName]
    : ["worktree", "add", "-b", branchName, worktreeDir];
  const res = runGitSync(repoPath, addArgs, gitBin);
  if (!res.ok) {
    throw new Error(`Failed to create git worktree (${branchName}): ${res.stderr}`);
  }
  const info = getGitRepoInfo(worktreeDir, gitBin);
  return { created: true, worktreeDir, branch: info.branch, headCommit: info.headCommit };
}

/**
 * Checks working tree cleanliness with optional ignored relative paths (e.g. docs/REVIEW.md snapshot).
 */
export function checkWorkingTreeClean(repoPath, { allowDirtyPaths = [], gitBin = DEFAULT_GIT_BIN } = {}) {
  const allowedSet = new Set(allowDirtyPaths.map(toPosixRelPath));
  const statusRes = runGitSync(repoPath, ["status", "--porcelain=v1", "-uall"], gitBin);
  if (!statusRes.ok) {
    throw new Error(`git status failed: ${statusRes.stderr}`);
  }

  const blocking = [];
  const tolerated = [];

  for (const rawLine of String(statusRes.stdout || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    let filePart = rawLine.slice(3).trim();
    if (filePart.includes(" -> ")) {
      filePart = filePart.split(" -> ").pop().trim();
    }
    const rel = toPosixRelPath(filePart.replace(/^"|"$/g, ""));
    if (allowedSet.has(rel)) {
      tolerated.push({ code, path: rel });
    } else {
      blocking.push({ code, path: rel });
    }
  }

  return {
    isClean: blocking.length === 0,
    blocking,
    tolerated,
  };
}

/**
 * 4-category complete Git change accounting since baseCommit:
 * 1. committed: baseCommit..HEAD
 * 2. staged: git diff --cached --name-only
 * 3. unstaged: git diff --name-only
 * 4. untracked: git ls-files --others --exclude-standard
 */
export function collectGitChanges(repoPath, { baseCommit = "", gitBin = DEFAULT_GIT_BIN } = {}) {
  let committed = [];
  if (baseCommit) {
    const committedRes = runGitSync(repoPath, ["diff", "--name-only", `${baseCommit}..HEAD`], gitBin);
    if (committedRes.ok) {
      committed = splitNonEmptyLines(committedRes.stdout);
    }
  }

  const stagedRes = runGitSync(repoPath, ["diff", "--cached", "--name-only"], gitBin);
  const unstagedRes = runGitSync(repoPath, ["diff", "--name-only"], gitBin);
  const untrackedRes = runGitSync(repoPath, ["ls-files", "--others", "--exclude-standard"], gitBin);

  const staged = stagedRes.ok ? splitNonEmptyLines(stagedRes.stdout) : [];
  const unstaged = unstagedRes.ok ? splitNonEmptyLines(unstagedRes.stdout) : [];
  const untracked = untrackedRes.ok ? splitNonEmptyLines(untrackedRes.stdout) : [];

  const allSet = new Set([...committed, ...staged, ...unstaged, ...untracked]);
  const allChangedFiles = Array.from(allSet).sort();

  const currentInfo = getGitRepoInfo(repoPath, gitBin);

  return {
    branch: currentInfo.branch,
    baseCommit: baseCommit || null,
    headCommit: currentInfo.headCommit,
    committed,
    staged,
    unstaged,
    untracked,
    allChangedFiles,
    totalChangedCount: allChangedFiles.length,
  };
}

/**
 * Captures a lightweight file snapshot for non-Git (general task) workspace auditing.
 */
export function captureDirSnapshot(rootDir, { maxFiles = 5000, maxHashBytes = 2 * 1024 * 1024 } = {}) {
  const files = {};
  let count = 0;
  let truncated = false;

  const walk = (dir) => {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (truncated) return;
      if (ent.isDirectory()) {
        if (SNAPSHOT_SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      count += 1;
      if (count > maxFiles) {
        truncated = true;
        return;
      }
      const full = path.join(dir, ent.name);
      const rel = toPosixRelPath(path.relative(rootDir, full));
      try {
        const stat = fs.statSync(full);
        let digest = "";
        if (stat.size <= maxHashBytes) {
          digest = crypto.createHash("sha1").update(fs.readFileSync(full)).digest("hex");
        }
        files[rel] = {
          size: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
          sha1: digest || null,
        };
      } catch {
        // skip unreadable file
      }
    }
  };

  if (fs.existsSync(rootDir)) {
    walk(rootDir);
  }

  return {
    capturedAt: new Date().toISOString(),
    rootDir: path.resolve(rootDir),
    fileCount: Object.keys(files).length,
    truncated,
    files,
  };
}

/**
 * Computes added / modified / deleted files between two non-Git directory snapshots.
 */
export function diffDirSnapshots(beforeSnap, afterSnap) {
  const beforeFiles = beforeSnap?.files || {};
  const afterFiles = afterSnap?.files || {};
  const added = [];
  const modified = [];
  const deleted = [];

  for (const [rel, afterMeta] of Object.entries(afterFiles)) {
    const beforeMeta = beforeFiles[rel];
    if (!beforeMeta) {
      added.push(rel);
      continue;
    }
    const changed =
      beforeMeta.size !== afterMeta.size ||
      (beforeMeta.sha1 && afterMeta.sha1
        ? beforeMeta.sha1 !== afterMeta.sha1
        : beforeMeta.mtimeMs !== afterMeta.mtimeMs);
    if (changed) {
      modified.push(rel);
    }
  }

  for (const rel of Object.keys(beforeFiles)) {
    if (!Object.prototype.hasOwnProperty.call(afterFiles, rel)) {
      deleted.push(rel);
    }
  }

  added.sort();
  modified.sort();
  deleted.sort();
  const allChangedFiles = Array.from(new Set([...added, ...modified, ...deleted])).sort();

  return {
    added,
    modified,
    deleted,
    allChangedFiles,
    totalChangedCount: allChangedFiles.length,
  };
}

function globToRegExp(pattern) {
  const norm = toPosixRelPath(pattern);
  if (!norm) return /^$/;
  const escaped = norm
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "::DOUBLE_STAR::")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/::DOUBLE_STAR::/g, ".*");
  return new RegExp(`^${escaped}(?:/.*)?$`, process.platform === "win32" ? "i" : "");
}

function matchesAnyPattern(relPath, patterns) {
  const norm = toPosixRelPath(relPath);
  for (const pat of patterns || []) {
    if (globToRegExp(pat).test(norm)) return true;
  }
  return false;
}

export function auditPathBoundaries(allChangedFiles, { allowedPaths = [], forbiddenPaths = [], ignorePaths = [] } = {}) {
  const violations = [];
  const filtered = allChangedFiles.filter((f) => !matchesAnyPattern(f, ignorePaths));

  for (const file of filtered) {
    if (forbiddenPaths.length > 0 && matchesAnyPattern(file, forbiddenPaths)) {
      violations.push({
        file,
        reason: "matches_forbidden_path",
      });
      continue;
    }
    if (allowedPaths.length > 0 && !matchesAnyPattern(file, allowedPaths)) {
      violations.push({
        file,
        reason: "outside_allowed_paths",
      });
    }
  }

  return {
    passed: violations.length === 0,
    checkedCount: filtered.length,
    violations,
  };
}

const TEST_FILE_RE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[^/]+$|Test\.java$|Tests\.java$|_test\.(py|go|rs|ts|js)$/i;
const SKIP_ADDITION_RE = /^\+.*(\b(it|test|describe)\.skip\s*\(|\bx(it|describe)\s*\(|@(Disabled|Ignore)\b|@pytest\.mark\.skip\b|t\.Skip\s*\()/;

/**
 * Anti-test-deletion & anti-test-weakening guard.
 */
export function auditTestIntegrity(repoPath, { baseCommit = "", gitBin = DEFAULT_GIT_BIN } = {}) {
  const deletedTestFiles = [];
  const skippedTestAdditions = [];

  const diffRanges = [];
  if (baseCommit) diffRanges.push([`${baseCommit}..HEAD`]);
  diffRanges.push(["--cached"]);
  diffRanges.push([]);

  const seenDeleted = new Set();

  for (const rangeArgs of diffRanges) {
    const statusRes = runGitSync(repoPath, ["diff", "--name-status", ...rangeArgs], gitBin);
    if (statusRes.ok) {
      for (const line of String(statusRes.stdout || "").split(/\r?\n/)) {
        const match = /^D\s+(.+)$/.exec(line.trim());
        if (match) {
          const rel = toPosixRelPath(match[1]);
          if (TEST_FILE_RE.test(rel) && !seenDeleted.has(rel)) {
            seenDeleted.add(rel);
            deletedTestFiles.push(rel);
          }
        }
      }
    }

    const patchRes = runGitSync(repoPath, ["diff", "-U0", ...rangeArgs], gitBin);
    if (patchRes.ok) {
      let currentFile = "";
      for (const line of String(patchRes.stdout || "").split(/\r?\n/)) {
        if (line.startsWith("+++ b/")) {
          currentFile = toPosixRelPath(line.slice(6));
          continue;
        }
        if (currentFile && TEST_FILE_RE.test(currentFile) && SKIP_ADDITION_RE.test(line)) {
          skippedTestAdditions.push({
            file: currentFile,
            line: line.slice(0, 200),
          });
        }
      }
    }
  }

  return {
    passed: deletedTestFiles.length === 0 && skippedTestAdditions.length === 0,
    deletedTestFiles,
    skippedTestAdditions,
  };
}

export function getDiffSnippet(repoPath, { baseCommit = "", maxChars = 24000, gitBin = DEFAULT_GIT_BIN } = {}) {
  const parts = [];
  if (baseCommit) {
    const committed = runGitSync(repoPath, ["diff", `${baseCommit}..HEAD`], gitBin);
    if (committed.ok && committed.stdout) {
      parts.push(`=== Committed diff (${baseCommit}..HEAD) ===\n${committed.stdout}`);
    }
  }
  const staged = runGitSync(repoPath, ["diff", "--cached"], gitBin);
  if (staged.ok && staged.stdout) {
    parts.push(`=== Staged diff ===\n${staged.stdout}`);
  }
  const unstaged = runGitSync(repoPath, ["diff"], gitBin);
  if (unstaged.ok && unstaged.stdout) {
    parts.push(`=== Unstaged diff ===\n${unstaged.stdout}`);
  }
  const combined = parts.join("\n\n");
  if (combined.length <= maxChars) return combined;
  return combined.slice(0, maxChars) + `\n\n... [truncated ${combined.length - maxChars} chars]`;
}

/**
 * Executes an actual verification command and returns ground-truth exit code and logs.
 */
export async function runVerificationCommand(workDir, command, { timeoutMs = 300000 } = {}) {
  const startedAt = Date.now();
  const isWin = process.platform === "win32";
  const shellBin = isWin ? "powershell.exe" : "/bin/sh";
  const psWrapped = `${command}; if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }`;
  const shellArgs = isWin
    ? ["-NoProfile", "-NonInteractive", "-Command", psWrapped]
    : ["-c", command];

  try {
    const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
      cwd: workDir,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    return {
      command,
      exitCode: 0,
      passed: true,
      durationMs: Date.now() - startedAt,
      stdoutTail: String(stdout || "").slice(-4000),
      stderrTail: String(stderr || "").slice(-2000),
    };
  } catch (err) {
    const exitCode = typeof err.code === "number" ? err.code : 1;
    return {
      command,
      exitCode,
      passed: false,
      timedOut: Boolean(err.killed),
      durationMs: Date.now() - startedAt,
      stdoutTail: String(err.stdout || "").slice(-4000),
      stderrTail: String(err.stderr || err.message || "").slice(-4000),
    };
  }
}
