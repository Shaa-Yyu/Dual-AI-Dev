<#
.SYNOPSIS
  One-click Windows installer for Multi-Agent Dev (Antigravity x Codex x DeepSeek Harness, v2.0).
  Auto-detects Node.js, Git, Codex CLI, DeepSeek Harness (dsh), and desktop OpenCode Go routes,
  initializes/migrates the shared workspace, and installs the plugin into Antigravity.
#>
param(
    [string]$WorkspaceRoot = "D:\AI\Workspaces\DualAI",
    [string]$ExtraAllowedRoots = "D:\AI\Workspaces",
    [string]$DefaultCodexModel = "gpt-6.3-astra",
    [string]$DefaultDshProvider = "opencode-go",
    [string]$DefaultDshModel = "opencode-go/deepseek-v4.1-flash",
    [string]$CodexEntry = "",
    [string]$DshEntry = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\dual-ai-dev"
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
$DshDesktopPatch = Join-Path $DshHome "profiles\desktop\cordis.patch.yml"

Write-Host "==> Checking local dependencies (Node.js, Git, Codex CLI, DeepSeek Harness)..." -ForegroundColor Cyan

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    throw "Node.js (>= 18) is required. Please install Node.js and ensure it is in PATH."
}
$NodeBin = $NodeCmd.Source

$GitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $GitCmd) {
    throw "Git is required. Please install Git and ensure it is in PATH."
}
$GitBin = $GitCmd.Source

if (-not $CodexEntry) {
    # 1. Prefer the newer Codex Desktop bundled codex.exe from ~/.codex/config.toml (supports gpt-6.3-astra)
    $codexToml = Join-Path $env:USERPROFILE ".codex\config.toml"
    if (Test-Path $codexToml) {
        $tomlText = Get-Content $codexToml -Raw -ErrorAction SilentlyContinue
        if ($tomlText -match "CODEX_CLI_PATH\s*=\s*'([^']+)'") {
            $candidate = $Matches[1]
            if (Test-Path $candidate) {
                $CodexEntry = $candidate
            }
        }
    }
    # 2. Fallback: newest OpenAI.Codex_* WindowsApps package
    if (-not $CodexEntry -and (Test-Path "C:\Program Files\WindowsApps")) {
        $winAppCodex = Get-ChildItem "C:\Program Files\WindowsApps" -Directory -Filter "OpenAI.Codex_*" -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            Select-Object -First 1
        if ($winAppCodex) {
            $exeCandidate = Join-Path $winAppCodex.FullName "app\resources\codex.exe"
            if (Test-Path $exeCandidate) {
                $CodexEntry = $exeCandidate
            }
        }
    }
    # 3. Fallback: npm @openai/codex CLI in PATH
    if (-not $CodexEntry) {
        $CodexCmd = Get-Command codex -ErrorAction SilentlyContinue
        if ($CodexCmd) {
            $codexDir = Split-Path -Parent $CodexCmd.Source
            $candidates = @(
                (Join-Path $codexDir "node_modules\@openai\codex\bin\codex.js"),
                (Join-Path $codexDir "..\node_modules\@openai\codex\bin\codex.js")
            )
            foreach ($c in $candidates) {
                if (Test-Path $c) {
                    $CodexEntry = (Resolve-Path $c).Path
                    break
                }
            }
        }
    }
    if (-not $CodexEntry) {
        $npmRoot = (& npm root -g 2>$null)
        if ($npmRoot) {
            $globalCandidate = Join-Path $npmRoot.Trim() "@openai\codex\bin\codex.js"
            if (Test-Path $globalCandidate) {
                $CodexEntry = (Resolve-Path $globalCandidate).Path
            }
        }
    }
}

if (-not $DshEntry) {
    $DshCmd = Get-Command dsh -ErrorAction SilentlyContinue
    if ($DshCmd) {
        $dshDir = Split-Path -Parent $DshCmd.Source
        $candidates = @(
            (Join-Path $dshDir "node_modules\@deepseek-ai\dsh\lib\bin.js"),
            (Join-Path $dshDir "..\node_modules\@deepseek-ai\dsh\lib\bin.js")
        )
        foreach ($c in $candidates) {
            if (Test-Path $c) {
                $DshEntry = (Resolve-Path $c).Path
                break
            }
        }
    }
    if (-not $DshEntry) {
        $fallbackDsh = Join-Path $env:APPDATA "npm\node_modules\@deepseek-ai\dsh\lib\bin.js"
        if (Test-Path $fallbackDsh) {
            $DshEntry = (Resolve-Path $fallbackDsh).Path
        }
    }
}

Write-Host "    Node        : $NodeBin"
Write-Host "    Git         : $GitBin"
Write-Host "    Codex Entry : $CodexEntry"
Write-Host "    DSH Entry   : $DshEntry"
Write-Host "    DSH Desktop : $DshDesktopPatch (exists=$(Test-Path $DshDesktopPatch))"
Write-Host "    Codex Model : $DefaultCodexModel"
Write-Host "    DSH Model   : $DefaultDshProvider / $DefaultDshModel"

Write-Host "==> Initializing Multi-Agent shared workspace at $WorkspaceRoot ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path `
    "$WorkspaceRoot\.dual-ai\runs", `
    "$WorkspaceRoot\.dual-ai\locks", `
    "$WorkspaceRoot\.dual-ai\worktrees", `
    "$WorkspaceRoot\_templates", `
    "$WorkspaceRoot\projects", `
    "$WorkspaceRoot\tasks" | Out-Null

Copy-Item "$RepoRoot\skills\dual-ai-workflow\templates\*" "$WorkspaceRoot\_templates\" -Force

$GitIgnorePath = Join-Path $WorkspaceRoot ".gitignore"
if (-not (Test-Path $GitIgnorePath)) {
    @(
        ".dual-ai/"
        "*.log"
    ) | Set-Content -Path $GitIgnorePath -Encoding UTF8
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ConfigPath = Join-Path $WorkspaceRoot ".dual-ai\config.json"
$nowIso = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
$extraRootsList = @($ExtraAllowedRoots -split "[;,]" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and ($_.ToLower() -ne $WorkspaceRoot.ToLower()) })

$existingCodexVerified = @(
    [ordered]@{
        id         = $DefaultCodexModel
        verifiedAt = $nowIso
        notes      = "Verified locally with Codex CLI JSONL exec"
    }
)

if (Test-Path $ConfigPath) {
    try {
        $oldCfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
        if ($oldCfg.codex -and $oldCfg.codex.verifiedModels) {
            $oldList = @($oldCfg.codex.verifiedModels)
            $hasDefault = $false
            foreach ($item in $oldList) {
                if ($item.id -eq $DefaultCodexModel) { $hasDefault = $true; break }
            }
            if (-not $hasDefault) {
                $existingCodexVerified = @($existingCodexVerified[0]) + $oldList
            } else {
                $existingCodexVerified = $oldList
            }
        }
        Write-Host "    Migrating existing workspace config to v2.0 (preserving verified Codex models and updating defaults)..." -ForegroundColor Yellow
    } catch {
        Write-Host "    Existing config unreadable; regenerating clean v2.0 config..." -ForegroundColor Yellow
    }
}

$configObj = [ordered]@{
    version               = 2
    workspaceRoot         = $WorkspaceRoot
    extraAllowedRoots     = $extraRootsList
    maxReviewRounds       = 2
    reviewDocCommitPolicy = "keep_working_snapshot"
    defaultPreset         = "balanced"
    antigravity           = [ordered]@{
        defaultModelPolicy = "current_conversation_model"
        note               = "默认使用当前 Antigravity 对话模型"
    }
    codex                 = [ordered]@{
        defaultModel           = $DefaultCodexModel
        defaultReasoningEffort = "low_medium"
        verifiedModels         = $existingCodexVerified
        defaultPreset          = "balanced"
        presets                = [ordered]@{
            economy  = [ordered]@{
                label                = "低思考强度档（轻量改动 / 快速检查）"
                geminiRecommendation = "当前对话模型"
                stages               = [ordered]@{
                    implement = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                    review    = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                    verify    = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                    research  = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                    deliver   = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                }
            }
            balanced = [ordered]@{
                label                = "默认中低思考强度档（日常开发、审查与交付）"
                geminiRecommendation = "当前对话模型"
                stages               = [ordered]@{
                    implement = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "medium" }
                    review    = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "medium" }
                    verify    = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                    research  = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                    deliver   = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "low" }
                }
            }
            deep     = [ordered]@{
                label                = "高思考强度档（仅复杂事务 / 架构 / 安全攻坚时选用）"
                geminiRecommendation = "当前对话模型"
                stages               = [ordered]@{
                    implement = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "high" }
                    review    = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "high" }
                    verify    = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "medium" }
                    research  = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "medium" }
                    deliver   = [ordered]@{ model = $DefaultCodexModel; reasoningEffort = "medium" }
                }
            }
        }
    }
    dsh                   = [ordered]@{
        profile          = "headless"
        desktopPatchPath = $DshDesktopPatch
        defaultProvider  = $DefaultDshProvider
        defaultModel     = $DefaultDshModel
        autoSwitchModel  = $false
        verifiedModels   = @(
            [ordered]@{
                provider   = $DefaultDshProvider
                id         = $DefaultDshModel
                verifiedAt = $nowIso
                notes      = "OpenCode Go 套餐固定默认模型（DeepSeek V4.1 Flash，不自动切换其他模型）"
            }
        )
        defaultPreset    = "balanced"
        presets          = [ordered]@{
            economy  = [ordered]@{
                label  = "固定 OpenCode Go V4.1 Flash（不自动切换）"
                stages = [ordered]@{
                    implement = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                    review    = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                    verify    = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                    research  = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                    deliver   = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                }
            }
            balanced = [ordered]@{
                label  = "固定 OpenCode Go V4.1 Flash（默认，不自动切换）"
                stages = [ordered]@{
                    implement = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "medium" }
                    review    = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "medium" }
                    verify    = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                    research  = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                    deliver   = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "low" }
                }
            }
            deep     = [ordered]@{
                label  = "固定 OpenCode Go V4.1 Flash（仅调高思考强度，不自动切换模型）"
                stages = [ordered]@{
                    implement = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "high" }
                    review    = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "high" }
                    verify    = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "medium" }
                    research  = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "medium" }
                    deliver   = [ordered]@{ provider = $DefaultDshProvider; model = $DefaultDshModel; reasoningEffort = "medium" }
                }
            }
        }
    }
}

[System.IO.File]::WriteAllText($ConfigPath, ($configObj | ConvertTo-Json -Depth 12) + "`n", $utf8NoBom)
Write-Host "    Saved v2.0 workspace config: $ConfigPath" -ForegroundColor Green

Write-Host "==> Installing Multi-Agent Dev v2.0 plugin into $PluginDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path `
    "$PluginDir\hooks", `
    "$PluginDir\server\schemas", `
    "$PluginDir\server\assets", `
    "$PluginDir\server\dsh-cordis-runner", `
    "$PluginDir\skills\dual-ai-workflow\templates" | Out-Null

Copy-Item "$RepoRoot\plugin.json" "$PluginDir\plugin.json" -Force
Copy-Item "$RepoRoot\README.md" "$PluginDir\README.md" -Force
if (Test-Path "$RepoRoot\README_zh.md") { Copy-Item "$RepoRoot\README_zh.md" "$PluginDir\README_zh.md" -Force }
Copy-Item "$RepoRoot\hooks\*" "$PluginDir\hooks\" -Force
Copy-Item "$RepoRoot\server\*.mjs", "$RepoRoot\server\package.json" "$PluginDir\server\" -Force
Copy-Item "$RepoRoot\server\schemas\*.json" "$PluginDir\server\schemas\" -Force
Copy-Item "$RepoRoot\server\dsh-cordis-runner\*" "$PluginDir\server\dsh-cordis-runner\" -Force
if (Test-Path "$RepoRoot\server\assets\task-tree.html") {
    Copy-Item "$RepoRoot\server\assets\task-tree.html" "$PluginDir\server\assets\task-tree.html" -Force
}
Copy-Item "$RepoRoot\skills\dual-ai-workflow\SKILL.md" "$PluginDir\skills\dual-ai-workflow\" -Force
Copy-Item "$RepoRoot\skills\dual-ai-workflow\templates\*" "$PluginDir\skills\dual-ai-workflow\templates\" -Force

# Write machine-resolved mcp_config.json (UTF-8 without BOM)
$mcpConfig = [ordered]@{
    mcpServers = [ordered]@{
        "multi-agent-bridge" = [ordered]@{
            command = $NodeBin
            args    = @('${PLUGIN_ROOT}/server/index.mjs', "--data-dir", '${PLUGIN_DATA}')
            env     = [ordered]@{
                DUAL_AI_WORKSPACE_ROOT          = $WorkspaceRoot
                MULTI_AGENT_EXTRA_ALLOWED_ROOTS = $ExtraAllowedRoots
                CODEX_DEFAULT_MODEL             = $DefaultCodexModel
                CODEX_ENTRY                     = $CodexEntry
                DSH_HOME                        = $DshHome
                DSH_PROFILE                     = "headless"
                DSH_DESKTOP_PATCH               = $DshDesktopPatch
                DSH_DEFAULT_PROVIDER            = $DefaultDshProvider
                DSH_DEFAULT_MODEL               = $DefaultDshModel
                DSH_ENTRY                       = $DshEntry
                NODE_BIN                        = $NodeBin
                GIT_BIN                         = $GitBin
            }
        }
    }
}
[System.IO.File]::WriteAllText(
    "$PluginDir\mcp_config.json",
    ($mcpConfig | ConvertTo-Json -Depth 8) + "`n",
    $utf8NoBom
)

# Write machine-resolved hooks.json at plugin root
$hooksConfig = [ordered]@{
    "dual-ai-git-safety-guard" = [ordered]@{
        enabled    = $true
        PreToolUse = @(
            [ordered]@{
                matcher = "run_command"
                hooks   = @(
                    [ordered]@{
                        type    = "command"
                        command = "`"$NodeBin`" ./hooks/git-safety-guard.mjs"
                        timeout = 10
                    }
                )
            }
        )
    }
}
[System.IO.File]::WriteAllText(
    "$PluginDir\hooks.json",
    ($hooksConfig | ConvertTo-Json -Depth 8) + "`n",
    $utf8NoBom
)

Write-Host ""
Write-Host "Installation complete! (Multi-Agent Dev v2.0)" -ForegroundColor Green
Write-Host "  Plugin Dir       : $PluginDir"
Write-Host "  Shared Workspace : $WorkspaceRoot"
Write-Host "  Extra Roots      : $ExtraAllowedRoots"
Write-Host "  Task Tree UI     : $(Test-Path "$PluginDir\server\assets\task-tree.html")"
