# Redesigning `pi-factory status` and `monitor`

Research only, 2027-01-01, against the uncommitted working tree on `369db39`. Input to a design interview, then a spec.

**Labels.** **[ran]** = observed by running it here. **[inferred]** = my conclusion. Everything else is cited.
**Prototype** = `~/Downloads/CLI Status Output Explorer Prototype.html`, cited as `proto:line`.
Line numbers in `factory/run.ts` and `factory/run-wait.ts` may move: those files have uncommitted edits.

## Summary

1. **Variant A's layout suits both commands, but several of its statements are false for this system.** A normal running factory would read "Paused by factory hold", finished inputs would count as "queued", and unreadable evidence could read "All Clear!".
2. **The change is well contained.** Only `status` and `monitor` use the formatters. The exceptions are `formatQueueTable` and `renderGraph`, which Pi also uses. `--json` bypasses all of them.
3. **Colour needs no dependency.** The CLI runs on Pi's Node 22.24.0, where `util.styleText` handles TTY, `NO_COLOR` and `FORCE_COLOR`. `renderGraph` already accepts a colour theme. Nothing built in measures width, but `graph-view.ts` does.
4. **The web viewer already solved the plain-English problem**, with a label table, a progress rule and attention ordering. Reuse its facts.
5. **Recommendation:** A for both commands, the run graph in place of the linear stepper, a small A-style card per factory in the list, and a compact tier (C's density, not its content) for small panes. Reject B.

## 1. Current behaviour

### Commands

| | `status` | `monitor` |
| --- | --- | --- |
| Flags | `--json`, `--all`, `--help`; others exit 2 (`factory/cli.ts:139-160`) | `--interval`, `--all`, `--help` (`cli.ts:609-642`) |
| List view | One long unwrapped line per factory (`status.ts:1512-1569`) | One line if it fits, else a wrapped group; damaged and attention-worthy factories first (`cli.ts:760-841`) |
| One factory | `formatStatusDetail` (`status.ts:1667-1740`) | `detailMonitorLines` (`cli.ts:926-1024`) |
| Width | Terminal columns if a TTY with at least 40, else 100; affects **only the graph** (`cli.ts:175-178`, `status.ts:1705`) | Every line is fitted (`cli.ts:672-688`, `1059-1067`) |
| Height | Unbounded, but the graph is capped at 24 rows (`graph-view.ts:73`, `2109`) | Priority-based rows; at 3 rows or fewer the banner goes first (`cli.ts:645`, `1001-1023`, `1062`) |
| Pipe | Same plain text | Refuses, exit 2; needs TTY stdin and stdout (`cli.ts:1070-1073`) |
| `--json` | The raw result object (`cli.ts:172-184`) | None |

**Monitor loop** (`cli.ts:1069-1161`):
- Probe the daemon, read the store, paint, wait. Default interval 3 s.
- Alternate screen with the cursor hidden. Each frame is `ESC[2J ESC[H` plus text in one write.
- Resize repaints the last snapshot without a new read.
- SIGINT, SIGQUIT, SIGTERM and SIGHUP exit 0. Ctrl-Z restores the terminal, and `fg` re-enters.
- An unknown factory on the first read exits 1. Later read failures show `Status unavailable: …` under the daemon line.

### Who else uses the formatters

| Function | Other users | A restyle affects |
| --- | --- | --- |
| `formatStatusDetail`, `formatStatusList`, `formatNodeLine`, `formatAttentionLines`, `formatLastRun*`, `formatDaemonStatusLine` | `cli.ts` and tests only | `status` and `monitor` only |
| `formatQueueTable` (`queue.ts:228`) | Pi's `/factory queue` (`bootstrap.ts:1603`) | **Do not edit in place** |
| `renderGraph` (`graph-view.ts:2308`) | Pi widget (`graph-widget.ts:228`), plan and status reports (`reporting.ts:663`) | **Additive changes only**; large snapshot suite |
| `stripTerminalControl` (`status.ts:192`) | `run.ts:34`, `run-prompt.ts:4`, `daemon-run-log.ts:6`, `definition-diff.ts:3` | Keep as is |
| `readFactoryRunStatus` | `run-wait.ts:13` (data, no text) | Nothing, if result shapes stay |

`pi-factory run`, the daemon log and the web viewer do not use the formatters. `status` does borrow the viewer's *data*: attention and summary come from `viewer/assets/safe.js` through `viewer/summary.ts:83-117`.

### Real output [ran]

Read-only, from the live store. The prototype's first scenario is the same factory, earlier in the same run.

`status`:

```
Daemon: running (pid 17227)
planner-helium-opus-merger (3d5491c0-bf79-40d0-9ff8-c5a9e71b82fe)  v2  managed  running (2/4)  last=failed  queue=0  attention=2
```

`status <factory>`: 30 lines. Abridged:

```
Version: v2  Management: managed  Stopped: active  State: running
Last run: FAILED (sub-66278c78-e7f9-4ba9-8060-cf1313ae527b, 17:36)
...
POS  REF                                       DISPOSITION  ATTEMPT   OUTCOME  TASK_ID  ...
1    sub-5cfbf1a8-...                          settled      settled   failed
2    sub-66278c78-...                          settled      settled   failed
3    sub-d20eb300-...                          running      released  -
Head: none — factory_held: Factory slot is held by attempt att-5b55997f-...
Capacity: 0/32 queued · factory_slot=held · checkout_slot=held · held by factory_run_pla… (both)
Run graph:
✓ planner ──▶ ● builder                                    ──▶ ⏸ reviewer ╌╌▶ ◌ merger
              ↺ 3/5  [openai-codex/gpt-6.2-sol 1/2 · rung 2/3] ↺ 1/5 (changes_requested)
1 pending · 0 errors · bootstrap_status
```

`monitor <factory>` at 28x8:

```
monitor 3s · Ctrl-C
Daemon: running (pid 17227)
Factory: planner-helium-opu…
State: running
Last run: FAILED …
Nodes: 4
Node: reviewer parked …
… output truncated; use sta…
```

**Why it reads badly [inferred]:**
- The factory name and version appear twice, and each node appears twice (graph and node list).
- Every row has equal weight, with no colour.
- Internal words lead: `Stopped: active`, `factory_held`, `hold released`, `bootstrap_status`.
- Full UUIDs dominate. In the 28x8 pane the active node and both failures are missing.

## 2. Field mapping

Fields are in `StatusDetailResult` (`status.ts:144-177`) unless noted.

| Prototype element | Real source | Verdict |
| --- | --- | --- |
| Name, version | `factory.name`, `.current_version` | OK. The version can be `version uncertain` (`status.ts:1208`), and the run may use an older `live.run.bound_version` |
| State badge | `state`: running, ended, blocked, waiting, idle, uncertain, deleted (`viewer/live.ts:182-374`) | **Needs new mapping.** There is no `paused` state; stop is the separate flag `factory.stopped`, and a stopped factory may still be running |
| "Active & accepting work" | `stopped === false` only | **Misleading.** Acceptance also needs management, not deleted and queue room |
| pid | `daemon.pid`, the `serve` process | Exists, but is **not the factory's**. Pi or `pi-factory run` may manage it. Show it on a daemon line |
| Reason | `reason` | Exists. While running it is always "The run has a verified factory release.", which is noise |
| Run ID | `live.run.run_id` | Exists, about 77 characters |
| Progress x/y | `summary.progress.finished/total`, running only | **Use this, not a count of succeeded nodes.** See below |
| Percent | Derivable | Misleading: nodes are unequal and loops repeat |
| Stepper | `graph.nodes`, `graph.edges` | Only correct for a straight chain |
| Model, rung, try, loop | `node.ladder.*`, `node.current_attempt.loop.*` | Exist. `try` is the try within the rung. Single-model personas have no ladder |
| Model "delegate" | `node.kind` | Prototype error: it is the node kind |
| Waiting on | `current_attempt.waiting_on` | Exists |
| "1 active" | Open inputs, `!isInputFinal(row)` | Wrong label: open includes queued inputs |
| "2 queued" | Monitor's `+N more inputs` | **False.** See below |
| Total inputs | `queue.total_inputs` | All-time total, including finished |
| "Slots 0/32" | `queue.capacity.queue_used/queue_limit` | **Wrong label.** See below |
| "Hold released" | `queue.capacity.blocking_hold.state` | **Means the opposite.** See below |
| "Flowing normally" / "Paused by factory hold" | `queue.head_status` | **Not as the prototype derives it.** See below |
| Attention items | `attention.items[]` | Exists, with 11 or more kinds, not just failed runs |
| Last run | `last_run` | Exists: outcome, cleared, unknown, none, restart pending |
| Tip `factory inspect <id>` | None | **No such command** |

### Progress
Viewer rule: failed, blocked, cancelled and skipped nodes also count as finished, and a node on attempt 2 or later has finished once (`docs/factory-web-viewer.md` "Overview rules"; `safe.js:1891`, `1921-1985`). **[ran]** The live run is `2/4` by this rule but 1/4 by the prototype's. Copying the prototype would make `status <factory>` disagree with `status` and the viewer.

### Capacity
`queue_used` counts inputs **waiting to launch**: queued, pending a Restart, or launching without release. The limit is the admission limit, 32 (`admission.ts:72`, `180-191`, `225`). A running input is not counted, so a busy factory shows 0/32. It is queue room, not run slots. Separate `factory_slot` and `checkout_slot` are free, held or uncertain, and a factory runs one input at a time.

### "2 queued"
`+2 more inputs` means rows not shown, including finished ones (`cli.ts:861-862`). **[ran]** Here both are settled failures and nothing is queued. The true waiting count is `summary.queue_depth`.

### "Hold released"
`released` means the run was released to execute and **still holds** capacity until settlement (`viewer/inspect.ts:54`).

### Queue note
`factory_held` is set whenever this factory's own run occupies it (`inspection.ts:1553-1559`). The viewer calls that "ordinary busy time" (`safe.js:2096-2097`). Truthful wording is derivable:

| `head_status` | Honest note |
| --- | --- |
| `eligible` | Next input is ready to launch |
| `empty` | Nothing queued |
| `factory_held`, own run, none waiting | No note |
| `factory_held`, own run, N waiting | N waiting for this run to finish |
| `factory_held`, failed launch | Launch failed and still holds capacity |
| `checkout_held` | Checkout in use by another factory (named in `reason`) |
| `stopped` | Stopped: launches are paused until resume |
| `unmanaged`, `preflight`, `compatibility`, `ceiling`, `uncertain` | Blocked, with `reason` |

"Flowing normally" has no matching fact.

### Commands and short IDs
- `inspect` exists only in Pi, as `/factory inspect <factory> [version]` (`bootstrap.ts:971`). It takes a factory, not an input.
- A **settled failed run has no retry.** `pi-factory retry` is for launches that never released (`GLOSSARY.md:73`). So "logs & retry options" would be wrong in the prototype's own scenario.
- Real next steps already exist per item:

| Situation | Current source |
| --- | --- |
| Failed launch, retry allowed | `retryCommand` |
| Direction request | `respondCommand`, or `whereToLook` naming the blocker (`status.ts:226-282`) |
| Needs a person, no request | `whereToLook`: `/factory requests`, `/factory receipt` in Pi (`status.ts:284-296`) |
| Settled failed run | **None today.** `/factory receipt <factory> <ref>` in Pi, or `pi-factory viewer`, are real options |

- **No command accepts a shortened ID.** Factories match by exact ID or exact name (`status.ts:896-919`), and inputs and attempts by equality (`bootstrap.ts:1159`, `2157`).
- **Shortening can collide.** References are user-chosen tokens up to 256 bytes (`admission.ts:73`, `storage.ts:1014`). `shortId` (`proto:939-951`) turns both `release-notes-a` and `release-notes-b` into `release-notes`. Shorten only recognised generated UUID forms, and lengthen on collision.
- Commands must keep full IDs. `pi-factory retry` with three IDs is about 130 columns, so it must wrap, as `monitor` does now (`cli.ts:962-966`). The factory name can replace its ID when unique.

## 3. Gaps

### Real states with no prototype design

| Area | What exists |
| --- | --- |
| List view | Many factories, `--all`, damaged and deleted rows, empty store |
| Daemon | Down with start advice; `starting` (in JSON, but the text says "running"); takeover refused; `Launch could not start`; `Automatic advance failed` |
| Management | Unmanaged, managed by Pi, managed by `pi-factory run`, control uncertain |
| Factory state | blocked, waiting, ended, uncertain, deleted, stopped while running |
| Evidence | Damaged or contradictory; unavailable graph; `Status unavailable` |
| People | Needs-you items; request question, reason, evidence, choices, recommendation; answered but not consumed |
| Attention kinds | blocked head, proposal, failed run, recent result, pending, skipped or exhausted Restart, unavailable report, uncertain |
| Node states | partial, failed, blocked, skipped, cancelled, needs_attention, parked, pending (`graph-view.ts:8-19`) |
| Graph shape | Fan-out, joins, skip edges, loops, dead edges |
| Child nodes | Planned only: "No served snapshot carries child nodes yet" (`docs/factory-web-viewer.md`, Overview rules) |
| Size | Tests cover widths 28 to 140 and heights down to 1 row |

The live run already breaks the stepper: reviewer is **parked** after requesting changes while builder is on loop 3/5. The prototype would show reviewer as merely waiting.

### Prototype defects not to copy

I ran its renderers with a failed node, `uncertain` state, no attention items and a cancelled last run **[ran]**:

| Defect | Where |
| --- | --- |
| **Failed nodes get the waiting icon** in A, B and C | `proto:1103-1107`, `1224`, `1279` |
| **"All Clear!" / "Everything is running smoothly"** whenever the list is empty, even if evidence is uncertain | `proto:1161-1166`, `1249-1256` |
| An `uncertain` state shows a green `RUNNING` badge with a sleeping icon | `proto:1024-1029`, `1078` |
| B shows `PASSED` for any outcome except `FAILED`, including cancelled | `proto:1197` |
| B always shows a green health icon | `proto:1199` |
| C hardcodes `helium-opus`, `(1/4)` and "last ok"; cuts node names to 4 letters; calls every item "failed" | `proto:1272`, `1280-1283`, `1298-1302` |
| `factory status --monitor 3s`, `--verbose` and `--ascii` are not real today | `proto:1349-1355` |
| The paused scenario invents a state, a hold ID and an attention item | `proto:826-860` |

An empty attention list is not success: cancelled and skipped results raise no item (`safe.js:2264`), and `attention` is null when unreadable.

**Measured sizes [ran]**, lines x columns using the repo's width function:

| | A | B | C |
| --- | --- | --- | --- |
| Default | 9-14 x 73-88 | 14-21 x 78-79 | 4 x 32-40 |
| `--verbose` | 9-19 x 73-116 | 14-21 x 78-116 (box breaks) | 4 x 32-114 |

None wraps or adapts to width.

## 4. Terminal constraints

### What the repo has
- **Colour:** none in this CLI. `renderGraph(model, width, theme)` takes a theme with `fg(color, text)` and uses five names: dim, accent, success, warning, error (`graph-view.ts:69-105`). **[ran]** A `styleText` theme gave the same text once colour was stripped.
- **Width:** grapheme-based, treating emoji and VS16 sequences as 2 cells and ambiguous characters as 1 (`graph-view.ts:111-142`). `clipGraphText` is exported but **not safe on coloured text**: **[ran]** it cut an escape sequence in half. So fit plain text first and colour last.
- **Untrusted text:** `stripTerminalControl` removes control, bidi and format characters. Colour must be added after it. It also strips U+200D, so joined emoji in names come apart [inferred].
- **Wrapping:** `wrapMonitorText` and `fitMonitorLine` are private to `cli.ts`. The latter avoids showing partial numbers (`cli.ts:658-712`).

### What Node offers
The wrapper prefers Pi's Node, **v22.24.0** here, not the shell's v26.15.0 (`pi-factory:23-33`) **[ran]**.

| Need | Built in |
| --- | --- |
| Styling | `util.styleText`, stable since 22.13; honours TTY and the colour variables since 22.8 ([docs](https://nodejs.org/docs/latest-v22.x/api/util.html#utilstyletextformat-text-options)) |
| Capability | `stream.hasColors()`, `getColorDepth()` ([docs](https://nodejs.org/docs/latest-v22.x/api/tty.html)); absent when stdout is a pipe |
| Strip colour | `util.stripVTControlCharacters` |
| String width | **Nothing found** in the docs I read; `util.getStringWidth` is not exposed [ran] |

**No dependencies:** there is no `package.json`, and "no Pi packages loaded" is an accepted requirement (`.scratch/factory-daemon/issues/01-see-factories-from-a-terminal.md`).

**Colour variables, tested on 22.24.0 [ran]:**

| Case | Colour |
| --- | --- |
| TTY / pipe | on / off |
| `NO_COLOR=1`, `FORCE_COLOR=0`, `TERM=dumb`, or no `TERM` | off |
| `NO_COLOR=` (empty) | **off**, though [no-color.org](https://no-color.org/) says only non-empty counts |
| `FORCE_COLOR=1` on a pipe | on |
| Both set | on, and Node may print a warning to stderr |

- `NO_COLOR` covers colour only; bold is allowed, and command-line flags should override it ([no-color.org](https://no-color.org/)).
- [force-color.org](https://force-color.org/) says any non-empty value forces colour. Node instead treats `0` as off ([docs](https://nodejs.org/docs/latest-v22.x/api/cli.html)).
- Never rely on colour alone. The viewer already follows this rule (`docs/factory-web-viewer.md:216`).

### Emoji
- ⚠️ and ⏸️ are narrow characters plus a variation selector, so terminals disagree on their width. tmux 3.6 added `variation-selector-always-wide` and `codepoint-widths` for this ([CHANGES](https://raw.githubusercontent.com/tmux/tmux/master/CHANGES)).
- 🟢 😴 🚀 ✅ 🔄 ⏳ ❌ 📥 ✨ are wide by default [ran, Unicode data], so are safer.
- `█ ─ │ → ● ◐ … ·` are ambiguous width; Unicode says to treat them as narrow by default ([UAX #11](https://www.unicode.org/reports/tr11/)). The run graph already accepts that risk.
- In A a wrong width shifts one line's tail. In B it visibly breaks the right border.
- The prototype's own width function counts ⚠ as 2 and `✓` as 1 by special cases (`proto:993-1010`); do not port it.
- Its `--ascii` still prints `█ ░ │ ↳ · …` **[ran]**, so it is not ASCII.
- The graph's single-cell glyphs (`✓ ● ◌ ◐ ✗ ⊘ ↷ ⊗ ! ⏸`) already cover every node state (`graph-view.ts:79-91`).

### Redraw
- The alternate screen is already used ([xterm mode 1049](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html)). TTY writes are synchronous on Linux ([Node docs](https://nodejs.org/docs/latest-v22.x/api/process.html#a-note-on-process-io)).
- Clearing the whole screen before each frame can flicker. Options: move home, overwrite, clear each line's tail (`ESC[K`) then the rest (`ESC[J`); and skip unchanged frames.
- Synchronized output wraps a frame in `ESC[?2026h` / `ESC[?2026l` ([spec](https://github.com/contour-terminal/vt-extensions/blob/master/synchronized-output.md)). kitty supports it; tmux added it for applications in 3.7. The spec does not say what unsupporting terminals do; ignoring unknown private modes is the usual behaviour [inferred]. Exit, suspend and errors must send the reset.

## 5. Constraints on change

### Tests
Most assertions run the real CLI through a pipe or PTY and match labels.

| File | Pins |
| --- | --- |
| `bootstrap/factory-daemon-monitor.test.ts` (19 tests) | `Factory:`, `Stopped: active`, `State: running`, `Queue: 31 total/21 open`, `Capacity: n/n`, `+29 more inputs`, `Nodes: 2`, `Node: x failed` (424-438, 606-661); list words (1095-1125); exact collapsed frames (467, 731-737, 842); raw bytes `ESC[2J ESC[H` (44, 859) |
| `bootstrap/factory-daemon-status.test.ts` | First lines and line count (186-191); `State:\s+running`; `Last run:` within the first lines (1135-1137); queue table headers (1138-1139); `UNCERTAIN / DAMAGED EVIDENCE`; **no ESC in piped output** (815) |
| `bootstrap/factory-daemon-control.test.ts` | `Daemon: running (pid n)`, `Launch could not start:`, `[advance failed]`; retry command intact at 80x24 (2274-2281) |
| `factory-daemon-submit`, `factory-run`, `factory-run-stops` | `State: ended`, `Takeover refused:`, `Daemon: …` |
| `bootstrap/factory-restart.test.ts` | `formatQueueTable` text and status **data**, not status text |

The PTY test environments I read set no `TERM`, which means no colour **[ran]**. Colour tests must set one.

Assertions worth keeping as *behaviour* even if labels change: redaction, full retry and respond commands, no false uncertain or needs-you, damaged factories first, line widths, daemon liveness in one row, terminal restore.

### Documented promises

| Promise | Source |
| --- | --- |
| A named factory shows its queue, Run graph, node statuses and what waits for a person; both commands are view-only | ADR 0021 "Monitoring" |
| `status` prints once; `monitor` refreshes | ADR 0021 |
| `status --json` serves scripts and carries the same facts; exit codes do not change | ADR 0021; `.scratch/factory-operations-ux/spec.md:44`, `121` |
| **Run outcome** words; last run near the top of both views, outcome in lists | same spec `:33-38`, `:114` |
| Needs-you stays distinct from uncertain | same spec `:116`; `docs/factory-guide.md:181` |
| Monitor prioritises liveness and attention; "Use `status` for the full snapshot" | `docs/factory-guide.md:183` |
| Graph renderer and queue table reused, not copied | `.scratch/factory-daemon/issues/01-see-factories-from-a-terminal.md` |

Keep `--json` stable and additive only. I found no full sample output in the docs. `docs/factory-guide.md:27` and `:179-183` quote strings such as `Daemon: down`, `Last run: FAILED (ref-bad, 13:16)` and `[launch could not start]`, and must change with the output.

### Prototype wording against `GLOSSARY.md`

| Prototype | Problem | Use |
| --- | --- | --- |
| Alerts, "0 alerts" | Avoided for **Attention item** (:328) | Attention, Needs attention |
| Steps, `1/4 steps` | Avoided for **Node** (:113) and **Rung** (:241) | nodes |
| Pipeline | Not a term | Run |
| PASSED | Not a **Run outcome** (:97) | succeeded |
| Paused | "paused run" avoided for **Stopped factory** (:265) | Stopped |
| Operator hold | **Capacity hold** (:77) is a different thing | Stopped |
| Slots | Confuses queue room with run and checkout slots | Queue room, or waiting n/32 |

**Precedent:** the viewer keeps friendly wording in one label table and states "Labels follow the glossary; the glossary does not gain UI wording" (`docs/factory-web-viewer.md:112`). Its visible text does say "step", so the CLI must choose which to match.

## 6. Options and recommendation

| | A Friendly | B Boxed | C Ticker |
| --- | --- | --- | --- |
| `status <factory>` | **Best**: sectioned, grows with content | Loses space; borders in copied or piped text | Hides causes and commands |
| `monitor <factory>` | **Best**, with existing row priorities | Needs about 78 columns and up to 21 rows | Good density for tiny panes |
| List | Needs a new card | One factory fills a screen | Right size per factory, wrong content |
| Width risk | Low | High: emoji, long names, CJK | Medium |
| Odd states | Add a section | Resize boxes | No room |

**Recommend A everywhere, in size tiers:**

- **Full.** Header; what needs you; run with graph and active nodes; queue; attention. Put urgent items **above** the run, unlike A, because small panes cut from the bottom.
- **Compact** (roughly under 50 columns or 10 rows; tune it in review). State, active node with progress, top attention item, daemon liveness.
- **List.** One line per healthy factory; a second line only for a problem and its next step.
- **Graph.** Keep `renderGraph`. A plain chain already looks like A's stepper.
- **Good news is earned.** Say nothing needs attention only when attention is readable and the state is not uncertain.

Sketch with the live run's facts:

```
● planner-helium-opus-merger v2   RUNNING   2/4 nodes finished
  Daemon running (pid 17227) · last run FAILED 17:36

Run …4b56bb3
  ✓ planner ──▶ ● builder ──▶ ⏸ reviewer ╌╌▶ ◌ merger
  builder: revision loop 3/5 · rung 2/3, try 1/2
  reviewer: parked, last verdict changes_requested

Queue   nothing waiting (0/32)

Needs attention (2)
  ✗ sub-5cfbf1…  run failed
  ✗ sub-66278c…  run failed
    Look: /factory receipt planner-helium-opus-merger <reference> in Pi
```

### Likely seams [inferred]

1. **`factory/status-view.ts` (new, pure).** Turns `StatusDetailResult` or `StatusListResult` into prioritised blocks of plain text with a tone. Both commands use it, which removes today's two parallel layouts.
2. **`factory/terminal-style.ts` (new).** Glyph set, tones, colour detection. Colour is applied after fitting.
3. **Width and wrap helpers** move out of `cli.ts`, still using `graph-view.ts`'s measurement.
4. **`cli.ts`** keeps parsing, polling, signals and painting. **`status.ts`** keeps reading data.
5. **Graph without its header and footer:** `renderGraphWithLines(...).keptBody` is already exported (`graph-view.ts:2031-2035`, `2105`), so the shared renderer may need no change.

## Open decisions

1. **How much does plain `status <factory>` show?** *Recommend:* the compact A view, with a new `--verbose` for the full queue table, every node and full IDs. Always show uncertainty, pending questions with choices, and runnable commands. This needs a small ADR 0021 amendment and a change to the "use status" hints.
2. **Emoji or single-cell symbols?** *Recommend:* the graph's coloured symbols for all states, with no emoji by default. If you want the prototype's look, allow emoji on section headings only and exclude ⚠️ and ⏸️.
3. **Is an ASCII mode needed?** *Recommend:* no, if you choose symbols. If you choose emoji, add a `--no-emoji` flag and do not call it ASCII.
4. **Linear stepper or real graph?** *Recommend:* the real graph, coloured, always.
5. **Progress wording?** *Recommend:* `2/4 nodes finished` by the viewer's rule, with no percentage. A bar is optional.
6. **Who owns the friendly wording?** *Recommend:* a small CLI label table that follows `GLOSSARY.md` and says "node", leaving the viewer alone.
7. **Shorten IDs?** *Recommend:* yes, generated UUIDs only and display only. Never shorten user references or IDs inside commands.
8. **Next step for a settled failed run?** *Recommend:* point to `/factory receipt` in Pi, or the viewer. A new `pi-factory inspect` would be separate work.
9. **Order of sections?** *Recommend:* needs-you and damaged evidence above the run; older failures below it.
10. **What does the list look like?** *Recommend:* one line per healthy factory and two for a problem, dropping factory IDs unless names repeat or `--verbose` is set.
11. **Piped text?** *Recommend:* same layout, no colour, with `--json` as the only stable interface.
12. **Fix monitor flicker now?** *Recommend:* yes, with overwrite-in-place and mode 2026. The monitor test helpers find frames by the exact `ESC[2J ESC[H` bytes, so those helpers (and one direct match) must change too.

## Not verified

- How emoji and box characters look in your kitty, Herdr and hc panes. tmux is not installed here.
- Whether `monitor` visibly flickers; I read its output as bytes, not on a screen.
- Mode 2026 in Herdr or hc.
- Real output for needs-you, damaged, launch-failed and multi-factory states. Those come from code and test assertions; I did not run the test suite.
- The Node `util`, tmux and xterm pages were read through a summarising fetch tool, in parts.
