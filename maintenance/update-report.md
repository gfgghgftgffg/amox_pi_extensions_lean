# Local upstream maintenance

Base: 80d21dfaeddecf33c389e83078a7fdbcb442823e
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.13

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.13:start -->
- On non-Windows hosts, timed-out goal verification commands now stop the shell’s process group, so children in that group no longer keep completion waiting by holding the output pipes open. Windows keeps its existing cleanup behavior.
- Verification still runs only for trusted commands, before the completion audit. The five-minute timeout, Goal tool arguments, and two-tool model interface are unchanged.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.13:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
