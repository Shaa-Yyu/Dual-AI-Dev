<h1 align="center">Dual-AI Dev</h1>

<p align="center">
  <strong>Local-first Gemini (Antigravity) × Codex (GPT) collaborative development workflow plugin — single entry in Antigravity, zero-dependency MCP bridge, pre-start model selection, read-only code review, and hard Git guardrails.</strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="./README_zh.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Antigravity%20Plugin-2563EB" alt="Antigravity Plugin" />
  <img src="https://img.shields.io/badge/Bridge-Zero--Dep%20Node%20MCP-059669" alt="Zero-Dep Node MCP" />
  <img src="https://img.shields.io/badge/Node.js-18%2B-339933" alt="Node.js 18+" />
  <img src="https://img.shields.io/badge/Codex%20CLI-Local%20Subscription-111827" alt="Codex CLI" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" />
</p>

---

## Overview

**Dual-AI Dev (`dual-ai-dev`)** is a lightweight, zero-dependency **Antigravity Plugin** that operationalizes the **Dual-AI Collaborative Development Workflow (V1.1)** between **Gemini (Antigravity)** and **Codex CLI (GPT)** on your local machine — reusing your existing **Google AI Pro + ChatGPT Plus** subscriptions with **no extra API keys required**.

Submit a requirement once in Antigravity, pick your preferred models, and let both agents relay serially on a dedicated Git task branch until verified delivery lands right back in the same conversation.

### Role Division

| Role | Ownership |
|---|---|
| **Human Developer** | Requirement confirmation, pre-start model choice, major architectural decisions, final acceptance & Git merge |
| **Gemini (Antigravity)** | Orchestrator & engineering executor — project scaffolding, low-risk CRUD, frontend, OpenAPI client generation, browser integration/E2E, review finding fixes |
| **Codex (GPT CLI)** | Core developer & independent reviewer — architecture check, core business services, transactions, concurrency, auth/RBAC, high-risk & integration tests, read-only code review & fix verification |

---

## Key Features

- **Single Entry, End-to-End Relay**: Kick off work in Antigravity, confirm requirements and models once (Phase 0), and let the orchestrator automatically drive the serial relay (`implement → review → fix → verify`) while pausing only on major architectural concerns, blockers/rate limits, or final acceptance.
- **Pre-Start Model Recommendation & Selection**: Before writing any code, inspects `.dual-ai/config.json` for locally verified Codex models and presets (`economy` / `balanced` / `deep`), recommends both Antigravity UI model tier and per-stage Codex models, and waits for your selection. Unverified custom models can be live-probed before work begins.
- **Dedicated Shared Workspace Whitelist**: Isolates all Dual-AI repositories inside a dedicated workspace root (e.g., `~/DualAI-Workspace` or `H:\DualAI-Workspace`). The bridge strictly rejects any path outside allowed roots.
- **Zero-Dependency Local MCP Bridge (`codex-bridge`)**: Pure Node.js ESM MCP Stdio server with no `npm install` needed. Spawns `node -> @openai/codex/bin/codex.js` directly without `cmd.exe` shell quoting issues, passes prompts over UTF-8 `stdin`, and supports **45–60s long-polling** (`codex_start_task` / `codex_poll_task` / `codex_cancel_task`) so long Codex runs never time out.
- **CLI Events as Ground Truth + Deterministic `docs/REVIEW.md`**:
  - Extracts `session_id`, rate-limit signals, model rejections, token usage, and exit codes directly from Codex CLI JSONL events and process exit status — never trusting self-reported LLM text.
  - Review and verification stages run strictly in Codex `-s read-only` sandbox and return structured JSON via `--output-schema`; the bridge deterministically renders and updates V1.1's 8-column `docs/REVIEW.md`.
- **Complete 4-Category Git Audit & Anti-Cheating Guardrails**:
  - Tracks **committed (`base..HEAD`), staged, unstaged, and untracked** files against `allowed_paths` / `forbidden_paths`.
  - Detects deleted test files and newly added test skips (`test.skip`, `xit`, `@Disabled`, `@pytest.mark.skip`, etc.).
  - Enforces per-repo serial locking with stale-PID recovery and durable resume state (`.dual-ai/runs/<run_id>/state.json`).
  - Records real verification command exit codes and log tails (`codex_run_verification`).
- **Defense-in-Depth Safety Boundaries**:
  - **Antigravity `hooks.json`**: `PreToolUse` hook intercepts destructive Git commands (`git reset --hard`, `git push --force`, `git branch -D`, `git clean -f`, `git rebase`) on Antigravity's side and forces explicit confirmation.
  - **Codex CLI Sandbox**: `workspace-write` for implementation, `read-only` for review and verification.
  - **MCP Bridge**: Enforces workspace whitelist, clean handoff state, path boundaries, and deterministic report generation.

---

## Architecture

```mermaid
flowchart TD
    Human["Human Developer\n(Single Entry in Antigravity)"] --> AGY["Antigravity / Gemini\nOrchestrator + Executor\n(dual-ai-workflow Skill + Git Safety Hook)"]
    AGY -->|"MCP Stdio\n(start / long-poll / audit / verify)"| Bridge["codex-bridge MCP Server\n(Zero-Dep Node.js ESM)"]
    Bridge -->|"Workspace Whitelist\nSerial Lock + 4-Cat Git Audit"| Repo["Dedicated Shared Workspace\n<WorkspaceRoot>/projects/<repo>\n(Dedicated Git Task Branch)"]
    Bridge -->|"Direct node -> codex.js\nstdin Prompt + --json + --output-schema"| Codex["Local Codex CLI\n-s workspace-write (Phase 2)\n-s read-only (Phase 4 & 6)"]
    Codex -->|"JSONL Telemetry +\nStructured Findings"| Bridge
    Bridge -->|"Deterministic Render"| Review["docs/REVIEW.md +\n.dual-ai/runs/<run_id>/state.json"]
```

---

## Workflow Modes

### 1. Full New Project Pipeline (V1.1 Phases 0 → 6)
1. **Phase 0 (Human + Gemini)**: Confirm scope, architecture, ownership, and select models.
2. **Phase 1 (Gemini)**: Initialize frontend/backend skeleton, DB & migrations, tests, OpenAPI auto-export, `AGENTS.md`, `.agents/rules/project.md`, `docs/PLAN.md`, low-risk CRUD → commit `chore: initialize project`.
3. **Phase 2 (Codex `implement`)**: Check `PLAN.md`/models/migrations (pausing immediately if `architecture_blocked`), implement core services/auth/transactions/integration tests → audit & verify → commit `feat: implement backend core`.
4. **Phase 3 (Gemini + `browser` subagent)**: Regenerate `docs/openapi.json` & frontend client, build UI/routes/auth guards, run live browser E2E & lint → commit `feat: implement frontend and integration`.
5. **Phase 4 (Codex `review` · read-only)**: Independent review of complete diff → bridge writes `docs/REVIEW.md`.
6. **Phase 5 (Gemini)**: Fix findings in `Critical → High → Medium → Low` order, run full verification & test integrity audit → commit `fix: resolve review findings`.
7. **Phase 6 (Codex `verify` · read-only)**: Incremental verification of Phase 5 diff + `docs/REVIEW.md` + real test logs (saving quota by avoiding full re-review) → final delivery report in the original conversation.

### 2. Existing-Repo Delta Loop (Small Feature / Bugfix)
`Phase 0 (Confirm & Pick Models) → Gemini Edit & Verify → Codex Read-Only Review (writes docs/REVIEW.md) → Gemini Fix (if needed) → Codex Read-Only Verify → Delivery Report`

---

## MCP Tools Exposed by `codex-bridge`

| Tool | Purpose |
|---|---|
| `codex_check_health` | Check Node, Git, Codex CLI, workspace root, and run live `read-only` / `workspace-write` model probes |
| `codex_workspace_config` | Read/update verified models, presets (`economy` / `balanced` / `deep`), and list resumable runs |
| `codex_init_run` | Initialize or resume a durable run, validate Git cleanliness, record `baseCommit`, and lock model choices |
| `codex_start_task` | Launch async Codex `implement` / `review` / `verify` task with serial repo lock and structured output schema |
| `codex_poll_task` | Long-poll (up to 60s) for live JSONL activity or terminal result (with Git audit & `docs/REVIEW.md` output) |
| `codex_cancel_task` | Terminate a running Codex process tree and release its serial lock |
| `codex_audit_git` | Run 4-category Git change accounting, path boundary audit, and anti-test-deletion check |
| `codex_run_verification` | Execute real build/test/lint commands and record ground-truth exit codes & log tails into run state |

---

## Prerequisites

- **Antigravity Desktop** (with Google AI Pro or compatible account)
- **Local Codex CLI** (`@openai/codex`, signed in via `codex login` with ChatGPT Plus or configured provider)
- **Node.js 18+** (tested with Node.js 24)
- **Git**

---

## Quick Start

### Windows (One-Click Installer)

```powershell
git clone https://github.com/Shaa-Yyu/dual-ai-dev.git
cd dual-ai-dev

# Default workspace: %USERPROFILE%\DualAI-Workspace
# Default model: gpt-5.6-sol (override with -DefaultModel if needed)
powershell -ExecutionPolicy Bypass -File .\install.ps1

# Or specify a custom pure-ASCII workspace path and model:
powershell -ExecutionPolicy Bypass -File .\install.ps1 `
  -WorkspaceRoot "H:\DualAI-Workspace" `
  -DefaultModel "gpt-5.6-sol"
```

What `install.ps1` does:
1. Auto-detects local `node`, `git`, and `@openai/codex/bin/codex.js`.
2. Creates the shared workspace (`<WorkspaceRoot>\.dual-ai\`, `_templates\`, `projects\`) and writes initial `.dual-ai\config.json` (preserving existing config on reinstall).
3. Installs the plugin to `%USERPROFILE%\.gemini\config\plugins\dual-ai-dev` with machine-resolved `mcp_config.json` and root `hooks.json`.

### macOS / Linux (Manual Installation)

1. Copy this repository into `~/.gemini/config/plugins/dual-ai-dev`.
2. Create your shared workspace (e.g., `mkdir -p ~/DualAI-Workspace/projects`).
3. Edit `~/.gemini/config/plugins/dual-ai-dev/mcp_config.json` to set `DUAL_AI_WORKSPACE_ROOT`, `CODEX_DEFAULT_MODEL`, and (if needed) `CODEX_ENTRY` pointing to `@openai/codex/bin/codex.js`.

### Post-Install Setup in Antigravity

1. **Reload / restart Antigravity Desktop** so `dual-ai-dev` and `codex-bridge` load.
2. In Antigravity's **Projects** sidebar, click **`📁+` (Add Folder)** and select your shared workspace (`DualAI-Workspace`).
3. **Verify Milestone 1 (Live MCP + Dual Sandbox Probe)**:
   Open a conversation inside `DualAI-Workspace` and ask:
   > Run `codex_check_health` with `probe_live: true` and `test_sandboxes: true` to verify both read-only and workspace-write Codex sandboxes from Antigravity.
4. **Verify Milestone 2 (End-to-End Delta Loop)**:
   Clone or add a Git worktree of a project into `<WorkspaceRoot>/projects/<repo>`, create a dedicated task branch, and ask Antigravity to execute a small change using `dual-ai-workflow`.

---

## Configuration (`<WorkspaceRoot>/.dual-ai/config.json`)

```json
{
  "version": 1,
  "workspaceRoot": "H:\\DualAI-Workspace",
  "extraAllowedRoots": [],
  "maxReviewRounds": 2,
  "codex": {
    "defaultModel": "gpt-5.6-sol",
    "verifiedModels": [
      {
        "id": "gpt-5.6-sol",
        "notes": "Verified locally with ChatGPT Plus login"
      }
    ],
    "defaultPreset": "balanced",
    "presets": {
      "economy":  { "stages": { "implement": { "model": "gpt-5.6-sol", "effort": "low" }, "review": { "model": "gpt-5.6-sol", "effort": "medium" }, "verify": { "model": "gpt-5.6-sol", "effort": "low" } } },
      "balanced": { "stages": { "implement": { "model": "gpt-5.6-sol", "effort": "medium" }, "review": { "model": "gpt-5.6-sol", "effort": "high" }, "verify": { "model": "gpt-5.6-sol", "effort": "low" } } },
      "deep":     { "stages": { "implement": { "model": "gpt-5.6-sol", "effort": "high" }, "review": { "model": "gpt-5.6-sol", "effort": "high" }, "verify": { "model": "gpt-5.6-sol", "effort": "medium" } } }
    }
  }
}
```

> **Note on `reasoningEffort`**: If a configured Codex model does not support `model_reasoning_effort`, `codex-bridge` automatically retries once without the effort parameter so workflows never break on unsupported flags.

---

## Project Structure

```text
dual-ai-dev/
├── plugin.json                        # Antigravity plugin manifest
├── mcp_config.json                    # MCP server config template
├── hooks.json                         # PreToolUse Git safety hook config
├── install.ps1                        # One-click Windows installer
├── hooks/
│   └── git-safety-guard.mjs           # Destructive Git command guard
├── server/
│   ├── index.mjs                      # MCP server & 8 workflow tools
│   ├── mcp-stdio.mjs                  # Zero-dep JSON-RPC 2.0 Stdio transport
│   ├── codex-runner.mjs               # Direct node -> codex.js runner & JSONL parser
│   ├── git-guard.mjs                  # 4-category Git audit, test integrity & verifier
│   ├── review-renderer.mjs            # Deterministic V1.1 docs/REVIEW.md renderer
│   ├── state-store.mjs                # Durable run state & serial repo locks
│   ├── config.mjs                     # Workspace whitelist & preset resolver
│   └── schemas/                       # Strict JSON Schemas (implement/review/verify)
├── skills/
│   └── dual-ai-workflow/
│       ├── SKILL.md                   # V1.1 orchestrator instructions
│       └── templates/                 # AGENTS.md, project-rule.md, PLAN.md
└── tests/
    └── run-tests.mjs                  # Automated unit & MCP E2E test suite
```

---

## Running Tests

No external dependencies required — run directly with Node.js built-in test runner:

```bash
node --test tests/run-tests.mjs
```

---

## Roadmap

- **v1.0 (Current)**: Core Antigravity → MCP Bridge → Codex CLI serial relay, pre-start model recommendation & selection, isolated shared workspace, read-only structured review + deterministic `docs/REVIEW.md`, 4-category Git audit, anti-test-deletion check, durable resume state.
- **v2.0 (Planned)**: Optional Antigravity side-pane MCP App delivery dashboard (live stage indicators, Codex event stream viewer, `REVIEW.md` progress bar, and per-run usage metrics) + multi-stack project scaffold presets.

---

## License

[MIT](./LICENSE) © 2026 Shaa-Yyu
