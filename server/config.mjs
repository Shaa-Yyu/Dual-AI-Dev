import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function detectDefaultCodexEntry() {
  if (process.env.CODEX_ENTRY && fs.existsSync(process.env.CODEX_ENTRY)) {
    return process.env.CODEX_ENTRY;
  }
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const raw = execFileSync(finder, ["codex"], {
      encoding: "utf8",
      windowsHide: true,
    });
    for (const line of raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const dir = path.dirname(line);
      const candidates = [
        path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js"),
        path.join(dir, "..", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"),
        path.join(dir, "..", "node_modules", "@openai", "codex", "bin", "codex.js"),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return path.resolve(c);
      }
      if (line.endsWith(".js") && fs.existsSync(line)) return path.resolve(line);
    }
  } catch {
    // Fallback below
  }
  return process.env.CODEX_ENTRY || "";
}

export const DEFAULT_WORKSPACE_ROOT =
  process.env.DUAL_AI_WORKSPACE_ROOT || path.join(os.homedir(), "DualAI-Workspace");
export const DEFAULT_CODEX_MODEL =
  process.env.CODEX_DEFAULT_MODEL || "gpt-5.6-sol";
export const DEFAULT_CODEX_ENTRY = detectDefaultCodexEntry();
export const DEFAULT_NODE_BIN =
  process.env.NODE_BIN || process.execPath;
export const DEFAULT_GIT_BIN =
  process.env.GIT_BIN || "git";

export function buildDefaultConfig(workspaceRoot = DEFAULT_WORKSPACE_ROOT, defaultModel = DEFAULT_CODEX_MODEL) {
  return {
    version: 1,
    workspaceRoot: path.resolve(workspaceRoot),
    extraAllowedRoots: [],
    maxReviewRounds: 2,
    reviewDocCommitPolicy: "keep_working_snapshot",
    codex: {
      defaultModel,
      verifiedModels: [
        {
          id: defaultModel,
          verifiedAt: new Date().toISOString(),
          notes: "Verified locally with ChatGPT Plus login via JSONL exec",
        },
      ],
      defaultPreset: "balanced",
      presets: {
        economy: {
          label: "省额度档（小改动 / 快速验证）",
          geminiRecommendation: "均衡/低消耗档；browser 子代理用 flash",
          stages: {
            implement: { model: defaultModel, reasoningEffort: "low" },
            review: { model: defaultModel, reasoningEffort: "medium" },
            verify: { model: defaultModel, reasoningEffort: "low" },
          },
        },
        balanced: {
          label: "均衡推荐档（日常中小型功能开发与审查）",
          geminiRecommendation: "均衡/高阶档；browser 子代理用 flash",
          stages: {
            implement: { model: defaultModel, reasoningEffort: "medium" },
            review: { model: defaultModel, reasoningEffort: "high" },
            verify: { model: defaultModel, reasoningEffort: "low" },
          },
        },
        deep: {
          label: "高强度攻坚档（复杂事务 / 鉴权 / 安全核心）",
          geminiRecommendation: "高推理档；browser 子代理用 flash",
          stages: {
            implement: { model: defaultModel, reasoningEffort: "high" },
            review: { model: defaultModel, reasoningEffort: "high" },
            verify: { model: defaultModel, reasoningEffort: "medium" },
          },
        },
      },
    },
  };
}

export function getMetaDir(workspaceRoot = DEFAULT_WORKSPACE_ROOT, fallbackDataDir = "") {
  const target = path.join(path.resolve(workspaceRoot), ".dual-ai");
  try {
    fs.mkdirSync(target, { recursive: true });
    return target;
  } catch {
    if (fallbackDataDir) {
      const fb = path.resolve(fallbackDataDir);
      fs.mkdirSync(fb, { recursive: true });
      return fb;
    }
    throw new Error(`Unable to create dual-ai metadata directory at ${target}`);
  }
}

export function getConfigPath(metaDir) {
  return path.join(metaDir, "config.json");
}

export function loadWorkspaceConfig({ workspaceRoot = DEFAULT_WORKSPACE_ROOT, fallbackDataDir = "" } = {}) {
  const metaDir = getMetaDir(workspaceRoot, fallbackDataDir);
  const configPath = getConfigPath(metaDir);
  const defaults = buildDefaultConfig(workspaceRoot);

  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(defaults, null, 2) + "\n", "utf8");
    return { config: defaults, metaDir, configPath };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const merged = {
      ...defaults,
      ...parsed,
      workspaceRoot: path.resolve(parsed.workspaceRoot || defaults.workspaceRoot),
      extraAllowedRoots: Array.isArray(parsed.extraAllowedRoots)
        ? parsed.extraAllowedRoots.map((p) => path.resolve(p))
        : [],
      codex: {
        ...defaults.codex,
        ...(parsed.codex || {}),
        presets: {
          ...defaults.codex.presets,
          ...((parsed.codex && parsed.codex.presets) || {}),
        },
      },
    };
    return { config: merged, metaDir, configPath };
  } catch {
    return { config: defaults, metaDir, configPath };
  }
}

export function saveWorkspaceConfig(configPath, config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  return config;
}

function normalizeForComparison(p) {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // Path may not exist yet; keep resolved path.
  }
  const normalized = real.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isPathInsideRoot(targetPath, rootPath) {
  const target = normalizeForComparison(targetPath);
  const root = normalizeForComparison(rootPath);
  if (target === root) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  return target.startsWith(root + sep);
}

export function assertRepoAllowed(repoPath, config) {
  if (!repoPath || typeof repoPath !== "string") {
    throw new Error("repo_path is required.");
  }
  const resolved = path.resolve(repoPath);
  const allowedRoots = [config.workspaceRoot, ...(config.extraAllowedRoots || [])].filter(Boolean);
  const ok = allowedRoots.some((root) => isPathInsideRoot(resolved, root));
  if (!ok) {
    throw new Error(
      `Repository path "${resolved}" is outside allowed Dual-AI workspace roots: ${allowedRoots.join(", ")}. ` +
      `Move/clone the repo into "${path.join(config.workspaceRoot, "projects")}" or explicitly add it to extraAllowedRoots.`
    );
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Repository path does not exist: ${resolved}`);
  }
  return resolved;
}

export function resolveStageModelConfig(config, selectedModels, mode) {
  const defaultModel = config?.codex?.defaultModel || DEFAULT_CODEX_MODEL;
  const presetName = selectedModels?.preset || config?.codex?.defaultPreset || "balanced";
  const presetStage = config?.codex?.presets?.[presetName]?.stages?.[mode] || {};
  const overrideStage = selectedModels?.stages?.[mode] || {};

  return {
    model: overrideStage.model || selectedModels?.model || presetStage.model || defaultModel,
    reasoningEffort:
      overrideStage.reasoningEffort !== undefined
        ? overrideStage.reasoningEffort
        : presetStage.reasoningEffort || "",
  };
}
