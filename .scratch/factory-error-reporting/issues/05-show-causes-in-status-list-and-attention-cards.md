# 05: Show failing-node causes in `status` list and viewer Attention cards

Spec: `../spec.md` (stories 10, 13)

**What to build:** Operators scanning `pi-factory status` across factories or looking at the viewer's Overview and Attention tabs immediately see which **Node** failed and why, replacing hardcoded Attention boilerplate with the actual failing-node cause.

**Blocked by:** 04 (Unify Command and Delegate node failure summaries)

**Status:** ready-for-agent

- [ ] `pi-factory status` list view shows the failing **Node** and a one-line scrubbed cause in the dim note line under factories whose latest run failed or needs attention
- [ ] Viewer Attention cards for `failed_run` and recent failed/partial `result` items display the failing-node summary / **Failure trace** excerpt instead of hardcoded boilerplate (`"A launch or run failed, or its wrap-up could not finish cleanly."` / `"This run settled without a clean result."`)
- [ ] Text remains bounded, free of terminal control characters, and sanitized against blocked paths and artifact paths
- [ ] Covered via the Factory CLI + Viewer HTTP/SPA seam (including SPA card/attention rendering assertions)
