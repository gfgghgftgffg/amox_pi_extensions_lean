import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createLocalTools } from "../scripts/lib/local-pi.mjs";
import { retryIsDue, runWithServerRetries } from "../scripts/lib/maintenance-retries.mjs";
import { RemoteHttpError } from "../scripts/lib/remote-errors.mjs";
import { completion } from "../scripts/notify-maintenance.mjs";

const packages = JSON.parse(readFileSync(new URL("../maintenance/manifest.json", import.meta.url))).packages;
const goal = "pi-goal-x-lean", subagents = "pi-subagents-lean";
const question = packageId => ({ packageId, decision: "是否继续支持旧版参数？",
  reason: "新版接口移除了旧参数，直接升级会破坏现有调用。", files: ["packages/" + packageId + "/MAINTENANCE.md"] });
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "amox-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function write(root, path) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), "{}\n");
}

test("ask_owner accepts only selected packages and their own listed evidence, and pauses the entire batch", async t => {
  const repo = fixture(t), context = fixture(t);
  for (const entry of packages) write(repo, question(entry.id).files[0]);
  const plan = { packagePlans: [{ id: goal, versionChange: "bump" }], leanPlans: [{ id: subagents, changed: true }],
    forkPlans: [{ id: "amox-pi-sync", changed: true, decision: "ask" }] };
  let invalidated = 0, recorded;
  const tools = createLocalTools({ repo, context, manifest: { packages }, plan, baseline: new Map(),
    gate: { invalidate() { invalidated++; } }, onOwnerDecision(value) { recorded = value; } });
  const call = (name, args) => tools.find(tool => tool.name === name).execute("id", args);
  for (const id of ["amox-pi-sync", "amox-high-level", "rpiv-todo-lean", "unknown"]) {
    await assert.rejects(call("ask_owner", question(id)), /selected fork or staged package/);
  }
  for (const files of [[], question(goal).files, ["packages/pi-subagents-lean/missing.ts"]]) {
    await assert.rejects(call("ask_owner", { ...question(subagents), files }), /listed local files/);
  }
  await assert.rejects(call("ask_owner", { ...question(subagents), decision: " " }), /concrete reason/);
  assert.equal(invalidated, 0);
  assert.equal((await call("ask_owner", question(subagents))).terminate, true);
  await assert.rejects(call("ask_owner", question(goal)), /paused/);
  await assert.rejects(call("write", { path: question(goal).files[0], content: "rewrite" }), /paused/);
  await assert.rejects(call("check", {}), /paused/);
  assert.equal(invalidated, 1);
  assert.deepEqual(recorded, question(subagents));
  assert.equal(plan.forkPlans[0].decision, "ask");
  const notice = await completion({ status: "owner-decision-required", ownerDecision: recorded,
    forkReviews: [{ id: "amox-pi-sync", decision: "ask", from: "1.0.0", to: "1.1.0" }] }, "success");
  assert.ok(notice.reason.includes(recorded.decision));
  assert.match(notice.reason, /另有 sync/);
  assert.doesNotMatch(notice.reason, /不影响其它包/);
});

test("the latest owner pause protects its workspace even without a failed check or PR", async t => {
  const { pruneOldRuns } = await import("../scripts/local-maintenance.mjs");
  const stateRoot = fixture(t), runDir = join(stateRoot, "run-paused");
  mkdirSync(runDir);
  writeFileSync(join(stateRoot, "last-run.json"), JSON.stringify({ status: "owner-decision-required", runDir }));
  assert.equal(pruneOldRuns(stateRoot, { maxAgeMs: 0, log() {} }), 0);
  assert.ok(existsSync(runDir));
});

// Only replace the host's external boundaries. Use real staging, tools, status,
// retry policy and notification formatting without invoking Git, npm or a model.
export const boundaries = { createLocalTools };
async function offlineHost(t, id) {
  const url = new URL("../scripts/local-maintenance.mjs?offline=" + id, import.meta.url).href;
  const mocks = new Map([
    ["./check-upstream.mjs", "upstreamPlan"], ["./lib/upstream-sources.mjs", "collectSources"],
    ["./lib/local-checks.mjs", "checkpoint, createCheckGate, git, protectedBaseline, validateLocalChanges"],
    ["./lib/local-sandbox.mjs", "sandboxRun"], ["./lib/github-maintenance.mjs", "githubClient, loadPublishToken"],
    ["./lib/local-pi.mjs", "createLocalTools, loadModelConfig, openLocalPi"],
  ]);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL !== url || !mocks.has(specifier)) return next(specifier, context);
    const source = `import { boundaries } from "${import.meta.url}"; export const { ${mocks.get(specifier)} } = boundaries; // ${id}`;
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
  } });
  t.after(() => hooks.deregister());
  return import(url);
}

for (const id of [goal, subagents]) test(id + " pauses after failed checks without further publication or server retry", async t => {
  const stateRoot = fixture(t), afterCI = id === subagents, entry = packages.find(item => item.id === id);
  const events = [], sha = "a".repeat(40), pr = "https://github.com/gfgghgftgffg/amox_pi_extensions_lean/pull/123";
  let verified = false, prompts = 0;
  Object.assign(boundaries, {
    git() { return sha; }, checkpoint() {}, protectedBaseline: () => new Map(), validateLocalChanges() {},
    upstreamPlan(work) {
      for (const path of [question(id).files[0], "maintenance/manifest.json", "package-lock.json"]) write(work, path);
      return { manifest: { packages: [entry] }, workspaces: [{ id, packageJsonPath: entry.path + "/package.json", pkg: { version: entry.version } }],
        plan: { status: "update", warnings: [], packagePlans: [{ id, versionChange: "bump", dependencyChanges: [] }], leanPlans: [], forkPlans: [] } };
    },
    collectSources({ outDir }) {
      for (const rev of ["before", "after"]) write(outDir, "context/" + id + "/upstream-" + rev + "/index.ts");
    },
    sandboxRun: () => ({ ok: true }), loadModelConfig() {}, loadPublishToken() {},
    githubClient: () => ({ pending() {}, publish() { events.push("publish"); return { number: 123, html_url: pr }; },
      waitForCI() { events.push("CI"); return { ok: false, feedback: "compatibility failure" }; }, mergeVerified() { events.push("merge"); } }),
    createCheckGate: () => ({ invalidate() { verified = false; }, verified() { assert.ok(verified); return sha; },
      check() { verified = afterCI && prompts === 1; return { ok: verified, output: verified ? "passed" : "failed" }; } }),
    openLocalPi: ({ tools }) => ({ dispose() {}, async prompt(brief) {
      prompts++; assert.match(brief, /ask_owner/);
      const call = (name, args) => tools.find(tool => tool.name === name).execute("id", args);
      await call("read", { scope: "repo", path: question(id).files[0] });
      for (const rev of ["before", "after"]) await call("read", { scope: "upstream", path: id + "/upstream-" + rev + "/index.ts" });
      const result = await call("check", { summary: "- Keep existing calls compatible with the new dependency." });
      if (result.terminate) return;
      assert.ok(result.isError);
      await call("ask_owner", question(id));
      if (!afterCI) throw new RemoteHttpError("late provider failure", { httpStatus: 503, phase: "model" });
    } }),
  });
  const { maintain, pruneOldRuns } = await offlineHost(t, id);
  const log = () => {};
  await runWithServerRetries({ stateRoot, mode: "daily", log, run: ({ attemptId }) => maintain({ stateRoot, attemptId, log }) });
  const state = JSON.parse(readFileSync(join(stateRoot, "last-run.json")));
  assert.equal(state.status, "owner-decision-required");
  assert.deepEqual(state.ownerDecision, question(id));
  assert.equal(state.repairPending, true);
  assert.equal(state.publicationStarted, afterCI);
  assert.deepEqual(events, afterCI ? ["publish", "CI"] : []);
  assert.equal(state.retry.status, "complete");
  assert.equal(retryIsDue(stateRoot, Date.now() + 86400000), false);
  assert.equal(pruneOldRuns(stateRoot, { maxAgeMs: 0, log }), 0);
  assert.ok(existsSync(join(state.runDir, "repo", entry.path)));
  assert.deepEqual(JSON.parse(readFileSync(join(state.runDir, "owner-decision.json"))).ownerDecision, question(id));
  const notice = await completion(state, "success");
  assert.equal(notice.needsDecision, true);
  assert.equal(notice.link, afterCI ? pr : undefined);
  for (const part of [id, question(id).decision, question(id).reason, ...question(id).files, "未发布", "本地验收未通过", afterCI ? "CI 未通过" : "未推送"]) assert.ok(notice.reason.includes(part));
  assert.doesNotMatch(notice.reason, /sync|移植|发布成功/);
});
