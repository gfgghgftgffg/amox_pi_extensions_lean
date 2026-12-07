# Freehand for Pi

[简体中文](README.zh-CN.md)

Freehand lets the selected model trim stale history from its context while it works. It uses Pi's `bash` tool and records applied changes as session context edits. Original session entries remain available for review and recall.

## Installation

Use Pi 1.8.0 or later, Node.js 22.19.0 or later, and a working Pi `bash` tool. Install Freehand by itself from a checkout of this repository.

```sh
node scripts/install-extension.mjs amox-pi-freehand
```

Once the package is available on npm, you can install it directly.

```sh
pi install npm:@gfgghgftgffg/amox-pi-freehand
```

Use `pi update --extensions` to update an npm installation. For a source installation, pull the checkout and rerun the installer. See the package's maintenance and verification notes. [MAINTENANCE.md](MAINTENANCE.md)

Open `/freehand` for the current model's settings. Try `/freehand ask` to review proposed edits, or save an exact rule in the menu to keep your choice for that model. Use `Alt+Shift+F` to open the menu from the keyboard. If you use Starline, you can also click the **FH** pill. [Starline](https://github.com/Andy8647/pi-starline)

## Modes and cadences

| Mode | Behavior |
| --- | --- |
| `off` (default) | Disable Freehand for the selected model and leave Pi's usual compaction in control. |
| `ask` | Review proposed changes to history before they apply. RPC, print and JSON sessions keep originals. |
| `on` | Apply valid edits automatically at a completed turn boundary. |

- **每工具轮自主整理** (`perToolTurn`, default) prompts the model to consider stale context after each completed turn with tool results. The model can leave the history alone.
- **达到阈值后完整梳理** (`threshold`) prompts the model to review the full transcript when Pi reports context usage at or above the threshold, which defaults to 12,000 tokens. The prompt can trigger again after usage drops below the threshold.

Freehand has no billing feature. It uses the current Pi model and credentials, and model requests including `/freehand-tidy` can incur ordinary provider charges.

## Per-model settings

Freehand stores settings in `~/.pi/agent/freehand.json`, or in `$PI_CODING_AGENT_DIR/freehand.json` if the variable is set. The menu can edit defaults, rules and permanent exclusions. The pill is shown by default, and rules and exclusions start empty. This example gives one model a review rule, enables automatic edits for other models from the same provider, and excludes that provider's legacy models.

```json
{
  "defaultMode": "off",
  "cadence": "perToolTurn",
  "thresholdTokens": 12000,
  "showPill": true,
  "rules": [
    { "match": "example/large-model", "mode": "ask", "cadence": "threshold", "thresholdTokens": 24000 },
    { "match": "example/*", "mode": "on" }
  ],
  "exclude": ["example/legacy-*"]
}
```

Rules and exclusions match the selected model's full, case-sensitive `provider/model-id`. In globs, `*` matches zero or more characters and `?` matches one. A matching exclusion always turns Freehand off. Otherwise, the temporary choice takes precedence, followed by the first exact rule, the first matching glob rule, and the default. A matching rule can set the cadence and threshold even when the mode is temporary.

Switch models using Pi's model picker. Switching clears the temporary choice and resolves the newly selected model's settings. `/freehand restore` clears the temporary choice for the current model. A saved exact rule persists across model switches and Pi restarts.

## Review and compatibility

- `/freehand status` shows the model, effective settings and reason. `/freehand review` opens pending items. View the original, keep it, drop it from future context, or shorten it with an editable replacement. Cancel to keep all originals.
- `/freehand-tidy [focus]` asks the current model to review the full editable transcript in an idle session. Pi prepares `/compact` before notifying extensions. If Pi finds enough history to compact, Freehand can redirect the request to the current task model. Use `/freehand-tidy` directly for short histories.
- While active, Freehand takes over automatic compaction. At context overflow, switch to a larger-context model or run `/freehand-recover [focus]` for one native Pi compaction, then retry.
- Freehand yields while Autoresearch runs its experiment loop and rebuilds the transcript when the loop pauses or stops. Freehand is inactive in marked Pi subagent children and in sessions without Pi's `bash` tool.
- Freehand adds guidance alongside custom system prompt prefixes, `AGENTS.md`, skills, extension sections, and existing tools. If an extension sets an exact `forceSystemPrompt`, Pi applies that override after Freehand's guidance hook and sends the exact prompt.
