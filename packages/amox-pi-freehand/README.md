# Freehand for Pi

[简体中文](README.zh-CN.md)

Freehand gives the model doing your task control over its working context. After each tool round, the model sees context usage and elapsed time. It can continue working, shorten an earlier tool result, drop obsolete messages, or restore an original entry. Freehand is **on by default**. The model decides when an edit is worth making. Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand).

For example, after a test run the model can replace hundreds of passing assertions with the one failure and its reproduction command. Later requests carry the shorter summary. Changing an early entry can reduce prompt-cache reuse on the next request, so keeping the log can also make sense. If the model later needs the stack trace, it can restore the full result. Pi keeps the original entries, including images, and records edits on the current branch.

## Working with Pi branches

Use `/tree` to try another approach to the same problem. A pending edit on the first branch stays there, and returning to that branch lets you review it. A fork inherits the edits already applied along its history and gets its own transcript for subsequent edits.

- **Restore the evidence.** If a summary leaves out a stack trace or screenshot, the model can restore the original entry while it is still in the retained history. Pi compaction can archive older entries beyond that restore boundary.
- **Keep tool calls and results together.** Freehand checks proposed edits against the current branch and entry revisions. It rejects stale proposals and edits that would leave a tool result without its call.
- **Review the wording.** With `/freehand ask` you can compare the proposed summary with the current entry, put back a missing detail, and submit your choices together.

## Install

Requires Pi 1.8.0 or later and Node.js 22.19.0 or later.

From npm:

```sh
pi install npm:@gfgghgftgffg/amox-pi-freehand
pi update --extensions
```

To run the current `main` source instead, install from a checkout:

```sh
git clone https://github.com/gfgghgftgffg/amox_pi_extensions_lean.git
cd amox_pi_extensions_lean
node scripts/install-extension.mjs amox-pi-freehand
```

Run `/reload` in an open Pi session. `/freehand status` shows the effective settings for the current model. Update a checkout installation with `git pull --ff-only` before re-running the installer.

## Using Freehand

| Mode | What happens when the model edits history |
| --- | --- |
| `on` (default) | Valid edits take effect after the tool round. The model can also leave the history as it is. |
| `ask` | In an interactive session, compare each entry’s current content with the proposed change. Accept it, revise the replacement text, or keep the entry. Submit your choices together. |
| `off` | Pi manages context using its own settings. |

Use `/freehand ask`, `/freehand on`, or `/freehand off` to change mode temporarily for the current model. Open `/freehand` (`Alt+Shift+F`) to save a model rule. With pi-starline, click the `FH` status capsule to open the Freehand menu. Its key is `freehand`. The settings menu uses Pi’s native dialogs and includes a `Show FH pill` toggle. `/freehand review` reopens pending proposals. For a one-off review, give the idle model a focus:

```text
/freehand-tidy Keep the reproduction command and the first failing assertion. Shorten the passing test output.
```

## Working set and paging

`workingSetTokens` sets a soft budget, defaulting to 64,000 tokens and capped at 70% of the model window. Set it in the `/freehand` defaults menu or per model in `rules` (minimum 4,096).

When estimated input crosses the budget and there is editable history, Freehand asks the model for a separate review aiming for 80% of the budget. The model sees the full visible history and can summarize, drop obsolete entries or reply `KEEP` to resume unchanged. The review rearms once input returns within budget. A simultaneous `targetTokens` review takes precedence and enforces its strict goal.

Only overflow recovery uses temporary excerpts. Large plain-text tool results and assistant replies show their head, tail and file path, then just a path if necessary. Reviews accept text proposals only and block tool calls. Freehand measures progress against the full edited history, not the temporary view. During normal work, read available originals from the index in slices with `read` (`offset`, `limit`) or the shell. Estimates may differ from provider token counts.

Extension tool results are treated like built-in tool results. Custom messages are protected controls by default. Only mark plain-text data, never instructions, with `details: { freehand: "data" }` to opt into paging.

User messages cannot be rewritten. The latest user request is protected; dropping or restoring an older one needs explicit approval even in `on` mode (`/freehand review`). User and control message bodies are not exported in the index. Freehand exposes originals only for eligible rows matched at its `context_with_system` hook and recoverable history on that branch. Run redaction in `context` or before Freehand; it cannot observe later hooks or provider-side transformations. These files are not a sandbox against a shell running as the same OS user. In-memory sessions clean up their temporary directory on normal shutdown.

## Optional reminders

With both switches off (the default), the model manages context on its own. Freehand gives it a hint when usage crosses 50% of the window and asks it to review history at 70%. Even then, the model can keep everything it still needs.

| Switch | When the model receives a reminder |
| --- | --- |
| `threshold` | When context reaches `thresholdTokens` (default 650,000 tokens, 65% of a 1M-token window). Falling below that threshold rearms it. |
| `perToolRun` | Every `toolTurnInterval` completed tool rounds (default 1). Parallel calls in one round count once. |

Enable either switch or both. If both trigger in one round, the model receives one full-review prompt. To set a size goal, enable `threshold` and set `targetTokens` below `thresholdTokens`. This uses a dedicated model request. The task resumes when the estimated next input fits the target, or stops with an explanation if the target cannot be reached.

For example, to prompt at 80,000 tokens, put the following in `~/.pi/agent/freehand.json`. If you set `PI_CODING_AGENT_DIR`, the file lives in that directory. Use `rules` for per-model settings and `exclude` to disable Freehand for selected models.

```json
{
  "threshold": true,
  "thresholdTokens": 80000
}
```

## How edits reach Pi

By default Freehand owns threshold, overflow and manual `/compact` handling. It does not fall back to Pi’s summarizer. Explicit history-structure rejections can roll back unaccepted edits on this branch to the previous projection, including earlier summaries. A fresh proposal ID cannot replay the same rejected batch. Rate limits, authentication failures and generic network errors do not cause a rollback.

Each run allows one automatic retry after rollback, two emergency paging levels and two completed recovery reviews. A restored request can still enter overflow recovery. Freehand retries an overflow only when the estimated request shrinks including review instructions and the entry index. If the model replies `KEEP`, progress stalls or recovery runs out, inspect the index, submit a local reduction, run `/freehand-recover` and retry.

To delegate compaction and disable soft-budget reviews and emergency paging, set `"manageCompaction": false` in `freehand.json` or turn off `Manage Pi compaction` in `/freehand` defaults. The model can still edit history, and `/freehand-tidy` still requests a review.

During an active Autoresearch loop, Freehand yields both context editing and compaction. Pausing the loop restores the current Freehand configuration.

Read the branch index in `transcript.jsonl` and append one proposal line to `proposals.jsonl` beside it. Legacy appends to the index are still accepted. Malformed proposals receive a rejection without blocking refresh. A range summary beginning with a complete tool group keeps calls and results paired and puts the summary in the first result. To inspect metadata by role and submit edits against specific revisions, start Pi with `pi --tools bash,freehand_edit`.

For package checks, see [MAINTENANCE.md](MAINTENANCE.md).
