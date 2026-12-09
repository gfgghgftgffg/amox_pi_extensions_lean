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

/** Autoresearch does not expose its runtime via Pi. Its on and paused phases
 * expose the same tools, so the latest activation for the resolved workdir
 * distinguishes paused from on, including before a system prompt exists.
 * 2.2 uses experiment_init/experiment_run and records paused; 2.3+ exposes
 * experiment_set/experiment while paused as well and records both active and
 * paused. A playbook alone no longer activates 2.3+. */
export function autoresearchOwnsLoop(pi: ExtensionAPI, ctx: ExtensionContext, lastPromptWasActive?: boolean): boolean {
  const tools = pi.getActiveTools();
  const modern = tools.includes("experiment_set") && tools.includes("experiment");
  if (!modern && (!tools.includes("experiment_init") || !tools.includes("experiment_run"))) return false;
  const dir = workDir(ctx.cwd);
  for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
    if (entry.type !== "custom" || entry.customType !== "pi-autoresearch.activation") continue;
    const data = entry.data as { workDir?: unknown; active?: unknown; paused?: unknown } | undefined;
    if (typeof data?.workDir !== "string" || canonical(data.workDir) !== dir) continue;
    return modern ? data.active === true : data.paused !== true;
  }
  // A 2.2 playbook can restore the loop without writing an activation.
  return lastPromptWasActive ?? true;
}
