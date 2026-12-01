import fs from "node:fs";
import path from "node:path";

const SEVERITY_ORDER = { Critical: 0, High: 1, Medium: 2, Low: 3 };

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, "<br>")
    .replace(/\|/g, "\\|")
    .trim();
}

function formatFileLocation(file, line) {
  const cleanFile = String(file || "").replace(/\\/g, "/").trim();
  const num = Number(line);
  if (cleanFile && Number.isInteger(num) && num > 0) {
    return `\`${cleanFile}:${num}\``;
  }
  return cleanFile ? `\`${cleanFile}\`` : "-";
}

export function summarizeFindings(findings = []) {
  const counts = { Critical: 0, High: 0, Medium: 0, Low: 0, openTotal: 0, total: 0 };
  for (const item of findings) {
    counts.total += 1;
    const status = item.status || "Open";
    if (status === "Open") {
      counts.openTotal += 1;
      if (Object.prototype.hasOwnProperty.call(counts, item.severity)) {
        counts[item.severity] += 1;
      }
    }
  }
  return counts;
}

function sortFindings(findings = []) {
  return [...findings].sort((a, b) => {
    const sa = SEVERITY_ORDER[a.severity] ?? 99;
    const sb = SEVERITY_ORDER[b.severity] ?? 99;
    if (sa !== sb) return sa - sb;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

function renderFindingsTable(findings = []) {
  if (!findings.length) {
    return "_无发现问题。_\n";
  }
  const rows = [
    "| ID | Severity | File | Problem | Impact | Suggestion | Verification | Status |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const f of sortFindings(findings)) {
    rows.push(
      `| ${escapeCell(f.id)} | ${escapeCell(f.severity)} | ${escapeCell(formatFileLocation(f.file, f.line))} | ${escapeCell(f.problem)} | ${escapeCell(f.impact)} | ${escapeCell(f.suggestion)} | ${escapeCell(f.verification)} | ${escapeCell(f.status || "Open")} |`
    );
  }
  return rows.join("\n") + "\n";
}

/**
 * Deterministically renders and writes docs/REVIEW.md from Codex read-only review output.
 */
export function writeReviewMarkdown(repoPath, {
  runId,
  round = 1,
  branch,
  baseCommit,
  headCommit,
  model,
  sessionId,
  reviewOutput,
}) {
  const findings = Array.isArray(reviewOutput?.findings) ? reviewOutput.findings : [];
  const counts = summarizeFindings(findings);
  const verdict = reviewOutput?.verdict || (counts.Critical === 0 && counts.High === 0 ? "pass" : "changes_requested");
  const summary = reviewOutput?.summary || "";

  const lines = [
    "# Code Review Report (`docs/REVIEW.md`)",
    "",
    "> Generated deterministically by `codex-bridge` from Codex read-only structured review output.",
    "",
    "## 元信息",
    "",
    `- **Run ID**: \`${runId || "-"}\``,
    `- **Review Round**: ${round}`,
    `- **Branch**: \`${branch || "-"}\``,
    `- **Base Commit**: \`${baseCommit || "-"}\``,
    `- **Reviewed HEAD**: \`${headCommit || "-"}\``,
    `- **Codex Model**: \`${model || "-"}\``,
    `- **Codex Session ID**: \`${sessionId || "-"}\``,
    `- **Verdict**: \`${verdict}\``,
    `- **Open Findings**: Critical=${counts.Critical}, High=${counts.High}, Medium=${counts.Medium}, Low=${counts.Low} (Total Open=${counts.openTotal})`,
    `- **Updated At**: ${new Date().toISOString()}`,
    "",
    "## 审查摘要",
    "",
    summary || "_无摘要。_",
    "",
    "## 问题清单",
    "",
    renderFindingsTable(findings),
  ];

  const targetPath = path.join(repoPath, "docs", "REVIEW.md");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, lines.join("\n"), "utf8");
  return {
    path: targetPath,
    relativePath: "docs/REVIEW.md",
    verdict,
    counts,
  };
}

/**
 * Appends Phase 6 Codex verification verdict and updates docs/REVIEW.md deterministically.
 */
export function writeVerifyMarkdown(repoPath, {
  runId,
  round = 1,
  branch,
  headCommit,
  model,
  sessionId,
  verifyOutput,
}) {
  const targetPath = path.join(repoPath, "docs", "REVIEW.md");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const resolvedIds = Array.isArray(verifyOutput?.resolved_ids) ? verifyOutput.resolved_ids : [];
  const remaining = Array.isArray(verifyOutput?.remaining_findings) ? verifyOutput.remaining_findings : [];
  const regressions = (Array.isArray(verifyOutput?.new_regressions) ? verifyOutput.new_regressions : []).map((r) => ({
    ...r,
    status: "Open",
  }));

  const combinedOpen = [...remaining, ...regressions];
  const counts = summarizeFindings(combinedOpen);
  const verdict = verifyOutput?.verdict || (counts.Critical === 0 && counts.High === 0 ? "pass" : "fail");

  let existing = "";
  if (fs.existsSync(targetPath)) {
    existing = fs.readFileSync(targetPath, "utf8").trimEnd() + "\n\n";
  } else {
    existing = "# Code Review Report (`docs/REVIEW.md`)\n\n";
  }

  const section = [
    `## 阶段 6 修复核验（Round ${round}）`,
    "",
    `- **Run ID**: \`${runId || "-"}\``,
    `- **Branch / HEAD**: \`${branch || "-"}\` @ \`${headCommit || "-"}\``,
    `- **Codex Model**: \`${model || "-"}\``,
    `- **Codex Session ID**: \`${sessionId || "-"}\``,
    `- **Verification Verdict**: \`${verdict}\``,
    `- **Resolved IDs**: ${resolvedIds.length ? resolvedIds.map((id) => `\`${id}\``).join(", ") : "_无_"}`,
    `- **Remaining Open (incl. Regressions)**: Critical=${counts.Critical}, High=${counts.High}, Medium=${counts.Medium}, Low=${counts.Low}`,
    `- **Verified At**: ${new Date().toISOString()}`,
    "",
    verifyOutput?.summary || "",
    "",
    verifyOutput?.verification_notes ? `**核验说明**：${verifyOutput.verification_notes}\n` : "",
    remaining.length ? "### 未关闭问题\n\n" + renderFindingsTable(remaining) : "",
    regressions.length ? "### 新增回归问题\n\n" + renderFindingsTable(regressions) : "",
  ].filter((part) => part !== "");

  fs.writeFileSync(targetPath, existing + section.join("\n") + "\n", "utf8");
  return {
    path: targetPath,
    relativePath: "docs/REVIEW.md",
    verdict,
    counts,
    resolvedIds,
  };
}
