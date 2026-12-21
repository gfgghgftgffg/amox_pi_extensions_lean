import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createJiti } from "jiti";
import { resolveHostModulePath } from "./lib/isolated-pi-session.mjs";

const usage = `node scripts/freehand-replay.mjs [--leaf ID] [--model provider/id --rates input,read,write,output] FILE_OR_DIR ...
Read Pi session JSONL locally. Default: last appended branch per file. Rates: USD per million tokens.
No model calls. Output is JSON; null means unavailable or no break-even.`;

function* sessions(path) {
  const stat = lstatSync(path);
  if (stat.isFile()) yield resolve(path);
  else if (stat.isDirectory()) {
    for (const dirent of readdirSync(path, { withFileTypes: true })) {
      if (dirent.isDirectory() || (dirent.isFile() && dirent.name.endsWith(".jsonl"))) yield* sessions(join(path, dirent.name));
    }
  } else throw new Error("Expected a regular file or directory");
}

// SessionManager.open can repair a file on disk. Parse strictly and follow parent
// IDs ourselves: a missing parent, cycle or unknown leaf must not silently fall back.
function branchOf(path, leaf) {
  const [header, ...entries] = readFileSync(path, "utf8").split("\n").filter(line => line.trim()).map(JSON.parse);
  if (header?.type !== "session") throw new Error("Not a session");
  const parents = new Map();
  for (const e of entries) {
    if (!e || typeof e.id !== "string" || !e.id || typeof e.type !== "string" || parents.has(e.id) ||
        (e.parentId !== null && !parents.has(e.parentId))) throw new Error("Invalid session tree");
    parents.set(e.id, e);
  }
  if (leaf !== undefined && !parents.has(leaf)) throw new Error("Unknown leaf");
  const branch = [];
  for (let e = leaf === undefined ? entries.at(-1) : parents.get(leaf); e; e = parents.get(e.parentId)) branch.push(e);
  return branch.reverse();
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean" }, leaf: { type: "string" }, model: { type: "string" }, rates: { type: "string" },
  } });
  if (values.help) return console.log(usage);
  if (!positionals.length) throw new Error(usage);
  const files = [...new Set(positionals.flatMap(path => [...sessions(path)]))];
  if (!files.length || (values.leaf !== undefined && files.length !== 1)) throw new Error(usage);
  const source = new URL("../packages/amox-pi-freehand/replay.ts", import.meta.url);
  const host = resolveHostModulePath({ requireFrom: source.href });
  const jiti = createJiti(import.meta.url, { alias: {
    "@earendil-works/pi-coding-agent": host,
    "@earendil-works/pi-ai": resolve(dirname(host), "../../pi-ai/dist/index.js"),
  } });
  const { replayBranch, parseReplayRates } = await jiti.import(source.href);
  const override = values.rates === undefined && values.model === undefined ? undefined : parseReplayRates(values.model, values.rates);
  const reports = [];
  for (const [index, file] of files.entries()) {
    try {
      reports.push({ file: index + 1, ...replayBranch(branchOf(file, values.leaf), override) });
    } catch {
      // Syntax errors may quote private session text. Keep diagnostics content-free.
      console.error(`File ${index + 1}: unreadable or invalid Pi session/branch`);
      process.exitCode = 1;
    }
  }
  if (override && !reports.some(r => r.usage.some(u => u.source === "override"))) {
    console.error("No successful response matched --model; no rates applied");
    process.exitCode = 1;
  }
  const edits = reports.flatMap(r => r.edits);
  const sum = field => edits.reduce((n, e) => n === null || e[field] === null ? null : n + e[field], 0);
  console.log(JSON.stringify({ sessions: reports.length, windows: edits.length,
    readSavingsUSD: sum("readSavingsUSD"), rewritePremiumUSD: sum("rewritePremiumUSD"), estimatedNetUSD: sum("netUSD"), reports }, null, 2));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
