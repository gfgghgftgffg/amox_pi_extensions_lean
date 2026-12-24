#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { githubClient, loadPublishToken } from "./lib/github-maintenance.mjs";
import { validServerFailure } from "./lib/remote-errors.mjs";
import { MAX_SERVER_RETRIES, RETRY_DELAY_MS } from "./lib/maintenance-retries.mjs";

const repo = "gfgghgftgffg/amox_pi_extensions_lean";
const safeLink = value => typeof value === "string" && new RegExp(`^https://github\\.com/${repo}/(?:pull/\\d+|actions/runs/\\d+)$`).test(value) ? value : undefined;
function privateText(path) {
  if (!statSync(path).isFile() || (statSync(path).mode & 0o077)) throw new Error("Notification files must be private (600)");
  return readFileSync(path, "utf8");
}
export function loadConfig(path) {
  const config = JSON.parse(privateText(path));
  if (config.transport === "hermes") {
    if (typeof config.container !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(config.container)) throw new Error("Invalid Hermes container name");
    if (!Array.isArray(config.targets) || config.targets.length === 0 || config.targets.length > 4
      || config.targets.some((target) => typeof target !== "string" || !/^(?:weixin|qqbot|telegram|discord|slack|signal|whatsapp)(?::[-\w@.#+]+)?$/.test(target))) {
      throw new Error("Invalid Hermes notification target");
    }
    return { ...config, targets: [...new Set(config.targets)] };
  }
  const url = new URL(config.server);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
    || !/^[-_A-Za-z0-9]{1,64}$/.test(config.topic) || !isAbsolute(config.tokenFile)) throw new Error("Invalid notification configuration");
  return { ...config, server: url.href.replace(/\/?$/, "/") };
}
async function baseCompletion(state, serviceResult, { api, now = Date.now, wait = delay, timeoutMs = 90 * 60000 } = {}) {
  const retry = state.retry;
  const knownServerFailure = state.status === "failed" && validServerFailure(state.failure);
  if (knownServerFailure && state.publicationStarted === false && state.repairPending === false && !state.pr && !state.mergeSha
    && ["success", "exit-code"].includes(serviceResult) && retry?.status === "scheduled"
    && Number.isInteger(retry.count) && retry.count >= 0 && retry.count < MAX_SERVER_RETRIES
    && retry.limit === MAX_SERVER_RETRIES && Number.isFinite(Date.parse(retry.dueAt))) {
    const due = new Date(retry.dueAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
    return { title: "等待重试", pending: true, reason: `HTTP ${state.failure.httpStatus}；等待 ${RETRY_DELAY_MS / 3600000} 小时，计划于北京时间 ${due} 执行第 ${retry.count + 1}/${MAX_SERVER_RETRIES} 次重试` };
  }
  if (knownServerFailure && retry?.status === "exhausted" && retry.count === MAX_SERVER_RETRIES && retry.limit === MAX_SERVER_RETRIES) {
    return { title: "重试耗尽", reason: `HTTP ${state.failure.httpStatus}；已用完 ${MAX_SERVER_RETRIES} 次自动重试，请人工检查`, failed: true };
  }
  if (knownServerFailure && state.publicationStarted === true) return { title: "需人工核对", reason: "已进入推送或发布阶段；为避免重复写入，未自动重跑", failed: true };
  if (knownServerFailure && state.repairPending === true) return { title: "需人工修复", reason: "当前候选仍有未通过的验收，未另起候选自动重跑", failed: true };
  if (serviceResult !== "success" || state.status === "failed") {
    const reason = serviceResult === "timeout" ? "维护进程超时" : /No unchanged|checks|Protected/i.test(state.message || "") ? "本地验收未完成" : "维护任务失败，请查看服务日志";
    return { title: "失败", reason, failed: true };
  }
  if (state.ownerDecision && ["owner-decision-required", "fork-decision-required"].includes(state.status)) {
    const stage = state.pr ? "已有维护 PR，CI 未通过，不再自动推送或合并。" : "未推送、未合并。";
    return { title: "需你决定", needsDecision: true, link: safeLink(state.pr),
      reason: `已保留并暂停当前候选，未发布，不会自动重试。${stage}${state.repairPending ? "本地验收未通过。" : ""}` };
  }
  if (state.status === "fork-decision-required") return { title: "需你决定", reason: "sync 上游有无法自动判断的改动；未移植、未升版，等待你审查。", needsDecision: true };
  if (state.status === "fork-skipped") return { title: "上游已审查", reason: "sync 上游变化仅涉及舍弃功能或无需移植的内容；未升版、未发布。" };
  if (state.status === "no-update") return { title: "无更新", reason: "未发现上游更新，未调用模型" };
  if (state.status === "pending-maintenance-pr") return { title: "跳过", reason: "已有待处理维护 PR，本次未调用模型" };
  if (state.status === "merged-after-ci" && /^[a-f0-9]{40}$/.test(state.mergeSha || "") && state.sdk?.changed
    && /^\d+\.\d+\.\d+$/.test(state.sdk.latestVersion) && Array.isArray(state.packages) && !state.packages.length) {
    return { title: "Pi SDK 已更新", reason: `Pi ${state.sdk.latestVersion} 已通过全仓及三平台检查并合并，无插件发版。` };
  }
  if (state.status !== "merged-after-ci" || !/^[a-f0-9]{40}$/.test(state.mergeSha || "") || !Array.isArray(state.packages) || !state.packages.length) return { title: "未发布", reason: "未确认发布完成", failed: true };
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      const { workflow_runs } = await api.request(`/actions/workflows/release.yml/runs?head_sha=${state.mergeSha}&per_page=10`);
      const run = workflow_runs.find(r => r.head_sha === state.mergeSha && r.event === "push" && r.head_branch === "main");
      if (run?.status === "completed") {
        const link = safeLink(run.html_url);
        if (run.conclusion !== "success") return { title: "发布失败", reason: "维护 PR 已合并，但 Release 未成功", failed: true, link };
        const { jobs } = await api.request(`/actions/runs/${run.id}/jobs?per_page=100`);
        const published = jobs.some(j => j.name === "Publish verified archives to npm (OIDC, no package hooks)" && j.conclusion === "success");
        return published ? { title: "发布成功", reason: "Release 和 npm 发布 job 已成功（包含归档及 registry 验证）", link }
          : { title: "未发布", reason: "Release 未完成 npm 发布", failed: true, link };
      }
    } catch { /* Retry only read-only status checks; never rerun maintenance or publication. */ }
    await wait(Math.min(30000, Math.max(0, deadline - now())));
  }
  return { title: "发布等待超时", reason: "PR 已合并，但未能在期限内确认发布结果", failed: true };
}
export async function completion(state, serviceResult, options) {
  const result = await baseCompletion(state, serviceResult, options);
  const reviews = (state.forkReviews ?? []).slice(0, 10);
  const notes = reviews.map(review => {
    const order = { ask: 0, port: 1, skip: 2 };
    const changes = [...(review.changes ?? [])].sort((a, b) => (order[a.decision] ?? 3) - (order[b.decision] ?? 3)).map(item => `${({ port: "候选移植（发布成功才生效）", skip: "跳过", ask: "请你决定" })[item.decision] ?? "待审查"}：${String(item.reason).slice(0, 1000)}（${(item.files ?? []).slice(0, 8).join(", ")}）`).join("\n");
    return `${review.id} 上游 ${review.from} → ${review.to}${review.cached ? "（沿用已记录审查）" : ""}\n${changes}`;
  });
  if (reviews.some(review => review.decision === "ask")) {
    result.needsDecision = true;
    if (!result.link && safeLink(state.pr)) result.link = safeLink(state.pr);
    if (state.ownerDecision?.packageId !== "amox-pi-sync") {
      const scope = state.ownerDecision ? "另有 sync 上游改动待审查。" : "有待决定项：sync 整包暂不自动移植，不影响其它包。";
      notes.unshift(scope + "详细报告保存在维护状态目录 fork-review-amox-pi-sync.json；确认取舍后需重新审查。");
    }
  }
  if (state.ownerDecision) {
    const { packageId, decision, reason, files } = state.ownerDecision;
    result.needsDecision = true;
    const fork = state.status === "fork-decision-required";
    const report = fork ? "fork-review-amox-pi-sync.json" : "本次运行目录下的 owner-decision.json";
    notes.unshift(["涉及包：" + packageId, "请你决定：" + (decision || (fork ? "是否继续按当前方案移植？" : "是否继续当前更新？")),
      "原因：" + (reason.length > 500 ? reason.slice(0, 500) + "…" : reason), "相关文件：" + files.join("、"), "完整记录：" + report].join("\n"));
  }
  if (notes.length) result.reason += `\n\n${notes.join("\n\n").slice(0, 12000)}`;
  return result;
}

export async function send(config, state, result, fetchImpl = fetch, exec = execFileSync) {
  const packages = (Array.isArray(state.packages) ? state.packages : []).filter(item =>
    /^@gfgghgftgffg\/(?:pi-web-access-lean|rpiv-todo-lean|pi-subagents-lean|pi-goal-x-lean|amox-pi-sync|amox-high-level)$/.test(item?.name ?? "")
    && /^\d+\.\d+\.\d+$/.test(item?.version ?? "")).slice(0, 5).map(item => `${item.name}@${item.version}`);
  const fullMessage = [result.reason, ...packages, safeLink(state.pr), safeLink(state.ci), result.link].filter(Boolean).join("\n");
  let message = fullMessage;
  if (Buffer.byteLength(message, "utf8") > 3800) {
    const suffix = "\n（通知已截短，详见维护状态目录内的完整审查报告。）";
    message = "";
    for (const character of fullMessage) {
      if (Buffer.byteLength(message + character + suffix, "utf8") > 3800) break;
      message += character;
    }
    message += suffix;
  }
  const title = `Pi 每日维护：${result.title}`;
  if (config.transport === "hermes") {
    const failures = [];
    // The maintenance unit runs with ProtectHome=read-only, which also makes
    // /run/user/<uid> read-only; podman still needs to find its runtime socket.
    const env = { ...process.env };
    if (!env.XDG_RUNTIME_DIR && typeof process.getuid === "function") env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
    for (const target of config.targets) {
      try {
        exec("podman", ["exec", config.container, "hermes", "send", "--to", target, "--subject", title, message],
          { stdio: ["ignore", "ignore", "pipe"], timeout: 60000, env });
        console.log(`Hermes notification sent to ${target}.`);
      } catch (error) {
        const detail = String(error?.stderr ?? "").replace(/\btk_[A-Za-z0-9]+/g, "tk_***").trim().split("\n").at(-1)?.slice(0, 200);
        failures.push(`${target} (exit ${error?.status ?? "unknown"}${detail ? `: ${detail}` : ""})`);
      }
    }
    if (failures.length === config.targets.length) throw new Error(`Hermes did not accept the notification: ${failures.join(", ")}`);
    if (failures.length) console.warn(`Hermes notification skipped: ${failures.join(", ")}`);
    return;
  }
  const text = privateText(config.tokenFile).trim();
  const tokens = [...new Set(text.match(/\btk_[A-Za-z0-9]+\b/g) || [])];
  const token = tokens.length === 1 ? tokens[0] : text;
  if (!token || /\s/.test(token) || tokens.length > 1) throw new Error("Invalid ntfy credential");
  const response = await fetchImpl(config.server, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ topic: config.topic, title, message, priority: result.failed || result.needsDecision ? 4 : 3, tags: [result.failed ? "warning" : result.needsDecision ? "question" : result.pending ? "hourglass_flowing_sand" : "white_check_mark"], ...(result.link ? { click: result.link } : {}) }) });
  if (!response.ok) throw new Error("ntfy did not accept the notification");
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2), configPath = process.env.AMOX_NOTIFY_CONFIG || join(homedir(), ".config/amox-pi-notify.json");
    if (args.some(a => a !== "--test")) throw new Error("Only --test is supported");
    if (existsSync(configPath)) {
      const config = loadConfig(configPath), root = process.env.AMOX_MAINTENANCE_STATE || join(homedir(), ".local/state/amox-pi-maintenance");
      let state = {}, result;
      if (args.includes("--test")) result = { title: "测试", reason: "测试通知：每日任务结束通知已接入。此消息不表示执行了维护或发布。" };
      else {
        if (!process.env.SERVICE_RESULT) throw new Error("Run through the service, or use --test");
        try { state = JSON.parse(readFileSync(join(root, "last-run.json"), "utf8")); } catch { /* A failed process may leave no state. */ }
        if (/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") && state.serviceInvocation !== process.env.INVOCATION_ID) {
          // Polls that are not due and lock losers did not run maintenance.
          // Never notify from another service invocation's stale last-run file.
          if (["success", "exec-condition"].includes(process.env.SERVICE_RESULT)) process.exit(0);
          state = {};
        }
        let api;
        try { if (state.status === "merged-after-ci" && process.env.SERVICE_RESULT === "success") api = githubClient(repo, loadPublishToken(process.env.AMOX_PUBLISH_ENV || join(homedir(), ".config/amox-pi-actions.env"))); }
        catch { result = { title: "状态查询失败", reason: "无法读取 GitHub 发布核验凭据", failed: true }; }
        result ||= await completion(state, process.env.SERVICE_RESULT, { api });
      }
      await send(config, state, result); console.log("Maintenance notification accepted.");
    } else console.log("Maintenance notifications are not configured; skipped.");
  } catch (error) {
    const detail = String(error?.message ?? "").replace(/\btk_[A-Za-z0-9]+/g, "tk_***").slice(0, 500);
    console.error(`Maintenance notification failed${detail ? `: ${detail}` : ""}. No automatic duplicate POST.`);
    process.exitCode = 1;
  }
}
