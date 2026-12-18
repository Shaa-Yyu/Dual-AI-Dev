/**
 * Minimal compatibility shim for external Cordis plugins (e.g. `@opencode/console` `dsh-plugin.js`)
 * on Windows + newer DeepSeek Harness versions:
 * - Imports the target plugin cleanly via `file://` URL (avoiding bare Windows drive-letter ESM errors)
 * - Polyfills `systemPrompt.getSectionOrder` if missing in the current `dsh` runtime
 * - Delegates all credential resolution & guards directly to the original plugin untouched
 */

import { pathToFileURL } from "node:url";

export const name = "multi-agent-opencode-compat";
export const inject = ["tools", "llm"];

export async function apply(ctx, config = {}) {
  const targetPath = config?.targetPath;
  if (!targetPath) {
    throw new Error("multi-agent-opencode-compat: config.targetPath is required.");
  }
  const sp = ctx.get("systemPrompt");
  if (sp && typeof sp.getSectionOrder !== "function") {
    sp.getSectionOrder = () => 500;
  }
  const url = targetPath.startsWith("file://") ? targetPath : pathToFileURL(targetPath).href;
  const mod = await import(url);
  const plugin = mod?.default ?? mod;
  if (typeof plugin === "function") {
    return await plugin(ctx, config.innerConfig);
  }
  if (plugin && typeof plugin.apply === "function") {
    return await plugin.apply(ctx, config.innerConfig);
  }
  throw new Error(`multi-agent-opencode-compat: target plugin at ${url} exports no apply function.`);
}
