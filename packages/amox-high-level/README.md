# @gfgghgftgffg/amox-high-level

[![npm](https://img.shields.io/npm/v/@gfgghgftgffg/amox-high-level?style=flat-square)](https://www.npmjs.com/package/@gfgghgftgffg/amox-high-level)
[![Pi](https://img.shields.io/badge/Pi-%3E%3D1.6.0-4f46e5?style=flat-square)](https://npmjs.com/package/@earendil-works/pi-coding-agent)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[简体中文](README.zh-CN.md)

High-level summary cards for Pi: turn a long reply into a compact card you can revisit, without adding it to the next turn's context.

This project is a maintained derivative of [z472421519/pi-high-level](https://github.com/z472421519/pi-high-level). The original design and implementation are by z472421519; this version adds summary modes, thinking-level selection, history browsing, and a pi-starline status menu.

## Why

Long answers are useful once and noisy afterwards. `amox-high-level` records a short summary next to the reply you choose, then keeps that card out of later model context. You get a readable recap without paying for it on every turn.

## Features

- Display-only summary cards stored in the current session.
- Four summary modes: manual, auto, minimum characters, minimum lines.
- Separate thinking level for summary requests.
- Inline custom prompt with `{{question}}` and `{{answer}}` placeholders.
- Animated 4-line braille Bongo Cat waiting card shown above the editor while a summary runs without pi-starline.
- Session history with open-original and regenerate actions.
- A clickable `HL` pill in pi-starline for status and actions.
- Native Pi menus as a fallback when pi-starline is unavailable.
- All settings live in one extension config file; no Pi-wide settings are changed.

## Install

Requires Pi 1.6.0 or newer and at least one authenticated model. pi-starline is optional.

From npm:

```bash
pi install npm:@gfgghgftgffg/amox-high-level
pi update --extensions
```

From the monorepo checkout:

```bash
git clone https://github.com/gfgghgftgffg/amox_pi_extensions_lean.git
cd amox_pi_extensions_lean
node scripts/install-extension.mjs amox-high-level
```

See [MAINTENANCE.md](MAINTENANCE.md) for the maintenance boundary.

Run `/reload` after installing into an open session.

## Quick start

Mark the reply you want summarized with `+hl`:

```text
Refactor the parser and explain the trade-offs +hl
```

The marker is removed before the prompt is sent. When the reply finishes, Pi stores a high-level card in the session.

You can also summarize the latest reply after the fact:

```text
/hl
```

Existing cards are available through:

```text
/hl-history
```

Use `/hl-status` for the current state and actions, or `/hl-settings` to change the mode, model, thinking level, thresholds, timeout, and prompt.

### In the terminal

In this Pi session, High Level displays a four-bullet card below the full CUDA reply. The `HL` indicator in the status line opens the High Level menu when pi-starline is installed.

[![Pi terminal with a full reply about CUDA, a High Level summary card below it, and the HL indicator in the status line.](https://amox.cc/images/pi/my-pi-example.png)](https://amox.cc/images/pi/my-pi-example.png)

### Example with `+hl`

For a documentation project, try asking Pi how its search index works and which checks have run.

```text
Explain how the docs search index works, what we verified, and what still needs testing. +hl
```

Here are the full reply and the card from the [project site’s documentation search example](https://amox.cc/pi/#pi-high-level).

<details>
<summary>Original reply</summary>

The sample documentation project now indexes documentation at build time and stores each section’s title, heading, and URL. Search results present the page title and the matching heading, and each result links to the corresponding section anchor. The build completed successfully, and the keyboard navigation checks passed. At present, the reported results cover the build and keyboard navigation checks only.

Including the section heading in each result helps distinguish multiple matches from the same page. A reader can identify which passage is relevant without opening the page first. The link to the section anchor allows the reader to move directly to that passage rather than scanning the full document.

Because the index is generated data, source changes are not reflected until a fresh build runs. Editing a heading, anchor, or title in the source does not update stored entries automatically. A rebuild regenerates the section data and keeps results consistent with the current documentation.

Future checks could cover duplicated headings, renamed anchors, and an empty query. Duplicated headings would test whether results remain distinguishable when section labels repeat. Renamed anchors would test whether links continue to reach the intended passage after source changes. An empty query would test the interface’s behavior when no search term is supplied. These checks are suggested and have not been reported as completed.

</details>

#### High Level card

- The project now builds a docs index at build time storing each section’s title, heading, and URL. Results show the page title and heading and link to the section anchor.
- Build and keyboard navigation checks passed. These are the only checks reported.
- Headings distinguish multiple matches from the same page, and anchor links take readers to the relevant passage.
- After changing the documentation source, run a fresh build to update the index.
- Duplicate headings, renamed anchors, and an empty query are suggested checks that remain unverified.

Use `/hl-history` to find the card across branches of the current session. Choose **Open original** to jump back to the source reply or **Regenerate** to run the summary again with your current settings.

### Waiting animation

Without pi-starline, the animated waiting card appears above the editor during the separate summary request and clears when it finishes. You can turn it off under **Waiting animation** in `/hl-settings`.

![High-level waiting animation (resting)](assets/wait-animation-rest.png)
![High-level waiting animation (tapping)](assets/wait-animation-tap.png)

## Commands

| Command | Effect |
| --- | --- |
| `/hl` | Summarize the latest reply, or open its existing card in history |
| `/hl-status` | Show summary state and open the action menu |
| `/hl-history` | Browse cards in this session, including cards on other branches |
| `/hl-settings` | Choose the mode, model, thinking level, thresholds, timeout, prompt, and fallback menu |

`+hl` works in three ways:

- `your prompt +hl`: summarize the reply to that prompt.
- `+hl` alone while Pi is busy: arm or disarm the active reply.
- `+hl` alone while idle: summarize the latest reply.

Replies shorter than 160 characters and fewer than 4 non-empty lines are skipped.

## Summary modes

| Mode | Behavior |
| --- | --- |
| `manual` | Summarize only when you use `/hl` or `+hl` |
| `auto` | Summarize a completed reply when either threshold is met |
| `minChars` | Summarize only when the character threshold is met |
| `minLines` | Summarize only when the line threshold is met |

Character thresholds start at 200; line thresholds start at 4.

## Thinking level

Summary requests use their own thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.

Some providers count reasoning tokens against the output cap. This extension reserves 320 answer tokens beyond the thinking budget (`minimal` 1,024, `low` 2,048, `medium` 8,192, `high` 16,384), then clamps to the model's maximum. `xhigh` and `max` use the `high` budget; unsupported levels are clamped to the nearest supported level. These budgets are internal to the extension.

## Settings

All settings share `~/.pi/agent/pi-high-level.json`. Set `PI_CODING_AGENT_DIR` to use a different Pi agent directory.

```json
{
  "model": "auto",
  "thinking": "minimal",
  "mode": "manual",
  "timeoutMs": 18000,
  "auto": {
    "minChars": 1200,
    "minLines": 28
  },
  "prompt": "Write three concise bullets.\n\n{{answer}}",
  "fallbackMenu": true,
  "waitingAnimation": true
}
```

- `model`: omitted or `current` uses the session model; `auto` prefers an authenticated Haiku, Flash, Mini, Nano, or Instant model; `provider/id` selects an exact model.
- `thinking`: reasoning level for summary requests.
- `mode`: one of `manual`, `auto`, `minChars`, `minLines`.
- `timeoutMs`: clamped to 3–120 seconds.
- `auto.minChars` / `auto.minLines`: thresholds used by the selected mode.
- `prompt`: summary instructions. If the file or prompt is missing, or the prompt is blank, the extension writes the built-in text on startup. Existing custom prompts are preserved.
- `fallbackMenu`: use Pi's native select menus when pi-starline is unavailable. Defaults to `true`.
- `waitingAnimation`: show the waiting card without pi-starline. Defaults to `true`.

Configs written with the old `auto.enabled` field are migrated to `mode` automatically.

CLI flags override the saved model, mode, and thinking level for one launch:

```bash
pi --hl-model auto --hl-auto 1200c --hl-thinking low
```

## History

`/hl-history` lists cards from the current session only, including cards on other branches. The picker opens even when there are no cards, showing an empty list.

Selecting a card offers:

- **Open original**: navigate back to the assistant reply before its card. This moves the session position; new prompts continue from there.
- **Regenerate**: summarize that reply again with the current settings.

Cards support Ctrl+O expansion. In fullscreen mode, a left click also expands or collapses a card.

## pi-starline menu

With pi-starline installed, the `HL` status pill opens a bubble with the current state and actions:

- Summarize latest reply
- History
- Settings

Without pi-starline, the same actions are available through Pi's native menus. Set `fallbackMenu` to `false` to disable the native fallback; commands then show information only.

## Custom prompt

Edit `prompt` in `pi-high-level.json` and save the file. The next summary reads the saved prompt. To restore the built-in text in the file, choose **Prompt → Reset to built-in prompt** in `/hl-settings`.

The built-in instructions are:

```text
Summarize the assistant's final answer at a high level.
Write 3 to 5 concise lines or bullets in the answer's language.
Focus on the conclusion, key decision/trade-off, and concrete change or next step.
Do not repeat intermediate steps, code blocks, or long file lists.
Do not add a title or preamble.
```

An inline prompt may contain `{{question}}` and `{{answer}}`. Without either placeholder, both XML-style blocks are appended. Question text is clipped to 1,200 characters, answer text to 16,000 characters, and custom instructions to 8,000 characters.

## How it works

Each summary is one extra provider request. The question and answer go to the configured summary provider, which may charge for the request and apply its own data policy. Only the resulting card is excluded from later model context; the original reply remains part of the session.

## Compatibility

- Pi 1.6.0 or newer.
- `registerEntryRenderer`, `navigateTree`, and an authenticated model.
- Linux, macOS, and Windows terminals supported by Pi.
- pi-starline 0.13.0 or newer for the status pill; not required.

## Development

From this package directory:

```bash
npm run check
```

From the repository root:

```bash
npm test
```

Tests load TypeScript through `jiti` and run on Node 22.19 or newer.

## Credits

Original project: [z472421519/pi-high-level](https://github.com/z472421519/pi-high-level), MIT License, Copyright (c) 2025 z472421519.

Maintained fork and additions: gfgghgftgffg.
