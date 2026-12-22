# Local upstream maintenance

Base: 37bce5e78396e995c6e6f858a51aa72234624477
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.17

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.17:start -->
- Upgrade to Goal X 0.39.4 with task templates, scheduling, decision hooks and event sinks. Keep the two-tool Lean interface.
- Review project verify commands before confirming drafts, revisions or direct goals. Headless auto-confirmation can trust these commands without a dialog; set PI_GOAL_AUTO_CONFIRM=0 to disable automatic confirmation.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.17:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
