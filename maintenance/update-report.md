# Local upstream maintenance

Base: ca834d7a55332bec791505df6506e25ba7bc3109
Release after verified merge: @gfgghgftgffg/rpiv-todo-lean@0.1.19
Release after verified merge: @gfgghgftgffg/pi-subagents-lean@0.1.28
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.10
Release after verified merge: @gfgghgftgffg/amox-high-level@0.1.5

<!-- amox-release-summary:@gfgghgftgffg/amox-high-level@0.1.5:start -->
- Show a four-line Bongo Cat animation above the Pi editor while a high-level summary is generated.
- The animation is on by default and can be turned off in `/hl-settings`. Pi sessions using pi-starline hide both the animation and its setting.
<!-- amox-release-summary:@gfgghgftgffg/amox-high-level@0.1.5:end -->

<!-- amox-release-summary:@gfgghgftgffg/rpiv-todo-lean@0.1.19:start -->
- Embedded Pi hosts can now read Goal dashboard snapshots and settings or request controls through the upstream in-process event bus, without mounting the terminal widget. This adds no model tools.
- `/goal-status verbose` can report changes to the tool list, system prompt or settled history between provider requests, helping diagnose prompt-cache misses.
- Reviewed the Todo and Subagents lean-author updates against the exact before/after sources. Their engine pins already match; existing RPC session isolation, native result forwarding and Goal child-session ownership are preserved.
<!-- amox-release-summary:@gfgghgftgffg/rpiv-todo-lean@0.1.19:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-subagents-lean@0.1.28:start -->
- Embedded Pi hosts can now read Goal dashboard snapshots and settings or request controls through the upstream in-process event bus, without mounting the terminal widget. This adds no model tools.
- `/goal-status verbose` can report changes to the tool list, system prompt or settled history between provider requests, helping diagnose prompt-cache misses.
- Reviewed the Todo and Subagents lean-author updates against the exact before/after sources. Their engine pins already match; existing RPC session isolation, native result forwarding and Goal child-session ownership are preserved.
<!-- amox-release-summary:@gfgghgftgffg/pi-subagents-lean@0.1.28:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.10:start -->
- Embedded Pi hosts can now read Goal dashboard snapshots and settings or request controls through the upstream in-process event bus, without mounting the terminal widget. This adds no model tools.
- `/goal-status verbose` can report changes to the tool list, system prompt or settled history between provider requests, helping diagnose prompt-cache misses.
- Reviewed the Todo and Subagents lean-author updates against the exact before/after sources. Their engine pins already match; existing RPC session isolation, native result forwarding and Goal child-session ownership are preserved.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.10:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
