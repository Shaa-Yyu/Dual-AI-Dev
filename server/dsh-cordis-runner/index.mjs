/**
 * Lightweight Cordis Runner plugin for DeepSeek Harness (`dsh`).
 * Mounted dynamically via `--patch` over `dsh --profile headless`, replacing only `headless-runner`:
 * - Reads full prompt & options from `process.env.DSH_MULTI_AGENT_CONFIG` (no CLI length/quoting limits)
 * - Streams real-time JSONL telemetry (session.started, tool.call, tool.result, assistant.message, turn.completed, error)
 * - Supports explicit provider/model/reasoningEffort (e.g. opencode-go/deepseek-v4.1-flash)
 * - Supports resuming persisted sessions (`resumeSessionId`) when available
 * - Writes final assistant response deterministically to `outputPath`
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const name = "multi-agent-dsh-runner";
export const inject = ["agentDefaultModel", "agents", "sessions"];

function emitEvent(eventsPath, eventObj) {
  const line = `${JSON.stringify({ ...eventObj, ts: new Date().toISOString() })}\n`;
  try {
    if (eventsPath) {
      fs.appendFileSync(eventsPath, line, "utf8");
    }
  } catch {
    // ignore append failure
  }
  try {
    process.stdout.write(line);
  } catch {
    // ignore stdout failure
  }
}

async function importDshModule(dshPackageRoot, pkgName) {
  const candidates = [
    path.join(dshPackageRoot, "node_modules", pkgName, "lib", "index.js"),
    path.join(dshPackageRoot, "node_modules", pkgName, "dist", "index.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  return await import(pkgName);
}

function extractTextFromMessage(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function summarizeSessionEvents(events, firstSeq) {
  let started = false;
  let text = "";
  let reason = null;
  let usage = null;

  for (const event of events) {
    if (typeof event.seq === "number" && event.seq < firstSeq) continue;
    if (event.type === "turn/start") {
      started = true;
      continue;
    }
    if (!started) continue;
    if (event.type === "assistant/message") {
      const joined = extractTextFromMessage(event.data?.message);
      if (joined !== "") text = joined;
      if (event.data?.usage && typeof event.data.usage === "object") {
        usage = event.data.usage;
      }
    }
    if (event.type === "turn/end") {
      reason = event.data?.reason || null;
      if (event.data?.usage && typeof event.data.usage === "object") {
        usage = event.data.usage;
      }
    }
  }

  return { text, reason, usage };
}

async function runTask(ctx, io) {
  const cfgPath = process.env.DSH_MULTI_AGENT_CONFIG;
  if (!cfgPath || !fs.existsSync(cfgPath)) {
    throw new Error("DSH_MULTI_AGENT_CONFIG file not found.");
  }
  const jobCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const {
    promptPath,
    outputPath,
    eventsPath,
    dshPackageRoot,
    provider,
    model,
    reasoningEffort,
    sessionId: configuredSessionId,
    resumeSessionId,
    cwd,
  } = jobCfg;

  const taskText = fs.readFileSync(promptPath, "utf8");
  await ctx.get("loader")?.await();

  const agents = ctx.get("agents");
  const defaultModel = ctx.get("agentDefaultModel");
  const sessions = ctx.get("sessions");
  if (!agents || !defaultModel || !sessions) {
    throw new Error("Required dsh services (agents/agentDefaultModel/sessions) are unavailable.");
  }

  const dshAgentMod = await importDshModule(dshPackageRoot, "@deepseek-ai/dsh-agent");
  const dshLlmMod = await importDshModule(dshPackageRoot, "@deepseek-ai/dsh-llm");
  const installModelSelection = dshAgentMod.installModelSelection;
  const createUserMessage = dshLlmMod.createUserMessage;

  const baseSelection = defaultModel.currentSelection();
  const selection = {
    ...baseSelection,
    provider: provider || baseSelection.provider,
    model: model || baseSelection.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };

  const sessionId = resumeSessionId || configuredSessionId || `session-${randomUUID()}`;
  const workDir = cwd || process.cwd();

  let agent;
  let resumed = false;

  if (resumeSessionId) {
    const agentLoop = ctx.get("agentLoop");
    if (agentLoop && typeof agentLoop.resume === "function") {
      try {
        const handle = await agentLoop.resume(ctx, {
          resumeSessionId,
          agentOptions: {
            provider: selection.provider,
            model: selection.model,
          },
          setup: (agentCtx) => {
            if (typeof installModelSelection === "function") {
              installModelSelection(agentCtx, { current: selection, assembled: undefined });
            }
          },
        });
        agent = handle?.agent;
        resumed = Boolean(agent);
      } catch (resumeErr) {
        emitEvent(eventsPath, {
          type: "resume.fallback",
          requestedSessionId: resumeSessionId,
          message: resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
        });
      }
    }
  }

  if (!agent) {
    const created = await agents.create({
      sessionId,
      meta: { cwd: workDir },
      agentOptions: {
        provider: selection.provider,
        model: selection.model,
      },
      setup: (agentCtx) => {
        if (typeof installModelSelection === "function") {
          installModelSelection(agentCtx, { current: selection, assembled: undefined });
        }
      },
    });
    agent = created.agent;
  }

  const actualSessionId = agent.session?.id || sessionId;
  emitEvent(eventsPath, {
    type: "session.started",
    session_id: actualSessionId,
    resumed,
    provider: selection.provider,
    model: selection.model,
    reasoningEffort: selection.reasoningEffort || null,
    cwd: workDir,
  });

  // Stream live session events to JSONL so the bridge & sidebar task tree see real-time progress
  let liveUsage = null;
  let lastAssistantText = "";
  const unsubscribe = ctx.on("session/event", (subject, event) => {
    if (subject !== agent.session || !event) return;
    const et = String(event.type || "");
    if (et === "turn/start") {
      emitEvent(eventsPath, { type: "turn.started", seq: event.seq });
    } else if (et === "tool/call") {
      const data = event.data || {};
      const nameVal = data.name || data.call?.name || "tool";
      const argsStr = typeof data.arguments === "string"
        ? data.arguments
        : JSON.stringify(data.arguments ?? data.call?.arguments ?? "");
      emitEvent(eventsPath, {
        type: "tool.call",
        name: String(nameVal),
        argumentsPreview: String(argsStr || "").slice(0, 180),
      });
    } else if (et === "tool/result") {
      const data = event.data || {};
      emitEvent(eventsPath, {
        type: "tool.result",
        name: String(data.name || data.toolName || "tool"),
        isError: Boolean(data.isError || data.error),
      });
    } else if (et === "assistant/message") {
      const joined = extractTextFromMessage(event.data?.message);
      if (joined) {
        lastAssistantText = joined;
        emitEvent(eventsPath, {
          type: "assistant.message",
          textPreview: joined.slice(0, 240),
        });
      }
      if (event.data?.usage) {
        liveUsage = event.data.usage;
      }
    } else if (et === "turn/end") {
      if (event.data?.usage) {
        liveUsage = event.data.usage;
      }
      emitEvent(eventsPath, {
        type: "turn.completed",
        reason: event.data?.reason || null,
        usage: liveUsage,
      });
    }
  });

  try {
    await agent.whenIdle();
    const firstSeq = agent.session.seq;
    agent.followup(
      createUserMessage({
        content: [{ type: "text", text: taskText }],
        source: { kind: "user" },
      })
    );
    await agent.whenIdle();
    await sessions.flush(agent.session);

    const outcome = summarizeSessionEvents(agent.session.events, firstSeq);
    const finalText = outcome.text || lastAssistantText || "";
    const finalUsage = outcome.usage || liveUsage || null;

    if (outputPath) {
      fs.writeFileSync(outputPath, finalText, "utf8");
    }

    if (outcome.reason?.kind === "error") {
      const errCode = outcome.reason.error?.code || "ERROR";
      const errMsg = outcome.reason.error?.message || "Unknown DSH turn error";
      emitEvent(eventsPath, {
        type: "error",
        code: errCode,
        message: errMsg,
      });
      io.stderr.write(`dsh-runner: ${errCode}: ${errMsg}\n`);
      io.exit(1);
      return;
    }

    emitEvent(eventsPath, {
      type: "runner.completed",
      session_id: actualSessionId,
      usage: finalUsage,
      textLength: finalText.length,
    });
    io.exit(outcome.reason?.kind === "completed" || finalText.length > 0 ? 0 : 1);
  } finally {
    if (typeof unsubscribe === "function") {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
  }
}

export function apply(ctx) {
  const exit = ctx.get("appExit");
  if (exit === undefined) {
    throw new Error("multi-agent-dsh-runner: launcher did not provide ctx.appExit");
  }
  const io = {
    stdout: process.stdout,
    stderr: process.stderr,
    exit,
  };
  runTask(ctx, io).catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    try {
      const cfgPath = process.env.DSH_MULTI_AGENT_CONFIG;
      if (cfgPath && fs.existsSync(cfgPath)) {
        const { eventsPath } = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        emitEvent(eventsPath, { type: "error", code: "RUNNER_EXCEPTION", message: msg });
      }
    } catch {
      // ignore
    }
    io.stderr.write(`multi-agent-dsh-runner: ${msg}\n`);
    io.exit(1);
  });
}
