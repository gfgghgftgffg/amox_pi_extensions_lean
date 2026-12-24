import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adapterWritable, assertRegularPath, fileInventory, jsonText, lfText, readJson } from "./files.mjs";
import { releaseSummaryBlock } from "./release-validation.mjs";
import { packageTag } from "./release-tags.mjs";
import { failureExcerpt, sandboxRun } from "./local-sandbox.mjs";
import { maintenancePackageIds, selectEntries } from "./package-selection.mjs";
import { checkCommands, loadCheckScope, rootToolTotalsRow } from "./check-scope.mjs";
import { assertForkPolicy } from "./fork-review.mjs";
import { gitReadHttpError } from "./remote-errors.mjs";

export const LOCAL_CHECKS = checkCommands({ full: true });
export function git(repo, args) {
  try {
    return execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args],
      { encoding: "utf8", timeout: 90_000, maxBuffer: 20_000_000,
        env: { PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin", HOME: process.env.HOME, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } }).trim();
  } catch (error) {
    // Never classify push/commit errors as permission to replay publication.
    if (args[0] === "clone") throw gitReadHttpError(error.stderr) ?? error;
    throw error;
  }
}
export function checkpoint(repo) {
  git(repo, ["add", "--all"]);
  if (git(repo, ["diff", "--cached", "--name-only"])) {
    git(repo, ["-c", "user.name=amox local maintenance", "-c", "user.email=maintenance@example.invalid", "commit", "--quiet", "-m", "maintenance: review and check upstream update"]);
  }
  return git(repo, ["rev-parse", "HEAD"]);
}
export function protectedBaseline(repo, manifest, plan) {
  return new Map(git(repo, ["ls-files", "-z"]).split("\0").filter(Boolean)
    .map((path) => [path, { text: readFileSync(assertRegularPath(repo, path), "utf8"), writable: adapterWritable(path, manifest, plan) }]));
}
export function validateLocalChanges(repo, manifest, baseline, generated, plan, migrations = new Map()) {
  const current = new Set(git(repo, ["ls-files", "-z"]).split("\0").filter(Boolean));
  for (const [path, original] of baseline) {
    if (!existsSync(join(repo, path))) throw new Error(`Deleted baseline file: ${path}`);
    const actual = readFileSync(assertRegularPath(repo, path), "utf8");
    if (manifest.packages.some(entry => entry.maintenanceMode === "selective-fork" && path === `${entry.path}/MAINTENANCE.md`)) assertForkPolicy(original.text, actual);
    if (generated.has(path)) {
      if (actual !== generated.get(path)) throw new Error(`Protected generated file changed: ${path}`);
    } else if (migrations.has(path)) {
      if (actual !== migrations.get(path).content) throw new Error(`Test changed outside migration: ${path}`);
      continue;
    } else if (!original.writable && actual !== original.text) throw new Error(`Protected file changed: ${path}`);
    if (/\/tests\//.test(path) && !lfText(actual).startsWith(lfText(original.text))) throw new Error(`Existing tests are append-only: ${path}`);
  }
  const untracked = git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  for (const path of [...current, ...untracked]) {
    if (!baseline.has(path) && !generated.has(path) && !adapterWritable(path, manifest, plan)) throw new Error(`Unexpected new file: ${path}`);
    assertRegularPath(repo, path);
  }
}
export function measureDocs(repo, manifest, packageIds = manifest.packages.map((entry) => entry.id)) {
  const snapshot = readJson(join(repo, "maintenance/tool-contracts.json"));
  let upstreamTotal = 0, leanTotal = 0;
  for (const entry of manifest.packages) {
    if (entry.maintenanceMode === "manual-fork" || entry.toolContract === false) continue;
    const lean = snapshot.lean[entry.packageName], upstream = snapshot.upstream[entry.upstreamPackage];
    upstreamTotal += upstream.totals.registeredProxyTokens; leanTotal += lean.totals.registeredProxyTokens;
    if (!packageIds.includes(entry.id)) continue;
    for (const file of ["README.md", "README.zh-CN.md"]) {
      const path = join(repo, entry.path, file);
      let text = readFileSync(path, "utf8");
      const visible = entry.modelVisibleMetrics === true;
      const chinese = file !== "README.md";
      const title = visible
        ? chinese ? "## 模型可见工具文本（字符代理）" : "## Model-visible tool text (character proxy)"
        : chinese ? "## 上下文占用（字符代理）" : "## Context footprint (character proxy)";
      const header = visible
        ? chinese ? "| 包 | 模型可见工具（字符代理） |" : "| Package | Model-visible tools (character proxy) |"
        : "| Package | Registered character proxy |";
      const note = visible
        ? chinese
          ? "只统计发给模型的工具声明；固定按 `ceil(字符数 / 4)` 估算，不是服务商计费 token。"
          : "Counts only tool declarations sent to the model. Fixed ceil(characters / 4); not provider billing tokens."
        : "Fixed ceil(characters / 4), not provider billing tokens.";
      const leanTokens = visible ? lean.totals.modelVisibleProxyTokens ?? lean.totals.registeredProxyTokens : lean.totals.registeredProxyTokens;
      const upstreamTokens = visible ? upstream.totals.modelVisibleProxyTokens ?? upstream.totals.registeredProxyTokens : upstream.totals.registeredProxyTokens;
      const section = `${title}\n\n<!-- amox-measurement:start -->\n${header}\n| --- | ---: |\n| ${entry.packageName} | ${leanTokens} |\n| ${entry.upstreamPackage} | ${upstreamTokens} |\n\n${note}\n<!-- amox-measurement:end -->\n\n`;
      const start = text.search(file === "README.md" ? /^## (Context|Token|Prompt|Measured|Registered|Model-visible).*$/mi : /^## (?:上下文占用|注册工具文本|模型可见工具文本).*$/m);
      const next = start < 0 ? -1 : text.indexOf("\n## ", start + 3);
      text = start < 0 ? `${text.trimEnd()}\n\n${section}` : text.slice(0, start) + section + (next < 0 ? "" : text.slice(next + 1));
      writeFileSync(path, text);
    }
  }
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const root = join(repo, file);
    if (existsSync(root)) {
      const counts = [upstreamTotal, leanTotal].map(total => total.toLocaleString("en-US"));
      const text = readFileSync(root, "utf8")
        .replace(/\*\*\d+(?:\.\d+)?%\*\*/, `**${((1 - leanTotal / upstreamTotal) * 100).toFixed(1)}%**`)
        .replace(rootToolTotalsRow, `$1| **${counts[0]}** | **${counts[1]}** |`);
      writeFileSync(root, text);
    }
  }
}

export function validateForkPort(repo, manifest, plan, baseline) {
  for (const fork of (plan?.forkPlans ?? []).filter(item => item.decision === "port")) {
    const entry = manifest.packages.find(item => item.id === fork.id);
    const sourcePaths = [...new Set([entry.entry, ...(entry.sourceFiles ?? [])])].map(file => `${entry.path}/${file}`);
    if (!sourcePaths.some(path => baseline.get(path)?.text !== readFileSync(assertRegularPath(repo, path), "utf8"))) throw new Error("Approved fork port has no implementation change; skip it instead of publishing a version-only update");
    const testsRoot = join(repo, entry.path, "tests");
    const regressions = existsSync(testsRoot) ? fileInventory(testsRoot).filter(path => path.endsWith(".test.mjs"))
      .map(path => `${entry.path}/tests/${path}`) : [];
    if (!regressions.some(path => !baseline.has(path) || baseline.get(path).text !== readFileSync(assertRegularPath(repo, path), "utf8"))) throw new Error("Fork port requires a focused regression test before publication");
  }
}

// The same candidate is checkpointed and executed every time. Failed checks
// return real logs to Pi; only this host-side gate can mark a commit publishable.
export function createCheckGate({ repo, scratch, manifest, plan, baseCommit, baseline, generated, log = console.log,
  execute = sandboxRun }) {
  let attempt = 0, verifiedSha;
  const failedPackages = new Set();
  const migrations = new Map();
  const validate = () => validateLocalChanges(repo, manifest, baseline, generated, plan, migrations);
  return {
    invalidate() { verifiedSha = undefined; },
    migrateTest(path, content, reason) {
      const original = baseline.get(path);
      const entry = manifest.packages.find(pkg => path.startsWith(pkg.path + "/tests/"));
      if (!original || !entry || !failedPackages.has(entry.id) || !plan.packagePlans.some(p => p.id === entry.id && p.versionChange === "bump")
        || !/^(?:[\w-]+\.test\.mjs|fixtures\/[\w-]+\.(?:mjs|ts))$/.test(path.slice(entry.path.length + "/tests/".length))) {
        throw new Error("Only existing tests and fixtures of an upgraded engine may migrate after a failed test run");
      }
      if (typeof reason !== "string" || reason.trim().length < 10 || reason.length > 500) throw new Error("Explain the upstream change and equivalent coverage in migrationReason");
      // Reject obvious removals early. Only a human can confirm semantic equivalence.
      const counts = text => {
        const totals = new Map();
        for (const [, name] of text.matchAll(/\b(test|it|describe|assert(?:\.\w+)?)\s*\(/g)) totals.set(name, (totals.get(name) ?? 0) + 1);
        return totals;
      };
      const remaining = counts(content);
      for (const [name, count] of counts(original.text)) {
        if ((remaining.get(name) ?? 0) < count) throw new Error("Keep existing test cases and assertion methods during migration");
      }
      const disabled = text => text.match(/\.(?:skip|todo|only)\s*\(|\b(?:skip|todo|only)\s*:\s*true/g)?.length ?? 0;
      if (!content.trim() || disabled(content) > disabled(original.text)) throw new Error("Test migration cannot disable tests");
      verifiedSha = undefined;
      migrations.set(path, { content, reason, packageId: entry.id });
    },
    verified() {
      if (!verifiedSha || git(repo, ["rev-parse", "HEAD"]) !== verifiedSha || git(repo, ["status", "--porcelain"])) throw new Error("No unchanged, locally verified candidate; no publication");
      validateLocalChanges(repo, manifest, baseline, generated, plan);
      return verifiedSha;
    },
    async check(summary, signal) {
      verifiedSha = undefined;
      failedPackages.clear();
      const selected = maintenancePackageIds(plan);
      if (!selected.length && !plan.sdk?.changed) throw new Error("No package release is staged; nothing to publish");
      const packageIds = selected.length ? selectEntries(manifest.packages.filter((entry) => entry.maintenanceMode !== "manual-fork"), selected).map((entry) => entry.id) : [];
      const releases = manifest.packages.filter((entry) => packageIds.includes(entry.id))
        .map((entry) => ({ id: entry.id, package: entry.packageName, version: entry.version, tag: packageTag(entry.packageName, entry.version) }));
      const blocks = releases.map((release) => releaseSummaryBlock({ tag: release.tag, summary }));
      if (releases.length && !existsSync(join(repo, "maintenance/agent-review.md"))) throw new Error("Write the source review first");
      validateForkPort(repo, manifest, plan, baseline);
      validate();
      const logs = join(scratch, `checks-${++attempt}`); mkdirSync(logs, { recursive: true });
      const snapshot = join(scratch, "tool-contracts.json");
      writeFileSync(snapshot, readFileSync(join(repo, "maintenance/tool-contracts.json")));
      const captureScope = loadCheckScope(repo, baseCommit);
      if (plan.sdk?.changed && !captureScope.full) throw new Error("Pi SDK upgrades require full verification");
      const captureArgs = captureScope.full ? ["run", "contracts"] : ["run", "contracts", "--", "--packages", captureScope.packageIds.join(",")];
      const capture = await execute({ repo, scratch, command: "npm", args: captureArgs, signal,
        writable: [[snapshot, "/workspace/maintenance/tool-contracts.json"]], logPath: join(logs, "contracts.log") });
      if (!capture.ok) return { ok: false, output: `Contract capture failed:\n${capture.output.slice(-45000)}` };
      writeFileSync(join(repo, "maintenance/tool-contracts.json"), readFileSync(snapshot));
      generated.set("maintenance/tool-contracts.json", readFileSync(snapshot, "utf8"));
      // leanCommit moves only after the exact source comparison has been offered
      // to the reviewing Pi; merging still requires exact-head three-platform CI.
      for (const lean of plan.leanPlans.filter((item) => item.changed)) manifest.packages.find((entry) => entry.id === lean.id).leanCommit = lean.remoteHead;
      writeFileSync(join(repo, "maintenance/manifest.json"), jsonText(manifest));
      generated.set("maintenance/manifest.json", jsonText(manifest));
      measureDocs(repo, manifest, plan.sdk?.changed ? undefined : packageIds);
      const sdkNote = plan.sdk?.changed ? `Pi SDK: ${plan.sdk.currentVersion} -> ${plan.sdk.latestVersion} (full verification)\n` : "";
      const report = `# Local upstream maintenance\n\nBase: ${baseCommit}\n${sdkNote}${releases.map((release) => `Release after verified merge: ${release.tag}`).join("\n")}\n\n${blocks.join("\n\n")}\n\n${releases.length ? "Source review: [agent-review.md](agent-review.md)." : "SDK-only update. No extension release."}\n\nThe local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.\n`;
      writeFileSync(join(repo, "maintenance/update-report.md"), report); generated.set("maintenance/update-report.md", report);
      validate();
      const sha = checkpoint(repo);
      const scope = loadCheckScope(repo, baseCommit);
      log(`Verification scope: ${JSON.stringify(scope)}`);
      for (const [command, args] of checkCommands(scope)) {
        log(`Local check ${attempt}: ${command} ${args.join(" ")}`);
        const checked = await execute({ repo, scratch, command, args, signal,
          logPath: join(logs, `${command}-${args.join("-").replaceAll("/", "_")}.log`) });
        if (!checked.ok && !checked.timedOut && args[0] === "scripts/check-selected.mjs") {
          for (const failure of checked.output.split(/^\s*not ok \d+/m).slice(1)) {
            const location = failure.match(/^\s*location: ['"]\/workspace\/(packages\/[\w-]+)\/tests\//m)?.[1];
            const entry = manifest.packages.find(pkg => pkg.path === location);
            if (entry) failedPackages.add(entry.id);
          }
        }
        if (!checked.ok) return { ok: false, output: `FAILED ${command} ${args.join(" ")} (exit ${checked.status}, timeout ${checked.timedOut}):\n${failureExcerpt(checked.output)}` };
      }
      if (git(repo, ["rev-parse", "HEAD"]) !== sha || git(repo, ["status", "--porcelain"])) throw new Error("Checks changed the candidate");
      validate();
      if (migrations.size) {
        const packageId = [...new Set([...migrations.values()].map(item => item.packageId))].join("、");
        const reason = [...migrations].map(([path, item]) => path + " — " + item.reason).join("\n");
        return { ok: true, sha, output: "Checks passed. Baseline test migration requires review before publication.",
          review: { packageId, files: [...migrations.keys()], decision: "请复核基线测试迁移是否保留原有覆盖。", reason, sha } };
      }
      verifiedSha = sha;
      log(`All local checks passed for ${sha}`);
      return { ok: true, sha, output: `All local checks passed for ${sha}. Stop editing. Remote three-platform CI and fixed-host merge acceptance are still required.` };
    },
  };
}
