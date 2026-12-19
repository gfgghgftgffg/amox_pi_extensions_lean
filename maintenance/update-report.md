# Local upstream maintenance

Base: e9f0daf2b83667f1fded209d7792ea476d7fb49a
Release after human merge: @gfgghgftgffg/pi-goal-x-lean@0.1.16
Release after human merge: @gfgghgftgffg/pi-task-router-lean@0.1.5
Release after human merge: @gfgghgftgffg/pi-subagents-lean@0.1.30

<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.5:start -->
- Run compatible Subagents Lean releases without a wrapper-version allowlist. The router checks the active executor, its v1 child context and the exact installed engine before routing work.
- When packages change during a session, compare the running and installed versions in the diagnostic and reload or restart Pi.
<!-- amox-release-summary:@gfgghgftgffg/pi-task-router-lean@0.1.5:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-subagents-lean@0.1.30:start -->
- Report the loaded wrapper and engine versions to Task Router while retaining child detection across reloads. Update Task Router alongside Subagents Lean before dispatching routed work.
<!-- amox-release-summary:@gfgghgftgffg/pi-subagents-lean@0.1.30:end -->

<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.16:start -->
- Configure Goal X 0.37.1 dashboard layout, wording and separate goal, draft and auditor instructions without adding model-facing tools.
- Keep ledger notifications local to the originating Goal instance across concurrent sessions and reloads. A trusted global JavaScript module can receive events and customize the dashboard.
<!-- amox-release-summary:@gfgghgftgffg/pi-goal-x-lean@0.1.16:end -->

Source review: [agent-review.md](agent-review.md).
