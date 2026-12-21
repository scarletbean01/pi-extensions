# 08: Reports, viewer and manifests

**What to build:** An operator sees an Antigravity delegate in reports, the viewer and run manifests exactly as they see Claude and Codex delegates, with no new display to learn. See the [spec](../spec.md) (User Stories 53-54).

**Blocked by:** 01, 02

**Status:** done — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22 against code, docs and tests

- [x] Reports and the viewer show harness `antigravity`, permission posture, normalized usage, error class and a link to the stored transcript, with `bypass` flagged as unbounded external effects.
- [x] `v12` manifests and completions list the delegate runner kind and extension for Antigravity nodes, and non-delegate runs keep their existing formats.
- [x] Usage a harness does not report (cache-write tokens) shows as unreported, not zero.
- [x] The existing delegate reporting and viewer tests gain an `antigravity` case, and a Factory blueprint or `plan_file` containing an Antigravity node publishes and renders.
