# 01: Pin factory knowledge at launch

**What to build:** A project owner can keep **Factory knowledge** in `.pi/factory-knowledge/`: an index of topics and one shard per topic, human-written and tracked in git. The factory never writes it. At launch the factory validates the index once, copies the shards into the run's session directory, and records one canonical digest plus the topic IDs in the run manifest, so edits made during the run, and parked revisions, see identical bytes. Follow the **Learned constraints** precedent: typed, digest-pinned evidence persisted before any Host starts and verified at worker admission, captured outside the release hook per the module-boundaries decision. See the Factory knowledge and Schema batching decisions in the [P3 spec](../../factory-alignment/spec-p3.md).

**Blocked by:** The P0 build must be merged.

**Status:** ready-for-agent

- [ ] Launch reads and validates the knowledge index once. A valid index is pinned: shards are copied into the run's session directory, and one canonical digest and the topic IDs are recorded in the manifest.
- [ ] The caps fail launch closed with a message naming the problem: more than 32 topics, a shard over 64 KiB, total over 1 MiB, a symlink, or a malformed entry. There is never a partly pinned run.
- [ ] A project with no knowledge directory launches exactly as it does today, with no digest recorded and no behavior change.
- [ ] Worker admission verifies the recorded digest against the pinned session copy and refuses a mismatch.
- [ ] Editing a shard in the checkout mid-run is invisible to the run, and a later run of the same factory after an edit records a different digest.
- [ ] The factory never writes anything under `.pi/factory-knowledge/`.
- [ ] Exactly one manifest and task-input version bump carries the digest and topic IDs, set to 11 (see the README's batching rule). There is no SQLite change and no further bump in any other P3 ticket.
- [ ] Knowledge composes with learned constraints, Risk lanes, command nodes and graph review in one run. Today's version gates test exact equality (manifest and worker-config parsing and `expectedResultVersion` in `session-store.ts`, the record version in `review-loop.ts`, the choice in `launch.ts`), so each must accept 11, with tests for the combinations.
- [ ] No new dispatcher tool, and the serialized dispatcher tool schemas gain zero bytes against the existing ceiling.
- [ ] Tests, following the learned-constraints precedent: a valid index is pinned with a digest and topic IDs; each over-cap, symlinked and malformed case fails launch closed; an absent directory leaves launch unchanged; a mid-run shard edit is invisible; admission verifies the digest and refuses a mismatch; older manifests still read; the tools-budget test passes.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` is updated where this ticket changes it (layout, caps, manifest version), and stale claims are removed.
