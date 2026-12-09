// Guardrails for the two remaining workflows; no model/candidate workflow.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = join(repoRoot, ".github/workflows");
const read = (path) => readFileSync(join(repoRoot, path), "utf8").replaceAll("\r\n", "\n");
const workflow = (name) => read(`.github/workflows/${name}`);
function job(text, name, next) {
  const start = text.indexOf(`\n  ${name}:\n`), end = next ? text.indexOf(`\n  ${next}:\n`, start + 1) : text.length;
  assert.ok(start > 0 && end > start, `missing ${name}`); return text.slice(start, end);
}
test("every action is SHA-pinned and checkouts never persist credentials", () => {
  for (const file of readdirSync(workflowsDir).filter((name) => name.endsWith(".yml"))) {
    const text = workflow(file);
    assert.doesNotMatch(text, /pull_request_target|workflow_run|workflow_call|uses: .*\/\.github\/workflows\//);
    for (const line of text.split("\n").filter((line) => /^\s*(?:-\s+)?uses:/.test(line))) {
      assert.match(line, /^\s*(?:-\s+)?uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/, `${file}: ${line}`);
    }
    for (const part of text.split(/uses: actions\/checkout@/).slice(1)) assert.match(part.split(/\n\s+- (?:uses|name|run|id):/)[0], /persist-credentials: false/);
  }
});
test("hidden release uploads stay scoped to validated archives", () => {
  const text = workflow("release.yml");
  assert.match(text, /path: \.release-assets\//);
  assert.match(text, /include-hidden-files: true/);
  assert.match(text, /retention-days: 7/);
  assert.doesNotMatch(workflow("test.yml"), /include-hidden-files: true/);
});
test("CI remains read-only, secret-free and verifies the exact candidate on all platforms", () => {
  const text = workflow("test.yml");
  for (const event of ["push", "pull_request", "workflow_dispatch"]) assert.match(text, new RegExp(`\\n {2}${event}:\\n`));
  assert.match(text, /permissions:\n {2}contents: read/); assert.doesNotMatch(text, /secrets\.|contents: write|id-token:/);
  assert.equal((text.match(/permissions:/g) || []).length, 1);
  assert.match(text, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  assert.match(text, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  assert.match(text, /name: all-platforms-pass/);
  for (const command of ["npm ci --ignore-scripts --no-audit --no-fund", "node scripts/check-changes.mjs check", "node scripts/check-changes.mjs contracts", "node scripts/check-changes.mjs production", "node scripts/audit-dependencies.mjs --output diagnostics/audit-all.json", "node scripts/audit-dependencies.mjs --omit=dev --output diagnostics/audit-production.json"]) assert.ok(text.includes(command));
  assert.match(text, /AMOX_CHECK_BASE: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.before \}\}/);
  assert.match(text, /fetch-depth: 0/);
  assert.doesNotMatch(text, /maintenance-pipeline|maintenance-candidate|adapted\.json|verified\.json/);
});
test("CI plans only pushes at the exact SHA, without dependencies or softened failures", () => {
  const plan = job(workflow("test.yml"), "plan", "check");
  assert.match(plan, /\n {4}if: github\.event_name == 'push'\n/);
  assert.match(plan, /runs-on: ubuntu-latest/);
  assert.match(plan, /should_release: \$\{\{ steps\.plan\.outputs\.should_release \}\}/);
  assert.match(plan, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(plan, /fetch-depth: 0/);
  assert.match(plan, /uses: actions\/setup-node@/);
  assert.match(plan, /node-version: "22\.22\.1"/);
  assert.match(plan, /- id: plan\n {8}env:\n {10}RELEASE_BEFORE_SHA: \$\{\{ github\.event\.before \}\}\n {8}run: node scripts\/release-plan\.mjs --run\n/);
  assert.doesNotMatch(plan, /npm (ci|install)|check-changes|continue-on-error|\|\| true|secrets\./);
});
test("CI runs PR/manual and ordinary push matrices, delegating only successful release plans", () => {
  const text = workflow("test.yml"), check = job(text, "check", "all-platforms"), aggregate = job(text, "all-platforms");
  const condition = (block) => {
    const match = block.match(/\n {4}if: >-\n([\s\S]*?)(?=\n {4}\S)/);
    assert.ok(match, "missing explicit job condition");
    return match[1].trim().replace(/\s+/g, " ");
  };
  // These full conditions protect skipped-plan PRs from needs' default success()
  // and reject failed/cancelled/missing push plans rather than returning green.
  const ready = "(github.event_name != 'push' && needs.plan.result == 'skipped') || (github.event_name == 'push' && needs.plan.result == 'success' && needs.plan.outputs.should_release == 'false')";
  assert.match(check, /\n {4}needs: plan\n/);
  assert.equal(condition(check), `\${{ always() && !cancelled() && (${ready}) }}`);
  assert.match(aggregate, /\n {4}needs: \[plan, check\]\n/);
  assert.equal(condition(aggregate), "${{ always() && !(github.event_name == 'push' && needs.plan.result == 'success' && needs.plan.outputs.should_release == 'true') }}");
  assert.ok(aggregate.includes(`test "\${{ ${ready} }}" = "true"`));
  assert.ok(aggregate.includes('test "${{ needs.check.result }}" = "success"'));
  assert.doesNotMatch(check + aggregate, /continue-on-error|\|\| true/);
});
test("both verification matrices suppress implicit audits and audit the lockfile only on Ubuntu", () => {
  for (const [file, name, next] of [["test.yml", "check", "all-platforms"], ["release.yml", "verify", "release"]]) {
    const matrix = job(workflow(file), name, next);
    assert.match(matrix, /npm ci --ignore-scripts --no-audit --no-fund/);
    const audits = matrix.split(/\n {6}- /).filter((step) => step.includes("node scripts/audit-dependencies.mjs"));
    assert.equal(audits.length, 2, `${file}: retain all and production reports`);
    for (const step of audits) assert.match(step, /\n {8}if: matrix\.os == 'ubuntu-latest'(?:\n|$)/);
    assert.match(audits[0], /--output diagnostics\/audit-all\.json/);
    assert.match(audits[1], /--omit=dev --output diagnostics\/audit-production\.json/);
  }
  assert.match(workflow("test.yml"), /if: always\(\)[\s\S]*name: ci-diagnostics-\$\{\{ matrix\.os \}\}[\s\S]*path: diagnostics\//);
});
test("reviewed version bumps auto-release with isolated GitHub-write and npm-OIDC jobs", () => {
  const text = workflow("release.yml");
  assert.doesNotMatch(text, /npm audit --audit-level=high|npm audit --omit=dev --audit-level=high/);
  assert.match(workflow("test.yml"), /node scripts\/audit-dependencies\.mjs --output diagnostics\/audit-all\.json/);
  assert.match(workflow("test.yml"), /node scripts\/audit-dependencies\.mjs --omit=dev --output diagnostics\/audit-production\.json/);
  assert.match(text, /node scripts\/audit-dependencies\.mjs --output diagnostics\/audit-all\.json/);
  assert.match(text, /node scripts\/audit-dependencies\.mjs --omit=dev --output diagnostics\/audit-production\.json/);
  assert.match(text, /\n {2}push:\n {4}branches: \[main\]/); assert.match(text, /\n {2}workflow_dispatch:\n/);
  assert.doesNotMatch(text, /\n {2}(?:pull_request|schedule):\n/);
  assert.match(text, /concurrency:\n {2}group: release\n {2}cancel-in-progress: false/);
  const plan = job(text, "plan", "verify"), verify = job(text, "verify", "release"), release = job(text, "release", "npm"), npm = job(text, "npm");
  assert.match(text, /^name: Release\n/); // npm trusted publisher is bound to release.yml.
  assert.match(text, /permissions:\n {2}contents: read/);
  assert.equal((text.match(/contents: write/g) || []).length, 1);
  assert.equal((text.match(/permissions:/g) || []).length, 3);
  assert.match(plan, /release-plan\.mjs --run/); assert.match(plan, /fetch-depth: 0/);
  assert.match(plan, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(plan, /RELEASE_BEFORE_SHA: \$\{\{ github\.event\.before \}\}/);
  assert.match(plan, /releases: \$\{\{ steps\.plan\.outputs\.releases \}\}/);
  assert.doesNotMatch(text, /outputs\.tag\b/, "releases are per package, not one repository tag");
  assert.match(verify, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(verify, /AMOX_CHECK_BASE: \$\{\{ needs\.plan\.outputs\.base_sha \}\}/);
  assert.match(verify, /needs\.plan\.outputs\.should_release == 'true'/);
  assert.match(verify, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  assert.match(verify, /create-release\.mjs --verify-only/); assert.match(verify, /release-assets\.mjs --build/);
  for (const block of [verify, release, npm]) assert.match(block, /RELEASES: \$\{\{ needs\.plan\.outputs\.releases \}\}/);
  assert.doesNotMatch(verify, /secrets\./);
  assert.match(release, /environment: release/); assert.match(release, /contents: write/);
  assert.match(release, /ref: \$\{\{ github\.sha \}\}/); assert.match(release, /create-release\.mjs --assets-dir/);
  assert.doesNotMatch(release, /npm (ci|install|run|publish)|id-token:/);
  assert.match(npm, /needs: \[plan, verify, release\]/);
  assert.match(npm, /runs-on: ubuntu-latest/); assert.match(npm, /environment: release/);
  assert.match(npm, /contents: read/); assert.doesNotMatch(npm, /contents: write|secrets\./);
  assert.match(npm, /id-token: write/); assert.equal((text.match(/id-token: write/g) || []).length, 1);
  assert.match(npm, /ref: \$\{\{ github\.sha \}\}/); assert.match(npm, /EXPECTED_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(npm, /node-version: "22\.22\.1"/); assert.match(npm, /package-manager-cache: false/);
  assert.match(npm, /npm install --global --ignore-scripts --registry=https:\/\/registry\.npmjs\.org\/ npm@11\.15\.0/);
  assert.match(npm, /name: release-assets/); assert.match(npm, /publish-npm\.mjs --assets-dir \.release-assets --publish/);
  assert.doesNotMatch(npm, /npm (ci|run|publish)|npm install --(?:prefix|workspace)/);
  assert.doesNotMatch(text, /PUBLISH_NPM|NPM_TOKEN|NODE_AUTH_TOKEN|publish-packages/);
});
test("retired maintenance workflows, artifacts, probes and dispatcher are removed", () => {
  assert.deepEqual(readdirSync(workflowsDir).filter((name) => name.endsWith(".yml")).sort(), ["release.yml", "test.yml"]);
  for (const file of [".github/dependabot.yml", "scripts/dispatch-workflows.mjs", "scripts/automate-maintenance.mjs", "scripts/validate-candidate.mjs", "scripts/lib/adapted-candidate.mjs", "scripts/publish-packages.mjs"]) assert.ok(!existsSync(join(repoRoot, file)));
  for (const file of readdirSync(workflowsDir)) assert.doesNotMatch(workflow(file), /\n {2}schedule:|cron:|MAINTENANCE_API_KEY|model_probe_only/);
});
test("public docs describe local Pi, reviewed npm publication and independent installation", () => {
  const readme = read("README.zh-CN.md"), english = read("README.md"), maintenance = read("docs/maintenance.md"), scheduler = read("docs/local-scheduler.md");
  assert.match(english, /\[简体中文\]\(README\.zh-CN\.md\)/);
  assert.match(readme, /\[English\]\(README\.md\)/);
  for (const doc of [english, readme]) {
    assert.match(doc, /docs\/maintenance\.md/);
    assert.match(doc, /docs\/local-scheduler\.md/);
    assert.match(doc, /pi update --extensions/);
  }
  assert.match(english, /docs\/npm-publishing\.md/);
  assert.match(readme, /docs\/npm-publishing\.zh-CN\.md/);
  assert.match(scheduler, /没有上游更新.*跳过模型/);
  assert.match(scheduler, /02:23 UTC（北京时间 10:23）/);
  assert.match(scheduler, /普通扩展用户不需要部署此服务/);
  assert.match(maintenance, /Release notes 复用本地 Pi/);
  assert.match(maintenance, /CI 和 Release 不调用模型/);
  for (const file of ["docs/npm-publishing.md", "docs/npm-publishing.zh-CN.md"]) {
    const guide = read(file); assert.match(guide, /release\.yml/); assert.match(guide, /Re-run failed jobs/);
    assert.match(guide, /^## (?:First publication|首次发布)/m);
    assert.match(guide, /--fetch-retries=0/); assert.match(guide, /npm publish/); assert.match(guide, /2 (days|天)/);
    assert.doesNotMatch(guide, /npm login|npm whoami|Use npm account|使用 npm 账号|Confirm the account/);
  }
  for (const doc of [readme, english]) assert.doesNotMatch(doc, /sub2api\.amox\.cc|gpt-6\.1-sol|MAINTENANCE_API_KEY|dispatch-workflows/);
  assert.match(maintenance, /最小改动/); assert.match(maintenance, /Approve workflows to run/);
  assert.match(maintenance, /不是操作系统级沙箱/); assert.match(scheduler, /bubblewrap/);
  assert.match(maintenance, /README 只描述当前/); assert.match(read("maintenance/daily-update.md"), /更新现有段落，不追加逐版本升级历史/);
  assert.match(scheduler, /同一.*候选/); assert.match(scheduler, /固定主机自动合并/);
  assert.match(maintenance, /再按 head SHA 发送一次请求/);
  for (const entry of JSON.parse(read("maintenance/manifest.json")).packages) {
    for (const doc of [english, readme]) {
      assert.ok(doc.includes(`pi install npm:${entry.packageName}`));
      assert.doesNotMatch(doc, /source[- ]preview|源码预览|freehand-host|amox-freehand-preview/);
    }
    assert.ok(english.includes(`node scripts/install-extension.mjs ${entry.id}`));
    assert.ok(readme.includes(`node scripts/install-extension.mjs ${entry.id}`));
    assert.ok(readme.includes(`${entry.path}/README.zh-CN.md`));
    for (const file of ["README.md", "README.zh-CN.md"]) {
      const doc = read(`${entry.path}/${file}`); assert.doesNotMatch(doc, /pi install git:|phase 1/);
      assert.ok(doc.includes(`node scripts/install-extension.mjs ${entry.id}`));
      assert.ok(doc.includes(`pi install npm:${entry.packageName}`));
      assert.ok(doc.includes("pi update --extensions"));
      assert.doesNotMatch(doc, /source[- ]preview|源码预览|freehand-host|amox-freehand-preview/);
      assert.doesNotMatch(doc, /git clone[^\n]*--branch/);
      if (entry.id === "amox-pi-freehand") assert.match(doc, /git clone https:\/\/github\.com\/gfgghgftgffg\/amox_pi_extensions_lean\.git/);
      assert.doesNotMatch(doc, /^#{1,6} .*?(?:reviewed upgrade|previous upgrade|lean-author review|upgrade history|change ?log|release notes|本次审查|历史审查|作者审查|已审核升级|升级历史|更新日志)/im);
      assert.match(doc, /\[MAINTENANCE\.md\]\(MAINTENANCE\.md\)/);
    }
  }
});
test("publication docs describe availability checks and first-publication setup without release snapshots", () => {
  const english = read("README.md"), chinese = read("README.zh-CN.md");
  const npmEnglish = read("docs/npm-publishing.md"), npmChinese = read("docs/npm-publishing.zh-CN.md");
  assert.match(npmEnglish, /eight independent extension packages/);
  assert.match(npmEnglish, /^## First publication \(Freehand example\)$/m);
  assert.match(npmEnglish, /corresponding Release's npm job and public npm metadata for package availability/);
  assert.match(npmEnglish, /each new package needs a separate connection after its first publication/);
  assert.match(npmEnglish, /OIDC publisher rejects a missing npm package identity before any uploads/);
  assert.match(npmEnglish, /skip does not exercise OIDC trust/);
  assert.match(npmChinese, /八个独立扩展包/);
  assert.match(npmChinese, /^## 首次发布（以 Freehand 为例）$/m);
  assert.match(npmChinese, /实际可用性以对应 Release 的 npm job 和公共 npm 元数据为准/);
  assert.match(npmChinese, /每个新包按下节完成首发后，单独配置自己的连接/);
  assert.match(npmChinese, /OIDC 发布脚本在任何上传前都会拒绝 registry 中不存在的包/);
  assert.match(npmChinese, /跳过不代表已验证 OIDC 信任/);
  for (const doc of [npmEnglish, npmChinese]) {
    for (const entry of JSON.parse(read("maintenance/manifest.json")).packages) assert.ok(doc.includes(entry.packageName));
    assert.match(doc, /npm publish "\$ARCHIVE" --access public --tag latest --ignore-scripts --fetch-retries=0 --registry=https:\/\/registry\.npmjs\.org\//);
    assert.match(doc, /dist\.integrity/);
    const intro = doc.split("\n## ")[0];
    assert.doesNotMatch(intro, /\b\d+\.\d+\.\d+\b|not yet on npm|尚未上架/);
    assert.doesNotMatch(doc, /amox-pi-sync` (?:package is not published yet|尚未发布)/);
    assert.doesNotMatch(doc, /freehand-host|GitHub branch|GitHub 分支分发|preview is distributed|预览版通过/);
  }
  for (const doc of [npmEnglish, npmChinese]) assert.match(doc, /OIDC/);
  for (const doc of [english, chinese, npmEnglish, npmChinese]) {
    assert.doesNotMatch(doc, /before npm delivery is available|sources once available|npm 才可用于安装|三个包可用后|initial release or a retry|首次或重试发布/);
  }
  assert.match(npmEnglish, /publication does not update personal installations/);
  assert.match(npmChinese, /发布不更新个人安装/);
  for (const doc of [npmEnglish, npmChinese]) assert.match(doc, /Re-run failed jobs/);
  assert.match(workflow("release.yml"), /Unreleased package tag <package>@X\.Y\.Z/);
  assert.doesNotMatch(workflow("release.yml"), /Initial\/retry manual release/);
  for (const entry of JSON.parse(read("maintenance/manifest.json")).packages) {
    const doc = read(`${entry.path}/MAINTENANCE.md`);
    if (entry.id === "pi-goal-x-lean") {
      assert.match(doc, /does not copy the engine/);
      assert.match(doc, /exact npm tarballs with SHA-512 integrity/);
    } else if (entry.id === "pi-task-router-lean") {
      assert.match(doc, /bundled `routing.toml` is the default configuration/);
      assert.match(doc, /test:pi-native/);
    } else if (entry.upstreamPackage) {
      assert.match(doc, /不代表当前 CI\/发布结果或现行审批要求/);
      assert.match(doc, /对比 manifest 中当前固定版本\/revision 与目标源码/);
    }
    assert.doesNotMatch(doc, /当前候选开发\/测试依赖|当前暂存候选/);
  }
});
test("README and maintainer docs keep local links and anchors valid", () => {
  const documents = ["README.md", "README.zh-CN.md", ...readdirSync(join(repoRoot, "docs")).filter((file) => file.endsWith(".md")).map((file) => `docs/${file}`)];
  for (const file of documents) for (const [, href] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
    if (/^[a-z]+:\/\//i.test(href)) continue;
    const [target, anchor] = href.split("#"), path = target ? resolve(repoRoot, dirname(file), decodeURIComponent(target)) : join(repoRoot, file);
    assert.ok(existsSync(path), `${file}: missing ${href}`);
    if (anchor) {
      const headings = readFileSync(path, "utf8").split(/\r?\n/).filter((line) => /^#+ /.test(line))
        .map((line) => line.replace(/^#+ /, "").trim().toLowerCase().replace(/ /g, "-"));
      assert.ok(headings.includes(decodeURIComponent(anchor)), `${file}: missing ${href}`);
    }
  }
});
test("official registry and fixed lockfile download surface remain enforced", () => {
  assert.equal(read(".npmrc").trim(), "registry=https://registry.npmjs.org/"); assert.match(read(".gitattributes"), /\* text=auto eol=lf/);
  for (const record of Object.values(JSON.parse(read("package-lock.json")).packages)) if (record.resolved?.startsWith("http")) assert.ok(record.resolved.startsWith("https://registry.npmjs.org/"), record.resolved);
});
test("one daily local Pi entry point has locking and bounded execution, not dispatch", () => {
  const pkg = JSON.parse(read("package.json")); assert.equal(pkg.scripts["maintenance:local"], "node scripts/local-maintenance.mjs --run");
  const runner = read("scripts/local-maintenance.mjs"); assert.match(runner, /flock/); assert.match(runner, /120m/); assert.match(runner, /gate\.verified\(\)/);
  assert.doesNotMatch(runner, /workflow_run_id|workflow_dispatch|--force/);
  assert.match(runner, /api\.mergeVerified/); assert.match(runner, /gate\.verified\(\) !== sha/);
  const publisher = read("scripts/lib/github-maintenance.mjs");
  assert.match(publisher, /draft: false/); assert.match(publisher, /method: "PUT", body: \{ sha, merge_method: "merge" \}/);
  assert.match(publisher, /once: true, pullNumber: pull\.number/);
  assert.match(read("scripts/lib/local-pi.mjs"), /SessionManager\.inMemory/);
  assert.match(read("scripts/systemd/amox-pi-actions.timer"), /OnCalendar=\*-\*-\* 02:23:00 UTC/);
  assert.match(read("scripts/systemd/amox-pi-actions.service"), /local-maintenance\.mjs --run/);
  assert.doesNotMatch(read("scripts/systemd/amox-pi-actions.service"), /EnvironmentFile|Restart=always/);
});
