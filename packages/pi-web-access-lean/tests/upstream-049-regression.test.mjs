import assert from "node:assert/strict";
import test, { after } from "node:test";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "lean-web-049-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_CODING_AGENT_SESSION_DIR = join(root, "sessions");
process.env.PI_WEB_ACCESS_CACHE_ROOT = join(root, "cache");
process.env.PI_WEB_ACCESS_RETRIEVAL_ONLY = "1";
for (const key of Object.keys(process.env)) {
  if (/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i.test(key)) delete process.env[key];
}
writeFileSync(join(root, "web-search.json"), JSON.stringify({
  fetch: { defaultMode: "answer", allowedModes: ["readable", "raw", "answer", "extract"] },
  fetchRouting: { providers: ["http"] },
}));
const pages = new Map([
  ["https://source.example/first", "Orchid notes for the first page."],
  ["https://source.example/second", "Orchid notes for the second page."],
]);
const requests = [];
const originalLookup = dns.lookup, originalFetch = globalThis.fetch;
dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
syncBuiltinESMExports();
globalThis.fetch = async input => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  requests.push(url.href);
  assert.ok(pages.has(url.href), `Unexpected offline target: ${url.href}`);
  return new Response(pages.get(url.href), { headers: { "content-type": "text/plain" } });
};
after(() => { dns.lookup = originalLookup; syncBuiltinESMExports(); globalThis.fetch = originalFetch; rmSync(root, { recursive: true, force: true }); });

const { default: extension } = await createJiti(import.meta.url).import("../index.ts");
const tools = [], noop = () => undefined;
extension(new Proxy({ registerTool: tool => tools.push(tool), events: { on: noop, emit: noop } }, { get: (target, key) => key in target ? target[key] : noop }));
const tool = tools[0];
const text = result => result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
const call = (op, input, ctx) => tool.execute(`049-${op}`, { op, input: JSON.stringify(input) }, undefined, undefined, ctx);

test("retrieval-only help and execution keep the same single facade", async () => {
  assert.deepEqual(tools.map(t => t.name), ["web_access"]);
  assert.deepEqual(Object.keys(tool.parameters.properties), ["op", "input"]);
  const help = text(await tool.execute("help", { op: "help", input: "fetch" }));
  assert.match(help, /Retrieval-only: no model calls/);
  const schema = JSON.parse(help.slice(help.indexOf("\n{")));
  assert.deepEqual(schema.properties.mode.enum, ["readable", "raw"]);
  assert.equal(Object.hasOwn(schema.properties, "prompt"), false);
  const searchHelp = text(await tool.execute("help", { op: "help", input: "search" }));
  assert.match(searchHelp, /"objective"/);
  const ctx = { modelRegistry: new Proxy({}, { get() { assert.fail("Model registry must not be accessed for a rejected fetch"); } }) };
  const denied = await call("fetch", { url: pages.keys().next().value, mode: "answer", prompt: "Explain" }, ctx);
  assert.equal(denied.isError, true);
  assert.match(text(denied), /Fetch mode "answer" is blocked by the retrieval-only policy/);
  const local = join(root, "offline.pdf");
  writeFileSync(local, "PDF parsing must not start");
  const localDenied = await call("fetch", { url: local, mode: "answer", prompt: "Explain" }, ctx);
  assert.equal(localDenied.isError, true);
  assert.match(text(localDenied), /Fetch mode "answer" is blocked by the retrieval-only policy/);
  assert.deepEqual(requests, []);
});

test("get can search across a stored fetch batch without an index", async () => {
  const urls = [...pages.keys()];
  const fetched = await call("fetch", { urls });
  assert.notEqual(fetched.isError, true);
  assert.deepEqual(fetched.details.urls, urls);
  assert.equal(fetched.details.successful, urls.length);
  assert.equal(fetched.details.responseId, fetched.structuredContent.responseId);
  assert.deepEqual(fetched.structuredContent.urls.map(item => [item.url, item.content, item.error]), urls.map(url => [url, pages.get(url), null]));
  assert.deepEqual([...requests].sort(), [...urls].sort());
  const { responseId } = fetched.structuredContent;
  assert.ok(responseId);
  const found = await call("get", { responseId, findText: "Orchid" });
  assert.notEqual(found.isError, true);
  assert.equal(found.details.matchCount, 2);
  for (const body of pages.values()) assert.ok(text(found).includes(body));
  assert.deepEqual([...requests].sort(), [...urls].sort());
});
