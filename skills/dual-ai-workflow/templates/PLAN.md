# Project Technical Plan (`docs/PLAN.md`)

## 1. Goal & Scope
- **Project**: `<Project Name>`
- **Core Goal**: `<One-paragraph summary>`
- **User Roles**: `<Roles>`

## 2. Tech Stack & Architecture
- **Frontend**: `<Framework / Language>`
- **Backend**: `<Framework / Language>`
- **Database**: `<Local DB & Migration Tool>`
- **API Contract**: Auto-generated to `docs/openapi.json`

## 3. Directory & Module Ownership
| Directory / Module | Responsibility | Primary Owner |
|---|---|---|
| `frontend/` | UI, routing, generated API client, E2E | Gemini / Antigravity |
| `backend/crud/` | Low-risk CRUD & scaffolding | Gemini / Antigravity |
| `backend/core/` | Core services, transactions, auth, RBAC | Codex / GPT |
| `tests/` | Unit, integration, E2E tests | Shared (Codex owns high-risk & integration) |

## 4. Database Summary
- `<Key tables, constraints, and migration strategy>`

## 5. Commands
- **Backend Start**: `<cmd>`
- **Frontend Start**: `<cmd>`
- **OpenAPI Export**: `<cmd>`
- **Unit & Integration Tests**: `<cmd>`
- **Lint & Typecheck**: `<cmd>`

## 6. Acceptance Criteria
- [ ] Backend and frontend start cleanly
- [ ] Database migrations and integration tests pass with real exit code 0
- [ ] `docs/openapi.json` matches backend and frontend client builds cleanly
- [ ] Independent Codex review has Critical=0, High=0
