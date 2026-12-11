---
name: task-routing
description: Choose Task Router candidates and coordinate cold-start delegation, independent code review, and repairs.
disable-model-invocation: true
---

# Task Router

Handle simple, localized work directly, including reading a few known files. Use `task_router` when parallelism, a separate context, specialized tools, or a different model or reasoning budget justifies the handoff. The parent owns task tracking and integration.

Call `task_router({ op: "choices", role })` when you know the role. Omit `role` to discover roles and read their descriptions when available. Each role lists full candidate IDs and `when` hints. `choices` accepts `role` only. `provider: null` inherits the active parent provider at launch.

Choose candidates by task complexity, risk, and reasoning budget:

- Use `search` for substantial exploration, tracing, and source comparisons. Escalate for open-ended research or conflicting evidence, not simply because a source is online.
- Use `reasoning` only when the parent cannot reliably solve the problem despite sufficient evidence. Query `choices` for `reasoning` and match the returned `parent.model` and `parent.thinking` to the candidate hints: GPT-6.3-Astra at medium or higher uses `reasoning:deep` (xhigh); all others use `reasoning:default` (medium). Give it the precise question, constraints, and evidence.
- Use `general` for separable, non-specialist software and non-software work, including writing and synthesis from supplied material. Use `coding` for implementation and refactoring, and a fresh `verify` for code changes regardless of who made them.

Launch direct runs with `op: "run"`, top-level `candidate` (full ID), and top-level `task` (cold-start brief).

## Brief and ownership

Give each child the goal, working directory and ref, relevant source locations or excerpts, allowed files or actions, project constraints, acceptance checks, and a stop condition. The child starts with only its role contract and this brief. Carry relevant findings between roles.

Keep one writer per shared checkout and wait for it before reading its final diff. Coordinate dependencies so active work stays within `max_concurrent` and any tighter lean cap. Use separate worktrees to isolate simultaneous writers only when you can verify their baselines and ownership.

Direct `run` accepts an optional JSON string `input` with `background`, `isolation`, `name`, and `max_turns`.

## Acceptance and repair

Send every coding unit to a fresh independent verifier child under the `verify` template. Supply the original requirements, baseline, actual diff location, and checks. Require `PASS`, `FAIL`, or `INCOMPLETE` with evidence. A coder summary or passing command alone does not settle acceptance.

Send concrete failures back to the original live coder child, then arrange fresh verification. Keep the same work unit and count each repair against `max_coding_repairs` across execution modes. Report unresolved failures when the limit is reached.

## Native lean workflows

Choose execution mode per phase; Router workflows do not require an explicit user request. Prefer direct runs for exploration, changing scope, or a few named assignments. Use `task_router` `op: "workflow"` when repeated steps, handoffs, and failure rules can be decided up front and batching or pipelining helps. Reassess after discovery and use direct runs if workflows are disabled. Query `subagent({ op: "help", input: "workflow" })` for native script syntax.

Call `task_router({ op: "workflow", input: JSON.stringify({ script, candidates, args }) })`. Provide `script` (inline), `scriptPath` (absolute or project-relative), or `name` (saved workflow). The source starts with `export const meta = { name, description }`. Declare the full IDs of every candidate the script may use in `candidates`.

Inside the script, call `routeAgent("verify:risky", "self-contained task brief", { label: "audit" })` in place of a routed `agent()` call. The helper invokes the native agent with the selected route. Compose it with native `parallel` and `pipeline`. Bound input batches so overlapping pipeline stages and direct runs fit within the shared Router concurrency budget.

`routeAgent` accepts `label`, `phase`, `isolation`, `gate`, `disallowedTools`, and `schema`. It returns text, a validated object when `schema` is set, or `null` on child failure. Without `label`, each candidate uses `candidate#1`, `candidate#2`, and so on in call order within the run. Check `agentError(label)` and preserve incomplete results. Set an explicit, unique `label` for a stable native `resume` handle. Candidates with thinking `off` require direct `run`.

Use `resumeFromRunId` in Router workflow `input` to replay a settled run in the same session. Omitted source, candidates, and args carry over; lean replays the unchanged successful prefix and runs the rest live. Ordinary lean workflows via `subagent` are separate and require an explicit user request.

A routed script can call one level of saved workflows with `workflow(name, args)` or `workflow({ scriptPath }, args)`. The nested script can call `routeAgent()` and shares the parent run's declared candidates and label counters. For the nested script's native phase grouping, use `const route = routeAgent.withAgent(agent)` and call `route(...)`.

Track the native workflow task ID and wait for its completion notification to read the result. Use `subagent` `result` only for individual direct run IDs. Inspect actual routes and failed steps in `/agents → Workflows`. Workflow completion is separate from independent verification. Continue a workflow child by label in its original workflow while its session is live.

## Background and continuation

Track run IDs from `task_router`. Use lean `subagent` for `result` and `steer` on direct run IDs. For a settled coder whose original session is still live, use lean `subagent` with `op: "run"` and pass its ID as `resume` in JSON `input`. Query lean `help` for the relevant operation if needed.

Wait for notifications; a notification may cover only a subset of a batch. Verify the stored route, current permissions, and workspace before resuming. A reload or eviction closes the live continuation path: keep the original ID for results and report the repair blocker. A changed route requires a fresh run. Inspect an existing run for errors before attempting more work, and check the child session for background execution evidence.
