# 08: Outcome, metrics and viewer surfaces for exports

**What to build:** When an operator records what became of a change, the exported pull request is right there. `/factory outcome` shows the export link and, where a read token is available, its current provider state as a read-only hint; `/factory metrics` can count exports; the read-only viewer shows export records. Outcomes stay a human statement and nothing is recorded automatically. See Outcome and receipt surfaces in the [spec](../../graph-evolution/spec-factory-intake-export.md), [docs/factory-web-viewer.md](../../../docs/factory-web-viewer.md) and the P2 outcome record.

**Blocked by:** 07

**Status:** ready-for-agent

- [ ] `/factory outcome` shows the exported pull request (number and link) for the input; with a read token it also shows its provider state (open, merged or closed) labelled as a hint; without a token it shows the link and says the state is unavailable.
- [ ] No outcome is ever recorded automatically; the hint never pre-fills or selects `merged`, `reverted` or any other outcome, and a recorded outcome still needs the human's explicit choice.
- [ ] `/factory metrics` may report an export count and exported-input share as a new, clearly separate figure; every existing metric is unchanged and stores with no exports render exactly as before.
- [ ] The read-only viewer shows export records for an input; it adds no mutating controls and the existing read-only guard and web-viewer tests still pass.
- [ ] Metrics and viewer read paths stay passive: they do not migrate a v14 store and they fail closed on a missing export table.
- [ ] Tests: outcome display with and without a token, provider state hint for open, merged and closed, no auto-recording, metrics with and without exports, viewer output.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-web-viewer.md` is updated where this ticket changes it, and stale claims are removed.
