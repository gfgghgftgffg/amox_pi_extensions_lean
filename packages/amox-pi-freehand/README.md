# Freehand for Pi

[简体中文](README.zh-CN.md)

Freehand gives the model doing your task control over its working context. After each tool round, the model sees context usage and elapsed time. It can continue working, shorten an earlier tool result, drop obsolete messages, or restore an original entry. Freehand is **on by default**. The model decides when an edit is worth making. Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand).

For example, after a test run the model can replace hundreds of passing assertions with the one failure and its reproduction command. Later requests carry the shorter summary. Changing an early entry can reduce prompt-cache reuse on the next request, so keeping the log can also make sense. If the model later needs the stack trace, it can restore the full result. Pi keeps the original entries, including images, and records edits on the current branch.

## Working with Pi branches

Use `/tree` to try another approach to the same problem. A pending edit on the first branch stays there, and returning to that branch lets you review it. A fork inherits the edits already applied along its history and gets its own transcript for subsequent edits.

- **Restore the evidence.** If a summary leaves out a stack trace or screenshot, the model can restore the original entry while it is still in the retained history. Pi compaction can archive older entries beyond that restore boundary.
- **Keep tool calls and results together.** Freehand checks proposed edits against the current branch and entry revisions. It rejects stale proposals and edits that would leave a tool result without its call.
- **Review the wording.** With `/freehand ask` you can compare the proposed summary with the current entry, put back a missing detail, and submit your choices together.

## Install from GitHub

Requires Pi 1.8.0 or later and Node.js 22.19.0 or later. If you have this checkout, run the installer from its root and enter `/reload` in Pi. Then use Pi as usual. `/freehand status` shows the effective settings for the current model.

```sh
node scripts/install-extension.mjs amox-pi-freehand
```

**Installing the older `freehand-host` preview from GitHub.** The commands below install that branch, whose default is `off`. Run `/reload` and `/freehand on` to enable the preview. The development checkout above defaults to `on`.

```sh
git clone --branch freehand-host --single-branch https://github.com/gfgghgftgffg/amox_pi_extensions_lean.git amox-freehand-preview
cd amox-freehand-preview
node scripts/install-extension.mjs amox-pi-freehand
```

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

The model normally submits edits through a branch-specific transcript using the shell or Pi’s `read` and `edit` tools. To use the optional structured editor, start Pi with `pi --tools bash,freehand_edit`. It lets the model inspect row metadata by role and submit edits against a specific revision. Freehand protects the latest user request. When the window fills or the provider reports overflow, Pi can use its built-in compaction if enabled.

For package checks, see [MAINTENANCE.md](MAINTENANCE.md).
