# 01: Tracer: v15 export records, readable in receipt and inspect

**What to build:** The factory store can durably hold an export record for a settled input, and an operator can see it. This ticket takes the single SQLite bump of this track (v14 to v15), creates the append-only `factory_input_exports` table, and renders any rows in `/factory receipt` and `/factory inspect` (and the read-only `factory_inspect` receipt action). Nothing writes the table yet except a test seam, so the schema churn is paid once and every later ticket builds on a real record. See Persisted schema and Outcome and receipt surfaces in the [spec](../../graph-evolution/spec-factory-intake-export.md) and [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Blocked by:** None within this track (can start immediately), once the factory-alignment P0 build and P2 (v10 completion bump, v14 store bump) are merged.

**Status:** ready-for-agent

- [ ] `FACTORY_STORAGE_VERSION` becomes 15 with an append-only `factory_input_exports` table: input id, monotonic sequence, provider, remote references (pull request number and URL, comment id), bundle digest, human `recorded_by`, record digest.
- [ ] A v14 store migrates forward without data loss on the first explicit write path; read-only paths (`inspect`, `list`, `receipt`, the web viewer) read v14 without mutating or upgrading it.
- [ ] Readers fail closed on a missing export table or a newer version; no `WorkerCompletion` or manifest change and no change to `factory_inputs`.
- [ ] `/factory receipt` and `/factory inspect` (and the existing `receipt` action of `factory_inspect`) show export records in sequence order; stores with no exports render exactly as before.
- [ ] The batching rule is stated where the version constants live: this track takes exactly one SQLite bump and no later ticket here adds another.
- [ ] No new dispatcher tool, no new `factory_inspect` action, and zero added dispatcher schema bytes; the existing tools-budget test passes.
- [ ] Tests: v14 to v15 migration with data intact, read-only read of v14, missing-table and newer-version failure, append-only sequence and record-digest validation, receipt and inspect output with and without exports.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-versions.md` is updated where this ticket changes it (store version), and stale claims are removed.
