import { copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson } from "./files.mjs";
import { sandboxRun } from "./local-sandbox.mjs";
import { checkSdkLock, sdkVersion } from "./pi-sdk.mjs";

// The service runs from hosts/current, never from a writable candidate. Only
// refresh npm dependencies; changing trusted host scripts remains an owner action.
export async function prepareHost({ source, verified, stateRoot, scratch, execute = sandboxRun }) {
  const root = readJson(join(verified, "package.json"));
  checkSdkLock(root, readJson(join(verified, "package-lock.json")));
  const version = sdkVersion(root);
  const hosts = join(stateRoot, "hosts");
  mkdirSync(hosts, { recursive: true, mode: 0o700 });
  const host = mkdtempSync(join(hosts, `pi-${version}-`));
  try {
    for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(verified, file), join(host, file));
    cpSync(join(source, "scripts"), join(host, "scripts"), { recursive: true, filter: path => basename(path) !== "__pycache__" });
    mkdirSync(join(host, "maintenance"));
    copyFileSync(join(source, "maintenance/daily-update.md"), join(host, "maintenance/daily-update.md"));
    copyFileSync(join(source, ".npmrc"), join(host, ".npmrc"));
    const modules = join(host, "node_modules");
    mkdirSync(modules);
    const install = await execute({ repo: host, scratch, command: "npm", args: ["ci", "--workspaces=false", "--ignore-scripts", "--no-audit", "--no-fund"],
      writable: [[modules, "/workspace/node_modules"]], logPath: join(scratch, "host-install.log") });
    if (!install.ok) throw new Error("Maintenance SDK install failed; previous host retained");
    const smoke = await execute({ repo: host, scratch, network: false, command: "node", args: ["--input-type=module", "-e",
      `import './scripts/local-maintenance.mjs'; import './scripts/lib/local-pi.mjs'; import { VERSION } from '@earendil-works/pi-coding-agent'; if (VERSION !== '${version}') process.exit(1);`],
      logPath: join(scratch, "host-smoke.log") });
    if (!smoke.ok) throw new Error("Maintenance SDK smoke check failed; previous host retained");
    return host;
  } catch (error) { rmSync(host, { recursive: true, force: true }); throw error; }
}

export function activateHost(stateRoot, host, previous) {
  const current = join(stateRoot, "hosts/current");
  if (previous && realpathSync(current) !== previous) throw new Error("Maintenance deployment changed; refusing to replace it");
  const link = `${host}.next`;
  symlinkSync(basename(host), link, "dir");
  renameSync(link, current);
}
