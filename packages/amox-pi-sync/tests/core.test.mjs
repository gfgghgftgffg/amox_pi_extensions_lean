import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { defaultPaths, createConfig, loadConfig, saveConfig, validatePath, selectOrphanSessions, SyncService } = await jiti.import("../core.ts");

async function fixture(t, handler) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "amox-sync-core-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = defaultPaths(path.join(root, "agent"));
  await fs.mkdir(paths.agentDir, { recursive: true });
  const config = createConfig("git@example.org:private/sync.git", paths);
  const calls = [];
  const exec = async (raw, cwd, timeoutMs) => {
    const args = [...raw];
    while (args[0] === "-c") args.splice(0, 2);
    calls.push({ args, raw, cwd, timeoutMs });
    const custom = await handler?.(args, cwd);
    if (custom) return custom;
    if (args[0] === "clone") await fs.mkdir(path.join(config.repoDir, ".git"), { recursive: true });
    if (args[0] === "remote") return { stdout: config.repoUrl + "\n", stderr: "", code: 0 };
    if (args[0] === "rev-parse") return { stdout: "", stderr: "no upstream", code: 1 };
    return { stdout: "", stderr: "", code: 0 };
  };
  const service = new SyncService(config, paths, exec);
  const write = async (root, rel, data) => { const file = path.join(root, rel); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); return file; };
  return { root, paths, config, calls, service, write, exec };
}
test("defaultPaths honors PI_CODING_AGENT_DIR and explicit paths take precedence", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "amox-sync-env-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = path.join(root, "isolated-agent");
  const paths = defaultPaths();
  assert.equal(paths.agentDir, path.resolve(process.env.PI_CODING_AGENT_DIR));
  assert.equal(paths.configFile, path.join(paths.agentDir, "amox-pi-sync.json"));
  assert.equal(paths.backupDir, path.join(paths.agentDir, "amox-pi-sync-backups"));
  const config = createConfig("git@example.org:private/sync.git");
  assert.equal(config.repoDir, path.join(paths.agentDir, "amox-pi-sync-repo"));
  await saveConfig(config);
  assert.deepEqual(await loadConfig(), config);
  const explicit = path.join(root, "explicit-agent");
  assert.equal(defaultPaths(explicit).agentDir, path.resolve(explicit));
});

test("configuration defaults, SSH validation, strict paths and ancestor overlaps", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.config.paths, ["sessions", "missions"]);
  assert.equal(f.config.mode, "manual");
  await assert.rejects(saveConfig({ ...f.config, bubbleColor: "invalid" }, f.paths), /Unsupported bubble colour/);
  assert.equal(await loadConfig(f.paths), null);
  await saveConfig(f.config, f.paths);
  assert.deepEqual(await loadConfig(f.paths), f.config);
  assert.equal(validatePath("themes\\blue"), "themes/blue");
  for (const p of ["", "../sessions", "/sessions", "C:\\sessions", "sessions/../auth.json", "sessions/.git/config", "missions/settings.json", "missions/.env.local", "auth.json", "credentials.json", "npm", "bin", "node_modules", "packages", "a/", "a//b", "a/CON", "a/foo.", "amox-pi-sync.json"]) assert.throws(() => validatePath(p), undefined, p);
  for (const url of ["https://example.org/a", "file:///a", "-evil", "git://example.org/a", "git@host:-evil", "ssh://host/a?x", "ssh://host/a#x", "ssh://user:pass@host/a"]) assert.throws(() => createConfig(url, f.paths), undefined, url);
  assert.equal(createConfig("ssh://git@example.org:2222/private/repo.git", f.paths).version, 1);
  assert.throws(() => new SyncService({ ...f.config, paths: ["sessions", "sessions/a"] }, f.paths, f.exec), /overlap/);
  assert.throws(() => new SyncService({ ...f.config, repoDir: path.join(f.paths.agentDir, "sessions", "repo") }, f.paths, f.exec), /overlap/);
  assert.throws(() => new SyncService({ ...f.config, paths: ["custom"], repoDir: path.join(f.paths.agentDir, "custom") }, f.paths, f.exec), /overlap/);
});
test("read-only legacy migration retains only allowed selected paths and modes", async t => {
  const f = await fixture(t);
  const legacy = { version: 1, repoUrl: f.config.repoUrl, autoMode: "full-auto", policy: { includedPaths: ["settings.json", "missions", "npm", "missions"] } };
  const file = await f.write(f.paths.agentDir, "pi-sync-suite.json", JSON.stringify(legacy));
  const before = await fs.readFile(file);
  const migrated = await loadConfig(f.paths);
  assert.deepEqual(migrated.paths, ["missions"]); assert.equal(migrated.mode, "auto");
  assert.deepEqual(await fs.readFile(file), before);
  await assert.rejects(fs.access(f.paths.configFile));
  assert.notEqual(migrated.repoDir, path.join(f.paths.agentDir, "sync-suite-repo"));
});
test("pull clones, ff-only, backup, remote-wins report, local-only preservation and binary bytes", async t => {
  const f = await fixture(t);
  await f.write(f.paths.agentDir, "sessions/same.jsonl", "local");
  await f.write(f.paths.agentDir, "sessions/local.jsonl", "keep");
  await f.write(f.paths.agentDir, "settings.json", "untouched");
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  const bytes = Buffer.from([0, 255, 128, 65]);
  await f.write(f.config.repoDir, "sessions/same.jsonl", bytes);
  const result = await f.service.pull();
  assert.match(result, /replaced 1/);
  const backupId = (await f.service.listBackups())[0].id;
  assert.deepEqual(await fs.readFile(path.join(f.paths.agentDir, "sessions/same.jsonl")), bytes);
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/local.jsonl"), "utf8"), "keep");
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "settings.json"), "utf8"), "untouched");
  assert.equal(await fs.readFile(path.join(f.paths.backupDir, backupId, "files/sessions/same.jsonl"), "utf8"), "local");
  assert.ok(f.calls.some(c => c.args.join(" ") === "fetch origin"));
  assert.ok(f.calls.some(c => c.args.join(" ") === "merge --ff-only @{u}"));
  assert.ok(!f.calls.some(c => c.args.join(" ") === "pull --ff-only origin"));
  assert.ok(!f.calls.some(c => c.args.includes("--force") || c.args.includes("--rebase")));
  assert.equal((await loadConfig(f.paths)).lastPullAt, f.config.lastPullAt);
});
test("active changed session blocks entire apply; unchanged active session allowed", async t => {
  const f = await fixture(t);
  await f.write(f.paths.agentDir, "sessions/active.jsonl", "local");
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "missions/a", "incoming");
  await f.write(f.config.repoDir, "sessions/active.jsonl", "remote");
  f.service.activeSessionFile = path.join(f.paths.agentDir, "sessions/active.jsonl");
  await assert.rejects(f.service.pull(), /Active session.*Switch/);
  await assert.rejects(fs.access(path.join(f.paths.agentDir, "missions/a")));
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/active.jsonl"), "utf8"), "local");
  await f.write(f.config.repoDir, "sessions/active.jsonl", "local");
  assert.match(await f.service.pull(), /Applied 1/);
});
test("restore backs up current state, keeps local-only and checks active session", async t => {
  const f = await fixture(t);
  await f.write(f.paths.agentDir, "sessions/a", "original");
  const backup = await f.service.backup();
  await f.write(f.paths.agentDir, "sessions/a", "changed");
  await f.write(f.paths.agentDir, "sessions/new", "keep");
  f.service.activeSessionFile = "sessions/a";
  await assert.rejects(f.service.restore(backup.id), /Active session/);
  f.service.activeSessionFile = undefined;
  const result = await f.service.restore(backup.id);
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/a"), "utf8"), "original");
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/new"), "utf8"), "keep");
  assert.match(result, /Applied 1/);
  const recovery = (await f.service.listBackups()).find(b => b.id !== backup.id);
  assert.equal(await fs.readFile(path.join(f.paths.backupDir, recovery.id, "files/sessions/a"), "utf8"), "changed");
  assert.equal((await f.service.listBackups()).length, 2);
  await assert.rejects(f.service.restore("../../bad"), /not found/);
});
test("push stages only explicit safe paths, raw sessions bypass scanner and retries pending push", async t => {
  const f = await fixture(t);
  await f.write(f.paths.agentDir, "sessions/a", "token=abcdefghijklmnop");
  await f.write(f.paths.agentDir, "missions/a", "normal");
  await f.service.push(); await f.service.push();
  assert.equal(f.calls.filter(c => c.args[0] === "clone").length, 1);
  assert.equal(f.calls.filter(c => c.args[0] === "push").length, 2);
  const added = f.calls.find(c => c.args.includes("add")).args;
  assert.deepEqual(added, ["--literal-pathspecs", "add", "--", "sessions/a", "missions/a"]);
  assert.ok(!f.calls.some(c => c.args.includes("-A")));
  await f.write(f.paths.agentDir, "missions/.env", "secret");
  await assert.rejects(f.service.push(), /Forbidden/);
  await fs.rm(path.join(f.paths.agentDir, "missions/.env"));
  await f.write(f.paths.agentDir, "missions/a", "token=abcdefghijklmnop");
  await assert.rejects(f.service.push(), /Secret-like/);
});
test("nested .git/settings/credentials are rejected before staging, including tracked files", async t => {
  for (const bad of ["sessions/.git/config", "missions/settings.json", "sessions/credentials.json"]) {
    const f = await fixture(t);
    await f.write(f.paths.agentDir, bad, "secret");
    await assert.rejects(f.service.push(), /Forbidden/);
    assert.ok(!f.calls.some(c => c.args.includes("add")));
  }
  const f = await fixture(t, args => args[0] === "ls-files" ? { stdout: "settings.json\0", stderr: "", code: 0 } : undefined);
  await assert.rejects(f.service.push(), /Forbidden/);
});
test("nested symlinks and destination symlinks are refused", async t => {
  const f = await fixture(t);
  const outside = await f.write(f.root, "outside/private.txt", "private");
  await fs.mkdir(path.join(f.paths.agentDir, "sessions"));
  const link = path.join(f.paths.agentDir, "sessions/link");
  const makeLink = () => fs.symlink(path.dirname(outside), link, process.platform === "win32" ? "junction" : "dir");
  await makeLink();
  await assert.rejects(f.service.push(), /symlink/);
  await fs.rm(link);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/link/private.txt", "remote");
  await makeLink();
  await assert.rejects(f.service.pull(), /symlink/);
  assert.equal(await fs.readFile(outside, "utf8"), "private");
});
test("exclusive busy and cross-instance filesystem lock reject without queuing, then release", async t => {
  let release; let entered;
  const ready = new Promise(r => { entered = r; });
  const wait = new Promise(r => { release = r; });
  const f = await fixture(t, async args => { if (args[0] === "clone") { entered(); await wait; } });
  const running = f.service.check(); await ready;
  await assert.rejects(f.service.backup(), /busy/);
  const second = new SyncService(f.config, f.paths, f.exec);
  await assert.rejects(second.backup(), /locked by another process/);
  release(); await running;
  assert.equal(f.service.status.busy, undefined);
  await second.backup();
  await assert.rejects(fs.access(`${f.paths.configFile}.lock`));
});
test("git failures retain actionable status, unlock, and never apply local data", async t => {
  const f = await fixture(t, args => args[0] === "fetch" ? { stdout: "", stderr: "network unavailable", code: 128 } : undefined);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/a", "remote");
  await f.write(f.paths.agentDir, "sessions/a", "local");
  await assert.rejects(f.service.pull(), /network unavailable.*Resolve repository conflicts/);
  assert.match(f.service.status.error, /network unavailable/);
  assert.equal(f.service.status.busy, undefined);
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/a"), "utf8"), "local");
  await f.service.backup();
});
test("fingerprints are stable and content-sensitive; doctor is offline and does not clone", async t => {
  const f = await fixture(t);
  await f.write(f.paths.agentDir, "sessions/a", Buffer.from([0, 255]));
  const first = await f.service.fingerprint(); assert.equal(await f.service.fingerprint(), first);
  await f.write(f.paths.agentDir, "sessions/a", Buffer.from([0, 254]));
  assert.notEqual(await f.service.fingerprint(), first);
  const checks = await f.service.doctor();
  assert.ok(checks.some(c => c.name === "repository" && !c.ok));
  assert.ok(!f.calls.some(c => ["clone", "fetch", "pull", "push"].includes(c.args[0])));
});
test("terminated Git transfers never record success or apply files", async t => {
  const f = await fixture(t, args => args[0] === "fetch" ? { stdout: "", stderr: "", code: 0, killed: true } : undefined);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/a", "remote");
  await f.write(f.paths.agentDir, "sessions/a", "local");
  await assert.rejects(f.service.pull(), /terminated before completion/);
  assert.equal(f.config.lastPullAt, undefined);
  assert.equal(f.service.status.busy, undefined);
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/a"), "utf8"), "local");
  await assert.rejects(f.service.check(), /terminated before completion/);
  assert.equal(f.service.status.checkedAt, undefined);
});
test("terminated push is not recorded as pushed", async t => {
  const f = await fixture(t, args => args[0] === "push" ? { stdout: "", stderr: "", code: 0, killed: true } : undefined);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.paths.agentDir, "sessions/a", "data");
  await assert.rejects(f.service.push(), /terminated before completion/);
  assert.equal(f.config.lastPushAt, undefined);
  assert.equal(f.service.status.busy, undefined);
  assert.equal(f.calls.filter(c => c.args[0] === "push").length, 1);
});
test("non-fast-forward push integrates remote history and retries once", async t => {
  let pushes = 0;
  const f = await fixture(t, args => {
    if (args[0] === "push") {
      pushes++;
      return pushes === 1 ? { stdout: "", stderr: "! [rejected] HEAD -> main (fetch first)", code: 1 } : undefined;
    }
    if (args[0] === "merge-base") return { stdout: "", stderr: "", code: 1 };
    if (args[0] === "merge") return { stdout: "", stderr: "", code: 0 };
  });
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.paths.agentDir, "sessions/a", "data");
  const result = await f.service.push();
  assert.equal(pushes, 2);
  assert.match(result, /Integrated remote history/);
  assert.deepEqual(f.calls.filter(c => c.args[0] === "merge").map(c => c.args), [["merge", "--no-edit", "@{u}"]]);
  assert.ok(f.config.lastPushAt);
  assert.ok(f.calls.every(c => !c.args.includes("--force")));
});
test("a conflicted push recovery aborts and records no push", async t => {
  let pushes = 0;
  const f = await fixture(t, args => {
    if (args[0] === "push") { pushes++; return { stdout: "", stderr: "! [rejected] HEAD -> main (fetch first)", code: 1 }; }
    if (args[0] === "merge-base") return { stdout: "", stderr: "", code: 1 };
    if (args[0] === "merge" && args[1] === "--no-edit") return { stdout: "", stderr: "CONFLICT", code: 1 };
  });
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.paths.agentDir, "sessions/a", "data");
  await assert.rejects(f.service.push(), /diverged.*not clean/);
  assert.equal(pushes, 1);
  assert.equal(f.config.lastPushAt, undefined);
  assert.equal(f.service.status.busy, undefined);
  assert.ok(f.calls.some(c => c.args.join(" ") === "merge --abort"));
});
test("pull with only local commits does not merge or rewrite history", async t => {
  const f = await fixture(t, args => {
    if (args[0] === "merge-base" && args[2] === "HEAD") return { stdout: "", stderr: "", code: 1 };
    if (args[0] === "merge-base" && args[2] === "@{u}") return { stdout: "", stderr: "", code: 0 };
  });
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/a", "local snapshot");
  await f.write(f.paths.agentDir, "sessions/a", "local snapshot");
  const result = await f.service.pull();
  assert.doesNotMatch(result, /Merged diverged/);
  assert.ok(!f.calls.some(c => c.args[0] === "merge"));
});
test("network Git operations use ten-minute timeouts while local Git stays bounded", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.paths.agentDir, "sessions/a", "data");
  await f.service.push();
  assert.equal(f.calls.find(c => c.args[0] === "push").timeoutMs, 600_000);
  assert.equal(f.calls.find(c => c.args.includes("add")).timeoutMs, 60_000);
  await f.service.pull();
  assert.equal(f.calls.find(c => c.args[0] === "fetch").timeoutMs, 600_000);
  assert.equal(f.calls.find(c => c.args[0] === "merge").timeoutMs, 60_000);
  const clone = await fixture(t, args => args[0] === "clone" ? { stdout: "", stderr: "", code: 0, killed: true } : undefined);
  await assert.rejects(clone.service.check(), /terminated before completion/);
  assert.equal(clone.calls.find(c => c.args[0] === "clone").timeoutMs, 600_000);
});
test("diverged pull performs a clean three-way merge and applies the merged snapshot", async t => {
  const f = await fixture(t, args => {
    if (args[0] === "merge-base") return { stdout: "", stderr: "", code: 1 };
    if (args[0] === "merge") return { stdout: "merged", stderr: "", code: 0 };
  });
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/remote", "remote");
  await f.write(f.paths.agentDir, "sessions/local", "local");
  const result = await f.service.pull();
  assert.match(result, /^Merged diverged snapshots cleanly\. Applied 1/);
  assert.deepEqual(f.calls.filter(c => c.args[0] === "merge").map(c => c.args), [["merge", "--no-edit", "@{u}"]]);
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/remote"), "utf8"), "remote");
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/local"), "utf8"), "local");
  assert.ok(f.config.lastPullAt);
});
test("a conflicted divergence aborts and never records a pull or applies files", async t => {
  const f = await fixture(t, args => {
    if (args[0] === "merge-base") return { stdout: "", stderr: "", code: 1 };
    if (args[0] === "merge" && args[1] === "--no-edit") return { stdout: "", stderr: "CONFLICT", code: 1 };
  });
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/remote", "remote");
  await f.write(f.paths.agentDir, "sessions/local", "local");
  await assert.rejects(f.service.pull(), /diverged.*not clean/);
  assert.equal(f.config.lastPullAt, undefined);
  assert.equal(f.service.status.busy, undefined);
  assert.ok(f.calls.some(c => c.args.join(" ") === "merge --abort"));
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/local"), "utf8"), "local");
  await assert.rejects(fs.access(path.join(f.paths.agentDir, "sessions/remote")));
});
test("repository-local attributes keep raw bytes free of line-ending conversion", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, ".git/info/attributes", "*.md text\n");
  await f.service.log();
  const file = path.join(f.config.repoDir, ".git/info/attributes");
  assert.equal(await fs.readFile(file, "utf8"), "*.md text\n* -text\n");
  await f.service.log();
  assert.equal(await fs.readFile(file, "utf8"), "*.md text\n* -text\n");
});
test("cleanup previews oldest excess and expired backups, never the newest retained ones", async t => {
  const f = await fixture(t);
  f.config.retention = { keepBackups: 2, maxAgeDays: 180 };
  const backups = [];
  for (const age of [1, 2, 3, 181]) {
    const backup = await f.service.backup();
    backup.createdAt = new Date(Date.now() - age * 86400000).toISOString();
    await fs.writeFile(path.join(f.paths.backupDir, backup.id, "manifest.json"), JSON.stringify(backup));
    backups.push(backup);
  }
  const plan = await f.service.planCleanup();
  assert.deepEqual(plan.map(b => b.id), backups.slice(2).map(b => b.id));
  assert.match(plan[0].reason, /exceeds/); assert.match(plan[1].reason, /older/);
  assert.equal((await f.service.listBackups()).length, 4, "preview must not delete");
  f.config.retention.keepBackups = 10;
  assert.deepEqual((await f.service.planCleanup()).map(b => b.id), [backups[3].id]);
});
test("manual cleanup deletes complete selected recovery points only and rejects escaping IDs", async t => {
  const f = await fixture(t);
  await f.write(f.paths.agentDir, "sessions/a", "current");
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  const first = await f.service.backup(); const second = await f.service.backup();
  assert.equal((await f.service.planCleanup()).length, 0);
  for (const bad of ["..", "../sessions", "../../repo", "/absolute", String.raw`a\b`, String.raw`C:\x`, "unknown"]) {
    await assert.rejects(f.service.applyCleanup([first.id, bad]), /Invalid|Unknown/);
    await fs.access(path.join(f.paths.backupDir, first.id, "manifest.json"));
  }
  await fs.mkdir(path.join(f.paths.backupDir, "incomplete"));
  await assert.rejects(f.service.applyCleanup(["incomplete"]), /Unknown or incomplete/);
  assert.equal(await f.service.applyCleanup([first.id, first.id]), 1);
  await assert.rejects(fs.access(path.join(f.paths.backupDir, first.id)));
  await fs.access(path.join(f.paths.backupDir, second.id, "files/sessions/a"));
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/a"), "utf8"), "current");
  await fs.access(path.join(f.config.repoDir, ".git/HEAD"));
});

test("check compares agent bytes with snapshot without changing a clean repository", async t => {
  const git = (cwd, args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const f = await fixture(t, (args, cwd) => {
    if (["ls-files", "rev-parse", "rev-list"].includes(args[0])) {
      const result = spawnSync("git", args, { cwd, encoding: "utf8" });
      return { stdout: result.stdout, stderr: result.stderr, code: result.status };
    }
  });
  await f.write(f.config.repoDir, "sessions/same", "same");
  await f.write(f.config.repoDir, "sessions/changed", "original");
  await f.write(f.config.repoDir, "sessions/remote", "remote-only");
  git(f.config.repoDir, ["init"]);
  git(f.config.repoDir, ["add", "--", "sessions"]);
  git(f.config.repoDir, ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "snapshot"]);
  const indexBefore = await fs.readFile(path.join(f.config.repoDir, ".git/index"));
  const headBefore = git(f.config.repoDir, ["rev-parse", "HEAD"]);
  await f.write(f.paths.agentDir, "sessions/same", "same");
  await f.write(f.paths.agentDir, "sessions/changed", "edited agent data");
  await f.write(f.paths.agentDir, "sessions/added", "new local file");
  assert.equal(git(f.config.repoDir, ["diff", "--stat"]), "");
  const result = await f.service.check();
  assert.equal(result.localChanges, "added/local-only: 1; changed: 1; remote-only: 1");
  assert.equal(result.remoteChanges, undefined, "no upstream is unknown, not zero");
  assert.ok(result.checkedAt);
  assert.equal(await fs.readFile(path.join(f.config.repoDir, "sessions/changed"), "utf8"), "original");
  await assert.rejects(fs.access(path.join(f.config.repoDir, "sessions/added")));
  assert.deepEqual(await fs.readFile(path.join(f.config.repoDir, ".git/index")), indexBefore);
  assert.equal(git(f.config.repoDir, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(git(f.config.repoDir, ["diff", "--stat"]), "");
  assert.equal(git(f.config.repoDir, ["ls-files", "--others", "--exclude-standard"]), "");
  await assert.rejects(fs.access(f.paths.backupDir));
  await assert.rejects(fs.access(f.paths.configFile));
});

test("check publishes checkedAt only after successful remote checks", async t => {
  let fail;
  const f = await fixture(t, args => {
    if (args[0] === fail) return { stdout: "", stderr: "offline", code: 128 };
    if (args[0] === "rev-parse") return { stdout: "upstream\n", stderr: "", code: 0 };
    if (args[0] === "rev-list") return { stdout: "3\n", stderr: "", code: 0 };
  });
  assert.equal((await f.service.check()).remoteChanges, 3);
  for (const command of ["fetch", "rev-list"]) {
    fail = command;
    await assert.rejects(f.service.check(), /offline/);
    assert.equal(f.service.status.checkedAt, undefined);
    assert.equal(f.service.status.remoteChanges, undefined);
  }
  for (const { raw } of f.calls) {
    assert.ok(raw.includes("credential.interactive=false"));
    assert.ok(raw.includes("core.eol=lf"));
    const nativeSsh = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "OpenSSH", "ssh.exe");
    const expectedSsh = process.platform === "win32" && existsSync(nativeSsh)
      ? `"${nativeSsh.replace(/\\/g, "/")}"` : "ssh";
    assert.ok(raw.includes(`core.sshCommand=${expectedSsh} -oBatchMode=yes -oConnectTimeout=10`));
  }
});

test("check scans both data trees and never stages forbidden or secret content", async t => {
  for (const where of ["agent", "repo"]) {
    const f = await fixture(t);
    await f.write(where === "agent" ? f.paths.agentDir : f.config.repoDir, "missions/a", "token=abcdefghijklmnop");
    if (where === "repo") await f.write(f.config.repoDir, ".git/HEAD", "mock");
    await assert.rejects(f.service.check(), /Secret-like/);
    assert.equal(f.service.status.checkedAt, undefined);
    assert.ok(!f.calls.some(c => c.args.includes("add")));
  }
});

test("fingerprint remains read-only during a push and across a held filesystem lock", async t => {
  let release; let entered;
  const ready = new Promise(r => { entered = r; });
  const wait = new Promise(r => { release = r; });
  const f = await fixture(t, async args => {
    if (args[0] === "push") { entered(); await wait; }
  });
  await f.write(f.paths.agentDir, "sessions/a", "data");
  f.service.status.error = "prior error";
  const prior = { ...f.service.status };
  const first = await f.service.fingerprint();
  assert.deepEqual(f.service.status, prior);
  await assert.rejects(fs.access(`${f.paths.configFile}.lock`));
  const running = f.service.push();
  await ready;
  try {
    const busyStatus = { ...f.service.status };
    const lockBefore = await fs.readFile(`${f.paths.configFile}.lock`);
    assert.equal(await f.service.fingerprint(), first);
    assert.deepEqual(f.service.status, busyStatus);
    const second = new SyncService(f.config, f.paths, f.exec);
    assert.equal(await second.fingerprint(), first);
    assert.deepEqual(second.status, {});
    assert.deepEqual(await fs.readFile(`${f.paths.configFile}.lock`), lockBefore);
    await f.write(f.paths.agentDir, "missions/.env", "forbidden");
    await assert.rejects(f.service.fingerprint(), /Forbidden/);
    assert.deepEqual(f.service.status, busyStatus, "polling errors must not overwrite operation status");
  } finally { release(); await running; }
});

test("push batches literal pathspecs within a Windows argument budget", async t => {
  const f = await fixture(t);
  const expected = [];
  for (let i = 0; i < 100; i++) {
    const file = `sessions/${String(i).padStart(3, "0")}-${"x".repeat(90)}`;
    expected.push(file);
    await f.write(f.paths.agentDir, file, "data");
  }
  await f.service.push();
  const batches = f.calls.filter(c => c.args.includes("add"));
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flatMap(c => c.args.slice(3)), expected);
  for (const { args } of batches) {
    assert.deepEqual(args.slice(0, 3), ["--literal-pathspecs", "add", "--"]);
    assert.ok(args.slice(3).reduce((total, file) => total + file.length * 2 + 3, 0) <= 6000);
  }
});

test("unchanged pulls do not create more recovery backups", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/a", "remote");
  await f.service.pull();
  assert.equal((await f.service.listBackups()).length, 0, "new files need no recovery backup");
  await f.write(f.config.repoDir, "sessions/a", "remote changed");
  await f.service.pull();
  const backups = await f.service.listBackups();
  assert.equal(backups.length, 1);
  assert.match(await f.service.pull(), /up to date/);
  assert.deepEqual(await f.service.listBackups(), backups);
  assert.match(await f.service.pull(), /up to date/);
  assert.deepEqual(await f.service.listBackups(), backups);
});

const OLD = () => new Date(Date.now() - 20 * 60_000);
async function writeSession(f, root, relative, parent, names) {
  const lines = [JSON.stringify({ type: "session", version: 3, id: "test", ...(parent ? { parentSession: parent } : {}) })];
  for (const name of names) lines.push(JSON.stringify({ type: "session_info", name }));
  const file = await f.write(root, relative, `${lines.join("\n")}\n`);
  await fs.utimes(file, OLD(), OLD());
  return file;
}
test("orphan selection cascades only from a missing or orphan parent and matches basenames", () => {
  const old = Date.now() - 20 * 60_000;
  const entries = [
    { path: "sessions/root.jsonl", name: "plain root", mtimeMs: old },
    { path: "sessions/live-child.jsonl", parentSession: "/old/home/.pi/agent/sessions/ROOT.jsonl", name: "tr_coding#aaaaaaa1", mtimeMs: old },
    { path: "sessions/orphan.jsonl", parentSession: "C:\\old\\sessions\\missing.jsonl", name: "general-purpose#bbbbbbb2", bytes: 12, mtimeMs: old },
    { path: "sessions/grandchild.jsonl", parentSession: "/current/sessions/orphan.jsonl", name: "tr_verify#ccccccc3", bytes: 8, mtimeMs: old },
    { path: "sessions/plain-fork.jsonl", parentSession: "/current/sessions/missing.jsonl", name: "my renamed fork", mtimeMs: old },
  ];
  const plan = selectOrphanSessions(entries, { now: Date.now() });
  assert.deepEqual(plan.candidates.map(item => item.path), ["sessions/grandchild.jsonl", "sessions/orphan.jsonl"]);
  assert.equal(plan.candidates.reduce((total, item) => total + item.bytes, 0), 20);
  assert.equal(plan.skipped, 0);
});
test("orphan selection skips recent files, protects the active session and ignores ambiguous basenames", () => {
  const old = Date.now() - 20 * 60_000;
  const entries = [
    { path: "sessions/recent.jsonl", parentSession: "/x/missing.jsonl", name: "tr_coding#aaaaaaa1", mtimeMs: Date.now() },
    { path: "sessions/active.jsonl", parentSession: "/x/missing.jsonl", name: "tr_coding#bbbbbbb2", mtimeMs: old },
    { path: "a/dup.jsonl", name: "plain", mtimeMs: old },
    { path: "b/dup.jsonl", name: "plain", mtimeMs: old },
    { path: "sessions/ambiguous.jsonl", parentSession: "/x/dup.jsonl", name: "tr_coding#ccccccc3", mtimeMs: old },
  ];
  const plan = selectOrphanSessions(entries, { activePath: "sessions/active.jsonl", now: Date.now() });
  assert.deepEqual(plan.candidates, []);
  assert.equal(plan.skipped, 1);
});
test("planPruneSessions reads the last session_info and reports recent candidates as skipped", async t => {
  const f = await fixture(t);
  await writeSession(f, f.paths.agentDir, "sessions/root.jsonl", undefined, ["root name"]);
  await writeSession(f, f.paths.agentDir, "sessions/orphan.jsonl", "/old/sessions/missing.jsonl", ["not a subagent", "tr_coding#abcd1234"]);
  await writeSession(f, f.paths.agentDir, "sessions/grandchild.jsonl", path.join(f.paths.agentDir, "sessions", "orphan.jsonl"), ["tr_general#deadbeef"]);
  const recent = await writeSession(f, f.paths.agentDir, "sessions/recent.jsonl", "/old/sessions/missing.jsonl", ["tr_search#12345678"]);
  await fs.utimes(recent, new Date(), new Date());
  const plan = await f.service.planPruneSessions();
  assert.deepEqual(plan.candidates.map(item => item.path), ["sessions/grandchild.jsonl", "sessions/orphan.jsonl"]);
  assert.equal(plan.skipped, 1);
  assert.equal(f.calls.length, 0, "preview must not touch Git");
});
test("prune protects duplicate basenames and children of unreadable parents across layouts", async t => {
  const f = await fixture(t);
  const dir = f.paths.agentDir;
  const root = await writeSession(f, dir, "sessions/--project--/root.jsonl", undefined, []);
  await writeSession(f, dir, "sessions/--project--/root-id/duplicate.jsonl", "/other/missing.jsonl", ["coding#abcd1234"]);
  const collision = await f.write(dir, "sessions/--project--/DUPLICATE.jsonl", "partial header");
  await writeSession(f, dir, "sessions/--project--/root-id/child-id/linked.jsonl", "/other/duplicate.jsonl", ["coding#abcd1235"]);
  await f.write(dir, "sessions/--project--/root-id/partial.jsonl", '{"type":"session"');
  await writeSession(f, dir, "sessions/--project--/flat-child.jsonl", "/other/partial.jsonl", ["coding#abcd1236"]);
  const linked = "sessions/--project--/root-id/tree-child.jsonl";
  await writeSession(f, dir, linked, "/other/root.jsonl", []);
  assert.deepEqual((await f.service.planPruneSessions()).candidates, []);
  assert.deepEqual((await f.service.planDeleteSessionTree(root)).candidates.map(c => c.path).sort(), [linked, "sessions/--project--/root.jsonl"].sort());
  await writeSession(f, dir, "sessions/--project--/root-id/duplicate.jsonl", "/other/root.jsonl", ["coding#abcd1234"]);
  await assert.rejects(f.service.planDeleteSessionTree(root), /Ambiguous session basename: duplicate\.jsonl/);
  await assert.rejects(f.service.planDeleteSessionTree(collision), /no readable header/);
  assert.equal(f.calls.length, 0);
});

test("literal backslashes in session filenames cannot alias per-parent paths", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const dir = f.paths.agentDir;
  const nested = await writeSession(f, dir, "sessions/--project--/root-id/child.jsonl", "/other/root.jsonl", []);
  const alias = await writeSession(f, dir, String.raw`sessions/--project--/root-id\child.jsonl`, "/other/missing.jsonl", ["coding#abcd1234"]);
  for (const action of [
    () => f.service.planDeleteSessionTree(alias),
    () => f.service.planDeleteSessionTree(nested),
    () => f.service.planPruneSessions(),
    () => f.service.push(),
    () => f.service.fingerprint(),
  ]) await assert.rejects(action(), /literal backslash/);
  await fs.access(nested);
  await fs.access(alias);
  assert.ok(!f.calls.some(call => call.args.includes("add")));
});

test("nested symlink directories cannot extend session cleanup outside managed paths", async t => {
  const f = await fixture(t);
  const parent = await writeSession(f, f.paths.agentDir, "sessions/--project--/root.jsonl", undefined, []);
  const outside = await writeSession(f, f.root, "custom/child.jsonl", "/other/root.jsonl", ["coding#abcd1234"]);
  const nestedDir = path.join(path.dirname(parent), "root-id");
  await fs.symlink(path.dirname(outside), nestedDir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.service.planDeleteSessionTree(parent), /symlink/);
  await assert.rejects(f.service.planPruneSessions(), /symlink/);
  await fs.access(outside);
  assert.equal(f.calls.length, 0);
});

test("prune validates all nested snapshot targets before removing the first target", async t => {
  const f = await fixture(t);
  const first = "sessions/a-orphan.jsonl";
  const nested = "sessions/z-parent-id/z-orphan.jsonl";
  for (const relative of [first, nested]) {
    await writeSession(f, f.paths.agentDir, relative, "/other/missing.jsonl", ["coding#abcd1234"]);
  }
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  const snapshot = await f.write(f.config.repoDir, first, "snapshot");
  const collision = await f.write(f.config.repoDir, `${nested}/nested-file`, "keep");
  await assert.rejects(f.service.pruneOrphanSessions(), /Not a regular file in snapshot/);
  assert.equal(await fs.readFile(snapshot, "utf8"), "snapshot");
  assert.equal(await fs.readFile(collision, "utf8"), "keep");
  await fs.access(path.join(f.paths.agentDir, first));
  await fs.access(path.join(f.paths.agentDir, nested));
  assert.ok(!f.calls.some(call => call.args[0] === "commit"));
});

test("prune removes snapshot copies first, commits the deletion and then removes local files", async t => {
  const f = await fixture(t);
  await writeSession(f, f.paths.agentDir, "sessions/orphan.jsonl", "/old/sessions/missing.jsonl", ["tr_coding#abcd1234"]);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/orphan.jsonl", "snapshot");
  f.config.syncedPaths = ["sessions/orphan.jsonl"];
  const result = await f.service.pruneOrphanSessions();
  assert.deepEqual(result, { removed: ["sessions/orphan.jsonl"], repoRemoved: 1, skipped: 0 });
  await assert.rejects(fs.access(path.join(f.config.repoDir, "sessions/orphan.jsonl")));
  await assert.rejects(fs.access(path.join(f.paths.agentDir, "sessions/orphan.jsonl")));
  assert.deepEqual(f.config.syncedPaths, []);
  const add = f.calls.find(call => call.args.includes("-A") && call.args.includes("sessions/orphan.jsonl"));
  assert.ok(add);
  assert.ok(f.calls.some(call => call.args[0] === "commit" && call.args.includes("amox-pi-sync: prune 1 orphan subagent session(s)")));
});
test("prune refuses staged repository changes without touching local files", async t => {
  const f = await fixture(t, args => args[0] === "diff" && args.includes("--cached") ? { stdout: "sessions/x\n", stderr: "", code: 0 } : undefined);
  await writeSession(f, f.paths.agentDir, "sessions/orphan.jsonl", "/old/sessions/missing.jsonl", ["tr_coding#abcd1234"]);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await assert.rejects(f.service.pruneOrphanSessions(), /staged changes/);
  await fs.access(path.join(f.paths.agentDir, "sessions/orphan.jsonl"));
});
test("push deletes only previously synced paths that are now missing locally", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/gone.jsonl", "old");
  await f.write(f.config.repoDir, "sessions/keep.jsonl", "keep");
  await f.write(f.paths.agentDir, "sessions/keep.jsonl", "keep");
  f.config.syncedPaths = ["sessions/gone.jsonl", "sessions/keep.jsonl"];
  await f.service.push();
  await assert.rejects(fs.access(path.join(f.config.repoDir, "sessions/gone.jsonl")));
  await fs.access(path.join(f.config.repoDir, "sessions/keep.jsonl"));
  assert.deepEqual(f.config.syncedPaths, ["sessions/keep.jsonl"]);
  assert.match(f.config.lastResult, /removed 1 locally deleted file/);
  assert.ok(f.calls.some(call => call.args.includes("-A") && call.args.includes("sessions/gone.jsonl")));
});
test("push without a baseline preserves snapshot-only files and establishes the baseline", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/remote-only.jsonl", "remote");
  await f.write(f.paths.agentDir, "sessions/local.jsonl", "local");
  await f.service.push();
  await fs.access(path.join(f.config.repoDir, "sessions/remote-only.jsonl"));
  assert.deepEqual(f.config.syncedPaths, ["sessions/local.jsonl"]);
});
test("pull deletes remotely deleted files and preserves local deletions pending push", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/local-gone.jsonl", "still remote");
  await f.write(f.config.repoDir, "sessions/keep.jsonl", "keep");
  await f.write(f.paths.agentDir, "sessions/remote-gone.jsonl", "delete me");
  await f.write(f.paths.agentDir, "sessions/keep.jsonl", "keep");
  f.config.syncedPaths = ["sessions/remote-gone.jsonl", "sessions/local-gone.jsonl", "sessions/keep.jsonl"];
  const result = await f.service.pull();
  assert.match(result, /deleted 1 remote-deleted file/);
  assert.match(result, /preserved 1 local deletion/);
  await assert.rejects(fs.access(path.join(f.paths.agentDir, "sessions/remote-gone.jsonl")));
  await assert.rejects(fs.access(path.join(f.paths.agentDir, "sessions/local-gone.jsonl")));
  await fs.access(path.join(f.paths.agentDir, "sessions/keep.jsonl"));
  assert.deepEqual(f.config.syncedPaths, ["sessions/keep.jsonl", "sessions/local-gone.jsonl"]);
  assert.equal((await f.service.listBackups()).length, 1);
});
test("pull refuses to delete the active session", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  const active = await f.write(f.paths.agentDir, "sessions/active.jsonl", "active");
  f.service.activeSessionFile = active;
  f.config.syncedPaths = ["sessions/active.jsonl"];
  await assert.rejects(f.service.pull(), /Active session cannot be deleted/);
  await fs.access(active);
  assert.deepEqual(f.config.syncedPaths, ["sessions/active.jsonl"]);
});
test("initializeBaseline seeds only local/snapshot intersection so a later local deletion propagates", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.paths.agentDir, "sessions/local.jsonl", "local only");
  await f.write(f.paths.agentDir, "sessions/both.jsonl", "local copy");
  await f.write(f.config.repoDir, "sessions/both.jsonl", "snapshot copy");
  await f.write(f.config.repoDir, "sessions/remote.jsonl", "remote only");
  assert.equal(await f.service.initializeBaseline(), true);
  assert.deepEqual(f.config.syncedPaths, ["sessions/both.jsonl"]);
  assert.equal(await f.service.initializeBaseline(), false);
  await fs.rm(path.join(f.paths.agentDir, "sessions/both.jsonl"));
  await f.service.push();
  await assert.rejects(fs.access(path.join(f.config.repoDir, "sessions/both.jsonl")));
  await fs.access(path.join(f.config.repoDir, "sessions/remote.jsonl"));
  await fs.access(path.join(f.config.repoDir, "sessions/local.jsonl"));
  assert.deepEqual(f.config.syncedPaths, ["sessions/local.jsonl"]);
});
test("pull backups contain only the local files being replaced or deleted", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.paths.agentDir, "sessions/replace.jsonl", "old replace");
  await f.write(f.paths.agentDir, "sessions/keep.jsonl", "keep");
  await f.write(f.paths.agentDir, "sessions/delete.jsonl", "old delete");
  await f.write(f.config.repoDir, "sessions/replace.jsonl", "new replace");
  await f.write(f.config.repoDir, "sessions/keep.jsonl", "keep");
  f.config.syncedPaths = ["sessions/replace.jsonl", "sessions/keep.jsonl", "sessions/delete.jsonl"];
  await f.service.pull();
  const [backup] = await f.service.listBackups();
  assert.deepEqual(backup.files, ["sessions/delete.jsonl", "sessions/replace.jsonl"]);
  assert.deepEqual(backup.includedPaths, ["sessions"]);
  assert.equal(await fs.readFile(path.join(f.paths.backupDir, backup.id, "files/sessions/replace.jsonl"), "utf8"), "old replace");
  assert.equal(await fs.readFile(path.join(f.paths.backupDir, backup.id, "files/sessions/delete.jsonl"), "utf8"), "old delete");
  await assert.rejects(fs.access(path.join(f.paths.backupDir, backup.id, "files/sessions/keep.jsonl")));
  assert.equal(await fs.readFile(path.join(f.paths.agentDir, "sessions/replace.jsonl"), "utf8"), "new replace");
  await assert.rejects(fs.access(path.join(f.paths.agentDir, "sessions/delete.jsonl")));
  await fs.access(path.join(f.paths.agentDir, "sessions/keep.jsonl"));
});
test("pull result summarizes large replaced file lists instead of listing every path", async t => {
  const f = await fixture(t);
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  for (let i = 0; i < 10; i++) {
    await f.write(f.paths.agentDir, `sessions/f${i}.jsonl`, `old ${i}`);
    await f.write(f.config.repoDir, `sessions/f${i}.jsonl`, `new ${i}`);
  }
  const result = await f.service.pull();
  assert.match(result, /replaced: sessions\/f0\.jsonl, sessions\/f1\.jsonl, sessions\/f2\.jsonl \(\+7 more\)/);
  assert.ok(!result.includes("sessions/f3.jsonl"));
});

test("targeted tree deletion includes recent renamed/manual forks, never unrelated orphans", async t => {
  const f = await fixture(t, async args => {
    if (args[0] === "commit") {
      await fs.access(path.join(f.paths.agentDir, "sessions/root.jsonl"));
      await assert.rejects(fs.access(path.join(f.config.repoDir, "sessions/root.jsonl")));
    }
  });
  const root = await writeSession(f, f.paths.agentDir, "sessions/root.jsonl", undefined, ["old", "renamed root"]);
  await writeSession(f, f.paths.agentDir, "sessions/sub/child.jsonl", "C:\\other\\ROOT.jsonl", ["manual fork"]);
  await writeSession(f, f.paths.agentDir, "sessions/grand.jsonl", "/other/child.jsonl", ["renamed"]);
  await writeSession(f, f.paths.agentDir, "sessions/orphan.jsonl", "/other/missing.jsonl", ["tr_coding#abcd1234"]);
  for (const relative of ["sessions/root.jsonl", "sessions/sub/child.jsonl", "sessions/grand.jsonl"]) {
    await fs.utimes(path.join(f.paths.agentDir, relative), new Date(), new Date());
  }
  await f.write(f.config.repoDir, ".git/HEAD", "mock");
  await f.write(f.config.repoDir, "sessions/root.jsonl", "snapshot");
  f.config.syncedPaths = ["sessions/root.jsonl", "sessions/grand.jsonl", "sessions/sub/child.jsonl", "sessions/orphan.jsonl"];
  f.service.activeSessionFile = root;
  const plan = await f.service.planDeleteSessionTree(root);
  const paths = plan.candidates.map(c => c.path);
  assert.deepEqual(paths, ["sessions/grand.jsonl", "sessions/root.jsonl", "sessions/sub/child.jsonl"]);
  assert.equal(plan.candidates[1].name, "renamed root");
  assert.ok(plan.candidates.every(c => c.bytes > 0));
  assert.equal(f.calls.length, 0);
  const next = new SyncService(f.config, f.paths, f.exec);
  next.activeSessionFile = "sessions/new-active.jsonl";
  const stages = [];
  assert.deepEqual(await next.deleteSessionTree(root, paths, stage => stages.push(stage)), { removed: paths, repoRemoved: 1, skipped: 0 });
  assert.deepEqual(stages, ["checking the session tree", "checking the Git snapshot", "committing the snapshot deletion", "deleting local session files", "saving sync state"]);
  await fs.access(path.join(f.paths.agentDir, "sessions/orphan.jsonl"));
  assert.deepEqual(f.config.syncedPaths, ["sessions/orphan.jsonl"]);
  await assert.rejects(f.service.planDeleteSessionTree(root), /missing/);
});

test("tree deletion rejects new descendants, missing members and mismatched selections", async t => {
  for (const change of ["new", "missing", "selection"]) {
    const f = await fixture(t);
    const root = await writeSession(f, f.paths.agentDir, "sessions/root.jsonl", undefined, []);
    const child = await writeSession(f, f.paths.agentDir, "sessions/child.jsonl", "/x/root.jsonl", []);
    await writeSession(f, f.paths.agentDir, "sessions/grand.jsonl", "/x/child.jsonl", []);
    const paths = (await f.service.planDeleteSessionTree(root)).candidates.map(c => c.path);
    if (change === "new") await writeSession(f, f.paths.agentDir, "sessions/new.jsonl", "/x/root.jsonl", []);
    if (change === "missing") await fs.rm(child);
    if (change === "selection") paths.pop();
    await assert.rejects(f.service.deleteSessionTree(root, paths), /changed|preview/);
    await fs.access(root);
    assert.equal(f.calls.length, 0);
  }
});

test("tree deletion rejects unsafe roots, active descendants, duplicates and held locks", async t => {
  const f = await fixture(t);
  const root = await writeSession(f, f.paths.agentDir, "sessions/root.jsonl", undefined, []);
  const child = await writeSession(f, f.paths.agentDir, "sessions/child.jsonl", "/x/root.jsonl", []);
  for (const bad of ["sessions/root.jsonl", path.join(f.root, "root.jsonl"), path.join(f.paths.agentDir, "missions/root.jsonl")]) {
    await assert.rejects(f.service.planDeleteSessionTree(bad), /absolute|managed/);
  }
  f.service.activeSessionFile = child;
  assert.equal((await f.service.planDeleteSessionTree(root)).candidates.length, 2);
  f.service.activeSessionFile = undefined;
  const duplicate = await writeSession(f, f.paths.agentDir, "sessions/sub/ROOT.jsonl", undefined, []);
  await assert.rejects(f.service.planDeleteSessionTree(root), /Ambiguous/);
  await fs.rm(duplicate);
  const paths = (await f.service.planDeleteSessionTree(root)).candidates.map(c => c.path);
  f.service.activeSessionFile = root;
  await assert.rejects(f.service.deleteSessionTree(root, paths), /Active session/);
  f.service.activeSessionFile = undefined;
  await fs.writeFile(`${f.paths.configFile}.lock`, JSON.stringify({ pid: process.pid, operation: "deleteSessionTree", createdAt: new Date().toISOString() }));
  await assert.rejects(f.service.deleteSessionTree(root, paths), /locked by another process/);
  await fs.rm(`${f.paths.configFile}.lock`);
  await fs.rm(child);
  await fs.symlink(root, child);
  await assert.rejects(f.service.planDeleteSessionTree(root), /symlink/);
  await fs.rm(child);
  await fs.mkdir(child);
  await assert.rejects(f.service.planDeleteSessionTree(child), /not a regular file/);
  f.config.paths = ["missions"];
  await assert.rejects(f.service.planDeleteSessionTree(root), /managed paths/);
});

test("tree deletion preserves local files on dirty repo and commit failures", async t => {
  for (const failure of ["diff", "status", "commit"]) {
    const f = await fixture(t, args => args[0] === failure
      ? { stdout: failure === "commit" ? "" : "dirty", stderr: "commit denied", code: failure === "commit" ? 1 : 0 } : undefined);
    const root = await writeSession(f, f.paths.agentDir, "sessions/root.jsonl", undefined, []);
    await f.write(f.config.repoDir, ".git/HEAD", "mock");
    await f.write(f.config.repoDir, "sessions/root.jsonl", "snapshot");
    const paths = (await f.service.planDeleteSessionTree(root)).candidates.map(c => c.path);
    await assert.rejects(f.service.deleteSessionTree(root, paths), /staged changes|uncommitted changes|commit denied/);
    await fs.access(root);
    assert.equal(f.config.syncedPaths, undefined);
    assert.equal(f.service.status.busy, undefined);
    await assert.rejects(fs.access(`${f.paths.configFile}.lock`));
  }
});

test("tree preview skips unrelated malformed files, falls back to path and tolerates internal edge changes", async t => {
  const f = await fixture(t);
  const root = await writeSession(f, f.paths.agentDir, "sessions/root.jsonl", undefined, []);
  await writeSession(f, f.paths.agentDir, "sessions/child.jsonl", "/x/root.jsonl", []);
  await writeSession(f, f.paths.agentDir, "sessions/grand.jsonl", "/x/child.jsonl", []);
  await f.write(f.paths.agentDir, "sessions/broken.jsonl", '{"unfinished":');
  const plan = await f.service.planDeleteSessionTree(root);
  assert.equal(plan.candidates.find(c => c.path === "sessions/root.jsonl").name, "sessions/root.jsonl");
  await writeSession(f, f.paths.agentDir, "sessions/grand.jsonl", "/x/root.jsonl", []);
  const next = new SyncService(f.config, f.paths, f.exec);
  const paths = plan.candidates.map(c => c.path);
  assert.deepEqual((await next.deleteSessionTree(root, paths)).removed, paths);
  await fs.access(path.join(f.paths.agentDir, "sessions/broken.jsonl"));
  await assert.rejects(next.planDeleteSessionTree(path.join(f.paths.agentDir, "sessions/broken.jsonl")), /no readable header/);
});

test("stale lock recovery takes over only a dead owner's file and clears it after the operation", async t => {
  const f = await fixture(t);
  const stopped = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(stopped.status, 0);
  const lockFile = `${f.paths.configFile}.lock`;
  await fs.writeFile(lockFile, JSON.stringify({ pid: stopped.pid, operation: "deleteSessionTree", createdAt: "2026-11-24T11:04:01.612Z" }));
  assert.equal(await f.service.run("deleteSessionTree", async () => "completed"), "completed");
  await assert.rejects(fs.access(lockFile));
  assert.deepEqual(await f.service.unlockStale(), { released: false, message: "No sync lock exists." });
});

test("live and malformed locks are never removed as stale", async t => {
  const f = await fixture(t);
  const lockFile = `${f.paths.configFile}.lock`;
  await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, operation: "deleteSessionTree", createdAt: new Date().toISOString() }));
  const live = await f.service.unlockStale();
  assert.equal(live.released, false); assert.match(live.message, /live process/);
  await fs.access(lockFile);
  await assert.rejects(f.service.run("deleteSessionTree", async () => "must not run"), /live process|locked by another process/);
  await fs.writeFile(lockFile, "not-json");
  await assert.rejects(f.service.unlockStale(), /Invalid sync lock metadata/);
  assert.equal(await fs.readFile(lockFile, "utf8"), "not-json");
});

test("stale-lock recovery races cannot delete a new owner's lock or run work concurrently", async t => {
  const f = await fixture(t);
  const stopped = spawnSync(process.execPath, ["-e", ""]); assert.equal(stopped.status, 0);
  const lockFile = `${f.paths.configFile}.lock`;
  await fs.writeFile(lockFile, JSON.stringify({ pid: stopped.pid, operation: "deleteSessionTree", createdAt: new Date().toISOString() }));
  const services = Array.from({ length: 6 }, () => new SyncService(f.config, f.paths, f.exec));
  let running = 0, maximum = 0;
  const results = await Promise.allSettled(services.map(service => service.run("check", async () => {
    running++; maximum = Math.max(maximum, running);
    await new Promise(resolve => setTimeout(resolve, 40)); running--;
  })));
  assert.ok(results.some(result => result.status === "fulfilled"));
  assert.equal(maximum, 1);
  assert.ok(results.every(result => result.status === "fulfilled" || /live process|locked by another process|changed during recovery|busy|being initialized|Invalid sync lock metadata/.test(result.reason.message)),
    results.map(result => result.status === "rejected" ? result.reason.message : result.status).join("\n"));
  await assert.rejects(fs.access(lockFile));
});

test("lock release failure is explicit and preserves the original operation error", async t => {
  const f = await fixture(t), lockFile = `${f.paths.configFile}.lock`;
  await assert.rejects(f.service.run("deleteSessionTree", async () => {
    await fs.unlink(lockFile); await fs.mkdir(lockFile);
    throw new Error("original operation failed");
  }), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /original operation failed/);
    assert.match(error.message, /Failed to release sync lock/);
    assert.equal(error.errors.length, 2);
    return true;
  });
  assert.equal(f.service.status.busy, undefined);
  assert.match(f.service.status.error, /Failed to release sync lock/);
});

test("deletion confirmation configuration validates, persists and retains legacy absence", async t => {
  const f = await fixture(t);
  assert.equal(f.config.confirmSessionDelete, true);
  for (const confirmSessionDelete of [false, true]) {
    const config = { ...f.config, confirmSessionDelete };
    await saveConfig(config, f.paths);
    assert.deepEqual(await loadConfig(f.paths), config);
  }
  await assert.rejects(saveConfig({ ...f.config, confirmSessionDelete: "false" }, f.paths), /confirmSessionDelete must be boolean/);
  const old = { ...f.config };
  delete old.confirmSessionDelete;
  await saveConfig(old, f.paths);
  assert.equal((await loadConfig(f.paths)).confirmSessionDelete, undefined);
});
