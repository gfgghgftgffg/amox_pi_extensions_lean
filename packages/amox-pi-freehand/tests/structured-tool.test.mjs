import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const { registerStructuredTool } = await createJiti(import.meta.url).import("../structured-tool.ts");
const roles = ["user", "assistant", "toolResult", "custom_message", "user", "assistant", "toolResult", "assistant", "user", "assistant", "user"];
const metadata = roles.map((role, i) => ({
  id: `id-${i + 1}`, rev: `rev-${i + 1}`, role, state: role === "custom_message" ? "protected" : "visible",
  ...(i === 5 || i === 6 ? { toolGroup: "group-6" } : {}),
}));

function fixture(entries = metadata) {
  const rows = entries.map(row => ({ ...row, type: "entry", preview: "canonical text", original: `originals/${row.id}.json` }));
  const proposals = [];
  let tool;
  registerStructuredTool({ registerTool(definition) { tool = definition; } }, () => ({ scope: "branch", rows }),
    (_ctx, proposal) => proposals.push(proposal));
  async function call(args) {
    const validated = validateToolArguments(tool, { name: tool.name, arguments: args });
    return tool.execute("call", validated);
  }
  async function checkPage(args, expectedNumbers) {
    const result = await call({ action: "inspect", ...args });
    assert.deepEqual(JSON.parse(result.content[0].text), {
      scope: "branch", total: 11, rows: expectedNumbers.map(n => ({ n, ...metadata[n - 1] })),
    });
  }
  return { checkPage, call, proposals };
}

test("filtered inspect counts matching rows and returns absolute row numbers in transcript order", async () => {
  const { checkPage } = fixture();
  await checkPage({ role: "assistant", limit: 2 }, [8, 10]);
  await checkPage({ role: "assistant", start: 4, limit: 2 }, [6, 8]);
  await checkPage({ role: "user", start: 5, limit: 1 }, [5]);
  await checkPage({ role: "toolResult", start: 4 }, [7]);
  await checkPage({ role: "toolResult", start: 8 }, []);
});

test("unfiltered inspect returns the latest eight or a contiguous absolute page of metadata", async () => {
  const { checkPage } = fixture();
  await checkPage({}, [4, 5, 6, 7, 8, 9, 10, 11]);
  await checkPage({ limit: 2 }, [10, 11]);
  await checkPage({ start: 3, limit: 3 }, [3, 4, 5]);
  await checkPage({ start: 12 }, []);
});

test("structured revisions round-trip all digest bits and accept transcript revisions", async () => {
  const hex = "00" + "ff".repeat(31);
  const { call, proposals } = fixture([{ ...metadata[0], rev: hex }]);
  const page = JSON.parse((await call({ action: "inspect" })).content[0].text);
  const compact = page.rows[0].rev;
  assert.equal(compact.length, 43);
  assert.equal(compact, Buffer.from(hex, "hex").toString("base64url"));
  const malformed = compact.slice(0, -1) + "9"; // Same decoded bytes, noncanonical trailing bits.
  for (const rev of [compact, hex, malformed]) {
    await call({ action: "submit", scope: page.scope, edits: [{ id: metadata[0].id, rev, op: "restore" }] });
  }
  assert.deepEqual(proposals.map(proposal => proposal.edits[0].rev), [hex, hex, malformed]);
});

test("inspect rejects an unsupported role and submit rejects a role before queuing a proposal", async () => {
  const { call, proposals } = fixture();
  await assert.rejects(call({ action: "inspect", role: "custom_message" }), /Validation failed[\s\S]*role/);
  await assert.rejects(call({ action: "submit", role: "user", scope: "branch",
    edits: [{ id: "id-1", rev: "rev-1", op: "drop" }] }), /submit/);
  assert.deepEqual(proposals, []);
});
