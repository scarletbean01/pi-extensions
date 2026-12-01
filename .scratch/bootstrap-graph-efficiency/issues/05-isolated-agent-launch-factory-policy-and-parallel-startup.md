# 05: Isolated Pi agent launches by default, factory version policy, and bounded parallel Host startup

**What to build:** Align Bootstrap agent launches with lean isolated Pi execution by default for newly planned runs and newly published factory definition versions (`--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, and `--no-skills` when allowed skills are empty; loading only Coms, the worker extension, and persona-declared extensions) while supporting explicit opt-in escape hatches via persona frontmatter (`inherit_extensions`, `inherit_mcp`) and `bootstrap.json` `isolation` defaults, recording resolved `extensions` and `mcp` policies in new factory `node_policies`, preserving `"inherit"` automatically on pre-change bound factory definition versions, and keeping legacy `chain`/`team` fingerprints unchanged when isolation is not overridden (ADR 0006). In the same launch pipeline, replace sequential node launches with bounded parallel Host launches (concurrency `4`) that drain and persist all in-flight created terminals on partial failure so `bootstrap_cleanup` leaves zero orphans.

Spec: `../spec.md` (user stories 30–33, 39–40; Implementation Decisions: Track 3, Track 4 — Bounded parallel Host launches; Testing Decisions: Seams 1 & 3). Related ADR: ADR 0006.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Isolation policy resolves per node in precedence order: persona frontmatter (`inherit_extensions`, `inherit_mcp`) → project `bootstrap.json` `isolation` (`inheritExtensions`, `inheritMcp`) → global `bootstrap.json` `isolation` → built-in defaults (`false`, `false`), with strict fail-closed validation on malformed `bootstrap.json` `isolation` keys/values.
- [ ] Isolated agents launch Pi with `--no-extensions`, `--no-prompt-templates`, `--no-themes`, `--offline`, `--no-mcp` (unless `inherit_mcp: true`), and `--no-skills` (when `allowed_skills` is an explicit empty list `[]`), loading only explicit `-e` flags for Coms, persona extensions, and the worker extension; `inherit_extensions: true` omits `--no-extensions`.
- [ ] Newly published factory definition versions explicitly record `extensions: "isolated" | "inherit"` and `mcp: "disabled" | "inherit"` in `node_policies`; pre-change bound factory definition versions lacking those fields launch with `inherit_extensions: true` and `inherit_mcp: true` unchanged.
- [ ] Legacy standalone `chain` and `team` plans without explicit isolation overrides produce identical plan fingerprints to before.
- [ ] Multi-node runs launch Host terminals concurrently with bounded concurrency (`4`) and serialized manifest saves; when any launch throws or aborts, all other in-flight launches are drained and every created terminal handle is persisted in `manifest.pane_manifest` before returning the error.
- [ ] Deterministic factory-version, fingerprint, and fake-Host parallel-launch/drain tests plus real-Pi runtime isolation tests (proving ambient extensions, MCP, and skills are blocked when isolated and inherited under the escape hatch or pre-change bound version) pass under a bounded timeout.
