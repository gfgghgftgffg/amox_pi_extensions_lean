# Pi Task Router Lean

[简体中文](README.zh-CN.md)

Route Pi subagents by role, model, thinking level (`effort`), and tool allowlist through a single `task_router` tool. Supports direct subagent runs and routed native workflows, loading candidate lists and routing guides on demand.

## Prerequisites

- Pi `>=1.7.0`. Custom tool templates require compatible tool registry hooks.
- Node.js `22.19+`
- `pi-subagents-lean` with the v1 child-context service and an exact stable `@tintinweb/pi-subagents` pin in `0.26.x` (from `0.26.3`) or `0.27.x`. The installed engine must match the pin.
- Optional: `pi-web-access-lean` (for web search)

After updating either package, run `/reload` in each open session. Restart Pi if the running and installed versions still differ. `choices` lists routes without launching an agent; use `run` to verify dispatch.

## Quick Start

1. Install the extension.

   Once the package is available on npm, install it with this command.

   ```sh
   pi install npm:@gfgghgftgffg/pi-task-router-lean
   ```

   Update npm installations with `pi update --extensions`.

   You can also install from the amox repository root.

   ```sh
   node scripts/install-extension.mjs pi-task-router-lean
   ```

2. Set `"fallbackSubagent": "none"` in your effective `subagents.json`. If you enable a `packageAgents` allowlist, include `@gfgghgftgffg/pi-task-router-lean`.

3. Without a personal config, the extension falls back to the bundled [routing.toml](routing.toml), which defines five roles (`coding`, `search`, `verify`, `reasoning`, `general`) and eleven candidates with specific provider IDs. Copy it into your Pi agent directory (default `~/.pi/agent`), update the providers, model IDs, and effort levels to match your Pi registry, then run `/reload`.

## Configuration

Set `prompt` at the top of `routing.toml`, before the first table, to replace the parent agent’s routing guidance. It accepts a single-line or multiline TOML string. Omit it to use the bundled guidance or set `prompt = ""` to keep the tool without the guidance. Run `/reload` to apply changes. Role instructions and tool permissions are unaffected.

Set an optional one-line `description` in `[roles.<name>]` to help the parent select a role. The role table also sets the default candidate (`provider`, `model`, `effort`, `when`), `instructions`, and `template`, with optional `options` for extra tiers. Omitting `provider` inherits the parent session's current provider.

Built-in templates are `coding`, `search`, `verify`, `reasoning`, and `general`. Define custom tool allowlists under `[templates.<name>]` using Pi tool names or `ext:<extension-short-name>/<tool-name>`. Defining a template with a built-in name replaces its tool list; removing that table restores the default.

```toml
[templates.doc_editor]
tools = ["read", "grep", "edit"]

[roles.docs_maintenance]
template = "doc_editor"
description = "Maintain project documentation."
instructions = "Only edit the assigned docs, verify against code and examples, and report changes."
model = "your-model"
effort = "medium"
when = "Maintain project documentation"
```

Save `~/.pi/agent/routing.toml` and run `/reload` so new dispatches and workflows use the updated snapshot.

> [!NOTE]
> The allowlist applies to Pi tool calls in routed child sessions. Trusted extension hooks and shell commands retain their existing permissions.

## Usage

```js
task_router({ op: "choices", role: "coding" })
task_router({ op: "run", candidate: "coding:default", task: "Inspect the parser and fix the empty-input edge case." })
task_router({ op: "run", candidate: "search:default", task: "Find where routing.toml is loaded and summarize the fallback order." })
task_router({ op: "help", input: "workflow" })
```

- `op: "choices"` lists roles or shows full candidate IDs and `when` hints for a specific `role`.
- `op: "run"` launches a routed subagent using top-level `candidate` and `task`.
- For routed native workflows (`op: "workflow"`), run `task_router({ op: "help", input: "workflow" })`.
- Load the full routing guide on demand with `task_router({ op: "help", input: "guide" })` or `/skill:task-routing`.

## Documentation and Maintenance

- [docs/pi-native.md](docs/pi-native.md) — detailed configuration, tool scoping, and workflow reference
- [routing.toml](routing.toml) — bundled fallback configuration
- [MAINTENANCE.md](MAINTENANCE.md) — development checks and maintenance guide
