# Local upstream maintenance

Base: bf43927bda79ceee6aeb169e78834cb1cdcc8efc
Release after verified merge: @gfgghgftgffg/pi-goal-x-lean@0.1.9
Release after human merge: @gfgghgftgffg/pi-task-router-lean@0.1.0
Release after human merge: @gfgghgftgffg/pi-task-router-lean@0.1.1

<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.1:start -->
- Custom tool templates now check the Pi tool registry capabilities at runtime. Newer Pi versions can use configured tool templates when the required interfaces are available.
- List optional role descriptions when discovering routes, so the parent can choose the appropriate role before comparing its model candidates.
<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.1:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.0:start -->
- Route Pi subagents and native workflow steps through configurable model candidates. The bundled routing file defines five roles and nine candidates.
- Set each role’s instructions and tool allowlist in `routing.toml`. Run `/reload` to apply edits to new dispatches.
<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.0:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.9:start -->
- Goal now pauses after repeated automatic runs without counted tool calls (four by default in ordinary mode), with optional goal runtime and audit limits available through upstream settings.
- Goal prompt caching can resume from matching saved session history; `/goal-status verbose` reports observed cache reads when usage data is available. Resuming over RPC no longer waits for TUI-only focus or resume prompts.
- A trusted project verification command can run before completion auditing and reject completion on failure. The docs explain headless auto-confirmation and how to keep approval-file sync an explicit choice. The two-tool model surface and tracked subagent wait behavior are unchanged.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.9:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
