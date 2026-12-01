# AGENTS.md — Dual-AI Collaborative Project Rules

This repository follows **Dual-AI Collaborative Development Workflow V1.1 (Gemini/Antigravity × Codex/GPT)**.

## Core Rules

1. **Serial Development**: Never edit the same working tree concurrently. Work on a dedicated task branch and commit before handoff.
2. **Single Source of Truth**: Git history and actual source code take precedence over prose summaries.
3. **Mandatory Reads Before Action**: Always inspect `git status`, `AGENTS.md`, `docs/PLAN.md`, relevant source files, and `docs/REVIEW.md` (if present).
4. **Role Ownership**:
   - **Gemini / Antigravity**: Project scaffolding, low-risk CRUD, frontend, OpenAPI client generation, browser integration/E2E, review finding fixes.
   - **Codex / GPT**: Architecture review, core business services, transactions, concurrency, auth/RBAC, security, high-risk & integration tests, independent read-only code review & fix verification.
5. **No Unapproved Architecture Changes**: If a major technical/architectural change is needed, stop and report it for human approval.
6. **Test Integrity**: Never delete tests, skip tests, or suppress errors to fake passing checks. Database consistency tests must not rely purely on mocks.
7. **OpenAPI Contract**: `docs/openapi.json` is generated from backend code; never edit it manually.
8. **Git Safety**: Never run destructive Git commands (`git reset --hard`, `git push --force`, `git branch -D`) or commit real secrets/credentials.
