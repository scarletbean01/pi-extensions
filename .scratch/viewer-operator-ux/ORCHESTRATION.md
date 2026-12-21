# Orchestrating the viewer-operator-ux build

Spec: `spec.md`. Tickets: `issues/01` to `issues/09` (01 done). Prepared 2026-12-21. Route chosen by the owner: Claude Code subagents (the `builder` agent type per ticket, an independent read-only Opus `reviewer` at medium effort per ticket). The repo-root `ORCHESTRATION.md` describes a Pi Bootstrap graph route; it is not used here because that route needs `bootstrap_generate`.

The orchestrator implements nothing and reviews nothing itself. It prepares worktrees and briefs, launches fresh subagents, merges, and keeps the tracker current.

## Order and branches

Strictly one ticket at a time, 02, 03, 04, 05, 06, 07, 08, 09 (all edit the same client script, stylesheet, viewer guide and tests).

- Integration branch `feature/viewer-operator-ux` from `main` (worktree `/home/deplague/.cache/viewer-operator-ux-work/integration`). The owner decides when it goes to `main`; nothing is pushed.
- Worktree per ticket: `/home/deplague/.cache/viewer-operator-ux-work/wt-NN`, branch `ticket/vox-NN` from the integration tip. Merge `--no-ff`, message `Merge ticket/vox-NN: <title> (ticket NN)`.
- Tracker updates (status `done — merged to feature/viewer-operator-ux`, ticked verified criteria, verification note) are docs-only commits on the integration branch.
- The prototype (`prototype/viewer-overview`, commit `65a5e44`) is a primary source for ticket 03 only; it never merges.

## Roles

| Step | Agent |
| --- | --- |
| Build and fix rounds | `builder` subagent (fresh each ticket; the same builder is continued for that ticket's fix rounds) |
| Independent review | `reviewer` subagent, `model: opus`, `effort: medium`, read-only, findings written to the scratchpad; one session per ticket, later rounds review only the new delta |
| Merge, status, tracker | the orchestrator |

If a ticket proves harder than the `builder` agent type, tell the owner before moving a fix round to `senior_builder`.

## Baseline (integration tip `e95651f`)

- Viewer suites: `timeout 900 node --test --experimental-strip-types --test-force-exit --test-timeout=60000 bootstrap/factory-web-viewer*.test.ts bootstrap/factory-viewer-command.test.ts bootstrap/delegate-viewer.test.ts` → 137 pass, 0 fail.
- Docs: `timeout 600 node --test --experimental-strip-types --test-force-exit --test-timeout=60000 bootstrap/docs.test.ts` → 17 pass.
- Typecheck: `node bootstrap/run-tests.ts typecheck` reports UNVERIFIED on this machine (no valid Pi TypeScript declarations at `/usr/lib/pi`). Do not call it a pass; report it as unverified. `PI_BOOTSTRAP_TYPECHECK_PI_ROOT` can point at an npm-installed `@earendil-works/pi-coding-agent` if the owner installs one.
- Deterministic: `timeout 1500 node bootstrap/run-tests.ts deterministic`; baseline on the integration tip: 2433 tests, 2428 pass, 1 fail, 4 skipped. The one failure is pre-existing and unrelated: `delegate-runner.test.ts` "delegate fails output contract when required artifact is missing, explicit artifact escapes scope, or required check lacks evidence" (ENOENT on a temp `external.result.json`). The 4 skips are missing-capability skips, not coverage. Any other failure is new.

## Reviewer checks

Every acceptance criterion against code and tests; whole-body private-sentinel scans on every endpoint (prompts, briefs, tokens, endpoint paths, worker config, metrics, artifact paths, absolute paths); viewer stays read-only and loopback-only; the Materialize guard test passes with no new allowlist entry; strict CSP, no external requests, no inline script; keyboard and screen-reader behaviour; no stale claims left in `bootstrap/README.md`, `bootstrap/HOST.md` or the viewer guide; every claim in the builder's report backed by a command run.

## Ask the owner

Merging the integration branch into `main`, any push, a third failed review round, a tier change, a spec/ticket conflict, and installing Pi declarations for the typecheck gate.
