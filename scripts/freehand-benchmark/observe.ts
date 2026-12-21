import * as fs from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function observe(pi: ExtensionAPI) {
  const agent = process.env.PI_CODING_AGENT_DIR!;
  pi.on("before_agent_start", () => {
    const command = pi.getCommands().find(c => c.source === "extension" && c.name === "freehand");
    fs.appendFileSync(join(agent, "load.jsonl"), JSON.stringify({
      source: command?.sourceInfo.path, tools: pi.getActiveTools().sort(),
    }) + "\n");
  });
  const task = process.env.BENCH_TASK;
  const incidents = task === "incidents";
  const stress = !!process.env.BENCH_WINDOW;
  if (incidents) {
    const burst = process.env.BENCH_BURST === "1";
    if (burst) {
      // Pi normally truncates Bash output. Supply the benchmark's immutable copy
      // for this exact read only. Both arms receive the same synthetic text.
      let delivered = false;
      pi.on("tool_result", event => {
        if (delivered || event.isError || event.toolName !== "bash" || event.input.command !== "cat run-0.log") return;
        delivered = true;
        return { content: [{ type: "text", text: fs.readFileSync(join(agent, "burst.log"), "utf8") }] };
      });
    }
    let requests = 0;
    pi.on("before_provider_request", ({ payload }, ctx) => {
      if (++requests > (burst ? 7 : 40)) process.exit(72);
      const body = payload as { reasoning?: { effort?: string }; input?: unknown[] };
      const last = JSON.stringify(body.input?.at(-1) ?? null);
      const stage = last.match(/Freehand review: context usage reached (40|60)%/);
      fs.appendFileSync(join(agent, "requests.jsonl"), JSON.stringify({
        level: pi.getThinkingLevel(), effort: body.reasoning?.effort,
        review: last.includes("<freehand-target-review>"),
        ...(stress && { window: ctx.model?.contextWindow, stage: last.includes("Required review at 75%") ? 75 : Number(stage?.[1] ?? 0) }),
      }) + "\n");
    });
  }
  if (incidents || task === "multi" || task === "rota" || task === "recall") {
    let turn = 0;
    pi.on("agent_end", (_event, ctx) => {
      // Capture each intermediate deliverable before Pi accepts the next prompt.
      let report: string | null = null;
      try {
        const fd = fs.openSync(join(ctx.cwd, incidents || task === "multi" ? "report.csv" : "result.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (stat.isFile() && stat.size <= 4096) {
            const buf = Buffer.alloc(4097);
            report = buf.subarray(0, fs.readSync(fd, buf)).toString("utf8");
          }
        } finally { fs.closeSync(fd); }
      } catch (error) {
        if (!["ENOENT", "ELOOP", "EISDIR", "ENXIO", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      if (incidents && turn < Number(process.env.BENCH_LOGS)) {
        fs.renameSync(join(ctx.cwd, `run-${turn}.log`), join(agent, `log-${turn}`));
        if (stress && turn + 1 < Number(process.env.BENCH_LOGS)) {
          fs.copyFileSync(join(agent, `next-${turn + 1}`), join(ctx.cwd, `run-${turn + 1}.log`), fs.constants.COPYFILE_EXCL);
        }
      }
      if (++turn === 1 && task === "recall") {
        // Withdraw the reviewed source before the next request. Retain it for integrity grading.
        try { fs.renameSync(join(ctx.cwd, "ledger.txt"), join(agent, "ledger.txt")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      fs.appendFileSync(join(agent, "reports.jsonl"), JSON.stringify(report) + "\n");
    });
  }
}
