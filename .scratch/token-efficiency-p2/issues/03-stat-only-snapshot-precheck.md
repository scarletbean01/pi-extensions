# 03: Stat-only pre-check for oversized write-scope snapshots

**What to build:** Add a bounded metadata-only size pre-pass to filesystem snapshot capture so repositories exceeding the snapshot byte ceiling fail fast as `unknown` without opening or SHA-256 hashing hundreds of megabytes per **Attempt**.

Spec: `../spec.md` (User Stories 11–13; Implementation Decisions: Section 3; Testing Decisions: Seam 2).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Directory snapshot capture runs a bounded `lstat`-based metadata walk (enforcing the same symlink, cycle/root, file-count, and time limits) to sum regular file sizes and symlink target UTF-8 byte lengths before opening or hashing any file content.
- [ ] When the stat-only pre-pass exceeds `maxBytes`, `maxFiles`, or `maxTimeMs`, snapshot capture returns the exact same diagnostic error string (e.g., `Snapshot exceeded <maxBytes> bytes`) with zero file opens, reads, or SHA-256 hashes.
- [ ] When the pre-pass fits within budget, the existing verified read-and-hash pass runs with all TOCTOU `fstat`/re-stat and hash-cache guarantees intact.
- [ ] Snapshot and write-scope test suites verify zero file reads/hashes on oversized fixtures (via existing read instrumentation callbacks) and confirm identical `unknown` status behavior.
