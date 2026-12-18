import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const app = new App({ name: "Multi-Agent Task Tree", version: "2.0.0" }, {});
const rootEl = document.getElementById("app");

const state = {
  payload: null,
  selectedRunId: "",
  expandedNodes: new Set(["root"]),
  autoRefresh: true,
  refreshTimer: null,
  isRefreshing: false,
  lastUpdatedText: "",
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatStatusLabel(status) {
  const map = {
    pending: "待开始",
    in_progress: "进行中",
    running: "运行中",
    done: "已完成",
    completed: "已完成",
    blocked: "已阻塞",
    failed: "失败",
    cancelled: "已中止",
    skipped: "已跳过",
  };
  return map[status] || status || "未知";
}

function formatEngineLabel(engine) {
  if (engine === "codex") return "Codex";
  if (engine === "dsh") return "DSH";
  return "Antigravity";
}

function formatCollabMode(mode) {
  const map = {
    serial: "串行接力",
    parallel: "并行分治",
    cross_review: "交叉互审",
  };
  return map[mode] || mode || "串行接力";
}

function formatDeliveryType(type) {
  const map = {
    code_repo: "Git 代码仓库",
    ppt_html: "PPT / HTML 页面",
    doc_report: "文档 / 研究报告",
    mixed: "复合交付",
  };
  return map[type] || type || "通用交付";
}

function formatDuration(ms) {
  if (!ms || ms < 0) return "";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function formatUsage(usage) {
  if (!usage || typeof usage !== "object") return "";
  const input = usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? null;
  const output = usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? null;
  if (input === null && output === null) return "";
  return `Tokens: ${input ?? 0} in / ${output ?? 0} out`;
}

function toFileUri(workspacePath, relOrAbsPath) {
  let full = String(relOrAbsPath || "").trim();
  if (!full) return "";
  const isAbs = /^[a-zA-Z]:[\\/]/.test(full) || full.startsWith("/");
  if (!isAbs && workspacePath) {
    const base = String(workspacePath).replace(/[\\/]+$/, "");
    full = `${base}/${full.replace(/^[\\/]+/, "")}`;
  }
  const posix = full.replace(/\\/g, "/");
  return posix.startsWith("/") ? `file://${encodeURI(posix)}` : `file:///${encodeURI(posix)}`;
}

async function openWorkspaceFile(relOrAbsPath) {
  const workspacePath = state.payload?.run?.workspacePath || "";
  const uri = toFileUri(workspacePath, relOrAbsPath);
  if (!uri) return;
  try {
    await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  } catch {
    // Host may not support toggle-aux-pane in global view; ignore silently.
  }
}

async function refreshFromServer(runIdOverride = "") {
  if (state.isRefreshing) return;
  state.isRefreshing = true;
  try {
    const targetRunId = runIdOverride || state.selectedRunId || state.payload?.run?.runId || "";
    const res = await app.callServerTool({
      name: "app_get_task_tree",
      arguments: targetRunId ? { run_id: targetRunId } : {},
    });
    const nextPayload = res?.structuredContent || safeParseJson(res?.content?.[0]?.text);
    if (nextPayload) {
      applyPayload(nextPayload);
    }
  } catch {
    // ignore transient poll failures
  } finally {
    state.isRefreshing = false;
  }
}

async function cancelJob(jobId) {
  if (!jobId) return;
  try {
    const res = await app.callServerTool({
      name: "app_cancel_job",
      arguments: {
        job_id: jobId,
        run_id: state.payload?.run?.runId || "",
      },
    });
    const nextPayload = res?.structuredContent || safeParseJson(res?.content?.[0]?.text);
    if (nextPayload) {
      applyPayload(nextPayload);
    }
  } catch {
    // ignore
  }
}

function safeParseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function scheduleAutoRefresh() {
  if (state.refreshTimer) {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
  }
  if (!state.autoRefresh) return;
  const hasRunning = (state.payload?.summary?.running || 0) > 0;
  const intervalMs = hasRunning ? 2500 : 8000;
  state.refreshTimer = setTimeout(() => {
    refreshFromServer().finally(() => scheduleAutoRefresh());
  }, intervalMs);
}

function applyPayload(payload) {
  state.payload = payload;
  if (payload?.run?.runId) {
    state.selectedRunId = payload.run.runId;
  }
  // Auto-expand running or blocked nodes so users immediately see live progress
  for (const node of payload?.nodes || []) {
    if (node.status === "running" || node.status === "blocked" || node.status === "failed") {
      state.expandedNodes.add(node.id);
    }
  }
  state.lastUpdatedText = new Date().toLocaleTimeString();
  render();
  scheduleAutoRefresh();
}

function buildTreeHierarchy(nodes) {
  const byId = new Map();
  for (const n of nodes) {
    byId.set(n.id, { ...n, children: [] });
  }
  const roots = [];
  for (const item of byId.values()) {
    if (item.parentId && byId.has(item.parentId) && item.parentId !== item.id) {
      byId.get(item.parentId).children.push(item);
    } else {
      roots.push(item);
    }
  }
  return roots;
}

function renderActivityItems(activities = []) {
  if (!activities.length) return "";
  const items = activities.slice(-6).map((act) => {
    if (act.type === "command" || act.type === "tool") {
      const label = act.name ? `${act.name}: ${act.command || ""}` : act.command || act.type;
      return `<li>${escapeHtml(label)}</li>`;
    }
    if (act.type === "file_change") {
      return `<li>文件改动: ${escapeHtml((act.changes || []).join(", "))}</li>`;
    }
    return `<li>${escapeHtml(act.type)}${act.status ? ` (${escapeHtml(act.status)})` : ""}</li>`;
  });
  return `<div class="detail-block"><div class="detail-label">实时活动流</div><ul class="activity-list">${items.join("")}</ul></div>`;
}

function renderNode(node) {
  const isExpanded = state.expandedNodes.has(node.id);
  const engine = node.engine || node.agent || "antigravity";
  const engineClass = engine === "codex" ? "pill-codex" : engine === "dsh" ? "pill-dsh" : "pill-antigravity";
  const modelLabel = node.model ? (node.provider && node.provider !== "codex" ? `${node.provider} · ${node.model}` : node.model) : "";
  const durationLabel = formatDuration(node.durationMs);
  const usageLabel = formatUsage(node.usage);
  const hasDetails =
    (node.recentActivity && node.recentActivity.length > 0) ||
    (node.changedFiles && node.changedFiles.length > 0) ||
    (node.artifacts && node.artifacts.length > 0) ||
    Boolean(node.error) ||
    Boolean(node.jobId);

  const filesHtml = (node.changedFiles || []).length
    ? `<div class="detail-block"><div class="detail-label">变更文件 (${node.changedFiles.length})</div><div class="file-chips">${node.changedFiles
        .slice(0, 16)
        .map((f) => `<button class="file-chip" data-open-file="${escapeHtml(f)}">${escapeHtml(f)}</button>`)
        .join("")}</div></div>`
    : "";

  const artifactsHtml = (node.artifacts || []).length
    ? `<div class="detail-block"><div class="detail-label">交付产物</div><div class="file-chips">${node.artifacts
        .map((f) => `<button class="file-chip" data-open-file="${escapeHtml(f)}">${escapeHtml(f)}</button>`)
        .join("")}</div></div>`
    : "";

  const errorHtml = node.error
    ? `<div class="error-box">${escapeHtml(node.error)}</div>`
    : "";

  const cancelHtml =
    node.status === "running" && node.jobId
      ? `<div><button class="btn btn-danger" data-cancel-job="${escapeHtml(node.jobId)}">中止此子任务</button></div>`
      : "";

  const bodyHtml =
    isExpanded && hasDetails
      ? `<div class="node-body">
          ${node.sessionId ? `<div class="detail-label">Session: <code>${escapeHtml(node.sessionId)}</code></div>` : ""}
          ${usageLabel ? `<div class="detail-label">${escapeHtml(usageLabel)}</div>` : ""}
          ${errorHtml}
          ${renderActivityItems(node.recentActivity || [])}
          ${artifactsHtml}
          ${filesHtml}
          ${cancelHtml}
        </div>`
      : "";

  const childrenHtml = node.children.length
    ? `<div class="tree-children">${node.children.map((child) => renderNode(child)).join("")}</div>`
    : "";

  return `<div class="tree-branch">
    <div class="node-card status-${escapeHtml(node.status || "pending")}">
      <div class="node-head" data-toggle-node="${escapeHtml(node.id)}">
        <div class="node-left">
          <span class="status-dot ${escapeHtml(node.status || "pending")}"></span>
          <div class="node-title-wrap">
            <div class="node-title">${escapeHtml(node.title || node.id)}</div>
            <div class="node-tags">
              <span class="pill ${engineClass}">${escapeHtml(formatEngineLabel(engine))}</span>
              <span class="pill">${escapeHtml(formatStatusLabel(node.status))}</span>
              ${node.mode ? `<span class="pill">${escapeHtml(node.mode)}</span>` : ""}
              ${node.sandbox ? `<span class="pill">${escapeHtml(node.sandbox)}</span>` : ""}
              ${modelLabel ? `<span class="pill">${escapeHtml(modelLabel)}</span>` : ""}
              ${durationLabel ? `<span class="pill">${escapeHtml(durationLabel)}</span>` : ""}
            </div>
            ${node.summary ? `<div class="node-summary">${escapeHtml(node.summary)}</div>` : ""}
          </div>
        </div>
        ${hasDetails ? `<span class="pill">${isExpanded ? "▾" : "▸"}</span>` : ""}
      </div>
      ${bodyHtml}
    </div>
    ${childrenHtml}
  </div>`;
}

function render() {
  const payload = state.payload;
  if (!payload || !payload.hasRun) {
    rootEl.innerHTML = `
      <div class="topbar">
        <div class="topbar-row">
          <h2 class="app-title">多 Agent 任务树</h2>
          <button class="btn" id="btn-refresh">刷新</button>
        </div>
      </div>
      <div class="empty-state">
        <p><strong>暂无进行中的多 Agent 协同任务</strong></p>
        <p>在 Antigravity 对话中提出需求并确认 Phase 0 方案后，任务树会在此实时展示 Antigravity、Codex 与 DeepSeek Harness 的全部子任务与状态。</p>
      </div>
    `;
    bindEvents();
    return;
  }

  const { run, nodes, deliveryChecklist, summary, recentRuns } = payload;
  const treeRoots = buildTreeHierarchy(nodes || []);
  const runOptions = (recentRuns || [])
    .map(
      (r) =>
        `<option value="${escapeHtml(r.runId)}" ${r.runId === run.runId ? "selected" : ""}>${escapeHtml(
          `${r.taskSummary || r.runId}`.slice(0, 34)
        )} (${escapeHtml(r.status)})</option>`
    )
    .join("");

  const checklistHtml = (deliveryChecklist || []).length
    ? `<div class="section-header"><span>交付验收清单</span><span>${deliveryChecklist.filter((c) => c.done).length}/${deliveryChecklist.length}</span></div>
       <div class="checklist-card">
         ${deliveryChecklist
           .map(
             (item) => `<div class="check-row">
               <div class="check-left">
                 <span class="check-mark ${item.done ? "done" : ""}">${item.done ? "✓" : "○"}</span>
                 <span>${escapeHtml(item.label)}</span>
               </div>
               ${
                 item.artifactPath
                   ? `<button class="file-chip" data-open-file="${escapeHtml(item.artifactPath)}">${escapeHtml(item.artifactPath)}</button>`
                   : ""
               }
             </div>`
           )
           .join("")}
       </div>`
    : "";

  rootEl.innerHTML = `
    <div class="topbar">
      <div class="topbar-row">
        <div class="title-group">
          <h2 class="app-title">多 Agent 任务树</h2>
          <span class="pill">${escapeHtml(formatStatusLabel(run.status))}</span>
        </div>
        <div class="controls">
          <select class="run-select" id="select-run">${runOptions}</select>
          <button class="btn" id="btn-refresh">刷新</button>
        </div>
      </div>
      <div class="meta-strip">
        <span class="pill">${escapeHtml(run.workspaceMode === "git" ? "Git 仓库模式" : "通用任务模式")}</span>
        <span class="pill">${escapeHtml(formatCollabMode(run.collaborationMode))}</span>
        <span class="pill">${escapeHtml(formatDeliveryType(run.deliveryType))}</span>
        ${run.branch ? `<span class="pill">分支: ${escapeHtml(run.branch)}</span>` : ""}
        <span>更新于 ${escapeHtml(state.lastUpdatedText || "-")}</span>
      </div>
    </div>

    <div class="summary-bar">
      <div class="stat-card"><span class="stat-label">总节点</span><span class="stat-value">${summary.total}</span></div>
      <div class="stat-card"><span class="stat-label">运行中</span><span class="stat-value">${summary.running}</span></div>
      <div class="stat-card"><span class="stat-label">已完成</span><span class="stat-value">${summary.done}</span></div>
      <div class="stat-card"><span class="stat-label">阻塞/失败</span><span class="stat-value">${summary.blocked + summary.failed}</span></div>
    </div>

    ${run.blocker ? `<div class="error-box"><strong>当前阻塞：</strong>${escapeHtml(run.blocker.reason || "未知阻塞")}</div>` : ""}

    <div class="section-header">
      <span>子任务执行树</span>
      <span>${escapeHtml(run.runId)}</span>
    </div>
    <div class="tree-container">
      ${treeRoots.map((n) => renderNode(n)).join("")}
    </div>

    ${checklistHtml}
  `;

  bindEvents();
}

function bindEvents() {
  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => refreshFromServer());
  }

  const runSelect = document.getElementById("select-run");
  if (runSelect) {
    runSelect.addEventListener("change", (e) => {
      state.selectedRunId = e.target.value;
      refreshFromServer(state.selectedRunId);
    });
  }

  rootEl.querySelectorAll("[data-toggle-node]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-toggle-node");
      if (state.expandedNodes.has(id)) state.expandedNodes.delete(id);
      else state.expandedNodes.add(id);
      render();
    });
  });

  rootEl.querySelectorAll("[data-open-file]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      openWorkspaceFile(el.getAttribute("data-open-file"));
    });
  });

  rootEl.querySelectorAll("[data-cancel-job]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      cancelJob(el.getAttribute("data-cancel-job"));
    });
  });
}

// Register handlers BEFORE connect() per MCP Apps SDK specification
app.ontoolinput = () => {
  if (!state.payload) {
    rootEl.innerHTML = `<div class="empty-state">正在加载多 Agent 任务树...</div>`;
  }
};

app.ontoolresult = (result) => {
  const data = result?.structuredContent || safeParseJson(result?.content?.[0]?.text);
  if (data) applyPayload(data);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (!state.payload) {
      await refreshFromServer();
    }
  } catch (err) {
    rootEl.innerHTML = `<div class="error-box">无法连接 Antigravity MCP App 宿主：${escapeHtml(err?.message || err)}</div>`;
  }
})();
