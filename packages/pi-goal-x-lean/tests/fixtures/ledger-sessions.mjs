import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { facadePath, openHost } from "./host-session.mjs";

const hook = join(process.cwd(), "observer.mjs");
const log = join(process.cwd(), "observed.jsonl");
writeFileSync(log, "");
writeFileSync(hook, `import { appendFileSync } from "node:fs";
  export function onEvent(event) { appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + "\\n"); }`);
writeFileSync(process.env.PI_GOAL_GLOBAL_SETTINGS_FILE, JSON.stringify({ module: hook }));
async function open(sessionManager) {
  const host = await openHost([facadePath], { sessionManager });
  const events = [];
  host.eventBus.on("pi-goal:event:v1", payload => events.push(payload.event));
  await host.execute("get_goal"); // activate the lazy engine before any ledger writes
  return { host, events };
}
const a = await open(), b = await open();
const created = await a.host.execute("create_goal", { objective: "Private session A objective" });
const id = created.details.goal.id;
await a.host.reload(); // same Pi session and event bus, new extension runtime
const history = async () => (await a.host.execute("get_goal", { section: "history" })).details.page.content;
assert.match(await history(), /goal_created/);
await a.host.execute("update_goal", { status: "paused", reason: "Test pause after reload" });
assert.match(await history(), /Test pause after reload/);
await a.host.close();
const second = await b.host.execute("create_goal", { objective: "Private session B objective" });
await b.host.close();
const types = events => events.map(event => event.type).filter(type => ["goal_created", "goal_paused"].includes(type));
const moduleEvents = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
assert.deepEqual(types(a.events), ["goal_created", "goal_paused"]);
assert.deepEqual(types(b.events), ["goal_created"]);
assert.ok(a.events.every(event => event.goalId === id));
assert.notEqual(second.details.goal.id, id);
assert.ok(b.events.every(event => event.goalId === second.details.goal.id));
assert.deepEqual(moduleEvents.map(event => [event.goalId, event.type]), [...a.events, ...b.events].map(event => [event.goalId, event.type]));
assert.deepEqual(types(moduleEvents), ["goal_created", "goal_paused", "goal_created"]);
