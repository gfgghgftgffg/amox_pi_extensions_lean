# Local upstream maintenance

Base: a825f322c5366edac005dd5f60760c8dabb0222b
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.12

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.12:start -->
- Load the new upstream Goal engine on demand, while keeping the seven native operations available through the existing two-tool model surface.
- Preserve subagent isolation and background-work holds by attaching the scheduler guard before the upstream shell replays session and turn events.
- Record cache-drop diagnostics as numeric usage in the existing goal ledger. Upgrade devices that share a Goal pool together because older engines skip this new event type.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.12:end -->

Release after verified merge: @gfgghgftgffg/amox-high-level@0.1.6

<!-- amox-release-summary:@gfgghgftgffg/amox-high-level@0.1.6:start -->
- Show the High Level terminal screenshot and the complete documentation-search reply alongside its summary card in the English and Chinese READMEs.
- Display the registered tool-definition totals for the four lean wrappers in both root READMEs and refresh the figures with the contract snapshot.
<!-- amox-release-summary:@gfgghgftgffg/amox-high-level@0.1.6:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
