import { compareExactStableVersions, isExactStableVersion } from "./semver.mjs";

export const piPackages = ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui"].map(name => `@earendil-works/${name}`);

export function sdkVersion(root) {
  const version = root.devDependencies?.[piPackages[0]];
  if (!isExactStableVersion(version) || piPackages.some(name => root.devDependencies[name] !== version)) {
    throw new Error("Root Pi SDK dependencies must share one exact stable version");
  }
  return version;
}

export function planSdk(root, npm) {
  const currentVersion = sdkVersion(root), latestVersion = npm[piPackages[0]]?.latestStable;
  if (!isExactStableVersion(latestVersion) || piPackages.some(name => npm[name]?.latestStable !== latestVersion)) {
    throw new Error("Missing or inconsistent Pi SDK latest tags; wait for a complete stable release");
  }
  if (compareExactStableVersions(latestVersion, currentVersion) < 0) throw new Error("Pi SDK 拒绝降级");
  return { currentVersion, latestVersion, changed: currentVersion !== latestVersion };
}

export function checkSdkLock(root, lock) {
  const version = sdkVersion(root);
  if (sdkVersion(lock.packages[""]) !== version) throw new Error("Pi SDK lockfile pin mismatch");
  for (const name of piPackages) {
    const path = `node_modules/${name}`;
    if (lock.packages[path]?.version !== version || Object.keys(lock.packages).some(key => key.endsWith(`/${path}`))) {
      throw new Error(`Expected a single ${name}@${version} in the root lockfile`);
    }
  }
}
