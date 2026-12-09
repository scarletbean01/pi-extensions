# 09: Lane snapshot v2 on the shared capture

**What to build:** **Risk lane** assessment uses the shared snapshot, so lanes work on large repositories and `contained` is reachable again. See the Snapshots decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 08.

**Status:** ready-for-agent

- [x] Lane snapshots are written at v2 using the shared capture, with no SQLite or manifest bump.
- [x] Unknown or incomplete scope keeps the existing floor: `closed` when a closed lane is configured, otherwise `wide`.
- [x] A retargeted symlink is classified against both its old and new targets.
- [x] Legacy lane baselines are readable as history only; a run crossing the upgrade with a legacy baseline reports unknown change scope and never takes a replacement baseline after work has started.
- [x] Lane tests cover `contained`, `wide`, `closed`, incomplete evidence, symlink retargeting, and the legacy-baseline case on real temporary checkouts.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
