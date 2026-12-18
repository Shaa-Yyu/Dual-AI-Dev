<h1 align="center">Multi-Agent Dev（<code>dual-ai-dev</code> v2.0）</h1>

<p align="center">
  <strong>本地优先的 Antigravity × Codex CLI × DeepSeek Harness 多 Agent 协同平台 —— Antigravity 单一入口、零运行时依赖 MCP 桥接、Git/通用双模式工作区、受控并行与交叉互审、三大标准化交付协议，以及 Antigravity 侧边栏「多 Agent 任务树」MCP App 实时看板。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Version-2.0.0-2563EB" alt="Version 2.0.0" />
  <img src="https://img.shields.io/badge/Platform-Antigravity%20Plugin%20%2B%20MCP%20App-059669" alt="Antigravity Plugin" />
  <img src="https://img.shields.io/badge/Engines-Gemini%20%C3%97%20Codex%20%C3%97%20DSH-7C3AED" alt="Three-Way Engines" />
  <img src="https://img.shields.io/badge/Node.js-18%2B-339933" alt="Node.js 18+" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" />
</p>

---

## 项目简介

**Multi-Agent Dev（`dual-ai-dev` v2.0）** 在原 Gemini × Codex V1.1 双 AI 协同插件基础上升级重构为 **三方本机多 Agent 协同平台**，通过本地 MCP Server（`multi-agent-bridge`）统一调度 **Antigravity（Gemini）**、本机 **Codex CLI** 与本机 **DeepSeek Harness（`dsh`）**，直接复用本机订阅与 OpenCode Go / DeepSeek 凭据，无需额外购买 API Key。

你只需要在 Antigravity 对话中提出需求与交付方式，开工前确认分工、协作模式与模型选择（Phase 0），即可在 **Antigravity 侧边栏「多 Agent 任务树」** 里实时追踪所有子任务状态，并在同一对话中获得经过实跑验证和交叉核验的完整交付。

### 三方角色分工与默认模型策略

| Agent | 默认模型与切换规则 | 默认擅长职责 |
|---|---|---|
| **Antigravity（Gemini）** | **当前对话模型**（`browser` 子代理默认 `flash`） | **总控编排者 & 最终交付负责人** —— Phase 0 规划与确认、驱动侧边栏任务树、脚手架/前端/HTML·PPT 开发、调度 `browser` 子代理实渲染截屏视觉验收、修复审查问题、汇总最终交付 |
| **Codex CLI** | **`gpt-6.3-astra`**，开工前提供建议思考强度（**默认中低** `low`/`medium`，复杂攻坚才建议 `high`） | **高严谨核心工程师 & 独立审查官** —— 架构可行性检查（遇重大分歧返回 `architecture_blocked`）、核心后端/事务并发/鉴权安全、高风险测试、只读独立代码审查与修复核验 |
| **DeepSeek Harness（`dsh`）** | **`opencode-go/deepseek-v4.1-flash`**（锁定 OpenCode Go 套餐 V4.1 Flash，**绝不自动切换其他模型**，仅人工指定时才切换） | **高速调研/文档主力 & 并行执行/交叉互审者** —— 快速资料调研、结构化报告与中文文案/大纲起草、在独立子目录或 `git worktree` 与 Codex 并行开发、与 Codex 并发交叉互审 |

---

## V2.0 核心特性

- **双模式工作区（Git 代码仓 + 通用任务目录）**：
  - **Git 模式**：独立任务分支、洁净交接检查、4 类全量 Git 变更核算（`committed` / `staged` / `unstaged` / `untracked`）、路径越界审计、防删测试门禁与确定性写入 `docs/REVIEW.md`。
  - **通用任务模式**：面向调研、文档、PPT/HTML、数据处理等非 Git 任务，基于启动前/后目录文件快照（`added` / `modified` / `deleted`）做越界审计与预期产物存在性校验。
- **三种协作范式 + 受控并行**：
  - 支持 **串行接力（`serial`）**、**并行分治（`parallel`）**、**交叉互审（`cross_review`）**，Phase 0 按需求推荐并确认。
  - 只读任务（`review` / `verify` / `research`）无锁并发；写入任务（`implement` / `deliver`）按目标目录加细粒度互斥锁，通过 `target_subdir` 或 `worktree_branch` 实现安全并行写。
  - `multi_poll_tasks` 支持多任务并发长轮询（最长 55 秒），任意子任务完成或阻塞立即返回。
- **DeepSeek Harness 1+3 融合驱动（复用 OpenCode Go 套餐）**：
  - 运行时通过 `--patch` 自动同步本机 `dsh` 的 `opencode-go` / `opencode` 路由与凭据，自动修复 Windows ESM 裸路径与 `x-opencode-session` 请求头，并设置无头 `sandbox-policy` + `approval: never`。
  - 内置轻量自定义 Cordis Runner（`server/dsh-cordis-runner/`）提供原生 **JSONL 实时事件流 + `sessionId` 续聊**，并保留向标准 `dsh-headless` 自动回退的保险丝。
- **Antigravity 侧边栏「多 Agent 任务树」MCP App（`ui://multi-agent/task-tree.html`）**：
  - 同时注册 `aux_pane`（侧边栏）与 `global`（左侧全局入口），实时展示父子节点层级、Agent 与模型徽章、运行状态灯、实时活动流、变更文件/产物点击直达 Antigravity `fileView` 预览、交付验收清单及在线中止子任务。
- **三大内置交付方式规范**：
  1. **Git 代码仓库交付（`code_repo`）**：独立分支 + 实跑测试退出码 + 防删测试 + 单审或 Codex × DSH 交叉互审 `docs/REVIEW.md`。
  2. **PPT / HTML 交互页面交付（`ppt_html`）**：实产出文件 + 强制委派 `browser` 子代理实渲染截屏做排版与视觉验收。
  3. **结构化文档 / 研究报告交付（`doc_report`）**：`.md` / `.docx` / `.pdf` / `.xlsx` / `.csv` + 来源/数据/文件存在性核验清单。

---

## 系统架构

```mermaid
flowchart TD
    User["人类开发者\n（Antigravity 单一入口：提需求 + 交付方式）"] --> AGY["Antigravity / Gemini\n总控编排 + 交付验收\n（dual-ai-workflow Skill + Git 安全钩子）"]
    AGY -->|"MCP Stdio（9 个 multi_* 工具）"| Bridge["multi-agent-bridge MCP Server\n（Node.js ESM + MCP Resources）"]
    Bridge -.->|"MCP App（ui://multi-agent/task-tree.html）"| Sidebar["Antigravity 侧边栏\n多 Agent 任务树"]
    Bridge -->|"codex exec --json\n--output-schema"| Codex["本机 Codex CLI\n默认：gpt-6.3-astra\n（默认中低思考强度）"]
    Bridge -->|"dsh --profile headless --patch\n自定义 Cordis Runner + 自动回退"| DSH["本机 DeepSeek Harness\n锁定：opencode-go/deepseek-v4.1-flash\n（OpenCode Go / DeepSeek）"]
    Bridge -->|"细粒度读写锁 +\nGit/快照双模式审计"| WS["允许的工作区\nDualAI（projects/ & tasks/）\n+ 白名单既有项目目录"]
```

---

## `multi-agent-bridge` MCP 工具清单

### 模型可见工具（9 个）

| 工具名 | 说明 |
|---|---|
| `multi_check_health` | 检查 Node、Git、Codex CLI、DSH CLI、OpenCode Go 目录与工作区，支持对 Codex 与 DSH 发起只读/写入双沙箱活体探活 |
| `multi_workspace_config` | 读取/更新模型清单、预设、白名单目录、实时同步的 DSH 套餐目录及历史可续跑任务 |
| `multi_init_run` | 初始化或续跑任务（自动识别 `git` / `general` 模式），锁定模型、协作模式、交付验收清单与初始任务树 |
| `multi_task_tree` | 更新任务树节点/交付清单并打开或刷新 Antigravity 侧边栏「多 Agent 任务树」MCP App |
| `multi_start_task` | 统一派发 Codex 或 DSH 子任务（`implement` / `review` / `verify` / `research` / `deliver`），支持 `target_subdir` 与 `worktree_branch` |
| `multi_poll_tasks` | 单任务或多任务并发长轮询（最长 55 秒），任意任务完成/阻塞即返回实时进度与审计结果 |
| `multi_cancel_task` | 终止运行中的子任务进程树、释放写锁并更新任务树节点状态 |
| `multi_audit_changes` | 执行 Git 4 类审计 + 防删测试校验，或非 Git 目录快照差异 + 产物存在性校验 |
| `multi_run_verification` | 实跑构建/测试/Lint/脚本校验命令，将真实退出码与日志写入任务状态 |

### 侧边栏 UI 专用隐藏工具（`visibility: ["app"]`）

- `app_get_task_tree`：供侧边栏任务树自动轮询刷新最新节点与活动流。
- `app_cancel_job`：支持在侧边栏直接点击中止运行中的子任务。

---

## 快速开始（Windows）

```powershell
git clone https://github.com/Shaa-Yyu/Dual-AI-Dev.git
cd Dual-AI-Dev

# 可选：重新构建单文件侧边栏任务树 MCP App 前端
npm --prefix .\ui install
npm --prefix .\ui run build

# 一键安装至 %USERPROFILE%\.gemini\config\plugins\dual-ai-dev 并初始化共享工作区
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本会自动探测本机 `node`、`git`、新版 **Codex Desktop `codex.exe`**（回退至 npm `@openai/codex`）、**`@deepseek-ai/dsh`** 以及 `~/.dsh/profiles/desktop/cordis.patch.yml`，初始化 `D:\AI\Workspaces\DualAI`（`projects/`、`tasks/`、`.dual-ai/`）并写入绑定本机路径的 `mcp_config.json` 与 `hooks.json`。

安装后在 Antigravity 的 **MCP Servers** 中刷新 `dual-ai-dev_multi-agent-bridge`（或重启客户端）即可使用。

---

## 运行自动化测试

运行时零外部依赖，直接使用 Node.js 内置测试运行器：

```bash
node --test tests/run-tests.mjs
```

---

## 开源协议

[MIT](./LICENSE) © 2026 Shaa-Yyu
