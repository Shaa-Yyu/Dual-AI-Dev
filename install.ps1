<#
.SYNOPSIS
  One-click Windows installer for the Dual-AI Dev (Gemini x Codex) Antigravity plugin
  and shared workspace initializer.
#>
param(
    [string]$WorkspaceRoot = (Join-Path $env:USERPROFILE "DualAI-Workspace"),
    [string]$DefaultModel = "gpt-5.6-sol",
    [string]$CodexEntry = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\dual-ai-dev"

Write-Host "==> Checking local dependencies (Node.js, Git, Codex CLI)..." -ForegroundColor Cyan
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

if (-not $CodexEntry -or -not (Test-Path $CodexEntry)) {
    throw "Codex CLI entry script (@openai/codex/bin/codex.js) not found automatically. Install @openai/codex or pass -CodexEntry <path>."
}

Write-Host "    Node  : $NodeBin"
Write-Host "    Git   : $GitBin"
Write-Host "    Codex : $CodexEntry"
Write-Host "    Model : $DefaultModel"

Write-Host "==> Initializing Dual-AI shared workspace at $WorkspaceRoot ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path `
    "$WorkspaceRoot\.dual-ai\runs", `
    "$WorkspaceRoot\.dual-ai\locks", `
    "$WorkspaceRoot\_templates", `
    "$WorkspaceRoot\projects" | Out-Null

Copy-Item "$RepoRoot\skills\dual-ai-workflow\templates\*" "$WorkspaceRoot\_templates\" -Force

$GitIgnorePath = Join-Path $WorkspaceRoot ".gitignore"
if (-not (Test-Path $GitIgnorePath)) {
    @(
        ".dual-ai/"
        "*.log"
    ) | Set-Content -Path $GitIgnorePath -Encoding UTF8
}

$ConfigPath = Join-Path $WorkspaceRoot ".dual-ai\config.json"
if (-not (Test-Path $ConfigPath)) {
    $nowIso = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    $configObj = [ordered]@{
        version               = 1
        workspaceRoot         = $WorkspaceRoot
        extraAllowedRoots     = @()
        maxReviewRounds       = 2
        reviewDocCommitPolicy = "keep_working_snapshot"
        codex                 = [ordered]@{
            defaultModel   = $DefaultModel
            verifiedModels = @(
                [ordered]@{
                    id         = $DefaultModel
                    verifiedAt = $nowIso
                    notes      = "Verified locally with ChatGPT Plus login via JSONL exec"
                }
            )
            defaultPreset  = "balanced"
            presets        = [ordered]@{
                economy  = [ordered]@{
                    label                = "省额度档（小改动 / 快速验证）"
                    geminiRecommendation = "均衡/低消耗档；browser 子代理用 flash"
                    stages               = [ordered]@{
                        implement = [ordered]@{ model = $DefaultModel; reasoningEffort = "low" }
                        review    = [ordered]@{ model = $DefaultModel; reasoningEffort = "medium" }
                        verify    = [ordered]@{ model = $DefaultModel; reasoningEffort = "low" }
                    }
                }
                balanced = [ordered]@{
                    label                = "均衡推荐档（日常中小型功能开发与审查）"
                    geminiRecommendation = "均衡/高阶档；browser 子代理用 flash"
                    stages               = [ordered]@{
                        implement = [ordered]@{ model = $DefaultModel; reasoningEffort = "medium" }
                        review    = [ordered]@{ model = $DefaultModel; reasoningEffort = "high" }
                        verify    = [ordered]@{ model = $DefaultModel; reasoningEffort = "low" }
                    }
                }
                deep     = [ordered]@{
                    label                = "高强度攻坚档（复杂事务 / 鉴权 / 安全核心）"
                    geminiRecommendation = "高推理档；browser 子代理用 flash"
                    stages               = [ordered]@{
                        implement = [ordered]@{ model = $DefaultModel; reasoningEffort = "high" }
                        review    = [ordered]@{ model = $DefaultModel; reasoningEffort = "high" }
                        verify    = [ordered]@{ model = $DefaultModel; reasoningEffort = "medium" }
                    }
                }
            }
        }
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ConfigPath, ($configObj | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)
    Write-Host "    Created workspace config: $ConfigPath" -ForegroundColor Green
} else {
    Write-Host "    Preserved existing workspace config: $ConfigPath" -ForegroundColor Yellow
}

Write-Host "==> Installing plugin into $PluginDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path `
    "$PluginDir\hooks", `
    "$PluginDir\server\schemas", `
    "$PluginDir\skills\dual-ai-workflow\templates" | Out-Null

Copy-Item "$RepoRoot\plugin.json" "$PluginDir\plugin.json" -Force
Copy-Item "$RepoRoot\README.md" "$PluginDir\README.md" -Force
if (Test-Path "$RepoRoot\README_zh.md") { Copy-Item "$RepoRoot\README_zh.md" "$PluginDir\README_zh.md" -Force }
Copy-Item "$RepoRoot\hooks\*" "$PluginDir\hooks\" -Force
Copy-Item "$RepoRoot\server\*.mjs","$RepoRoot\server\package.json" "$PluginDir\server\" -Force
Copy-Item "$RepoRoot\server\schemas\*.json" "$PluginDir\server\schemas\" -Force
Copy-Item "$RepoRoot\skills\dual-ai-workflow\SKILL.md" "$PluginDir\skills\dual-ai-workflow\" -Force
Copy-Item "$RepoRoot\skills\dual-ai-workflow\templates\*" "$PluginDir\skills\dual-ai-workflow\templates\" -Force

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# Write machine-resolved mcp_config.json (UTF-8 without BOM for clean JSON parsing)
$mcpConfig = [ordered]@{
    mcpServers = [ordered]@{
        "codex-bridge" = [ordered]@{
            command = $NodeBin
            args    = @('${PLUGIN_ROOT}/server/index.mjs', "--data-dir", '${PLUGIN_DATA}')
            env     = [ordered]@{
                DUAL_AI_WORKSPACE_ROOT = $WorkspaceRoot
                CODEX_DEFAULT_MODEL    = $DefaultModel
                CODEX_ENTRY            = $CodexEntry
                NODE_BIN               = $NodeBin
                GIT_BIN                = $GitBin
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
Write-Host "Installation complete!" -ForegroundColor Green
Write-Host "  Plugin Dir       : $PluginDir"
Write-Host "  Shared Workspace : $WorkspaceRoot"
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  1. Reload/restart Antigravity Desktop so the 'dual-ai-dev' plugin and 'codex-bridge' MCP server load."
Write-Host "  2. Open '$WorkspaceRoot' as your workspace in Antigravity."
Write-Host "  3. Milestone 1 check: ask Antigravity to run codex_check_health with probe_live=true and test_sandboxes=true."
Write-Host "  4. Milestone 2 check: clone or add a worktree of a Git repo into '$WorkspaceRoot\projects\<repo>' on a dedicated task branch and run a small Dual-AI delta loop."
