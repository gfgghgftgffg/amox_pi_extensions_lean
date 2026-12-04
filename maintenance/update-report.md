# Local upstream maintenance

Base: c87f9de34f2dec0ec94aaf3e910c9716309ddcdb
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.11

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.11:start -->
- Update Claude Bridge prompts for active goals to keep request prefixes stable and omit live usage and idle countdowns.
- Preserve goal notes in the Pi session on Claude Bridge. Session sync can include task evidence and auditor excerpts after compaction.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.11:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
