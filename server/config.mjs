import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_WORKSPACE_ROOT =
  process.env.DUAL_AI_WORKSPACE_ROOT || "D:\\AI\\Workspaces\\DualAI";
export const DEFAULT_EXTRA_ALLOWED_ROOTS = parseEnvPathList(
  process.env.MULTI_AGENT_EXTRA_ALLOWED_ROOTS
) || ["D:\\AI\\Workspaces"];

function resolvePreferredCodexEntry() {
  const fromEnv = process.env.CODEX_ENTRY;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  // Prefer the newer Codex Desktop bundled codex.exe (recorded in ~/.codex/config.toml)
  try {
    const tomlPath = path.join(os.homedir(), ".codex", "config.toml");
    if (fs.existsSync(tomlPath)) {
      const text = fs.readFileSync(tomlPath, "utf8");
      const m = /CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/.exec(text);
      if (m && m[1] && fs.existsSync(m[1])) {
        return m[1];
      }
    }
  } catch {
    // fall through
  }

  return fromEnv || "G:\\codex\\node_modules\\@openai\\codex\\bin\\codex.js";
}

export const DEFAULT_CODEX_MODEL =
  process.env.CODEX_DEFAULT_MODEL || "gpt-6.3-astra";
export const DEFAULT_CODEX_ENTRY = resolvePreferredCodexEntry();

export const DEFAULT_DSH_HOME =
  process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
export const DEFAULT_DSH_ENTRY =
  process.env.DSH_ENTRY ||
  path.join(
    process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
    "npm",
    "node_modules",
    "@deepseek-ai",
    "dsh",
    "lib",
    "bin.js"
  );
export const DEFAULT_DSH_PROFILE =
  process.env.DSH_PROFILE || "headless";
export const DEFAULT_DSH_DESKTOP_PATCH =
  process.env.DSH_DESKTOP_PATCH ||
  path.join(DEFAULT_DSH_HOME, "profiles", "desktop", "cordis.patch.yml");
export const DEFAULT_DSH_PROVIDER =
  process.env.DSH_DEFAULT_PROVIDER || "opencode-go";
export const DEFAULT_DSH_MODEL =
  process.env.DSH_DEFAULT_MODEL || "opencode-go/deepseek-v4.1-flash";

export const DEFAULT_NODE_BIN =
  process.env.NODE_BIN || process.execPath;
export const DEFAULT_GIT_BIN =
  process.env.GIT_BIN || "git";

const SENSITIVE_SYSTEM_ROOTS_WIN = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
];

function parseEnvPathList(raw) {
  if (!raw || typeof raw !== "string") return null;
  const items = raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : null;
}

/**
 * Extracts top-level YAML list entries matching specific `id:` values from a cordis.patch.yml file
 * (zero external dependency), plus parses provider/model catalogs for llm-pi-ai and llm-deepseek.
 */
export function extractDshDesktopRoutes(desktopPatchPath = DEFAULT_DSH_DESKTOP_PATCH) {
  const empty = {
    sourcePath: desktopPatchPath,
    exists: false,
    rawBlocks: { llmPiAi: "", llmDeepseek: "" },
    providers: [],
    models: [],
  };

  if (!desktopPatchPath || !fs.existsSync(desktopPatchPath)) {
    return empty;
  }

  let text = "";
  try {
    text = fs.readFileSync(desktopPatchPath, "utf8");
  } catch {
    return empty;
  }

  const lines = text.split(/\r?\n/);
  const blocks = [];
  let current = null;

  for (const line of lines) {
    const matchTop = /^-\s+id:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (matchTop) {
      if (current) blocks.push(current);
      current = { id: matchTop[1], lines: [line] };
      continue;
    }
    if (/^-\s+\S/.test(line)) {
      if (current) blocks.push(current);
      current = { id: "__other__", lines: [line] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  if (current) blocks.push(current);

  const piBlock = blocks.find((b) => b.id === "llm-pi-ai");
  const dsBlock = blocks.find((b) => b.id === "llm-deepseek");

  const providers = [];
  const models = [];

  if (piBlock) {
    let inProviders = false;
    let currentProvider = null;
    let inModels = false;
    let currentModel = null;

    for (const rawLine of piBlock.lines) {
      if (/^\s*#/.test(rawLine) || !rawLine.trim()) continue;
      if (/^\s{4}providers:\s*$/.test(rawLine)) {
        inProviders = true;
        continue;
      }
      if (!inProviders) continue;

      const provMatch = /^\s{6}([a-zA-Z0-9._-]+):\s*$/.exec(rawLine);
      if (provMatch) {
        currentProvider = {
          id: provMatch[1],
          displayName: provMatch[1],
          api: "",
          baseURL: "",
          apiKeyEnv: "",
          models: [],
        };
        providers.push(currentProvider);
        inModels = false;
        currentModel = null;
        continue;
      }

      if (!currentProvider) continue;

      const displayMatch = /^\s{8}displayName:\s*(.+)$/.exec(rawLine);
      if (displayMatch) {
        currentProvider.displayName = displayMatch[1].trim().replace(/^["']|["']$/g, "");
        continue;
      }
      const apiMatch = /^\s{8}api:\s*(.+)$/.exec(rawLine);
      if (apiMatch) {
        currentProvider.api = apiMatch[1].trim().replace(/^["']|["']$/g, "");
        continue;
      }
      const urlMatch = /^\s{8}baseURL:\s*(.+)$/.exec(rawLine);
      if (urlMatch) {
        currentProvider.baseURL = urlMatch[1].trim().replace(/^["']|["']$/g, "");
        continue;
      }
      const keyMatch = /^\s{8}apiKeyEnv:\s*(.+)$/.exec(rawLine);
      if (keyMatch) {
        currentProvider.apiKeyEnv = keyMatch[1].trim().replace(/^["']|["']$/g, "");
        continue;
      }
      if (/^\s{8}models:\s*$/.test(rawLine)) {
        inModels = true;
        continue;
      }
      if (inModels) {
        const modelIdMatch = /^\s{10}-\s+id:\s*(.+)$/.exec(rawLine);
        if (modelIdMatch) {
          const id = modelIdMatch[1].trim().replace(/^["']|["']$/g, "");
          currentModel = { provider: currentProvider.id, id, name: id };
          currentProvider.models.push(currentModel);
          models.push(currentModel);
          continue;
        }
        const modelNameMatch = /^\s{12}name:\s*(.+)$/.exec(rawLine);
        if (modelNameMatch && currentModel) {
          currentModel.name = modelNameMatch[1].trim().replace(/^["']|["']$/g, "");
        }
      }
    }
  }

  if (dsBlock) {
    const dsProvider = {
      id: "deepseek-account",
      displayName: "DeepSeek Official Account",
      api: "deepseek",
      models: [],
    };
    let currentModel = null;
    for (const rawLine of dsBlock.lines) {
      if (/^\s*#/.test(rawLine) || !rawLine.trim()) continue;
      const idMatch = /^\s{6}-\s+id:\s*(.+)$/.exec(rawLine);
      if (idMatch) {
        const id = idMatch[1].trim().replace(/^["']|["']$/g, "");
        currentModel = { provider: dsProvider.id, id, name: id };
        dsProvider.models.push(currentModel);
        models.push(currentModel);
        continue;
      }
      const nameMatch = /^\s{8}name:\s*(.+)$/.exec(rawLine);
      if (nameMatch && currentModel) {
        currentModel.name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
      }
    }
    if (dsProvider.models.length) {
      providers.push(dsProvider);
    }
  }

  return {
    sourcePath: desktopPatchPath,
    exists: true,
    rawBlocks: {
      llmPiAi: piBlock ? piBlock.lines.join("\n").trimEnd() : "",
      llmDeepseek: dsBlock ? dsBlock.lines.join("\n").trimEnd() : "",
    },
    providers,
    models,
  };
}

export function buildDefaultConfig(
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  defaultCodexModel = DEFAULT_CODEX_MODEL,
  defaultDshProvider = DEFAULT_DSH_PROVIDER,
  defaultDshModel = DEFAULT_DSH_MODEL
) {
  const resolvedRoot = path.resolve(workspaceRoot);
  const extraAllowed = DEFAULT_EXTRA_ALLOWED_ROOTS.map((p) => path.resolve(p)).filter(
    (p) => normalizeForComparison(p) !== normalizeForComparison(resolvedRoot)
  );
  const now = new Date().toISOString();

  return {
    version: 2,
    workspaceRoot: resolvedRoot,
    extraAllowedRoots: extraAllowed,
    maxReviewRounds: 2,
    reviewDocCommitPolicy: "keep_working_snapshot",
    defaultPreset: "balanced",
    antigravity: {
      defaultModelPolicy: "current_conversation_model",
      note: "默认使用当前 Antigravity 对话模型",
    },
    codex: {
      defaultModel: defaultCodexModel,
      defaultReasoningEffort: "low_medium",
      verifiedModels: [
        {
          id: defaultCodexModel,
          verifiedAt: now,
          notes: "Default local Codex model (gpt-6.3-astra)",
        },
      ],
      defaultPreset: "balanced",
      presets: {
        economy: {
          label: "低思考强度档（轻量改动 / 快速检查）",
          geminiRecommendation: "当前对话模型",
          stages: {
            implement: { model: defaultCodexModel, reasoningEffort: "low" },
            review: { model: defaultCodexModel, reasoningEffort: "low" },
            verify: { model: defaultCodexModel, reasoningEffort: "low" },
            research: { model: defaultCodexModel, reasoningEffort: "low" },
            deliver: { model: defaultCodexModel, reasoningEffort: "low" },
          },
        },
        balanced: {
          label: "默认中低思考强度档（日常开发、审查与交付）",
          geminiRecommendation: "当前对话模型",
          stages: {
            implement: { model: defaultCodexModel, reasoningEffort: "medium" },
            review: { model: defaultCodexModel, reasoningEffort: "medium" },
            verify: { model: defaultCodexModel, reasoningEffort: "low" },
            research: { model: defaultCodexModel, reasoningEffort: "low" },
            deliver: { model: defaultCodexModel, reasoningEffort: "low" },
          },
        },
        deep: {
          label: "高思考强度档（仅复杂事务 / 架构 / 安全攻坚时选用）",
          geminiRecommendation: "当前对话模型",
          stages: {
            implement: { model: defaultCodexModel, reasoningEffort: "high" },
            review: { model: defaultCodexModel, reasoningEffort: "high" },
            verify: { model: defaultCodexModel, reasoningEffort: "medium" },
            research: { model: defaultCodexModel, reasoningEffort: "medium" },
            deliver: { model: defaultCodexModel, reasoningEffort: "medium" },
          },
        },
      },
    },
    dsh: {
      profile: DEFAULT_DSH_PROFILE,
      desktopPatchPath: DEFAULT_DSH_DESKTOP_PATCH,
      defaultProvider: defaultDshProvider,
      defaultModel: defaultDshModel,
      autoSwitchModel: false,
      verifiedModels: [
        {
          provider: defaultDshProvider,
          id: defaultDshModel,
          verifiedAt: now,
          notes: "OpenCode Go 套餐固定默认模型（DeepSeek V4.1 Flash，不自动切换其他模型）",
        },
      ],
      defaultPreset: "balanced",
      presets: {
        economy: {
          label: "固定 OpenCode Go V4.1 Flash（不自动切换）",
          stages: {
            implement: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
            review: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
            verify: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
            research: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
            deliver: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
          },
        },
        balanced: {
          label: "固定 OpenCode Go V4.1 Flash（默认，不自动切换）",
          stages: {
            implement: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "medium" },
            review: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "medium" },
            verify: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
            research: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
            deliver: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "low" },
          },
        },
        deep: {
          label: "固定 OpenCode Go V4.1 Flash（仅调高思考强度，不自动切换模型）",
          stages: {
            implement: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "high" },
            review: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "high" },
            verify: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "medium" },
            research: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "medium" },
            deliver: { provider: defaultDshProvider, model: defaultDshModel, reasoningEffort: "medium" },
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
    throw new Error(`Unable to create multi-agent metadata directory at ${target}`);
  }
}

export function getConfigPath(metaDir) {
  return path.join(metaDir, "config.json");
}

function mergePresetMap(defaultPresets, parsedPresets) {
  const out = {};
  const keys = new Set([
    ...Object.keys(defaultPresets || {}),
    ...Object.keys(parsedPresets || {}),
  ]);
  for (const key of keys) {
    const def = defaultPresets?.[key] || {};
    const cur = parsedPresets?.[key] || {};
    out[key] = {
      ...def,
      ...cur,
      stages: {
        ...(def.stages || {}),
        ...(cur.stages || {}),
      },
    };
  }
  return out;
}

export function loadWorkspaceConfig({
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  fallbackDataDir = "",
  extraAllowedRootsOverride = null,
} = {}) {
  const resolvedRequestedRoot = path.resolve(workspaceRoot);
  const metaDir = getMetaDir(resolvedRequestedRoot, fallbackDataDir);
  const configPath = getConfigPath(metaDir);
  const defaults = buildDefaultConfig(resolvedRequestedRoot);

  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(defaults, null, 2) + "\n", "utf8");
    return { config: defaults, metaDir, configPath };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    let effectiveWorkspaceRoot = path.resolve(parsed.workspaceRoot || defaults.workspaceRoot);

    // Auto-heal stale migrated drive paths (e.g. H:\DualAI-Workspace -> D:\AI\Workspaces\DualAI)
    if (!fs.existsSync(effectiveWorkspaceRoot) && fs.existsSync(resolvedRequestedRoot)) {
      effectiveWorkspaceRoot = resolvedRequestedRoot;
    }

    const extraRootsRaw = Array.isArray(extraAllowedRootsOverride)
      ? extraAllowedRootsOverride
      : Array.isArray(parsed.extraAllowedRoots) && parsed.extraAllowedRoots.length > 0
        ? parsed.extraAllowedRoots
        : defaults.extraAllowedRoots;

    const merged = {
      ...defaults,
      ...parsed,
      version: 2,
      workspaceRoot: effectiveWorkspaceRoot,
      extraAllowedRoots: Array.from(
        new Set(
          extraRootsRaw
            .filter(Boolean)
            .map((p) => path.resolve(p))
            .filter((p) => normalizeForComparison(p) !== normalizeForComparison(effectiveWorkspaceRoot))
        )
      ),
      codex: {
        ...defaults.codex,
        ...(parsed.codex || {}),
        presets: mergePresetMap(defaults.codex.presets, parsed.codex?.presets),
      },
      dsh: {
        ...defaults.dsh,
        ...(parsed.dsh || {}),
        presets: mergePresetMap(defaults.dsh.presets, parsed.dsh?.presets),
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

export function normalizeForComparison(p) {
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

function isSensitiveSystemPath(targetPath) {
  const norm = normalizeForComparison(targetPath);
  if (process.platform === "win32") {
    if (/^[a-z]:$/.test(norm)) return true; // Bare drive root like C:\ or D:\
    for (const root of SENSITIVE_SYSTEM_ROOTS_WIN) {
      if (norm === root || norm.startsWith(`${root}\\`)) return true;
    }
    const home = normalizeForComparison(os.homedir());
    const sensitiveHomeDirs = [".ssh", ".gnupg", ".aws", ".codex", ".dsh", ".gemini"];
    for (const sub of sensitiveHomeDirs) {
      const full = `${home}\\${sub}`;
      if (norm === full || norm.startsWith(`${full}\\`)) return true;
    }
    return false;
  }
  return norm === "/" || norm === "/etc" || norm === "/usr" || norm === "/System";
}

export function assertWorkspaceAllowed(targetPath, config, { allowCreate = false } = {}) {
  if (!targetPath || typeof targetPath !== "string") {
    throw new Error("workspace_path (or repo_path) is required.");
  }
  const resolved = path.resolve(targetPath);
  if (isSensitiveSystemPath(resolved)) {
    throw new Error(`Refusing to operate on sensitive system/config path: "${resolved}".`);
  }
  const allowedRoots = [config.workspaceRoot, ...(config.extraAllowedRoots || [])].filter(Boolean);
  const ok = allowedRoots.some((root) => isPathInsideRoot(resolved, root));
  if (!ok) {
    throw new Error(
      `Path "${resolved}" is outside allowed workspace roots: ${allowedRoots.join(", ")}. ` +
      `Place the project/task under "${config.workspaceRoot}" or add its parent via multi_workspace_config(action="add_allowed_root").`
    );
  }
  if (!fs.existsSync(resolved)) {
    if (allowCreate) {
      fs.mkdirSync(resolved, { recursive: true });
    } else {
      throw new Error(`Workspace path does not exist: ${resolved}`);
    }
  }
  return resolved;
}

// Backward-compatible export name for existing imports/tests
export const assertRepoAllowed = assertWorkspaceAllowed;

export function resolveStageModelConfig(config, selectedModels, mode, engine = "codex") {
  const presetName =
    selectedModels?.preset ||
    config?.[engine]?.defaultPreset ||
    config?.defaultPreset ||
    "balanced";

  if (engine === "dsh") {
    const defaultProvider = config?.dsh?.defaultProvider || DEFAULT_DSH_PROVIDER;
    const defaultModel = config?.dsh?.defaultModel || DEFAULT_DSH_MODEL;
    const presetStage = config?.dsh?.presets?.[presetName]?.stages?.[mode] || {};
    const engineSelected = selectedModels?.dsh || {};
    const overrideStage =
      engineSelected?.stages?.[mode] ||
      selectedModels?.stages?.[`dsh_${mode}`] ||
      {};

    return {
      provider:
        overrideStage.provider ||
        engineSelected.provider ||
        presetStage.provider ||
        defaultProvider,
      model:
        overrideStage.model ||
        engineSelected.model ||
        presetStage.model ||
        defaultModel,
      reasoningEffort:
        overrideStage.reasoningEffort !== undefined
          ? overrideStage.reasoningEffort
          : presetStage.reasoningEffort || "",
    };
  }

  const defaultModel = config?.codex?.defaultModel || DEFAULT_CODEX_MODEL;
  const presetStage = config?.codex?.presets?.[presetName]?.stages?.[mode] || {};
  const engineSelected = selectedModels?.codex || selectedModels || {};
  const overrideStage =
    engineSelected?.stages?.[mode] ||
    selectedModels?.stages?.[mode] ||
    {};

  return {
    provider: "codex",
    model:
      overrideStage.model ||
      engineSelected.model ||
      presetStage.model ||
      defaultModel,
    reasoningEffort:
      overrideStage.reasoningEffort !== undefined
        ? overrideStage.reasoningEffort
        : presetStage.reasoningEffort || "",
  };
}
