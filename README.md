<h1 align="center">Multi-Agent Dev (<code>dual-ai-dev</code> v2.0)</h1>

<p align="center">
  <strong>Local-first Antigravity × Codex CLI × DeepSeek Harness collaborative platform — single entry in Antigravity, zero-runtime-dep MCP bridge, dual-mode Git/general workspaces, controlled parallelism, cross-review, standardized delivery protocols, and an interactive Antigravity Sidebar Task Tree MCP App.</strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="./README_zh.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Version-2.0.0-2563EB" alt="Version 2.0.0" />
  <img src="https://img.shields.io/badge/Platform-Antigravity%20Plugin%20%2B%20MCP%20App-059669" alt="Antigravity Plugin" />
  <img src="https://img.shields.io/badge/Engines-Gemini%20%C3%97%20Codex%20%C3%97%20DSH-7C3AED" alt="Three-Way Engines" />
  <img src="https://img.shields.io/badge/Node.js-18%2B-339933" alt="Node.js 18+" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" />
</p>

---

## Overview

**Multi-Agent Dev (`dual-ai-dev` v2.0)** upgrades the original Gemini × Codex V1.1 plugin into a full **three-way local multi-agent orchestration platform** bridging **Antigravity (Gemini)**, **local Codex CLI**, and **local DeepSeek Harness (`dsh`)** — reusing your existing local subscriptions and OpenCode Go / DeepSeek credentials with **no extra API keys required**.

Submit a requirement and desired delivery format once in Antigravity, confirm the recommended division of labor, collaboration mode, and models (Phase 0), and watch all three agents collaborate in real time inside the **Antigravity Sidebar Task Tree (`多 Agent 任务树`)**.

### Three-Way Role Division & Default Model Policy

| Agent | Default Model / Plan | Default Ownership |
|---|---|---|
| **Antigravity (Gemini)** | **Current conversation model** (`browser` subagent uses `flash`) | **Orchestrator & Final Delivery Lead** — Phase 0 planning, sidebar Task Tree management, scaffolding, frontend/HTML/PPT implementation, live browser visual verification, review fixes, final acceptance report |
| **Codex CLI** | **`gpt-6.3-astra`** (default **low/medium** reasoning effort, confirmed per task) | **Core Engineer & Independent Reviewer** — architecture feasibility checks (`architecture_blocked`), core backend/transactions/auth/concurrency, high-risk tests, read-only code review & fix verification |
| **DeepSeek Harness (`dsh`)** | **`opencode-go/deepseek-v4.1-flash`** (pinned to V4.1 Flash; **never auto-switches** models unless explicitly requested) | **Rapid Researcher, Document Drafter & Parallel/Cross-Review Partner** — fast research, Chinese/bilingual reports & outlines, parallel implementation in separate folders/`git worktree`, Codex × DSH cross-review |

---

## Key Features (v2.0)

- **Dual-Mode Workspace (Git + General Tasks)**:
  - **Git mode**: dedicated task branch, clean handoff checks, 4-category Git change accounting (`committed`, `staged`, `unstaged`, `untracked`), path boundary enforcement, anti-test-deletion check, and deterministic `docs/REVIEW.md`.
  - **General task mode**: non-Git folders (e.g., research, reports, PPT/HTML, scripts) audited via before/after directory file snapshots (`added` / `modified` / `deleted`) and expected deliverable existence checks.
- **Three Collaboration Patterns + Controlled Parallelism**:
  - **Serial Relay (`serial`)**, **Parallel Split (`parallel`)**, and **Cross Review (`cross_review`)**.
  - Read-only tasks (`review`, `verify`, `research`) run concurrently with zero lock contention; write tasks (`implement`, `deliver`) acquire fine-grained per-directory locks (use `target_subdir` or `worktree_branch` for isolated parallel writes).
  - Batch long-polling (`multi_poll_tasks`) monitors multiple Codex & DSH jobs concurrently and wakes as soon as any job finishes.
- **DeepSeek Harness 1+3 Fusion Runner**:
  - Dynamically syncs `llm-pi-ai` (`opencode-go` / `opencode`) routes and local credentials from your `dsh` profile via `--patch`, injecting per-job `x-opencode-session` headers and non-interactive headless `sandbox-policy` + `approval: never`.
  - Mounts a lightweight custom Cordis Runner (`server/dsh-cordis-runner/`) for live JSONL event streaming and session resume, with automatic fallback to standard `dsh-headless` if needed.
- **Antigravity Sidebar Task Tree MCP App (`ui://multi-agent/task-tree.html`)**:
  - Registered for both `aux_pane` (side pane) and `global` (left sidebar) entrypoints.
  - Displays hierarchical parent/child task nodes, live pulse status indicators, per-agent model badges, streaming activity logs, clickable changed files & artifacts (opening directly in Antigravity `fileView`), delivery acceptance checklists, and one-click job cancellation.
- **Three Built-In Delivery Protocols**:
  1. **Git Code Repository (`code_repo`)**: task branch + real test exit codes + anti-test-deletion + single or Codex × DSH cross-review `docs/REVIEW.md`.
  2. **PPT / HTML Interactive Pages (`ppt_html`)**: generated assets + mandatory `browser` subagent live rendering & screenshot visual inspection.
  3. **Structured Documents / Research Reports (`doc_report`)**: `.md` / `.docx` / `.pdf` / `.xlsx` / `.csv` + source/data/file existence verification checklist.

---

## Architecture

```mermaid
flowchart TD
    Human["Human Developer\n(Single Entry in Antigravity)"] --> AGY["Antigravity / Gemini\nOrchestrator + Delivery Lead\n(dual-ai-workflow Skill + Git Safety Hook)"]
    AGY -->|"MCP Stdio\n(9 multi_* tools)"| Bridge["multi-agent-bridge MCP Server\n(Node.js ESM + MCP Resources)"]
    Bridge -.->|"MCP App\n(ui://multi-agent/task-tree.html)"| Sidebar["Antigravity Sidebar\nMulti-Agent Task Tree"]
    Bridge -->|"codex exec --json\n--output-schema"| Codex["Local Codex CLI\nDefault: gpt-6.3-astra\n(low/medium effort)"]
    Bridge -->|"dsh --profile headless --patch\nCustom Cordis Runner + Fallback"| DSH["Local DeepSeek Harness\nPinned: opencode-go/deepseek-v4.1-flash\n(OpenCode Go / DeepSeek)"]
    Bridge -->|"Per-Dir / Worktree Locks\nGit + Snapshot Dual Audit"| WS["Allowed Workspaces\nDualAI (projects/ & tasks/)\n+ Extra Allowed Roots"]
```

---

## MCP Tools (`multi-agent-bridge`)

### Model-Visible Tools (9)

| Tool | Purpose |
|---|---|
| `multi_check_health` | Check Node, Git, Codex CLI, DSH CLI, desktop OpenCode Go catalog, workspace roots, and run live read-only/write probes on Codex & DSH |
| `multi_workspace_config` | Read/update models, presets, allowed roots, live desktop DSH model catalog, and list resumable runs |
| `multi_init_run` | Initialize or resume a run (`git` or `general`), lock models/collaboration mode/delivery checklist, and create the root Task Tree |
| `multi_task_tree` | Upsert hierarchical task nodes, update delivery checklist/status, and open/refresh the Antigravity sidebar Task Tree MCP App |
| `multi_start_task` | Launch async Codex or DSH subtask (`implement` / `review` / `verify` / `research` / `deliver`) with per-path lock or isolated `worktree_branch` |
| `multi_poll_tasks` | Batch long-poll (up to 55s) one or multiple concurrent Codex/DSH jobs, returning early when any job finishes or blocks |
| `multi_cancel_task` | Kill a running job's process tree, release its write lock, and mark its Task Tree node cancelled |
| `multi_audit_changes` | Run Git 4-category + test-integrity audit OR non-Git directory snapshot diff + deliverable existence check |
| `multi_run_verification` | Execute real build/test/lint/script verification commands and persist ground-truth exit codes & logs |

### App-Only UI Tools (`visibility: ["app"]`)

- `app_get_task_tree` — live auto-refresh endpoint for the sidebar Task Tree UI.
- `app_cancel_job` — allows cancelling a running subtask directly from the sidebar UI.

---

## Quick Start (Windows)

```powershell
git clone https://github.com/Shaa-Yyu/Dual-AI-Dev.git
cd Dual-AI-Dev

# Optional: rebuild the single-file Sidebar Task Tree MCP App UI
npm --prefix .\ui install
npm --prefix .\ui run build

# One-click install into %USERPROFILE%\.gemini\config\plugins\dual-ai-dev
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` automatically detects `node`, `git`, the newest local **Codex Desktop `codex.exe`** (falling back to npm `@openai/codex`), **`@deepseek-ai/dsh`**, and your `~/.dsh/profiles/desktop/cordis.patch.yml` OpenCode Go catalog, then initializes `D:\AI\Workspaces\DualAI` (`projects/`, `tasks/`, `.dual-ai/`) and installs the plugin + MCP config + Git safety hook.

After installing, **refresh `dual-ai-dev_multi-agent-bridge` in Antigravity MCP Servers** (or reload Antigravity Desktop):
1. Open **「多 Agent 任务树」** from the side pane `+` menu or left sidebar.
2. Submit any requirement + desired delivery format in chat; Antigravity will confirm models, Codex reasoning effort, collaboration pattern, and subtask ownership before starting.

---

## Running Tests

Zero runtime dependencies — run directly with Node.js built-in test runner:

```bash
node --test tests/run-tests.mjs
```

---

## License

[MIT](./LICENSE) © 2026 Shaa-Yyu
