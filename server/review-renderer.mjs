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
 * Deterministically renders and writes docs/REVIEW.md from read-only review output (Codex or DSH).
 * When `appendCrossReview` is true and docs/REVIEW.md already exists for the same run, appends a
 * separate engine review section so Codex × DSH cross-review findings remain side-by-side without overwriting.
 */
export function writeReviewMarkdown(repoPath, {
  runId,
  round = 1,
  branch,
  baseCommit,
  headCommit,
  engine = "codex",
  model,
  sessionId,
  reviewOutput,
  appendCrossReview = false,
}) {
  const findings = Array.isArray(reviewOutput?.findings) ? reviewOutput.findings : [];
  const counts = summarizeFindings(findings);
  const verdict = reviewOutput?.verdict || (counts.Critical === 0 && counts.High === 0 ? "pass" : "changes_requested");
  const summary = reviewOutput?.summary || "";
  const engineLabel = engine === "dsh" ? "DeepSeek Harness (DSH)" : "Codex CLI";

  const targetPath = path.join(repoPath, "docs", "REVIEW.md");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  if (appendCrossReview && fs.existsSync(targetPath)) {
    const existing = fs.readFileSync(targetPath, "utf8").trimEnd() + "\n\n";
    const crossLines = [
      `## 交叉审查补充（${engineLabel} · Round ${round}）`,
      "",
      `- **Reviewer Engine**: \`${engine}\` (${engineLabel})`,
      `- **Model**: \`${model || "-"}\``,
      `- **Session ID**: \`${sessionId || "-"}\``,
      `- **Verdict**: \`${verdict}\``,
      `- **Open Findings**: Critical=${counts.Critical}, High=${counts.High}, Medium=${counts.Medium}, Low=${counts.Low} (Total Open=${counts.openTotal})`,
      `- **Updated At**: ${new Date().toISOString()}`,
      "",
      "### 审查摘要",
      "",
      summary || "_无摘要。_",
      "",
      "### 问题清单",
      "",
      renderFindingsTable(findings),
    ];
    fs.writeFileSync(targetPath, existing + crossLines.join("\n"), "utf8");
    return {
      path: targetPath,
      relativePath: "docs/REVIEW.md",
      engine,
      verdict,
      counts,
      appended: true,
    };
  }

  const lines = [
    "# Code Review Report (`docs/REVIEW.md`)",
    "",
    `> Generated deterministically by \`multi-agent-bridge\` from ${engineLabel} read-only structured review output.`,
    "",
    "## 元信息",
    "",
    `- **Run ID**: \`${runId || "-"}\``,
    `- **Review Round**: ${round}`,
    `- **Branch**: \`${branch || "-"}\``,
    `- **Base Commit**: \`${baseCommit || "-"}\``,
    `- **Reviewed HEAD**: \`${headCommit || "-"}\``,
    `- **Reviewer Engine**: \`${engine}\` (${engineLabel})`,
    `- **Model**: \`${model || "-"}\``,
    `- **Session ID**: \`${sessionId || "-"}\``,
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

  fs.writeFileSync(targetPath, lines.join("\n"), "utf8");
  return {
    path: targetPath,
    relativePath: "docs/REVIEW.md",
    engine,
    verdict,
    counts,
    appended: false,
  };
}

/**
 * Appends Phase 6 verification verdict (Codex or DSH) deterministically to docs/REVIEW.md.
 */
export function writeVerifyMarkdown(repoPath, {
  runId,
  round = 1,
  branch,
  headCommit,
  engine = "codex",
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
  const engineLabel = engine === "dsh" ? "DeepSeek Harness (DSH)" : "Codex CLI";

  let existing = "";
  if (fs.existsSync(targetPath)) {
    existing = fs.readFileSync(targetPath, "utf8").trimEnd() + "\n\n";
  } else {
    existing = "# Code Review Report (`docs/REVIEW.md`)\n\n";
  }

  const section = [
    `## 修复核验（Round ${round} · ${engineLabel}）`,
    "",
    `- **Run ID**: \`${runId || "-"}\``,
    `- **Branch / HEAD**: \`${branch || "-"}\` @ \`${headCommit || "-"}\``,
    `- **Verifier Engine**: \`${engine}\` (${engineLabel})`,
    `- **Model**: \`${model || "-"}\``,
    `- **Session ID**: \`${sessionId || "-"}\``,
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
    engine,
    verdict,
    counts,
    resolvedIds,
  };
}
