# Local upstream maintenance

Base: e4014dddb8880a5d82b0c84f9c3224e0676924ac
Release after verified merge: @gfgghgftgffg/pi-web-access-lean@0.1.22

<!-- amox-release-summary:@gfgghgftgffg/pi-web-access-lean@0.1.22:start -->
- Keep one `web_access` tool and its existing direct local-PDF behavior; expose the new optional search objective and retrieval-only mode restrictions through operation help.
- Configure named search APIs and chain custom page readers with the existing remote-hosted opt-in. Review removed built-in provider names before upgrading; custom searches ignore per-call date filters and filter domains locally. Former search keys alone no longer activate removed providers, and `search1api`/`specstream` must be removed from fetch routes.
- Continue a stored multi-page response without an index to browse the batch or search all pages. Fetch results still separate the full structured body from tool text and storage hints.
<!-- amox-release-summary:@gfgghgftgffg/pi-web-access-lean@0.1.22:end -->

Source review: [agent-review.md](agent-review.md).

The local gate runs real tests, contracts, standalone production installs and both dependency audits. Upstream advisory findings are recorded as warnings, not release blockers. Three-platform CI and fixed-host merge acceptance remain required; this report alone is not a cross-platform attestation.
