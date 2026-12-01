<h1 align="center">Dual-AI Dev</h1>

<p align="center">
  <strong>本地优先的 Gemini（Antigravity）× Codex（GPT）双 AI 协作开发插件 —— Antigravity 单一入口、零依赖 Node MCP 桥接、开工前模型推荐自选、只读独立审查与硬 Git 门禁。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Antigravity%20Plugin-2563EB" alt="Antigravity Plugin" />
  <img src="https://img.shields.io/badge/Bridge-Zero--Dep%20Node%20MCP-059669" alt="Zero-Dep Node MCP" />
  <img src="https://img.shields.io/badge/Node.js-18%2B-339933" alt="Node.js 18+" />
  <img src="https://img.shields.io/badge/Codex%20CLI-Local%20Subscription-111827" alt="Codex CLI" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" />
</p>

---

## 项目简介

**Dual-AI Dev (`dual-ai-dev`)** 是一个轻量、零外部依赖的 **Antigravity 插件**，将 **「双 AI 协作开发工作流 V1.1」** 完整工程化落地到本地环境。它通过本地 MCP Server 桥接 **Gemini（Antigravity）** 与本机 **Codex CLI（GPT）**，**直接复用现有的 Google AI Pro + ChatGPT Plus 订阅额度，无需额外购买 API Key**。

你只需要在 Antigravity 对话框里提出需求、选定推荐模型，两个 Agent 就会在专用共享工作区的独立 Git 分支上自动串行接力，最终在**同一个对话里直接给出经过实跑验证和独立审查的完整交付**。

### 角色分工

| 角色 | 核心职责 |
|---|---|
| **人类开发者** | 需求确认、开工前模型选择、重大技术/架构决策、最终验收与 Git 合并 |
| **Gemini（Antigravity）** | 总控编排者 & 工程执行者 —— 项目骨架、低风险 CRUD、前端开发、OpenAPI 客户端生成、浏览器联调/E2E、按审查报告修复问题 |
| **Codex（GPT CLI）** | 核心业务开发者 & 独立审查者 —— 架构检查、核心 Service、事务与并发、鉴权与权限、安全逻辑、高风险/集成测试、只读独立代码审查与修复核验 |

---

## 核心特性

- **Antigravity 单一入口，自动串行接力**：阶段 0 确认需求与模型后，自动串联 `开发 → 只读审查 → 修复 → 增量核验`；仅在**重大架构异议、验证/限流阻塞、超出最大修复轮次或最终验收**时暂停交由人类决策。
- **开工前模型推荐与自选确认**：开工前自动读取 `.dual-ai/config.json` 中**本机已实测可用的模型清单**与三档预设（`economy` 省额度 / `balanced` 均衡 / `deep` 高强度），给出 Antigravity 侧推荐档位与 Codex 分阶段模型配置，等你选定后再动工；若指定清单外新模型，可先做轻量活体探活避免被服务端拒服。
- **双 AI 专用公用工作区白名单**：将协作项目集中隔离在纯英文共享工作区（如 `H:\DualAI-Workspace` 或 `~/DualAI-Workspace`），桥接器强制拦截任何指向白名单之外目录的请求，物理隔离个人其他目录。
- **零外部依赖本地 MCP 桥接（`codex-bridge`）**：纯 Node.js ESM 实现标准 MCP Stdio 协议，无需 `npm install`。直接以 `node -> @openai/codex/bin/codex.js` 方式拉起（避开 Windows `cmd.exe` 引号转义与中文乱码坑），Prompt 经 UTF-8 `stdin` 传入，并采用 **`start / long-poll（最长 60s） / cancel` 异步机制**彻底杜绝长任务超时。
- **CLI 事件流为事实来源 + 确定性落盘 `docs/REVIEW.md`**：
  - `session_id`、限流状态、模型拒绝、token 用量与退出码全部直接从 Codex CLI 的 JSONL 事件流与进程退出码解析，绝不轻信模型口头自述。
  - 审查（阶段 4）与核验（阶段 6）全程运行在 Codex `-s read-only` 只读沙箱，通过 `--output-schema` 返回带文件、行号与严重级别的结构化发现，再由桥接器确定性渲染并写入 V1.1 标准 8 列表格 `docs/REVIEW.md`。
- **4 类全量 Git 变更审计 + 防“删测试假通过”门禁**：
  - 基于独立任务分支的 `baseCommit`，完整核算 **已提交（`base..HEAD`）、已暂存、未暂存、未跟踪** 4 类文件，严格校验 `allowed_paths` / `forbidden_paths` 越界。
  - 自动检测测试文件删除或新增跳过标记（`test.skip`、`xit`、`@Disabled`、`@pytest.mark.skip` 等）。
  - 内置按仓库串行互斥锁（含僵尸 PID 恢复）与持久化任务状态（`.dual-ai/runs/<run_id>/state.json`），中断或限流后可从上次交接点无缝续跑。
  - `codex_run_verification` 实跑构建/测试/Lint 命令并记录真实退出码与日志摘要。
- **三层纵深安全边界**：
  - **Antigravity `hooks.json`**：`PreToolUse` 钩子拦截 Antigravity 侧的破坏性 Git 命令（`git reset --hard`、`git push --force`、`git branch -D`、`git clean -f`、`git rebase`），强制人工确认。
  - **Codex CLI 自身沙箱**：阶段 2 使用 `workspace-write`，阶段 4/6 使用 `read-only`。
  - **MCP 桥接器**：守住工作区白名单、工作区洁净交接、路径边界与报告落盘。

---

## 系统架构

```mermaid
flowchart TD
    Human["人类开发者\n（Antigravity 单一入口）"] --> AGY["Antigravity / Gemini\n总控编排 + 工程执行\n（dual-ai-workflow Skill + Git 安全 Hook）"]
    AGY -->|"本地 MCP Stdio\n（start / long-poll / audit / verify）"| Bridge["codex-bridge MCP Server\n（零依赖 Node.js ESM）"]
    Bridge -->|"工作区白名单\n串行锁 + 4 类 Git 审计"| Repo["双 AI 专用公用工作区\n<WorkspaceRoot>/projects/<repo>\n（独立 Git 任务分支）"]
    Bridge -->|"直连 node -> codex.js\nstdin 传参 + --json + --output-schema"| Codex["本机 Codex CLI\n-s workspace-write（阶段 2）\n-s read-only（阶段 4 & 6）"]
    Codex -->|"JSONL 事件流 +\n结构化发现 JSON"| Bridge
    Bridge -->|"确定性渲染落盘"| Review["docs/REVIEW.md +\n.dual-ai/runs/<run_id>/state.json"]
```

---

## 两种工作流模式

### 1. 全新项目完整流程（V1.1 阶段 0 → 6）
1. **阶段 0（人类 + Gemini）**：确认需求范围、技术架构、模块归属与模型选择。
2. **阶段 1（Gemini）**：搭建前后端骨架、数据库与迁移、基础测试、OpenAPI 自动导出、`AGENTS.md` / `.agents/rules/project.md` / `docs/PLAN.md` 与低风险 CRUD → 提交 `chore: initialize project`。
3. **阶段 2（Codex `implement`）**：先审 `PLAN.md`/模型/迁移（发现重大架构问题立即返回 `architecture_blocked` 暂停请示），完成核心 Service/鉴权/事务/集成测试 → 审计并实跑验证 → 提交 `feat: implement backend core`。
4. **阶段 3（Gemini + `browser` 子代理）**：由后端重新生成 `docs/openapi.json` 及前端类型客户端，完成页面、权限路由与真实浏览器 E2E 联调 → 提交 `feat: implement frontend and integration`。
5. **阶段 4（Codex `review` · 只读）**：基于完整 Git Diff 独立审查 → 桥接器自动写入 `docs/REVIEW.md`。
6. **阶段 5（Gemini）**：按 `Critical → High → Medium → Low` 顺序修复，跑全量验证与测试完整性审计 → 提交 `fix: resolve review findings`。
7. **阶段 6（Codex `verify` · 只读）**：只核验阶段 5 修复 Diff + `docs/REVIEW.md` + 实跑测试日志（避免重复全量审查省额度）→ 在原对话输出最终交付验收报告。

### 2. 既有项目增量闭环（小功能 / 修 Bug / 冒烟验收）
`阶段 0（确认需求与选模型）→ Gemini 改动与实跑验证 → Codex 只读审查（桥接器写 docs/REVIEW.md）→ Gemini 修复（如有发现）→ Codex 只读核验 → 原对话交付汇总`

---

## `codex-bridge` MCP 工具清单

| 工具名 | 说明 |
|---|---|
| `codex_check_health` | 检查 Node、Git、Codex CLI、工作区配置，并支持只读/写入双沙箱活体探活 |
| `codex_workspace_config` | 读取/更新已实测模型清单、预设档位（`economy` / `balanced` / `deep`）及列出可续跑任务 |
| `codex_init_run` | 初始化或续跑持久化任务，校验工作区洁净度，锁定 `baseCommit` 与用户所选模型 |
| `codex_start_task` | 启动异步 Codex `implement` / `review` / `verify` 任务（自动加仓库串行锁并注入 Schema） |
| `codex_poll_task` | 长轮询（最长 60 秒）获取实时活动进度或终态结果（含 4 类 Git 审计与 `docs/REVIEW.md` 结果） |
| `codex_cancel_task` | 终止运行中的 Codex 进程树并释放仓库锁 |
| `codex_audit_git` | 按需执行 4 类 Git 变更核算、路径边界检查与防删测试校验 |
| `codex_run_verification` | 实跑构建/测试/Lint 命令并将真实退出码与日志尾部写入任务状态 |

---

## 环境前提

- **Antigravity 桌面版**（搭配 Google AI Pro 或可用账号）
- **本机 Codex CLI**（`@openai/codex`，已通过 `codex login` 登录 ChatGPT Plus 或配置好模型提供方）
- **Node.js 18+**（已在 Node.js 24 验证通过）
- **Git**

---

## 快速开始

### Windows 一键安装

```powershell
git clone https://github.com/Shaa-Yyu/dual-ai-dev.git
cd dual-ai-dev

# 默认共享工作区：%USERPROFILE%\DualAI-Workspace
# 默认模型：gpt-5.6-sol（可按你本机登录态实际可用模型修改）
powershell -ExecutionPolicy Bypass -File .\install.ps1

# 或指定纯英文路径的共享工作区与默认模型：
powershell -ExecutionPolicy Bypass -File .\install.ps1 `
  -WorkspaceRoot "H:\DualAI-Workspace" `
  -DefaultModel "gpt-5.6-sol"
```

安装脚本会自动完成：
1. 自动探测本机 `node`、`git` 与 `@openai/codex/bin/codex.js`；
2. 初始化公用工作区（`<WorkspaceRoot>\.dual-ai\`、`_templates\`、`projects\`）并生成 `.dual-ai\config.json`（重装时保留已有自定义配置）；
3. 将插件安装至 `%USERPROFILE%\.gemini\config\plugins\dual-ai-dev`，生成绑定本机绝对路径的 `mcp_config.json` 与根目录 `hooks.json`。

### macOS / Linux 手动安装

1. 将本仓库复制到 `~/.gemini/config/plugins/dual-ai-dev`。
2. 创建公用工作区目录（如 `mkdir -p ~/DualAI-Workspace/projects`）。
3. 编辑 `~/.gemini/config/plugins/dual-ai-dev/mcp_config.json`，配置 `DUAL_AI_WORKSPACE_ROOT`、`CODEX_DEFAULT_MODEL`（必要时指定 `CODEX_ENTRY` 指向 `@openai/codex/bin/codex.js`）。

### 安装后在 Antigravity 中的使用步骤

1. **重启/重载 Antigravity 桌面版**，确认 `dual-ai-dev` 插件与 `codex-bridge` MCP 服务已加载。
2. 在 Antigravity 左侧 **Projects** 标题栏点击 **`📁+`（添加文件夹）**，选择你的公用工作区 `DualAI-Workspace`。
3. **里程碑 1 验收（桌面版 MCP 连通性与双沙箱探测）**：
   在 `DualAI-Workspace` 中新开对话发送：
   > 调用 `codex_check_health`（`probe_live: true, test_sandboxes: true`），验证 Antigravity 桌面版拉起的 MCP 进程下只读与写入双沙箱是否均正常。
4. **里程碑 2 验收（既有仓库端到端闭环）**：
   将一个 Git 项目 `clone` 或 `git worktree` 到 `<WorkspaceRoot>/projects/<repo>` 并切出独立任务分支，随后在 Antigravity 对话中提出一个小改动需求，体验 **推荐选模型 → Gemini 改代码 → Codex 只读审查落盘 `REVIEW.md` → Gemini 修复 → Codex 核验 → 原对话交付汇总** 全链路。

---

## 目录结构

```text
dual-ai-dev/
├── plugin.json                        # Antigravity 插件清单
├── mcp_config.json                    # MCP 服务配置模板
├── hooks.json                         # Antigravity PreToolUse Git 安全钩子配置
├── install.ps1                        # Windows 一键安装与工作区初始化脚本
├── hooks/
│   └── git-safety-guard.mjs           # 破坏性 Git 命令拦截脚本
├── server/
│   ├── index.mjs                      # MCP Server 入口与 8 个核心工具
│   ├── mcp-stdio.mjs                  # 零依赖 JSON-RPC 2.0 Stdio 传输层
│   ├── codex-runner.mjs               # 直连 node -> codex.js 启动器与 JSONL 解析器
│   ├── git-guard.mjs                  # 4 类 Git 审计、测试完整性校验与命令验证器
│   ├── review-renderer.mjs            # V1.1 8 列 docs/REVIEW.md 确定性渲染器
│   ├── state-store.mjs                # 持久化交接状态与仓库串行互斥锁
│   ├── config.mjs                     # 工作区白名单与分阶段模型预设解析
│   └── schemas/                       # 严格 JSON Schema（implement / review / verify）
├── skills/
│   └── dual-ai-workflow/
│       ├── SKILL.md                   # V1.1 编排状态机与开工前选模型规则
│       └── templates/                 # AGENTS.md、project-rule.md、PLAN.md 精简模板
└── tests/
    └── run-tests.mjs                  # 自动化单元测试与 MCP 端到端测试
```

---

## 运行自动化测试

零外部依赖，直接使用 Node.js 内置测试运行器：

```bash
node --test tests/run-tests.mjs
```

---

## 路线图

- **v1.0（当前版本）**：完成 Antigravity → MCP 桥接 → Codex CLI 串行闭环、开工前模型推荐自选、专用公用工作区隔离、只读结构化审查 + 确定性落盘 `docs/REVIEW.md`、4 类 Git 变更审计、防删测试门禁与断点续跑。
- **v2.0（规划中）**：可选 Antigravity 侧边栏 MCP App 交付看板（实时展示阶段状态灯、Codex 事件流、`REVIEW.md` 问题进度条与消耗统计）以及多技术栈通用脚手架预设。

---

## 开源协议

[MIT](./LICENSE) © 2026 Shaa-Yyu
