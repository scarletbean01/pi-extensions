# 15: 100,000-file snapshot benchmark and latency ceiling

**What to build:** A benchmark script proves the snapshot scales and sets the latency ceiling from measured data before P0 is called done. See the Snapshots acceptance in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 08, 09.

**Status:** ready-for-agent

- [ ] A benchmark script (not part of the default suite) builds a 100,000-file fixture larger than 64 MiB including ignored and untracked inputs.
- [ ] Capture is complete and repeatable on that fixture; end-to-end capture and comparison are measured on documented hardware, with cold and warm results reported separately.
- [ ] The latency ceiling is set from the measured baseline and recorded in the documentation; this supersedes the roadmap's earlier index-only shortcut and `< 200 ms` assumption, which are corrected.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
