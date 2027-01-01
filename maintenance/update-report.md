# Local upstream maintenance

Base: 780fdd4456c4d0052a9ad69dde861ca888d41250
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.18

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.18:start -->
- Update pi-goal-x to 0.40.0. File-backed sessions now watch for Pi Roam changes and can import messages from Roam-marked chats.
- Print and JSON runs that work on goals now distinguish blocked (3), paused (4), budget-limited (5) and active (6) from completion (0) and Pi errors (1). JSON and RPC clients can read pi-goal-state events.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.18:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
