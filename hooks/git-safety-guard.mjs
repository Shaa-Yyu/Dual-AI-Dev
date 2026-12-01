#!/usr/bin/env node
/**
 * Antigravity PreToolUse Hook: blocks or forces user confirmation on destructive Git commands.
 * Guards Antigravity/Gemini-side `run_command` executions (Codex uses its own CLI sandbox).
 */

import fs from "node:fs";

const DANGEROUS_PATTERNS = [
  { re: /\bgit\s+reset\s+--hard\b/i, label: "git reset --hard" },
  { re: /\bgit\s+push\b[^\n\r]*(\s--force\b|\s-f\b|\s--force-with-lease\b)/i, label: "git push --force" },
  { re: /\bgit\s+branch\s+-D\b/, label: "git branch -D (force delete branch)" },
  { re: /\bgit\s+clean\b[^\n\r]*-[a-zA-Z]*f/i, label: "git clean -f" },
  { re: /\bgit\s+checkout\s+--\s*\./i, label: "git checkout -- . (discard working tree)" },
  { re: /\bgit\s+restore\s+--worktree\s+\./i, label: "git restore --worktree ." },
  { re: /\bgit\s+rebase\b/i, label: "git rebase (rewrites history)" },
  { re: /\brm\s+-rf\s+[^\n\r]*\.git\b/i, label: "remove .git directory" },
  { re: /\bRemove-Item\b[^\n\r]*\.git\b/i, label: "Remove-Item on .git" },
];

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const toolName = String(payload?.toolCall?.name || "");
  if (toolName && toolName !== "run_command") {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const cmd = String(
    payload?.toolCall?.args?.CommandLine ||
    payload?.toolCall?.args?.commandLine ||
    payload?.toolCall?.args?.command ||
    ""
  );

  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.re.test(cmd)) {
      process.stdout.write(
        JSON.stringify({
          decision: "force_ask",
          reason: `[dual-ai-dev] Blocked automatic execution of destructive Git command (${rule.label}). Human confirmation is required by Dual-AI V1.1 Git discipline.`,
        })
      );
      return;
    }
  }

  process.stdout.write(JSON.stringify({ decision: "allow" }));
}

main();
