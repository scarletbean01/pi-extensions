# Stall-diagnostic evidence record (ticket 07)

Status: **evidence record and AGREED rule. Gate CLOSED on 2026-12-12 by operator agreement (constructed histories and pass/fail-only progress accepted for v1); [ticket 08](issues/08-report-suspected-stalls-without-changing-execution.md) is unblocked.**

This record belongs to [ticket 07](issues/07-establish-evidence-for-a-stall-diagnostic.md) and follows the [follow-on spec](spec-follow-ons.md). It adds fixtures, a test and this document only. It changes no execution behavior (Verdicts, routing, ownership, timing, attempt budget, Factory, escalation). It introduces no detector, threshold, automatic stop, stable finding ID or diff fingerprint in runtime code.

## 1. What the pilot actually left behind

The [ticket 03 pilot](issues/03-pilot-structured-review-with-luna-high.md) ran as `pilot-ticket-03-one-real-structured-revi-bc5ba8f3` (Luna builder, thinking high; existing reviewer Persona).

**Surviving sources, and what each contains:**

| Source | Content relevant to a stall diagnostic |
| --- | --- |
| Ticket 03 issue file (commit `bceb8e0`, 2026-12-10) | The run reference and a pointer to a notes file, with all four checklist items ticked. **No Verdicts, no findings, no revision count, no qualitative outcome.** |
| Session `2026-12-11T20-50-10-498Z_01a266de…jsonl` and `2026-12-11T21-01-33-202Z_01a266e9…jsonl` | One line each that echoes the ticket 03 status line (a `grep` of the ticket directory). The rest is planning of tickets 05–08. **No pilot Verdicts or findings.** |
| Other December 11–12 sessions in the same directory | Not related to the pilot's content. `…20-48-05…` has no mention of the pilot at all. |

**Sources that are gone:** the pilot's bootstrap run/session directory and `~/.cache/review-loop-work/notes/03-pilot-structured-review-luna-high.md` (the `notes/` directory no longer exists). `~/.pi/agent/bootstrap-sessions/` holds 56 manifests, but none is the pilot's run. Only 8 of their session directories still exist (all under `~/Projects/log-rotator/.pi/agent-sessions/`), and they are token-benchmark and Factory-demo runs. The one real revision loop found anywhere is `factory_run_exercise-parallel-builders-h-5fd8d323-…` (a human-gate decision, `max_revisions: 1`, one revision, no structured findings). It is a single revision of an unstructured loop, so it can show neither a recurring Blocker nor a stall, and it is not used as evidence here.

**Consequence.** The pilot's actual Verdicts, saved findings per review Attempt, items the builder was asked to address, and revision count **cannot be recovered, and this record does not reconstruct them**. Nothing in the surviving material says whether the pilot saw a recurring Blocker, a stall, an advisory the builder treated as required, polish labeled as a Blocker, or a missed Blocker.

| Case | Status |
| --- | --- |
| Pilot ran to completion with structured review opted in | **Observed** (ticket marked done, run reference exists) |
| Verdicts, finding counts, revisions spent | **Unknown: raw data lost** (not "none") |
| Recurring Blocker across reviews | **Unobserved in surviving evidence** |
| Genuine stall | **Unobserved in surviving evidence** |
| Progress under a recurring Blocker | **Unobserved in surviving evidence** |
| Revision savings from structured review | **Not inferable**: a single run, and its data is gone |

## 2. Replayable histories (all constructed)

Because no real history exists, six histories are **constructed**. Their `provenance` field says `constructed; no recoverable pilot data exists`. They show what evidence *could* separate the cases and what cannot. They do **not** measure how often any signal fires on real loops.

Location: `bootstrap/test-support/fixtures/stall-evidence/<id>.json`. Replay: `timeout 300 node --test bootstrap/stall-evidence.test.ts`. The test checks that:

1. each review result is a valid structured rejection under the real `validateStructuredReviewResult`;
2. each history renders through the real `buildMarkdownReport` / review-history path with its Verdict history and finding lines;
3. wording, repetition and blocker-set shrinkage fail to separate the cases (the stall and the progress histories hold character-identical blocker findings);
4. the documented independent evidence is present in each history, and the proposed rule below reproduces the expected reading.

Fixture shape: `reviews[]` of `{attempt, builder_summary, result (the review's BootstrapResult outputs: verdict + findings), evidence}`, where `evidence = {repo_state: {complete, files: {path: digest}} | null, checks: [{check_id, result, detail, failed_count?}]}` describes the repository and checks the review judged. `expected` records the reading and `why`.

| History | Blocker text | Independent evidence | Reading |
| --- | --- | --- | --- |
| `genuine-stall-resubmitted` | `parseHeader still rejects UTF-8 BOM input` at `src/parser.ts:42` in both reviews | Both reviews judged byte-identical files; `unit` fails with 12 failures both times | **Stall**: the builder resubmitted the same tree |
| `genuine-stall-oscillation` | Reworded every review (so wording cannot catch it); same file | Tree A → B → A (third equals first); `unit` fails 12 / 12 / 12 | Review 1→2 undetermined (changed, flat); review 2→3 **stall** (returned to an earlier state) |
| `progress-12-to-1` | Same area, reworded | `unit` failures 12 → 1; tree changed | **Progress** (this is the spec's 12→1 case) |
| `repeated-text-with-progress` | **Identical to `genuine-stall-resubmitted`**, repeated verbatim | `lint` fail → pass; `unit` failures 12 → 9; tree changed | **Progress**: identical wording, no stall evidence |
| `repeated-text-no-independent-evidence` | Identical, repeated verbatim | No check records, no complete snapshot | **Undetermined**: repetition alone proves nothing |
| `shrinking-set-without-progress` | Blockers 3 → 2 → 1 | `unit` stays at 12 failures; tree changes every attempt | **Undetermined**: shrinking is not progress, and a changing tree is not a stall |

What this shows, and what it cannot:

- Shown: the same saved findings (identical wording, same file, same or smaller blocker count) occur in both a stall and in progress, so the saved findings by themselves cannot decide. Independent evidence from checks and repository state does separate them in these histories.
- Not shown: that the evidence behaves the same on real loops, or what real false-positive or false-negative rates are. These histories were built to illustrate the distinction and cannot validate it.

## 3. What the runtime persists today as independent evidence

Verified against the code at `33bea27`:

| Evidence | Where | Shape today |
| --- | --- | --- |
| Check outcome per attempt | `VerificationRecord` (`bootstrap/verification.ts`) and `BootstrapResult.verification` (`VerificationSummary`, `bootstrap/contracts.ts`) | `check_id`, `result: pass \| fail \| error`, `attempt_id`, applicability. `detail` is free text. **No structured failure/test count.** |
| Repository state per check | `before_snapshot` / `after_snapshot` (`RepoSnapshot`, `bootstrap/snapshot.ts`) | Per-file `sha256` for the check's scope, with a `complete` flag. Scope-limited, not a whole-tree identity. |
| Paths a builder attempt changed | `WriteScopeAssessment.changed_paths` (`bootstrap/write-scope.ts`), surfaced in review history | Paths only. |
| Reviewer findings | `ReportReviewHistory.attempts[].findings` | `severity`, `summary`, `requirement`, `evidence`, `resolution`, optional `file`/`line`. **No identity field across reviews.** |

Gaps that matter:

- **A "12 → 1" progress measure is not machine-readable today.** It exists only in free-text `detail` or in the reviewer's prose. `failed_count` in the fixtures is constructed.
- **Blocker identity across reviews is not persisted.** The rule below uses a shared `file`, which is optional on findings.
- **Snapshot comparability across attempts is unverified** (scope and completeness can differ between checks).

## 4. AGREED rule (operator agreement, 2026-12-12)

> The operator agreed this rule on 2026-12-12 as ticket 08's v1 diagnostic, with accepted caveats: the histories are constructed (§5), step 3's progress is pass/fail-only until a structured check-count slice lands, and step 4's per-attempt state source is a decision ticket 08 must name (§5 closing condition (c)).

The rule is **report-only** and produces a suspicion with reasons, never a Verdict, route, stop or charge. It compares each pair of consecutive structured rejections (review *k−1* and review *k*) and yields exactly one of `suspected_stall`, `progress`, `undetermined`. Only `suspected_stall` is shown to the operator as a suspicion.

1. **Recurrence candidate (by area, never by wording).** Both reviews carry at least one Blocker finding, and at least one Blocker in review *k* names the same `file` as a Blocker in review *k−1*. Otherwise: `undetermined`. Text equality, repetition and a smaller or equal blocker count do not establish or rule out recurrence and are not used. Findings are not given IDs and nothing is fingerprinted.
2. **Independent evidence must exist for both attempts.** At least one check (any `check_id`) must be recorded in both attempts; a check recorded in only one attempt is ignored. "Required" is deliberately not part of the rule: neither `VerificationRecord` nor `VerificationSummary` carries a required flag, so the rule uses only what is persisted. **Amended by ticket 08 fix rounds:** every shared check's after-snapshot must establish complete, same-scope state in both attempts, or the pair is `undetermined`; a subset of comparable shared checks cannot carry a suspicion. Otherwise: `undetermined` ("insufficient evidence is not proof of a stall").
3. **Progress.** If at least one common check improved (`fail`/`error` → `pass`, or, only when a structured failure count exists in both records, a strictly lower count) and no common check regressed, the result is `progress` and nothing is flagged. "Common" means recorded in both attempts. A check *regressed* only when it went `pass` → `fail`/`error`, or when both records carry a structured failure count and the later count is strictly higher. `fail` ↔ `error` is neither improvement nor regression, and a check present in only one attempt is neither.
4. **Suspected stall.** Otherwise, if the repository state after attempt *k* is identical to attempt *k−1*, or equal to the state of any earlier attempt (a return to an earlier state), and no check improved, the result is `suspected_stall`. *Repository state* is compared using the common-check after-snapshots: the scope-limited `after_snapshot` of each shared check's latest verification record. Runtime does not persist a separate per-attempt repository map. **Amended by ticket 08 fix rounds:** an earlier attempt must cover every check in the *k−1*↔*k* comparison with established, same-scope state; matching on a subset is not enough. The report shows the evidence: the attempt numbers, the repeated digest, and the unchanged check outcomes.
5. **Everything else is `undetermined`**, including a tree that keeps changing while checks stay flat. Whether changed-but-flat should ever flag is **deliberately left to real data** (see `shrinking-set-without-progress`, `genuine-stall-oscillation` review 1→2).

Per supporting evidence:

| Rule part | Why, and what supports it |
| --- | --- |
| Recurrence by file, not wording | In the fixtures, wording is identical across stall and progress (`genuine-stall-resubmitted` vs `repeated-text-with-progress`) and different across a real stall (`genuine-stall-oscillation`). Spec: wording and repetition are not sufficient. |
| Missing evidence → undetermined | `repeated-text-no-independent-evidence`; spec: "insufficient evidence is not proof of a stall". |
| Check improvement → progress | `progress-12-to-1`, `repeated-text-with-progress`. |
| Identical/returned state with no improvement → suspect | `genuine-stall-resubmitted`, `genuine-stall-oscillation`. The spec lists a return to an earlier state only as a *candidate* to investigate; this rule uses it only in conjunction with recurrence and no check improvement. |
| Shrinking set ignored | `shrinking-set-without-progress`. |

The test-only `proposedRuleOracle` in `bootstrap/stall-evidence.test.ts` mirrors these steps so the fixtures stay replayable. It is not a detector: no runtime module imports it and ticket 08 must implement against persisted records.

## 5. Historical gate recommendation (superseded): leave the gate OPEN, ticket 08 blocked

Reasons the evidence is not sufficient to close the gate:

1. **No agreement exists.** The operator has not agreed the rule; the ticket requires agreement before the gate can close.
2. **The spec's motivating example is not recognizable from persisted data.** Count-based progress (12 → 1) needs a structured failure count that no record carries today. Without it, `progress` can be established only through pass/fail transitions, and the 12→1 example would fall into `undetermined`. Likewise the per-attempt repository state used by step 4 has no direct runtime equivalent (§3). A rule that cannot recognize its own motivating example from persisted data is not yet supported. Ticket 08 must not parse free text or use model-assisted extraction to fill this gap (spec: out of scope without a named input and a comparison to the current approach).
3. **No real history** (a quality caveat under "collect or construct", not a failure by itself). Zero observed stalls and zero observed recurring-blocker-with-progress cases; the pilot's data is gone. Every history here is constructed by the author of the rule, so it can show the rule is internally consistent, not that it is right.
4. **Open design questions** that real data should answer before a rule is agreed:
   - Is a shared `file` an adequate recurrence anchor (it is optional, and a blocker can move files)?
   - Are scope-limited snapshot digests comparable across attempts, and does "identical state" survive unrelated edits or generated files? The `shrinking-set-without-progress` fixture shows this in miniature: its snapshot is `complete: true` but covers only `src/parser.ts`, while its attempt-1/2 blockers name `src/tokenizer.ts` and `src/errors.ts`, so "complete" there says nothing about the files the blockers concern.
   - Should changed-but-flat attempts (step 5) ever be suspected, and after how many attempts?
   - How often does an identical or reverted state occur in a loop that is nonetheless making legitimate progress (for example, a reviewer reversing an earlier request)?
   - The reverse case: an identical tree with a check moving `fail` → `pass` (for example, a flaky check) is classified `progress` by step 3. Is that right?

What would close the gate: (a) the operator agrees the rule in §4 or an amended one; (b) at least one real recorded loop of each kind (stall, progress under a recurring Blocker), or an explicit operator decision that constructed histories suffice; (c) a decision on where a structured check count and the per-attempt repository state come from, or acceptance that step 3 is pass/fail only and step 4 uses a named, persisted state source.

**Decision (2026-12-12):** the operator closed the gate via (a), accepted (b) with constructed histories, and accepted (c) with pass/fail-only progress and the per-attempt state source delegated to ticket 08 as a decision it must name. Reasons 1–4 above remain the record of why this closure carries caveats rather than being clean. A structured failure count and real stall/progress histories stay scheduled follow-up slices for full count-based recognition.

## 6. Not decided here

No stable finding ID, diff fingerprint, detector threshold, attempt-count trigger, automatic stop, routing change or Factory change is proposed or implemented. Observation (§1) and revision-savings claims are explicitly not made.
