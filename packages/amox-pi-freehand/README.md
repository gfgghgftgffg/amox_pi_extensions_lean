# @gfgghgftgffg/amox-pi-freehand

[![Pi](https://img.shields.io/badge/Pi-%3E%3D1.8.0-4f46e5?style=flat-square)](https://pi.dev/)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[简体中文](README.zh-CN.md)

Let your Pi model decide what to keep in context. After debugging a failure, it can replace a long test log with the failing assertion and command, then retrieve the original by ID if the failure returns. Freehand keeps the original session entries, including images. Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand).

## Install from GitHub

> [!IMPORTANT]
> This preview is distributed from the `freehand-host` branch. Model performance is still under evaluation.

Requires Pi 1.8.0 or later and Node.js 22.19.0 or later. The installer installs only Freehand.

```bash
git clone --branch freehand-host --single-branch https://github.com/gfgghgftgffg/amox_pi_extensions_lean.git amox-freehand-preview
cd amox-freehand-preview
node scripts/install-extension.mjs amox-pi-freehand
```

Run `/reload` in an open Pi session. To update, run `git pull --ff-only` in the clone and repeat the installer command.

## Quick start

Start with `/freehand ask`. The next time the model proposes trimming history, review the original entries, keep or drop individual items, or edit a proposed summary. You can also approve restoring an original. Open `/freehand` to save this choice for the selected model. With [pi-starline](https://github.com/Andy8647/pi-starline), click **FH** to open the same menu.

| Mode | What happens to a proposal |
| --- | --- |
| `off` (default) | Pi handles context using its own settings. |
| `ask` | You review the batch before it takes effect. Print, JSON and RPC sessions keep the originals. |
| `on` | Valid edits take effect after the tool batch. An earlier `ask` proposal still needs approval. |

## When the model reviews history

- `model` (default) lets the model decide when to edit. Freehand provides the transcript and reports edit outcomes without scheduled reminders. When Pi reports that the context window is at least half full and the latest tool result is bulky, Freehand offers a shortcut to summarize that result.
- `perToolTurn` adds a reminder every `toolTurnInterval` completed tool rounds. The default interval is 1. Parallel calls in one round count once. The model can keep everything.
- `threshold` asks for a full review when context reaches `thresholdTokens` (default 12,000). With no target, the reminder rides on the next regular request. Usage must drop below the threshold to rearm it.
- `either` uses both triggers. When they coincide, the full review takes priority and resets the interval.

Set `targetTokens` to give the selected model a dedicated maintenance request at the threshold. It can shorten entries individually or consolidate them into a summary. The task resumes when the estimated next input is strictly below the target. The estimate includes the prompt, tools and messages Freehand can see. Later extensions and provider formatting can change the final count. If the target is unreachable, the user declines, or the edits fall short, Freehand explains why it stopped. Approved edits persist. This extra request consumes ordinary model usage.

## Settings

Edit `~/.pi/agent/freehand.json` or use the menu. If `PI_CODING_AGENT_DIR` is set, the file lives in that directory. Replace the example provider and model IDs with the ones shown by `/model`.

```json
{
  "defaultMode": "off",
  "rules": [
    { "match": "example/large", "mode": "ask", "cadence": "either", "toolTurnInterval": 5, "thresholdTokens": 80000, "targetTokens": 60000 },
    { "match": "example/*", "mode": "on" }
  ],
  "exclude": ["example/legacy-*"]
}
```

Rules match the selected `provider/model-id` case-sensitively. `*` matches any number of characters and `?` matches one. Exclusions take priority, then a temporary mode, the first exact rule, the first matching glob, and the default. Model rules inherit omitted settings. The effective target must be positive and smaller than the threshold. Switching models clears the temporary choice and preserves the branch’s edits and pending approvals.

## Commands

| Command | Use |
| --- | --- |
| `/freehand` or `Alt+Shift+F` | Open settings and review actions. |
| `/freehand on`, `/freehand ask`, `/freehand off` | Choose a temporary mode for the current model. |
| `/freehand restore` | Return to the configured model rule. |
| `/freehand status`, `/freehand review` | Inspect the effective settings or open pending proposals. |
| `/freehand-tidy [focus]` | Ask the current model to tidy history in an idle session. |
| `/freehand-recover` | After overflow, append a shorter proposal to the `transcript.jsonl` path in the error, run this command, then retry the task. Preparing recovery is local. |

## Structured tool (opt-in)

In the research worktree, with the extension loaded, start Pi with `--tools bash,freehand_edit` and enable Freehand for the selected model. Use `on` in print or RPC mode. `--tools bash` uses the default transcript protocol.

`freehand_edit` with `{"action":"inspect"}` returns the latest eight row previews from the current branch. Use one-based `start` and `limit` (up to 20) to page. Submit one batch with `action: "submit"`, the returned `scope`, and `edits` containing row `id`, `rev`, and `op`. `summary` and `replace` also take `text`. The backend checks revisions and protected rows, then applies approved edits at a successful turn boundary. The tool accepts no file paths.

To quote an original user, assistant, or tool result row, call `{"action":"recall","scope":"SCOPE","id":"ROW_ID","offset":0,"limit":1024}` with values from `inspect`. `offset` counts Unicode code points from zero. `limit` defaults to 1024 and allows up to 4096. The first result block gives `nextOffset` (`null` at the end). The second contains the literal text, including quotations, with only text blocks included. Recall leaves the row’s current edit in place.

## Compatibility

Freehand uses Pi’s active tools. A shell or the `read` and `edit` pair can submit edits. It preserves project instructions, skills, Goal state and other extensions’ prompt sections. While enabled it takes over Pi’s automatic compaction. Autoresearch manages context during an active experiment loop. Freehand resumes when the experiment pauses or stops. Marked subagent children keep their own context handling.

Package checks and maintenance details are in [MAINTENANCE.md](MAINTENANCE.md).
