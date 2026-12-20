# 08: Reports, viewer and manifests

**What to build:** An operator sees an Antigravity delegate in reports, the viewer and run manifests exactly as they see Claude and Codex delegates, with no new display to learn. See the [spec](../spec.md) (User Stories 53-54).

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] Reports and the viewer show harness `antigravity`, permission posture, normalized usage, error class and a link to the stored transcript, with `bypass` flagged as unbounded external effects.
- [ ] `v12` manifests and completions list the delegate runner kind and extension for Antigravity nodes, and non-delegate runs keep their existing formats.
- [ ] Usage a harness does not report (cache-write tokens) shows as unreported, not zero.
- [ ] The existing delegate reporting and viewer tests gain an `antigravity` case, and a Factory blueprint or `plan_file` containing an Antigravity node publishes and renders.
