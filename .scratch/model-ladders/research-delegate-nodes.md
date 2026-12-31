# Research: can we use a Model ladder for Delegate nodes?

Date: 2026-12-30. Based on the working tree at `2236d40` plus uncommitted changes. CLI versions checked with `--version`: Claude Code 2.1.358, codex-cli 0.180.0, agy 1.6.5. No model session was started.

## Short answer

**No, not today.** A Delegate node has no Persona, so it has no ladder, and there is no ladder setting in its `delegate` object. It runs on the single string `delegate.model` (or the CLI's own default), with `delegate.effort`.

**It can be added.** A small version (climb only when a reviewer rejects the delegate's work) needs no adapter or succession changes. A full ladder that also climbs on failures and unreachable models is a much larger job, because the succession machinery that starts the next Agent is built for Pi Agents.

"Verified" below means read in code or shown by a command. Anything marked **(inferred)** was not verified.

## 1. What happens today

### How a delegate picks its model

- The plan carries `delegate.model` and `delegate.effort` as optional non-empty strings, only trimmed, never resolved against aliases or checked (`bootstrap/delegate-config.ts:146-152`).
- Each adapter passes the string straight to its CLI: `claude --model` (`bootstrap/delegate-claude.ts:662`), `codex exec -m` (`bootstrap/delegate-codex.ts:583`), `agy --model` (`bootstrap/delegate-antigravity.ts:473`). Unset means no flag, so the CLI's default applies.
- Planning skips Persona resolution for delegates and gives them a synthetic definition with model `(none)` (`bootstrap/planning.ts:1278-1287`).

### What happens if you try to write a ladder

Probed by calling `normalizeAgents` and `validateDraftShape` with `node` on in-memory plans (no launch):

| What you write | Direct plan (`normalizeAgents`) | Factory draft |
| --- | --- | --- |
| `persona:` on a delegate node | Rejected: "delegate cannot declare top-level setting" (`planning.ts:770-774`) | Rejected (`factory/draft.ts:47-52`) |
| `model:` on the node | Rejected, same rule | Rejected |
| `models:` on the node | **Accepted and silently dropped** | Rejected: unknown setting (`factory/draft.ts:11`) |
| `delegate.models` | Rejected: unknown setting (`delegate-config.ts:109-111`) | Passes the draft shape check; planning then rejects it in the same function (inferred from `planning.ts:765`) |
| `delegate.model: "a x2, b"` | **Accepted**, passed verbatim to the CLI | Accepted |

Notes:

- The `bootstrap_generate` tool schema closes the `delegate` object (`bootstrap.ts:1825-1833`) but not the node object (`bootstrap.ts:1823-1870`), so a node-level `models:` probably also gets through the tool itself and is dropped **(inferred)**.
- A Persona file or inline persona with `models:` whose name matches the delegate's node ID is never consulted (`planning.ts:1278-1287`).
- A retained definition with `model_ladder` on a delegate entry is rejected (`planning.ts:2402-2410`).
- A delegate cannot be a Persona fallback target or declare one (`bootstrap/decisions.ts:237-240`, `341-343`; probe returned "decision.fallback target d cannot be a delegate node").

### What already works around a delegate

- A run can mix ladder Agent nodes and Delegate nodes (`bootstrap/session-store.ts:1031`; test at `bootstrap/model-ladder-run.test.ts:1152`).
- A non-Pi reviewer's rejection climbs a ladder **builder** (`bootstrap/node-runner.ts:1381-1406`). So "cheap Pi Agent builds, Claude delegate reviews" works today.

### What a delegate does on failure

All three adapters report only `success` or `failure` (`delegate-claude.ts:820`, `delegate-codex.ts:817`, `delegate-antigravity.ts:645`). A failure ends the node, or settles its review loop (`node-runner.ts:1376-1377`). ADR 0015 says those failures spend zero revisions (`docs/adr/0015-headless-harness-adapters-for-delegate-nodes.md:17`). Only a reviewer rejection gives a delegate another Attempt.

## 2. Was excluding delegates deliberate?

**Yes, it is written down, but with no reason attached.**

- `.scratch/model-ladders/spec.md:188`, under "Out of Scope": "Ladders for Delegate, Command or CI/CD nodes, or ladders that mix node kinds."
- `GLOSSARY.md`, Model ladder: "The ordered list of models a **Persona** names for its **Agent** nodes".

Related decisions that explain the shape, though they do not mention delegates:

- `.scratch/model-ladders/spec.md:113`: "The persona is the only place to declare a ladder. The dispatcher tool schemas don't change."
- `docs/adr/0020-...md:13`: "**Declare the ladder on each node.** Rejected for now: it adds a second place to set a model and spends the dispatcher's tool-schema budget."

Two other mentions:

- `.scratch/model-ladders/issues/08-rejections-climb-the-builders-ladder.md:49` says `delegate-*.ts` call sites stay unreachable for ladder builders "until Factory support (tickets 12–13) and delegate integration land". None of tickets 01–16 is a delegate integration ticket. It reads as if later work was imagined but never planned **(inferred)**.
- `.scratch/parallel-model-ladders/spec.md:79` puts "changing which external harnesses support ladders" out of scope.

That the reason for exclusion is "delegates have no Persona, and Persona is where ladders live" is **(inferred)**.

## 3. What it would take

### Blockers and decisions (not just typing)

**B1. Where the ladder is declared (design decision).** A Persona is the wrong home: its model specs are Pi `provider/model` IDs or aliases with a `:thinking` suffix (`bootstrap/model-utils.ts:213-236`), and its tools, extensions and prompt do not apply to a harness. The natural home is the node, for example:

```json
"delegate": { "harness": "claude", "ladder": [
  { "model": "haiku", "tries": 2 },
  { "model": "opus", "effort": "high" }
] }
```

This reverses the ADR 0020 choice above, so it needs a new ADR and a glossary change.

**B2. Succession is Pi-shaped (blocks only the full version).** To start a fresh Agent after a failure, today's path needs:

- bound ladder specs full of Persona fields (`bootstrap/ladder-state.ts:163-196`);
- a launcher that starts `pi` with `worker.ts` (`bootstrap/launch.ts:396-398`, used by `prepareNodeSuccessionWorkerLaunch`, `launch.ts:587`);
- succession handles hard-coded as `kind: "agent"` (`bootstrap/succession.ts:348, 491, 610`).

Completion parsing with `kind: "agent"` (`ladder-state.ts:433`) does **not** block: it only rejects `command_evidence` (`session-store.ts:1713-1714`).

**B3. Unreachable models cannot be detected reliably (limits the full version).** Agent ladders skip a rung on `model_failure_cause` (`bootstrap/model-failure.ts`; `bootstrap/model-ladder.ts:185-187`). Delegates have only `error_class`:

| Adapter | Classifier | Unknown or unavailable model name |
| --- | --- | --- |
| Claude | `delegate-claude.ts:426-457`: auth, rate-limit, network, configuration, else `protocol` | No model-not-found branch, so probably `protocol` **(inferred)** |
| Codex | `delegate-codex.ts:352-408`: same set | Probably `protocol` **(inferred)** |
| Antigravity | `delegate-antigravity.ts:271-289` | "invalid model selection" and "not recognized as a known model" give `configuration`, which also covers other faults |

`authentication`, `network` and `rate-limit` map cleanly to the existing three causes. The rest would have to count as unsuccessful tries, as the spec already says for unclear evidence.

Planning also cannot reject a mistyped model: preflight checks binary, version and login, not the model (`bootstrap/delegate-adapters.ts:130-159`). `agy models` exists; I saw no equivalent in the `claude` or `codex exec` help **(inferred that none exists)**.

No hard blocker stops the small version.

### Plain work, by seam

**Validation and planning**

- Add `ladder` to `DelegateConfig` and `CONFIG_SETTINGS` (`delegate-config.ts:11-27, 99`); apply the Agent limits (5 rungs, 10 tries); reject `ladder` together with `model`; check each rung's `effort` (Antigravity restricts values, near `delegate-antigravity.ts:424-430`).
- Decide whether `bootstrap_generate` may author it (schema budget) or only plan files and Factory drafts (`PLAN_ONLY_SETTINGS`, `delegate-config.ts:98`, is rejected for dispatcher plans).
- Planning skips delegates when computing ladder tries (`planning.ts:1184-1194`). Derive `max_revisions = tries - 1`, forbid an explicit `max_revisions`, and apply the `maxRevisions` ceiling (`planning.ts:1262-1269`).
- **Trap:** do not reuse `builder_ladder_tries` for the small version. It switches on the Agent-ladder review-pairing paths (`bootstrap/review-loop.ts:224, 300, 375, 424, 919, 949`; `node-runner.ts:1606`). Without it, a loop needs `max_revisions >= 1` (`bootstrap/review-plan.ts:118-120`), so a delegate ladder needs at least two tries.
- Freezing and fingerprint come free: the whole `delegate` object is in the plan fingerprint (`planning.ts:1519`) and retained definitions re-normalize it (`planning.ts:2150-2181`).

**Runner**

- Pick the rung from the attempt number and pass an effective config to both `adapter.buildInvocation` (`node-runner.ts:617`) and `adapter.openEventStream` (`node-runner.ts:828`), so evidence records the right configured model.
- Skip resume when the rung changes (`node-runner.ts:588-610`).

**Adapter capabilities**

- No new flag needed. All three declare the same capabilities (`delegate-config.ts:36-87`), and each already takes model and effort per invocation.

**Resume under a different model**

| Harness | Resume flag used | Model flag on resume |
| --- | --- | --- |
| Claude | `--resume` (`delegate-claude.ts:677`) | `--model` and `--resume` both exist in `claude --help`; combined behaviour untested. The adapter passes `--system-prompt-snapshot on`, so the old prompt is reused |
| Codex | `exec resume` (`delegate-codex.ts:577`) | `codex exec resume --help` lists `-m, --model` |
| Antigravity | `--conversation` (`delegate-antigravity.ts:485`) | `agy --help` lists both; combined behaviour untested |

This need not be solved: ADR 0020 already says a new rung starts a fresh Agent. Starting fresh on a rung change matches that and avoids cross-model resume. Within a rung, `revision: resume` keeps working.

**Attempt accounting**

- Small version: nothing new. Attempt N of a delegate builder exists only after N−1 rejections, and `max_total_attempts` follows from `max_revisions`. If a person grants an extra revision after exhaustion, clamp to the last rung **(inferred need)**.
- Full version: nodes outside loops have a single Attempt today, so result keys, the attempt collector (`ladder-state.ts:551`) and node "speaker" resolution (`bootstrap/ladder-speaker.ts:80`) need a numbering scheme for delegates.

**Rung skipping and unreachable errors:** full version only. See B3.

**Subscription vs API key auth**

- `auth` is per node and Claude only (`delegate-config.ts:121-125`), so all rungs share one billing path. Keep it that way.
- A subscription model-specific usage limit would arrive as `rate-limit` **(inferred)**. The full version would skip that rung; the small version fails the node, as today.

**Cross-harness ladders (Claude then Codex):** leave out. The adapter is chosen once per runner (`node-runner.ts:105-111`), sessions cannot move between CLIs, and effort values and preflight differ.

**Persona fallback:** stays Agent-only (`decisions.ts:237-240`, `341-343`). No change.

**Parallel ladders (ADR 0022):** nothing to do for the small version. It keeps one runner and one node, and does not touch ownership or Checkout observation. In the full version, delegates already fall under the writer-uncertainty rule (`.scratch/parallel-model-ladders/spec.md:55`).

**Reporting and viewer**

- Per-attempt model already shows in reports from delegate evidence (`bootstrap/reporting.ts:139-145`).
- Add the ladder to the Factory definition view (`factory/viewer/inspect.ts:536-546`).
- Graph rung display and per-model Factory metrics read `model_ladder` on manifest entries (`factory/telemetry.ts:831-835`), so delegates would be absent until added.
- Delegate token usage does not reach Factory token totals today: the runner writes no `usage` (`node-runner.ts:1322`) and telemetry reads only that (`factory/telemetry.ts:1558-1576`). You could not yet judge from metrics whether a cheap rung pays for itself.

**Exhaustion and Restart in a Factory:** a used-up delegate loop would be an ordinary revision-limit exhaustion (`bootstrap/observation.ts:4043`), worded as such rather than "model ladder used up" (`factory/requests.ts:221-223`). I did not verify Restart behaviour for `on_exhausted: "failed"`. ADR 0020 requires that a used-up ladder not restart on the weakest model, so test this.

## 4. Recommendation

Build it only if you want "cheap harness model first, stronger one after review says no". The smallest useful version:

1. `delegate.ladder` on the node: up to 5 rungs `{model, effort?, tries?}`, at least 2 tries in total.
2. Allowed only on a Delegate node that is a review loop's `on_reject` target. Reject it anywhere else at planning, so it is never silently unused.
3. Climbs on reviewer rejections only. Replaces `max_revisions`.
4. Same harness and Auth mode for every rung.
5. Fresh session on a rung change; existing `revision` behaviour within a rung.
6. Failures behave as today: the node fails.

Be explicit about the gap: the glossary's **Rung** also spends tries on failures and `partial` results and skips unreachable models. This version does not. Either name it differently or record the narrower meaning in the glossary and ADR. A mistyped model on rung 2 will only surface after rung 1 is used up, and will fail the loop.

Do the full version (failures, unreachable skipping, ladders outside loops) only if delegate failures turn out to be common. The open design question there is whether the parked node runner should start the next rung itself. It already launches a new harness process per Attempt and is alive after a harness fails, so this is likely much less work than generalising succession **(inferred)**. It departs from ADR 0020, where the dispatcher or managing session starts each new Agent.

Cheap related fix worth doing either way: reject `models:` (and other unknown keys) on a delegate node in Direct plans instead of dropping it.

## Other observations

- **No Factories contradiction found.** `~/.pi/agent/factory-coordination.sqlite` has 0 rows in `managed_runs` and `checkout_holds` (read-only query), and there is no `factories.sqlite` at the default location (`factory/storage.ts:2663`). I did not search for custom state directories. An optional new field would not change existing digests anyway.
- **Unrelated risk:** `codex exec --help` (0.180.0) marks `-c` as "Deprecated". The Codex adapter relies on it for effort, developer instructions and resume sandbox mode (`delegate-codex.ts:584-595`). A dedicated `--effort` flag is now listed.
