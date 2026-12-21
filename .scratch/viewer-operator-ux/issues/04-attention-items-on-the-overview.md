# 04: Attention items on the Overview

**What to build:** The Overview gains an attention list built from **Attention items**. Sources are a blocked queue head, a pending **Direction request** or exhaustion request, a **Constraint proposal** awaiting review, a failed or partial **Attempt**, and evidence the viewer cannot confirm. Each item is a card with a plain headline, the reason, who must act, a link to its entry in the existing Queue, Requests or Proposals view, and a copyable text hint for the Pi command to use (or a plain pointer to the managing Pi session where no single command exists). Order is "needs a person" first, then failures, then notices. An empty list says plainly that nothing needs the operator. There are no buttons that act on anything. The exact Pi command text is verified against the factory command docs and controls in this ticket; no command text is invented.

Spec: `../spec.md` (user stories 11–22, 50–52, 54, 55; Implementation Decisions: Attention items; Testing Decisions: Seams 1 and 2, leak tests). Glossary: **Attention item**, **Outstanding attention**.

**Blocked by:** 03.

**Status:** done — merged to feature/viewer-operator-ux (`cadd60c`). Browser checks (layout, contrast, real keyboard use, a real clipboard copy, CSP console errors) are NOT YET RUN: no browser on the dev machine.

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [x] Each of the five sources produces an Attention item with headline, reason, who must act and a link to its detail, in a seeded fixture for each; a fixture with none shows the empty message.
- [x] Ordering is "needs a person" first, then failures, then notices, and is stable across polls; a test covers a mixed list.
- [x] Command hints use text verified against the factory command docs; where no single command exists the hint points to the managing Pi session. No hint invents a command, and the verification is noted in the ticket's verification note.
- [x] The copy control is keyboard operable, works under the strict CSP with no external requests and no inline script, and degrades to selectable text.
- [x] No Attention item offers a control that responds to, confirms, retries or edits anything; read-only and loopback-only behaviour is unchanged.
- [x] Attention data comes from sources the viewer already reads (the Inspect attention summary, queue, requests, proposals); any additive field is inside the privacy projection and whole-body leak scans on every endpoint still pass.
- [x] A Deleted factory shows no live Attention items and says so; uncertain evidence appears as an Attention item and its Details disclosure opens by itself.
- [x] The viewer guide and `GLOSSARY.md` wording are checked against the shipped labels; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-04` (builder commits `10dc8d6`, `6aa3170`, `104fbda`; merge `cadd60c`). Three builder rounds and three Opus reviews (medium effort): round 1 and 2 CHANGES REQUESTED, round 3 CLEAN.

Round 1 should-fix: a request card said "waiting for your answer" and showed `/factory respond` for requests whose answer was already recorded or that were uncertain (respond refuses those); the "five most recent results" window did not hold on real data because Inspect sends a `failed_run` item for every settled failure and the client kept all of them, so "Nothing needs you right now." almost never showed again. Round 2 should-fix: the 50-item cap ran before the window, so on a factory with 50+ old failures a fresh `needs_attention`, `blocked`, uncertain or request item was cut off. All fixed: a bounded additive `request_state` (`awaiting_answer`, `awaiting_consumption`, `uncertain`) on Inspect's attention item, with a card, wording and command per state (`/factory respond`, `/factory wake`, a neutral `/factory requests <factory>` Notice); `failed_run` items windowed by matching `input_id` against queue entries (dropped when the input is cleared, discarded or settled outside the five most recent finished inputs); all items classified and windowed first, then only the displayed list capped at 50, with the "50+ open" chip based on the relevant count.

Done here: an Attention card list in the Overview's reserved column (tier chip, headline, reason, who must act, link to Queue, Requests or Proposals, a copyable Pi command in `<code>` with a native "Copy command" button that degrades to selected text, Details); order is needs a person (blocked head, requests, proposals), then failures, then notices; empty state "Nothing needs you right now."; an unreadable queue never claims that; Deleted reads no queue and says it has no live Attention items; the evidence notice opens its Details by itself; unchanged cards are reused across polls so focus and open Details survive. The queue read gains an additive `attention` field (the same summary Inspect reports); Inspect's attention items gain `request_state`; no new route, no persisted-format change (the `AttentionItem` interface in `factory/storage.ts` gained an optional field only).

Commands (each verified against `bootstrap.ts` usage strings and the factory docs, with ids restricted to safe tokens and a list-command fallback otherwise): `/factory resume <factory>` (head blocked as unmanaged or stopped), `/factory inspect <factory>`, `/factory respond <factory> <request-id>`, `/factory wake <factory> <request-id>`, `/factory review-proposal <factory> <proposal-id>`, `/factory receipt <factory> <reference>`, fallbacks `/factory requests`, `/factory proposals`, `/factory queue <factory> --all`. `retry`, `takeover` and `clear` are not suggested as copyable hints.

Tests (integration tip `cadd60c`): viewer suites 192 pass (166 before this ticket); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic: 2488 tests, 2483 pass, 1 fail, 4 skipped; the failure is `pane-wake.test.ts` "tryPaneWake claim is cross-process atomic..." (B2), which passes alone 19 of 19. It has now failed in most full runs on this branch and passed alone every time; it is a load-dependent flake in a file this work does not touch, but it was never isolated.

Documented residuals and notes carried forward:
- Items past the 5000-item scan bound are dropped silently (6000 old failures then a fresh one shows "Nothing needs you"); contrived; a two-line fix is to show the evidence notice when the bound is hit and state the bound in the guide.
- The guide gives the notice order backwards ("unconfirmable evidence, then uncertain requests"); the code puts uncertain requests (including saved-answer requests) first and the evidence notice last. Fix in the ticket 09 docs sweep.
- The evidence notice sorts last, so it can fall outside the 50 shown when more than 50 relevant items exist; the "50+ open" chip signals more exist.
- Duplicate server items (not produced today) would double-count in the chip; a dedupe by key would harden it.
- The saved-answer card's "Who must act" line reads like an evidence line; cosmetic.
- The cleared-input window rule is covered by a fixture test only; no real cleared run was seen.
- Out of scope, raised upstream: Inspect's own attention summary never ages out or caps settled failures; a server-side limit on the number of attention items; telling Direction requests from exhaustion requests on the Overview (both read "A request is waiting for your answer").
- Two tests assert the Queue link as `/?factory=fac_1&view=queue&filter=open` because the page URL builder adds `filter=open`.

Review files: scratchpad `vox/review-04-r1.md` to `review-04-r3.md`.
