import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function workDir(cwd: string): string {
  const current = join(cwd, ".auto", "config.json");
  try {
    const config = JSON.parse(readFileSync(existsSync(current) ? current : join(cwd, "autoresearch.config.json"), "utf8"));
    if (typeof config?.workingDir === "string") return canonical(resolve(cwd, config.workingDir));
  } catch {
    // Autoresearch also uses cwd when config is absent or unreadable.
  }
  return canonical(cwd);
}

/** Autoresearch 2.2 does not expose its runtime via Pi. Its on and paused
 * phases expose the same tools. The latest activation for the resolved workdir
 * distinguishes paused from on, including before a system prompt exists. */
export function autoresearchOwnsLoop(pi: ExtensionAPI, ctx: ExtensionContext, lastPromptWasActive?: boolean): boolean {
  const tools = pi.getActiveTools();
  if (!tools.includes("experiment_init") || !tools.includes("experiment_run")) return false;
  const dir = workDir(ctx.cwd);
  for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
    if (entry.type !== "custom" || entry.customType !== "pi-autoresearch.activation") continue;
    const data = entry.data as { workDir?: unknown; paused?: unknown } | undefined;
    if (typeof data?.workDir !== "string" || canonical(data.workDir) !== dir) continue;
    return data.paused !== true;
  }
  // A playbook can turn the loop on at restore without writing an activation.
  return lastPromptWasActive ?? true;
}
