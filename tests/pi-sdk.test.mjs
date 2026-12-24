import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRepoState } from "../scripts/check-upstream.mjs";
import { stageVersions } from "../scripts/local-maintenance.mjs";
import { completion } from "../scripts/notify-maintenance.mjs";
import { checkCommands, validateReleaseChanges } from "../scripts/lib/check-scope.mjs";
import { nextPatch } from "../scripts/lib/files.mjs";
import { createCheckGate, protectedBaseline } from "../scripts/lib/local-checks.mjs";
import { activateHost, prepareHost } from "../scripts/lib/maintenance-host.mjs";
import { checkSdkLock, piPackages, planSdk, sdkVersion } from "../scripts/lib/pi-sdk.mjs";
import { releaseFixture } from "./helpers/package-release-fixture.mjs";
import root from "../package.json" with { type: "json" };
import lock from "../package-lock.json" with { type: "json" };

const latestVersion = nextPatch(sdkVersion(root));
const npm = Object.fromEntries(piPackages.map(name => [name, { latestStable: latestVersion }]));

test("all workspaces resolve one SDK; missing, split or regressing npm tags fail closed", () => {
  checkSdkLock(root, lock);
  assert.equal(loadRepoState(import.meta.dirname + "/..").manifest.monorepo.piVersionTested, sdkVersion(root));
  for (const { pkg } of loadRepoState(import.meta.dirname + "/..").workspaces) {
    for (const name of piPackages) assert.equal(pkg.devDependencies?.[name], undefined);
  }
  assert.throws(() => planSdk(root, {}), /inconsistent/);
  assert.throws(() => planSdk(root, { ...npm, [piPackages[0]]: { latestStable: sdkVersion(root) } }), /inconsistent/);
  assert.throws(() => planSdk(root, Object.fromEntries(piPackages.map(name => [name, { latestStable: "0.0.1" }]))), /拒绝降级/);
  const split = structuredClone(lock);
  split.packages[`packages/example/node_modules/${piPackages[0]}`] = { version: "1.0.0" };
  assert.throws(() => checkSdkLock(root, split), /single/);
});

test("SDK-only staging runs the full gate without selecting or publishing any extension", async t => {
  const f = releaseFixture(), scratch = mkdtempSync(join(tmpdir(), "pi-sdk-gate-"));
  t.after(() => { f.cleanup(); rmSync(scratch, { recursive: true, force: true }); });
  const baseCommit = f.commit(), state = loadRepoState(f.root);
  state.root = f.read("package.json");
  const plan = state.plan = { sdk: planSdk(state.root, npm), packagePlans: [], leanPlans: [], forkPlans: [] };
  const baseline = protectedBaseline(f.root, state.manifest, plan);
  const staged = await stageVersions({ work: f.root, state, scratch, execute: () => {
    const candidate = f.read("package.json"), resolved = f.read("package-lock.json");
    assert.equal(sdkVersion(candidate), latestVersion);
    assert.deepEqual(candidate.peerDependencies, state.root.peerDependencies);
    resolved.packages[""].devDependencies = candidate.devDependencies;
    for (const name of piPackages) resolved.packages[`node_modules/${name}`] = { version: latestVersion };
    f.write("package-lock.json", resolved);
    return { ok: true };
  } });
  assert.deepEqual(staged.releases, []);
  assert.equal(staged.manifest.monorepo.piVersionTested, latestVersion);
  assert.deepEqual(staged.manifest.packages, state.manifest.packages);
  const commands = [];
  const gate = createCheckGate({ repo: f.root, scratch, baseCommit, plan, baseline, ...staged, log() {},
    execute({ command, args }) { commands.push([command, args]); return { ok: true }; } });
  const checked = await gate.check();
  assert.equal(checked.sha, gate.verified());
  assert.deepEqual(commands, [["npm", ["run", "contracts"]], ...checkCommands({ full: true })]);
  assert.doesNotMatch(readFileSync(join(f.root, "maintenance/update-report.md"), "utf8"), /Release after/);
  const result = await completion({ status: "merged-after-ci", mergeSha: checked.sha, sdk: plan.sdk, packages: [] }, "success");
  assert.equal(result.title, "Pi SDK 已更新");
});

test("centralizing SDK dev pins does not exempt changes to runtime peers from release checks", t => {
  const f = releaseFixture(); t.after(f.cleanup);
  const path = "packages/pi-web-access-lean/package.json", pkg = f.read(path);
  pkg.devDependencies[piPackages[1]] = "1.0.0"; f.write(path, pkg);
  const base = f.commit();
  delete pkg.devDependencies[piPackages[1]]; f.write(path, pkg);
  validateReleaseChanges(f.root, base);
  pkg.peerDependencies[piPackages[1]] = ">=2"; f.write(path, pkg);
  assert.throws(() => validateReleaseChanges(f.root, base), /without a version bump/);
});

test("host activation retains the previous version on install or smoke failure", { skip: process.platform === "win32" }, async t => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pi-host-"));
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const source = join(import.meta.dirname, ".."), options = { source, verified: source, stateRoot, scratch: stateRoot };
  const first = await prepareHost({ ...options, execute: () => ({ ok: true }) });
  activateHost(stateRoot, first);
  for (const fail of ["npm", "node"]) {
    await assert.rejects(prepareHost({ ...options, execute: ({ command }) => ({ ok: command !== fail }) }), /previous host retained/);
    assert.equal(realpathSync(join(stateRoot, "hosts/current")), realpathSync(first));
  }
});
