# Local upstream maintenance

Base: 966bf1368b9cefe55f33f905949235740ff4350f
Release after human merge: @gfgghgftgffg/pi-subagents-lean@0.1.29
Release after human merge: @gfgghgftgffg/pi-goal-x-lean@0.1.14
Release after human merge: @gfgghgftgffg/amox-pi-sync@0.1.17
Release after human merge: @gfgghgftgffg/pi-task-router-lean@0.1.4

<!-- amox-release-summary:@gfgghgftgffg/pi-subagents-lean@0.1.29:start -->
- Subagents 0.27.0 groups new child sessions by parent ID. Existing sessions stay in place. Set `sessionLayout` to `flat` to keep the old layout.
- Workflow replay looks up saved runs on the current branch. Minimal callers without a session manager can still validate scripts.
<!-- amox-release-summary:@gfgghgftgffg/pi-subagents-lean@0.1.29:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.14:start -->
- Goal X 0.36.2 continues in the same turn after task confirmation in print and JSON modes.
- Goal now reads structured Subagents results. Queued work keeps the goal waiting, and a shutdown notice for an earlier run cannot release a newer one.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.14:end -->

<!-- amox-release-summary:@gfgghgftgffg/amox-pi-sync@0.1.17:start -->
- Sync preserves flat and nested child sessions together. It keeps the paths in saved records unchanged, so workflow recovery still requires access to the referenced files.
- Cleanup skips ambiguous names and protects unreadable parents. Pull changes from other devices before previewing a session tree deletion.
<!-- amox-release-summary:@gfgghgftgffg/amox-pi-sync@0.1.17:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.4:start -->
- Task Router supports Subagents Lean 0.1.29 with engine 0.27.0 and retains compatibility with engine 0.26.3.
- Routed workflows stay protected when they finish on another branch. Start a new routed workflow after reload. Ordinary workflows can still use native replay.
<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.4:end -->

Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.13
Release after human merge: @gfgghgftgffg/amox-pi-freehand@0.2.1
Release after human merge: @gfgghgftgffg/pi-task-router-lean@0.1.3
Release after human merge: @gfgghgftgffg/amox-high-level@0.1.6

<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.3:start -->
- Customize the parent agent's routing guidance with the top-level `prompt` in `routing.toml`. Run `/reload` to apply changes. Omit the field to inherit the bundled guidance or set `prompt = ""` to disable it while keeping the tool available.
- The bundled configuration uses GPT-6.3 Astra low for five routine candidates. The reasoning hints now follow task difficulty, and the parent can request independent verification when useful. Existing personal model selections stay in effect.
<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.3:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.2:start -->
- Result checks now read only new entries as a session grows and rebuild saved route checks when you switch branches or rewind.
- Resume reports a lookup timeout separately from an unavailable agent. Workflows with identical inline scripts share the source while keeping their arguments and replay tokens separate.
<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.2:end -->

<!-- amox-release-summary:@gfgghgftgffg/amox-high-level@0.1.6:start -->
- High Level skips history reads during tool calls and on unmarked replies in manual mode.
- Summary extraction scans backward to the latest question and keeps the preceding explanation when the final reply is only a short confirmation.
<!-- amox-release-summary:@gfgghgftgffg/amox-high-level@0.1.6:end -->

<!-- amox-release-summary:@gfgghgftgffg/amox-pi-freehand@0.2.1:start -->
- Freehand asks the model to review the full visible history when input crosses a configurable soft budget (64,000 tokens by default, capped at 70% of the model window). The model can keep useful evidence or write its own summaries.
- Freehand protects user instructions from rewrites, respects context filters when exposing originals, and keeps extension control messages out of the editable transcript.
- When a provider rejects the edited history structure, Freehand can restore the previous branch projection. Overflow recovery has separate limits for temporary file-backed views and model reviews, and checks the full edited input before resuming the task.
- If automatic recovery cannot shrink the input further, submit a local edit and use `/freehand-recover` before retrying. The default configuration does not fall back to Pi's summarizer.
- Windows sessions now reuse read-only original files when refreshing the transcript, avoiding permission errors on repeated requests.
<!-- amox-release-summary:@gfgghgftgffg/amox-pi-freehand@0.2.1:end -->

<!-- amox-release-summary:@gfgghgftgffg/amox-pi-freehand@0.1.1:start -->
- Freehand now adds its editing instructions to Pi 1.8’s existing system prompt, preserving the tool descriptions, project instructions, skills, and rules supplied by Pi and other extensions.
- Set `manageCompaction` to `false` to keep model-directed editing while Pi or another extension handles compaction. Freehand yields context management to an active Autoresearch loop and resumes when it pauses.
- An invalid configuration disables Freehand on startup. If a reload encounters an invalid file, the session keeps its last valid configuration and reports how to recover.
<!-- amox-release-summary:@gfgghgftgffg/amox-pi-freehand@0.1.1:end -->

<!-- amox-release-summary:@gfgghgftgffg/amox-pi-freehand@0.1.0:start -->
- Add Freehand as a standalone extension requiring Pi 1.8.0 or later. After each tool round the model sees context usage and elapsed time and can shorten, drop, or restore session entries; `on` is the default mode, with `ask` and `off` available per model.
- Context edits stay on the active Pi session branch and are checked against current entry revisions. Freehand rejects stale proposals and edits that would separate a tool result from its call, and keeps original entries and images available for restore within Pi's retained history.
- `/freehand` saves per-model rules and exclusions, `/freehand ask` reviews each proposed edit before it applies, `/freehand review` reopens pending proposals, optional `threshold` and `perToolRun` reminders stay off by default, and the Starline `FH` capsule and optional `freehand_edit` tool are supported.
<!-- amox-release-summary:@gfgghgftgffg/amox-pi-freehand@0.1.0:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.13:start -->
- On non-Windows hosts, timed-out goal verification commands now stop the shell’s process group, so children in that group no longer keep completion waiting by holding the output pipes open. Windows keeps its existing cleanup behavior.
- Verification still runs only for trusted commands, before the completion audit. The five-minute timeout, Goal tool arguments, and two-tool model interface are unchanged.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.13:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
