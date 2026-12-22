# Read-only token benchmark

Subagent session files are deleted when their subagent is removed and pruned after seven days. Copy any transcript needed as evidence out of the sessions directory first, for example: `mkdir -p docs/token-benchmark/evidence && cp "$HOME"/.pi/agent/sessions/subagents/subagent-*.jsonl docs/token-benchmark/evidence/ 2>/dev/null || true`.

This note records the pre-ticket-01 Bootstrap baseline and one post-ticket-01 rerun of each graph workload. The rerun uses the installed extensions, which include commit `91bf201`. Baseline manifests were created from 09:26–09:29Z, before `ccb44d6` (09:59Z) and the `91bf201` merge (10:15Z); rerun manifests were created from 10:27–10:28Z. All workloads were read-only and used `openai/gpt-6.1-terra` with low thinking.

## Setup and prompts

The benchmark compared a fresh `subagent-widget.ts` agent with Bootstrap graph nodes. Runs used Pi 1.6.1, `hc` 0.1.22, and the `/home/deplague/Projects/log-rotator` checkout. Graph runs used `topology: "graph"`, `task: "Read-only token benchmark"`, `goal: "Return short exact answers for a matched token trial."`, `constraints: ["Do not edit project files."]`, `cleanup: "manual"`, and `task_timeout_ms: 60000`. Each graph node used persona `scout`; its `terra` alias resolved to `openai/gpt-6.1-terra`, thinking `low`. The persona enabled `read`, `grep`, `find`, `ls`, and `bash`, with an empty skills list. Bootstrap and Coms added their runtime tools. The original harness set `request_id` to `token-bench-<trial ID>`; the post-change rerun used fresh idempotency keys so it could not reuse a baseline run. `request_id` does not change the node prompt.

The widget created a fresh Pi session per node through `/sub`, using five read-only built-in tools, no extensions, and the default skill descriptions. Its recorded read workers use `openai/gpt-6.1-terra` with low thinking. The retained no-op baseline session is an exception: it records `gpt-6.2-sol` and a different prompt, as detailed under ticket 07 below. The widget reported each result to the parent as a model-triggering follow-up. These are not identical system prompts: the redacted baseline session placeholders preserve a 17-entry skills inventory's original 12,671-byte size; `scout` had no skills.

The persisted graph node prompts were:

**No-op node** (`node_id: "noop"`, no reads or dependencies):

```text
Return the literal BENCH_READY as the answer. Do not read any files. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: 0291adb755-1-noop-graph.
```

**Two parallel read nodes** (`rust` reads `Cargo.toml`; `ui` reads `ui/AGENTS.md`; neither depends on the other):

```text
Use the read tool once on Cargo.toml (offset 1, limit 6). Give [package] name and edition as name|edition. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: 0291adb755-1-read-graph.
```

```text
Use the read tool once on ui/AGENTS.md (offset 1, limit 7). Give frontend language and bundler as language|bundler. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: 0291adb755-1-read-graph.
```

**Two reads plus a join** uses the same read tasks with trial ID `0291adb755-2-join-graph`. The `join` node depends on `rust` and `ui` with `join_policy: "all_success"`; it does not read project files:

```text
Combine the two upstream answers, in Rust-then-UI order, with a single | separator and no spaces. Do not read any project files. Use the accepted upstream result summaries from the admitted handoff; if they are not visible, retrieve them with bootstrap_read_input. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: 0291adb755-2-join-graph.
```

Expected summaries: `BENCH_READY`; `log-sidecar|2024`; `TypeScript|esbuild`; and `log-sidecar|2024|TypeScript|esbuild` for the join.

The widget used the task-specific text below, with the same common suffix on each prompt: `This is a read-only benchmark. Do not write any files or run other tools. Reply with the answer only, no markdown.` Its trial suffix was `-widget` rather than the graph prompt's `-graph`.

- No-op: `Return the literal BENCH_READY as the answer. Do not read any files.`
- Rust read: `Use the read tool once on Cargo.toml (offset 1, limit 6). Give [package] name and edition as name|edition.`
- UI read: `Use the read tool once on ui/AGENTS.md (offset 1, limit 7). Give frontend language and bundler as language|bundler.`
- Join: `Combine the two upstream answers, in Rust-then-UI order, with a single | separator and no spaces. Do not read any project files.` The prompt appended `Rust answer: log-sidecar|2024. UI answer: TypeScript|esbuild.` from the two successful readers; the parent did not synthesize the join.

In the scripted phase, `/sub` was invoked directly and Bootstrap generate/status/cleanup were called without a model dispatch. In the separate model-dispatched read comparison, each parent had `subagent_create`, `bootstrap_generate`, `bootstrap_status`, and `bootstrap_report`. The widget parent spawned two readers; the graph parent launched one already dry-run plan and made one blocking status call. Both parents returned the same combined answer. That comparison was two parallel reads plus a parent summary, not a three-node join.

## Pre-change baseline and post-change rerun

The `read-only-token-benchmark-*.json` glob in `~/.pi/agent/bootstrap-sessions/` matches 16 files: the 13 baseline IDs listed here and the three rerun IDs listed below. Their `session_dir` points to each run's immutable node inputs, readiness records, results, and manifest under the `log-rotator` checkout. The node `.input.json` files preserve each graph prompt; `.ready.json` records the resolved model and Coms session ID. The Pi session transcript for an agent is in the project session store matching `~/.pi/agent/sessions/--home-*-Projects-log-rotator--/`.

The 13 manifests comprise three scored scripted no-op runs, three scripted parallel-read runs, three join runs, three model-dispatched parallel-read graph runs, and one earlier no-op shakedown. Their task ID suffixes are: scored no-op `4360d378`, `ca371100`, `df2eefd9`; scripted reads `ef98575a`, `e29a64b4`, `aed3b6c6`; model-dispatched graph reads `bc82d887`, `b49c6fb0`, `b9737abe`; joins `84b70ebe`, `377cbdb0`, `76a803b7`; excluded shakedown `4c3e1753`. Each full ID starts with `read-only-token-benchmark-`. The shakedown is excluded from the scripted medians. The baseline figures below are the median of three scored scripted graph runs; ranges are included to show their spread. The no-ack column is an estimate recomputed from those transcripts by removing each node's final stopping response, which acknowledged `bootstrap_complete` after its result had been saved.

| Workload | Pre-change graph tokens, median (range) | Without final acknowledgments, estimated | Post-change graph tokens, one run | Tokens saved vs. pre-change median | Difference from estimate | Pre-change Pi cost (token-median run) | Cost saved (amount; percent) | Post-change Pi cost estimate |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| One no-op node | 7,526 (7,518–7,530) | 3,750 | 3,765 | 3,761 | +15 | $0.0042732 | $0.0003442 (8.1%) | $0.003929 |
| Two parallel reads | 23,933 (23,915–23,987) | 15,838 | 15,918 | 8,015 | +80 | $0.0100906 | $0.0007950 (7.9%) | $0.0092956 |
| Two reads plus a join | 34,319 (34,225–34,447) | 21,082 | 21,190 | 13,129 | +108 | $0.0160102 | $0.0013762 (8.6%) | $0.014634 |

Cost savings of 7.9–8.6% are much smaller than token savings of 33.5–50.0%, because the dropped acknowledgment turns were mostly cached input (directionally consistent with the ~4.5% model-dispatched estimate in `.scratch/bootstrap-complete-terminate/spec.md`). The cost column uses the run with the median token count, not the median cost. Cache hits vary between runs: the rerun no-op and join nodes had 0 cached input, and the pre-change join runs alone ranged from $0.0160 to $0.0236, so a single run's cost is noisy.

The post-change runs used the same graph topology, node IDs, task prompts, read paths, dependencies, persona, and model. Each was one launch; all nodes succeeded, each graph report was collected, and each run was cleaned up with its session files retained. The run IDs are:

- No-op: `read-only-token-benchmark-69ff937e-c477-473d-8014-14676e59570f`
- Parallel reads: `read-only-token-benchmark-57f7f4a9-2a04-44b7-9760-a3927585bc70`
- Reads plus join: `read-only-token-benchmark-2c947f8c-463f-429d-bbaf-46e2e1acd420`

Baseline repeats varied the trial number (`-1`, `-2`, and `-3`); the rerun reused the trial IDs `0291adb755-1-noop-graph`, `0291adb755-1-read-graph`, and `0291adb755-2-join-graph` (the `-1-noop`, `-1-read`, and `-2-join` IDs).

Baseline worker transcripts for the scored runs ended with a text acknowledgment turn after each `bootstrap_complete` call, with `stopReason: stop`. The excluded no-op shakedown (`4c3e1753`) instead ends on an `aborted` entry. Rerun worker transcripts end on the `bootstrap_complete` `toolUse` with no acknowledgment turn. The rerun join's wait for its second inbound handoff left a zero-usage aborted transcript entry; it made no extra model request and contributes no tokens. The same zero-usage aborted entry appears in baseline join transcripts (for example, `377cbdb0`), so it predates ticket 01. Post-change agent totals exclude the dispatcher model calls used to plan, report, and clean up these runs.

## Widget comparison

The scripted widget and graph comparison below is from three matched repeats per workload. Widget parent usage is included in its total because the widget delivered model-triggering follow-ups; the scripted graph parent made no model calls. Graph agent totals are recomputed from the retained Bootstrap sessions. Widget and parent values are quoted from the earlier benchmark record because the 13 baseline Bootstrap manifests do not contain those transcripts.

| Scripted workload | Widget agents | Widget parent | Widget total | Graph agents | Graph parent | Graph total | Graph total difference |
|---|---:|---:|---:|---:|---:|---:|---:|
| No-op | 5,204 | 1,502 | 6,706 | 7,526 | 0 | 7,526 | +12.2% |
| Parallel reads | 21,131 | 3,146 | 24,277 | 23,933 | 0 | 23,933 | −1.4% |
| Reads plus join | 26,381 | 4,912 | 31,293 | 34,319 | 0 | 34,319 | +9.7% |

The separate model-dispatched comparison covers parallel reads and parent synthesis. Its end-to-end figures are quoted from the earlier analysis: the graph used 6.6% fewer total tokens (quoted) but had 67% higher Pi-estimated cost (quoted). The graph agent median of 23,961 tokens is recomputed from its three `e075652a1b` graph sessions; all other values in the table are quoted because the graph parent and widget ledgers are not in the retained Bootstrap manifest set. The first three token rows are medians. The uncached/cached/output row gives per-workflow mean tokens across three repeats, so the graph components sum to 45,911 rather than the separately reported 45,914 total-token median.

| Model-dispatched parallel reads | Widget | Graph |
|---|---:|---:|
| Agent tokens (median) | 21,135 (quoted) | 23,961 (recomputed) |
| Parent tokens (median) | 28,045 (quoted) | 21,953 (quoted) |
| Total tokens (median) | 49,180 (quoted) | 45,914 (quoted) |
| Uncached input / cached input / output (mean tokens) | 8,133 / 40,747 / 298 (quoted) | 15,299 / 30,080 / 532 (quoted) |
| Cache share of input | 83.4% (quoted) | 66.3% (quoted) |
| Pi-estimated cost | $0.011662 (quoted) | $0.019461 (quoted) |

The widget's parent used one more model request than the graph parent in this dispatch case, which offset the graph's higher agent token count. Costs use Pi's model registry rates and are estimates, not provider invoices.

## Finished widget rerun (ticket 07)

The finished `subagent-widget.ts` on this branch was loaded explicitly from this worktree with `-e <absolute-worktree>/subagent-widget.ts`; other extension discovery was disabled. Each parent Pi run was wrapped in `timeout 240s`, used Pi 1.6.1, `openai/gpt-6.1-terra`, low thinking, and ran in `/home/deplague/Projects/log-rotator`. The three scripted workloads used the exact widget prompts and read paths above. `/sub` was submitted directly over Pi RPC, so there was no model call to launch each scripted subagent. The extension's model-triggered result follow-ups were allowed to run and are included in the end-to-end totals below. One fresh subagent was used for no-op, two fresh subagents for parallel reads, and two readers plus a fresh join subagent for reads plus a join. Each child session was copied before `/subrm` or `/subclear` removed it. The four original baseline session files used below are retained in [`evidence/baseline`](evidence/baseline/); the extra baseline file is an aborted `clear` session and is excluded. Rerun child and parent transcripts are in [`evidence/rerun`](evidence/rerun/).

Run accounting: one initial no-op call completed before its child transcript was copied, so that deleted session is excluded and the retained no-op rerun is the scored run. An initial model-dispatched control was stopped after the launch turn during correction of RPC event handling; it did not reach the batch follow-up and is excluded. The scored evidence contains one retained scripted run per workload and one completed model-dispatched parallel-read run. There are 17 retained JSONL evidence files: 5 baseline, 8 rerun child, and 4 rerun parent transcripts.

### Baseline model and prompt provenance

The component table compares one retained baseline worker-session set with one rerun per workload. Baseline parallel-read workers are the Cargo.toml and ui/AGENTS.md reader files also used in the baseline join set; they are not an independent baseline run. The baseline join adds the retained join worker. The prompt text below is taken from each copied baseline transcript; current task prompts are listed under Setup and prompts.

| Baseline workload/file | Recorded model and thinking | Stored user prompt |
|---|---|---|
| No-op: [`subagent-1-1795780342925.jsonl`](evidence/baseline/subagent-1-1795780342925.jsonl) | `openai/gpt-6.2-sol`; low | `Reply with BENCH_READY. Do not read or edit any files.` |
| Cargo reader: [`subagent-1-1795780122232.jsonl`](evidence/baseline/subagent-1-1795780122232.jsonl) | `openai/gpt-6.1-terra`; low | `Use the read tool once on Cargo.toml (offset 1, limit 6). Give [package] name and edition as name|edition. This is a read-only benchmark. Do not write files or run unrelated tools. Reply only with the exact answer, no markdown. Trial: matched-widget-vdiYyInu.` |
| UI reader: [`subagent-2-1795780122234.jsonl`](evidence/baseline/subagent-2-1795780122234.jsonl) | `openai/gpt-6.1-terra`; low | `Use the read tool once on ui/AGENTS.md (offset 1, limit 7). Give frontend language and bundler as language|bundler. This is a read-only benchmark. Do not write files or run unrelated tools. Reply only with the exact answer, no markdown. Trial: matched-widget-vdiYyInu.` |
| Join: [`subagent-3-1795780130007.jsonl`](evidence/baseline/subagent-3-1795780130007.jsonl) | `openai/gpt-6.1-terra`; low | `Combine the two upstream answers, in Rust-then-UI order, with a single | separator and no spaces. Do not read any project files. Rust answer: log-sidecar|2024. UI answer: TypeScript|esbuild. This is a read-only benchmark. Do not write files or run unrelated tools. Reply only with the exact answer, no markdown. Trial: matched-widget-vdiYyInu.` |

The no-op comparison crosses both model and prompt: the baseline is `gpt-6.2-sol` with the short prompt above; the rerun is `openai/gpt-6.1-terra` with the benchmark prompt under Setup and prompts. The 5,175 baseline input figure is retained from the spec and session, but this token difference does not isolate the code change. Its baseline cost of $0.010420 is from `gpt-6.2-sol`; the rerun cost uses `gpt-6.1-terra`, so the cost delta is omitted because the price difference confounds it. The read and join baselines and reruns use the same model, but their exact prompt suffixes and trial text differ; those token and cost changes are observations across prompt variants, not strict same-prompt deltas. The complete comparison therefore crosses prompt variants for every workload and crosses models for the no-op.

The component table reports worker-only sums. The earlier three-repeat widget medians remain in the prior table and are **quoted, not measured from retained files**; these baseline component values and rerun values are recomputed directly from the copied sessions. Cache reads and costs can vary between single runs.

| Workload | Baseline worker input / cacheRead / cacheWrite / output | Rerun worker input / cacheRead / cacheWrite / output | Worker total tokens: baseline → rerun (saved; % of baseline total) | Pi estimated worker cost: baseline → rerun (change; % of baseline cost) |
|---|---:|---:|---:|---:|
| One no-op node | 5,175 / 0 / 0 / 7 | 1,896 / 0 / 0 / 7 | 5,182 → 1,903 (3,279; 63.3%) | $0.010420 (`gpt-6.2-sol`, not comparable) → $0.001931 (`gpt-6.1-terra`); delta omitted |
| Two parallel reads | 5,816 / 15,232 / 0 / 75 | 7,856 / 0 / 0 / 75 | 21,123 → 7,931 (13,192; 62.5%) | $0.0069526 → $0.008231 (cost increased $0.0012784; 18.4%) |
| Two reads plus a join | 6,051 / 20,224 / 0 / 91 | 6,457 / 3,328 / 0 / 91 | 26,366 → 9,876 (16,490; 62.5%) | $0.0075172 → $0.0070784 (cost saved $0.0004388; 5.8%) |

The no-op worker's first assistant request used **1,896 uncached input tokens** (`cacheRead` was 0 in both sessions), down **3,279 input tokens (63.4% of baseline input)** from the 5,175 baseline and **104 input tokens below** the ~2,000 target. The worker total-token reduction is **3,279 tokens (63.3% of baseline total tokens)**. Its [saved session](evidence/rerun/noop/subagent-1-1795792215846-0-b8fedecd-5175-46f7-8d04-85306cb5d9a2.jsonl) contains redaction placeholders for private system sections. The project-context placeholder preserves its original 3,898-byte size; the four read-only tool schemas, Pi preamble and cwd remain, while the global-rules section is represented by a byte-count placeholder. No skill section is present in this rerun worker. The baseline files preserve a redacted 17-entry skills inventory with an original size of 12,671 bytes. The metadata still stores a `<docs>` section descriptor, but the child-docs extension strips the Pi docs section from the prompt before the model request; that filter is the static helper `subagent-widget/strip-pi-docs.mjs`, which the launch code passes to the child with `--extension` (earlier runs generated an equivalent temporary extension on every launch). These byte counts show which prompt sections were present and their original sizes; they do not give per-section token counts. The 1,896 input figure is the measured request before transcript redaction, and usage fields remain unchanged.

| Scripted workload | Earlier worker tokens (quoted median) | Earlier parent tokens (quoted median) | Rerun worker tokens (measured) | Rerun parent tokens (measured) | Rerun end-to-end tokens |
|---|---:|---:|---:|---:|---:|
| One no-op node | 5,204 | 1,502 | 1,903 | 5,310 | 7,213 |
| Two parallel reads | 21,131 | 3,146 | 7,931 | 5,442 | 13,373 |
| Two reads plus a join | 26,381 | 4,912 | 9,876 | 11,036 | 20,912 |

The earlier worker and parent values are the quoted three-repeat medians from the widget comparison above. Parent configuration is **not verified as matched to the earlier quoted run**: the redacted parent placeholders preserve a 17-entry global skills inventory from `~/.agents/skills` with an original size of 12,007 bytes, and the parent tool set includes `bash`, `edit`, and `write` (visible in [the rerun parent session, line 5](evidence/rerun/parent/noop-final/2026-11-27T15-10-15-738Z_01a21d8e-9eba-742c-83b6-284cead147b3.jsonl#L5)). The RPC command used `--no-extensions` but did not use `--no-skills`, so these global skills loaded and contributed to parent input totals. The earlier parent transcripts were not retained, so their skills and tool configuration cannot be compared. The numeric difference between earlier and rerun totals is not a controlled end-to-end delta; in particular, the no-op arithmetic difference of +507 tokens does not show that the widget makes no-op runs more expensive. Earlier parent cost ledgers were also not retained, so baseline end-to-end cost savings cannot be recomputed. Current parent estimated costs from retained sessions are $0.005338 (no-op), $0.005506 (parallel reads), and $0.006300 (read batch plus join); adding these to worker costs gives current one-run estimates of $0.007269, $0.013737, and $0.0133784. These remain Pi estimates, not provider invoices.

### Coalescing evidence

| Scripted workload | Parent LLM turns | `custom_message` result batches |
|---|---:|---|
| Two parallel reads | 1 | 1 message carrying both results ([transcript line 6](evidence/rerun/parent/parallel-reads/2026-11-27T15-12-37-108Z_01a21d90-c6f4-76aa-a75e-e08dbc05c153.jsonl#L6)) |
| Two reads plus a join | 2 | 2 messages: reader batch at [line 6](evidence/rerun/parent/reads-plus-join/2026-11-27T15-13-09-139Z_01a21d91-4413-7521-a2bf-0967bc22983b.jsonl#L6), join result at [line 8](evidence/rerun/parent/reads-plus-join/2026-11-27T15-13-09-139Z_01a21d91-4413-7521-a2bf-0967bc22983b.jsonl#L8) |

These are scripted direct-`/sub` runs; they have no model-dispatched launch turn.

The separate model-dispatched parallel-read run instructed the parent to call `subagent_create` twice in one turn and return the combined answer after the batch follow-up. The parent session has two assistant LLM turns: the first made both launch calls and ended on the terminating tool batch; the second woke once with the two results. The two child sessions and parent transcript are retained under `evidence/rerun/model-dispatched-parallel/` and `evidence/rerun/parent/model-dispatched-parallel-final/`. This directly shows one wake-up for two completions, rather than one per completion. The baseline documentation only quotes that the widget parent used one more model request than the graph parent; it does not give an absolute widget turn count, and the baseline parent transcript was not retained, so the baseline count is **quoted, not measured**, and no numeric before/after delta can be recomputed. Current measured parent turns: **2 total (launch turn + one batch wake-up)**.

The model-dispatched parent transcript directly records lazy tool activation: [line 5](evidence/rerun/parent/model-dispatched-parallel-final/2026-11-27T15-15-17-682Z_01a21d93-3a31-72ce-a3bd-d6fd6badcb99.jsonl#L5) adds only `subagent_create`; [line 10](evidence/rerun/parent/model-dispatched-parallel-final/2026-11-27T15-15-17-682Z_01a21d93-3a31-72ce-a3bd-d6fd6badcb99.jsonl#L10), before the wake-up turn, adds `subagent_continue`, `subagent_remove`, and `subagent_list`. The `subagent_create` schema in the retained transcript is 746 compact-JSON characters, or 187 estimated tokens at `ceil(chars / 4)`; ticket 06's 748-character figure was measured before transcript serialization, and both round to 187 tokens. Keep ticket 06's documented 344 + 272 = 616 estimate split and its caveat that model tokenization and provider framing can differ.

The benchmark parent was started from the log-rotator checkout, with the extension and retained session directory addressed in the ticket worktree:

```sh
WORKTREE=/path/to/feature/subagent-widget-benchmark-rerun
cd /home/deplague/Projects/log-rotator
timeout 240s pi --no-extensions \
  -e "$WORKTREE/subagent-widget.ts" \
  --mode rpc --model openai/gpt-6.1-terra --thinking low \
  --session-dir "$WORKTREE/docs/token-benchmark/evidence/rerun/parent/noop-final"
```

For the other runs, the parent session directory was changed to the matching named directory under `evidence/rerun/parent/`.

The driver used Pi RPC JSONL over stdin/stdout. A scripted launch was sent as `{"id":"rust","type":"prompt","message":"/sub --model openai/gpt-6.1-terra --thinking low <Cargo.toml workload prompt>"}`; the UI launch used the same shape with id `ui`. Pi replied with a correlated `response` whose data had `disposition: "handled"`; the driver waited for the parent `agent_settled` event. The two parallel-read prompts were sent before waiting. For the join workload, the join `/sub` prompt was sent after the reader batch settled. Once child results had settled and their JSONL files were copied, removal was sent as `{"id":"clear","type":"prompt","message":"/subclear"}`. The no-op used `/subrm 1` with the same message shape. The separate model-dispatched run sent a normal user `prompt` JSON record; its text asked the model to make two `subagent_create` calls in the same turn. Its original prompt and tool calls are saved in the model-dispatched parent session.

Before each parent run, the driver recorded the existing filenames in `$HOME/.pi/agent/sessions/subagents/`; after each child finished, it selected the new `subagent-*.jsonl` files by set difference and copied them to the matching `evidence/rerun/<workload>/` directory **before** `/subrm` or `/subclear`. Pi parent sessions were written directly to the evidence directories through `--session-dir`. The four retained parent transcripts document the model-triggered `custom_message` batches and parent usage. No standalone RPC driver script was saved; the parent was driven by a short inline Python `subprocess.Popen` loop using JSON-encoded lines and a stdout event reader.

The child-file collection step was equivalent to:

```python
from pathlib import Path
from shutil import copy2

store = Path.home() / ".pi/agent/sessions/subagents"
evidence_workload_dir = Path("docs/token-benchmark/evidence/rerun/parallel-reads")
before = {p.resolve() for p in store.glob("subagent-*.jsonl")}
# Send the RPC prompts and wait until the workload's child processes settle.
created = [p for p in store.glob("subagent-*.jsonl") if p.resolve() not in before]
for path in created:
    copy2(path, evidence_workload_dir / path.name)  # copy before /subrm or /subclear
```

Runtime inputs and environment: the working directory was `/home/deplague/Projects/log-rotator`; the extension path was the absolute `subagent-widget.ts` in this ticket worktree. The parent inherited its shell environment; the driver set no environment variables. `HOME` selected `~/.pi/agent/auth.json` (OpenAI OAuth; credential contents are not copied), `~/.agents/skills`, and the default child session directory; `PATH` resolved `pi` as `/usr/bin/pi` (Pi 1.6.1). `PI_CODING_AGENT_DIR` was not overridden. Parent Pi used `--no-extensions` plus the explicit worktree extension, but did not use `--no-skills`; the parent therefore loaded the global skills inventory from `~/.agents/skills`. The redacted parent placeholders preserve its original size: 17 entries and 12,007 UTF-8 bytes. Parent tools included the default `read`, `bash`, `edit`, and `write`; these context components contributed to parent usage totals. The child launcher inherited the parent environment and removes `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`, and `SUBAGENT_PI_BINARY`; child arguments disabled skills, MCP, prompt templates, themes, and online startup, and restricted tools to `read,grep,find,ls`. The source inputs were the log-rotator root `AGENTS.md`, `Cargo.toml`, and `ui/AGENTS.md`; the join prompt contained the two reader answers. The extension also imports `themeMap.ts` from its worktree. The parent and child session transcripts identify these prompt and context inputs. The original process environment was inherited rather than snapshotted, so unrelated variable values are unavailable; no secret values are reproduced here.

For each transcript, sum assistant `message.usage.input`, `cacheRead`, `cacheWrite`, `output`, and `cost.total`; `totalTokens` is their token sum and must not be double-counted. This snippet reproduces the measured worker and parent sums, turn counts, and scripted coalescing message counts from the retained evidence:

```python
import glob, json, os

E = "docs/token-benchmark/evidence"
groups = {
    "baseline/no-op workers": [f"{E}/baseline/subagent-1-1795780342925.jsonl"],
    "baseline/parallel-read workers": [
        f"{E}/baseline/subagent-1-1795780122232.jsonl",
        f"{E}/baseline/subagent-2-1795780122234.jsonl",
    ],
    "baseline/read-plus-join workers": [
        f"{E}/baseline/subagent-1-1795780122232.jsonl",
        f"{E}/baseline/subagent-2-1795780122234.jsonl",
        f"{E}/baseline/subagent-3-1795780130007.jsonl",
    ],
    "rerun/no-op workers": glob.glob(f"{E}/rerun/noop/*.jsonl"),
    "rerun/parallel-read workers": glob.glob(f"{E}/rerun/parallel-reads/*.jsonl"),
    "rerun/read-plus-join workers": glob.glob(f"{E}/rerun/reads-plus-join/*.jsonl"),
    "rerun/no-op parent": glob.glob(f"{E}/rerun/parent/noop-final/*.jsonl"),
    "rerun/parallel-read parent": glob.glob(f"{E}/rerun/parent/parallel-reads/*.jsonl"),
    "rerun/read-plus-join parent": glob.glob(f"{E}/rerun/parent/reads-plus-join/*.jsonl"),
    "rerun/model-dispatched parent": glob.glob(
        f"{E}/rerun/parent/model-dispatched-parallel-final/*.jsonl"),
    "rerun/model-dispatched workers": glob.glob(
        f"{E}/rerun/model-dispatched-parallel/*.jsonl"),
}
for name, paths in groups.items():
    sums = {k: 0 for k in ("input", "cacheRead", "cacheWrite", "output", "cost")}
    turns = 0
    for path in paths:
        for line in open(path):
            entry = json.loads(line)
            message = entry.get("message", {})
            if entry.get("type") != "message" or message.get("role") != "assistant":
                continue
            usage = message.get("usage") or {}
            cost = usage.get("cost") or {}
            for key in ("input", "cacheRead", "cacheWrite", "output"):
                sums[key] += usage.get(key, 0)
            sums["cost"] += cost.get("total", 0)
            turns += usage.get("totalTokens", 0) > 0
    print(name, sums, "totalTokens", sum(sums[k] for k in
          ("input", "cacheRead", "cacheWrite", "output")), "LLM turns", turns)
for name, pattern in {
    "scripted parallel-read custom messages": f"{E}/rerun/parent/parallel-reads/*.jsonl",
    "scripted reads-plus-join custom messages": f"{E}/rerun/parent/reads-plus-join/*.jsonl",
}.items():
    count = sum(1 for path in glob.glob(pattern) for line in open(path)
                if json.loads(line).get("type") == "custom_message"
                and json.loads(line).get("customType") == "subagent-result")
    print(name, count)
```

### Evidence redaction

By owner decision, private prompt material in the 17 JSONL transcripts was structurally redacted with [`redact-evidence.py`](redact-evidence.py). The script replaces system-message `skills`, `project_context`, and `rules` sections with placeholders. In JSON entries it traverses, it also replaces non-allowlisted absolute home paths in string values; non-system `message` entries and `custom_message` entries are left intact. A scan found no home path outside the benchmark checkout in the retained evidence. The placeholders preserve original UTF-8 byte lengths and skill entry counts:

- Five baseline transcripts: skills inventory **17 entries / 12,671 bytes**; project context **3,898 bytes**; global rules **232 bytes**.
- Four parent transcripts: skills inventory **17 entries / 12,007 bytes**; project context **3,898 bytes**; global rules **589 bytes**.
- Eight rerun worker transcripts: no skills section; project context **3,898 bytes**; global rules **148 bytes**.

The replaced sections contained the skills inventory and private global rules/project instructions. The evidence keeps benchmark prompts, Cargo.toml and ui/AGENTS.md excerpts, tool calls and results, model IDs, timestamps, and all usage/cost fields. The byte counts are the source sections' pre-redaction UTF-8 lengths; they preserve context-size evidence, not a per-section token allocation. The recorded token and cost fields remain the original provider-reported usage and are unchanged by redaction. The script reserializes JSON, so cost floats use Python exponent notation on 18 lines (for example, `5e-05`); the raw text is not byte-identical to Pi’s output, while parsed numeric values are identical. The README extraction snippet above runs against the redacted files and reproduces those figures. Reproduce the redaction on an original copy with `python3 docs/token-benchmark/redact-evidence.py`.

After redaction, all 17 files parse as JSONL, the script verified that usage snapshots did not change, and a sensitive-string scan (credential prefixes, bearer tokens, email patterns, and removed inventory terms) found no matches. Skill entry blocks and private sections were checked without printing their contents. `bootstrap/README.md` and `bootstrap/HOST.md` were checked and have no stale widget token or cost claims, so neither needed an edit.

## How usage is read

For each Pi session transcript, sum `message.usage.totalTokens` across assistant messages. Pi records `totalTokens` as input plus cache reads, cache writes, and output; reasoning is already included in output. Sum `message.usage.cost.total` for Pi's estimated cost. Sum `input`, `cacheRead`, and `output` separately to distinguish uncached input, cached input, and generated output. Do not add those fields to `totalTokens` a second time. Zero-usage aborted entries stay in the raw transcript but add no tokens.

The run manifest identifies the run, node, and `session_dir`. A readiness record's `session_id` is a Coms ID, not the Pi transcript filename: find the `.jsonl` whose `coms-log` `boot` event has matching `data.session_id`. If needed, match `data.project` to the manifest's `coms_project` and `data.name` to the readiness record's `name`. This snippet sums usage per matched transcript:

```python
import glob, json, os

store = os.path.expanduser("~/.pi/agent/sessions/--home-*-Projects-log-rotator--/*.jsonl")
for manifest_path in glob.glob(os.path.expanduser("~/.pi/agent/bootstrap-sessions/read-only-token-benchmark-*.json")):
    manifest = json.load(open(manifest_path))
    for ready_path in glob.glob(manifest["session_dir"] + "/*.ready.json"):
        ready = json.load(open(ready_path))
        for path in glob.glob(store):
            events = [json.loads(line) for line in open(path)]
            boot = next((e["data"] for e in events
                         if e.get("type") == "custom" and e.get("customType") == "coms-log"
                         and e["data"].get("event") == "boot"), {})
            matches = (boot.get("session_id") == ready["session_id"] or
                       (boot.get("project") == manifest["coms_project"]
                        and boot.get("name") == ready["name"]))
            if not matches:
                continue
            messages = [e["message"] for e in events
                        if e.get("type") == "message" and e["message"].get("role") == "assistant"]
            print(os.path.basename(path),
                  sum((m.get("usage") or {}).get("totalTokens", 0) for m in messages),
                  sum(((m.get("usage") or {}).get("cost") or {}).get("total", 0) for m in messages))
            break
```

For graph agent totals, sum node transcripts and exclude the dispatcher. For widget end-to-end totals, sum both widget agent transcripts and the parent transcript. The model-dispatched row likewise counts both agents and parent. The earlier cost calculation used $1 per million uncached input tokens, $0.05 per million cached input tokens, and $5 per million output tokens; rates can change and are only a comparison estimate.

## Follow-up optimizations

1. **Stable prompt prefix and tool-schema ordering for cache hits.** The model-dispatched read comparison showed a 66.3% (quoted) graph cache share versus 83.4% (quoted) for the widget, 15.3k (quoted) versus 8.1k (quoted) uncached input tokens, and $0.019461 (quoted) versus $0.011662 (quoted) estimated cost despite fewer graph total tokens. Keep shared instructions and tool schemas stable at the front, then move run-specific IDs and handoff details later. Measure cache reads, cache share, uncached input, total tokens, and estimated cost in repeated matched runs before and after. Adopt a prompt-layout change only if the repeated measurements improve cache share and reduce uncached input and cost while preserving correct results and handoffs; otherwise keep the existing layout.

2. **Command nodes for deterministic extraction, validation, and merging.** The benchmark's file-field extraction and fixed `|` join have deterministic outputs and do not require model judgment. Prototype command nodes for such steps and compare exact outputs, handoff evidence, end-to-end latency, and agent model tokens with the equivalent graph. Use a command node when it produces the same validated output and lowers end-to-end model usage without changing the run's dependencies or handoff behavior. Keep agent nodes for tasks that require judgment.

## Subagent management tool schemas (ticket 06)

With zero subagents, the payload falls from **803 estimated tokens** with the old descriptions and all four tools active to **187 estimated tokens** with the shortened create schema active, a combined saving of **616 estimated input tokens per parent turn**. The split is **344 tokens** from shorter descriptions (803 to 459 with all four tools active), plus **272 tokens** from deactivating the three management tools (459 to 187). The activation saving exceeds the ticket's ~150-token threshold, so lazy activation is kept. The model's actual tokenizer and provider-side schema framing can change the exact token count; these figures are estimates, not reported usage.

Method: serialize the active tool definitions as compact JSON objects containing only `name`, `description`, and `parameters`, then estimate tokens as `ceil(JSON character count / 4)`. The definitions were obtained from the extension entry point using `createFakeHost` in `subagent-widget.test-helpers.ts`. The harness serializes enum descriptions and values, and the measurement normalizes its TypeBox-shaped declarations into JSON Schema, including `required` properties while omitting the stub's `optional` marker. The pre-change side used source at baseline commit `4e00b6d108fe9c6e3dc4cbc8b2c64ea9b284a9eb` and all four registered tools active; the post-change side used this ticket's source and the harness's default active set. `defaultActive`, executors, and inactive tool definitions are excluded from the serialized request payload.

| State | Active schemas | Serialized characters | Estimated tokens |
|---|---|---:|---:|
| Before ticket 06, old descriptions | create, continue, remove, list | 3,210 | 803 |
| After ticket 06, shortened descriptions | create, continue, remove, list | 1,833 | 459 |
| After ticket 06, zero subagents | create | 748 | 187 |
| Description saving | All four schemas shortened | 1,377 | 344 |
| Activation saving | Continue, remove, list omitted | 1,085 | 272 |
| Combined saving | Shorter descriptions and lazy activation | 2,462 | 616 |

To reproduce, load the baseline source from the commit above and the current extension through `loadSubagentWidget()` / `createFakeHost()`. Convert each tool's TypeBox-shaped schema into JSON Schema: retain `type`, `description`, `enum`, `items`, and recursively converted `properties`; for objects, include `required` with property names whose schemas are not marked optional. Serialize `host.tools` entries whose names are in `host.getActiveTools()` using `JSON.stringify({ name, description, parameters })`. Divide each serialized length by four and round up. For the shortened-description/all-four-tools row, add the three management names to the current harness active set before serializing; the zero-subagent row uses its default active set. The current test harness models Pi's default activation: tools are active on registration unless `defaultActive: false`.

## Documentation check

`bootstrap/README.md` and `bootstrap/HOST.md` were checked. Their completion descriptions already cover successful terminating results, retries that find delivery settled, and the refusal or delivery cases that keep the turn open. No stale token or cost claim was found, so neither file needed an edit.

## Bootstrap graph efficiency rerun (bootstrap-graph-efficiency)

This section extends the benchmark with matched before/after measurements across all existing graph workloads (three trials each) plus a new 2-node review-loop workload (`build` → `review` reject → `build` attempt 2 → `review` approve), dispatcher tool schema size measurements, and wire `systemPrompt` byte-identity verification. Earlier sections above remain unchanged historical records.

### Variants, isolation, and provenance

- **BEFORE** (`baseline` worktree): detached at `e6e59f8` (integration base before tickets 01–07).
- **AFTER** (`wt-07b` worktree, branch `ticket/bge-07b`): `a4198cb` (integration branch with tickets 01–06 and 07 part A merged).
- **Model & runtime**: Pi `1.7.0` (`/usr/bin/pi`), `hc` `0.1.22`, model `openai/gpt-6.1-terra` with `thinking: low`, persona `scout` (workloads 1–4) and `loop-scout` (workload 5, identical to `scout` plus a non-modifying `before_provider_request` observer extension `capture-sysprompt.ts` that logs wire `instructions` bytes, SHA-256, and tool names without adding tools or prompt text).
- **Environment isolation**: Each variant ran inside a private `hc` core server on a short `/tmp` Unix socket (`HC_SOCKET`) with isolated `HOME`, `PI_BOOTSTRAP_STATE_DIR`, `PI_COMS_DIR`, and `PI_CODING_AGENT_DIR` (symlinking `auth.json`, `models-store.json`, `bootstrap.json`, and `scout.md` read-only, with a clean `settings.json` containing `defaultProjectTrust: "never"` and no ambient user extensions or packages). Keeping `PI_CODING_AGENT_DIR` isolated prevented `BEFORE` (which omits `--no-extensions`) from colliding with the globally installed `~/.pi/agent/extensions/{bootstrap.ts,coms.ts}`. In an un-isolated operator environment, `BEFORE` would also pay ambient extension and MCP discovery overhead that `AFTER` blocks by default via `--no-extensions --no-mcp --no-prompt-templates --no-themes --offline --no-skills`.
- **Launcher provenance (recorded during execution; `.sh` files not retained)**: Every trial inspected each generated worker `.sh` launcher during the run and verified that `-e` resolved `<worktree>/coms.ts` and `<worktree>/bootstrap/worker.ts` from the variant's own worktree (`e6e59f8` vs `a4198cb`) and never `~/.pi/agent/extensions/`.
- **Checkout**: No-op, parallel reads, reads + join, and model-dispatched parallel reads ran read-only against `/home/deplague/Projects/log-rotator`. The `review-loop` workload ran against a clean tracked `git clone` of `/home/deplague/Projects/log-rotator` because `/home/deplague/Projects/log-rotator` currently contains an untracked `.pi/bootstrap.json` enabling risk `lanes` alongside a 671 MiB untracked `target/` build directory, which exceeds Bootstrap's 64 MiB `MAX_SNAPSHOT_BYTES` risk-lane snapshot limit (`Snapshot exceeded 67108864 bytes`) and blocks standalone `decision` approvals as a `closed` lane; the tracked clone preserves identical `AGENTS.md`, `Cargo.toml`, and `ui/AGENTS.md`.

### Dispatcher tool schema sizes (idle and active)

The idle and active dispatcher schema measurements below are **recorded from a non-committed fake-provider harness** against real Pi `1.7.0` (`@sinclair/typebox`) `before_provider_request` `payload.tools` (`--no-extensions --no-skills --no-prompt-templates --no-mcp --no-context-files --offline --no-session --no-builtin-tools --mode rpc -e <worktree>/bootstrap.ts`) with isolated empty `PI_BOOTSTRAP_STATE_DIR` and `PI_FACTORY_STATE_DIR`. In the retained `evidence/bootstrap-graph-efficiency/` transcripts, all 8 `BEFORE` Bootstrap/factory schemas are preserved in `toolsAdded` of `before/model-dispatched` parent JSONL files, whereas only 5 of the 8 `AFTER` schemas (`bootstrap_generate`, `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, `bootstrap_cleanup`) appear in `toolsAdded` of `after/model-dispatched` parent JSONL files; the `AFTER` idle single-tool payload and the remaining 3 `AFTER` schemas (`bootstrap_recover`, `factory_inspect`, `factory_propose_constraint`) are **recorded from that non-committed fake-provider harness and are not recomputable from retained files**.

- **Normalized definitions (`JSON.stringify(tools.map(({ name, description, parameters }) => ...))`)** match the serialization contract used elsewhere in this document; **wire `payload.tools`** measures the full OpenAI function-tool array `{ type: "function", function: { name, description, parameters } }` sent over HTTP.
- Token estimates use `ceil(chars / 4)` and remain framing-dependent estimates, not provider-reported token counts. Note that `bootstrap/tools.test.ts` reports `35,215 → 24,582` characters using a minimal TypeBox stub; both real `@sinclair/typebox` and the test stub record the same `10,633`-character reduction from schema trimming across all 8 tools.

| Variant & state | Active Bootstrap/factory tools | Definition chars | Est. tokens | Wire `payload.tools` chars | Wire est. tokens | Provenance |
|---|---|---:|---:|---:|---:|---|
| BEFORE (`e6e59f8`) idle | All 8 (`bootstrap_generate`, `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, `factory_propose_constraint`) | 34,212 | 8,553 | 34,460 | 8,615 | Recorded (non-committed harness); all 8 defs also in `before/model-dispatched` `toolsAdded` |
| BEFORE (`e6e59f8`) active | All 8 | 34,212 | 8,553 | 34,460 | 8,615 | Recorded (non-committed harness) |
| AFTER (`a4198cb`) idle | 1 (`bootstrap_generate` only) | 12,843 | 3,211 | 12,874 | 3,219 | Recorded (non-committed harness; not recomputable from retained files) |
| AFTER (`a4198cb`) active | All 8 | 23,579 | 5,895 | 23,827 | 5,957 | Recorded (non-committed harness; 5/8 defs in `after/model-dispatched` `toolsAdded`, 3 from harness) |
| **Idle saving (lazy activation + trimming)** | 7 lazy tools omitted | **21,369 (62.5%)** | **5,342** | **21,586 (62.6%)** | **5,396** | Computed from recorded harness figures above |
| **Active saving (trimming only)** | All 8 active | **10,633 (31.1%)** | **2,658** | **10,633 (30.9%)** | **2,658** | Computed from recorded harness figures above |

### Workload prompts for this rerun

- **No-op, parallel reads, and reads + join**: identical `GenerateRequest` topology, node IDs, `read_paths`, `join_policy: "all_success"`, `cleanup: "manual"`, `task_timeout_ms: 60000`, and `sub_task` texts from Setup and prompts above, using trial IDs `bge07b-{1,2,3}-noop-graph`, `bge07b-{1,2,3}-read-graph`, and `bge07b-{1,2,3}-join-graph`. Because `AFTER` scripted worker `.jsonl` transcripts do not store the `before_agent_start`-injected `systemPrompt` (`sub_task` is absent from user messages), the identical-`sub_task` match is verified directly from retained evidence only for `model-dispatched` (parent prompt) and `review-loop` (`*.provider-requests.jsonl` `instructions`), and holds by construction (identical `GenerateRequest` inputs) for `noop`, `parallel-reads`, and `reads-plus-join`.
- **Model-dispatched parallel reads**: parent Pi (`--no-extensions --no-skills --no-prompt-templates --no-mcp --no-context-files --offline -e <worktree>/bootstrap.ts --mode rpc --model openai/gpt-6.1-terra --thinking low`) received the matched prompt below with trial IDs `bge07b-{1,2,3}-md-graph` (using `cleanup: "on_success"` so both `BEFORE` and `AFTER` exercise their automatic cleanup and reporting paths):

```text
Run a read-only parallel-read graph in /home/deplague/Projects/log-rotator using bootstrap_generate:
- topology: "graph", task: "Read-only token benchmark", goal: "Return short exact answers for a matched token trial.", constraints: ["Do not edit project files."], task_timeout_ms: 60000, cleanup: "on_success".
- Two nodes, both with persona: "scout":
  1. node_id: "rust", read_paths: ["Cargo.toml"], sub_task: "Use the read tool once on Cargo.toml (offset 1, limit 6). Give [package] name and edition as name|edition. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: bge07b-<N>-md-graph."
  2. node_id: "ui", read_paths: ["ui/AGENTS.md"], sub_task: "Use the read tool once on ui/AGENTS.md (offset 1, limit 7). Give frontend language and bundler as language|bundler. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: bge07b-<N>-md-graph."
First call bootstrap_generate with dry_run: true. Then launch it (using plan_id if returned, otherwise the same plan), then call bootstrap_status with wait_ms: 60000. If the report is not already saved, call bootstrap_report without results. Finally reply with ONLY <rust_summary>|<ui_summary> (no markdown).
```

- **2-node review loop** (`build` → `review` reject → `build` attempt 2 → `review` approve): scripted launch with `topology: "graph"`, `cleanup: "manual"`, `task_timeout_ms: 60000`, persona `loop-scout`, explicit `output_contract` (`required_fields: ["verdict"]`, `verdict` enum `["approve", "changes_requested"]`) and explicit `decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", max_revisions: 2 }` (so `BEFORE`, which predates shorthand defaults, runs the identical plan), and trial IDs `bge07b-{1,2,3}-loop-graph`:

  - **`build`** (`node_id: "build"`):

```text
This is a read-only review-loop benchmark. Do not read or write any files. On your initial attempt (attempt 1), call bootstrap_complete with status "success", summary "DRAFT_V1", and detail "Initial draft without token". On a revision attempt (attempt 2, or whenever reviewer feedback asks for CHECK_TOKEN_OK), call bootstrap_complete with status "success", summary "DRAFT_V2: CHECK_TOKEN_OK", and detail "Addressed review finding". Trial ID: bge07b-<N>-loop-graph.
```

  - **`review`** (`node_id: "review"`, `depends_on: ["build"]`):

```text
This is a read-only review-loop benchmark. Do not read or write any files. Inspect the upstream build summary you received: if it does NOT contain the exact substring "CHECK_TOKEN_OK", reject it by calling bootstrap_complete with status "success", summary "Missing CHECK_TOKEN_OK", detail "Add CHECK_TOKEN_OK to the build summary.", and outputs {"verdict": "changes_requested"}. If it DOES contain "CHECK_TOKEN_OK", approve it by calling bootstrap_complete with status "success", summary "Approved CHECK_TOKEN_OK", detail "Verified CHECK_TOKEN_OK.", and outputs {"verdict": "approve"}. Trial ID: bge07b-<N>-loop-graph.
```

Every `review-loop` trial in both `BEFORE` (3/3) and `AFTER` (3/3) executed `build` attempt 1 (`DRAFT_V1`) → `review` attempt 1 (`verdict: "changes_requested"`) → `build` attempt 2 (`DRAFT_V2: CHECK_TOKEN_OK`) → `review` attempt 2 (`verdict: "approve"`), verified from the persisted `.result.json` files during the run (recorded; `.result.json` files were not copied into `evidence/`, though the same `bootstrap_complete` tool calls and arguments are preserved in the retained worker `.jsonl` transcripts) with zero discarded trials.

### Matched worker measurements across all five workloads (3 trials each)

All figures below are **measured** from the retained transcripts under [`evidence/bootstrap-graph-efficiency/`](evidence/bootstrap-graph-efficiency/). `cacheWrite` was `0` in every trial. Cache share is `cacheRead / (uncached input + cacheRead)`. Each cell gives `median (min–max)` across 3 matched trials; because each column's median is taken independently, component medians do not sum to the median total (for example, `parallel-reads` AFTER: `8,392 + 2,560 + 145 = 11,097 ≠ 11,093`).

| Workload | Variant | Parent turns | Worker uncached input | Worker `cacheRead` | Worker output | Worker total tokens | Worker cache share | Pi-estimated worker cost |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| No-op | BEFORE | 0 | 3,730 (3,730–3,733) | 0 (0–0) | 31 (31–32) | 3,761 (3,761–3,765) | 0.0% (0.0–0.0%) | $0.0038850 ($0.0038850–$0.0038930) |
| No-op | AFTER | 0 | 2,658 (2,658–2,659) | 0 (0–0) | 39 (39–45) | 2,698 (2,697–2,703) | 0.0% (0.0–0.0%) | $0.0028540 ($0.0028530–$0.0028830) |
| Parallel reads | BEFORE | 0 | 8,340 (8,304–12,052) | 7,424 (3,712–7,424) | 140 (140–140) | 15,904 (15,868–15,904) | 47.1% (23.5–47.2%) | $0.0094112 ($0.0093752–$0.0129376) |
| Parallel reads | AFTER | 0 | 8,392 (952–10,948) | 2,560 (0–9,984) | 145 (145–145) | 11,093 (11,081–11,097) | 23.4% (0.0–91.3%) | $0.0092450 ($0.0021762–$0.0116730) |
| Reads + join | BEFORE | 0 | 17,134 (13,259–17,156) | 3,840 (3,840–7,680) | 185 (184–189) | 21,163 (21,124–21,180) | 18.3% (18.3–36.7%) | $0.0182680 ($0.0145680–$0.0182710) |
| Reads + join | AFTER | 0 | 12,099 (9,592–14,557) | 2,432 (0–4,992) | 192 (188–194) | 14,745 (14,725–14,776) | 16.7% (0.0–34.2%) | $0.0131906 ($0.0108016–$0.0154970) |
| Model-dispatched reads (workers) | BEFORE | 5 (5–5) | 8,340 (8,328–12,016) | 7,424 (3,712–7,424) | 140 (138–140) | 15,890 (15,868–15,904) | 47.1% (23.6–47.1%) | $0.0094112 ($0.0093892–$0.0129016) |
| Model-dispatched reads (workers) | AFTER | 4 (4–5) | 5,824 (3,516–5,832) | 5,120 (5,120–7,424) | 145 (145–149) | 11,089 (11,085–11,101) | 46.8% (46.7–67.9%) | $0.0068050 ($0.0046122–$0.0068330) |
| Review loop | BEFORE | 0 | 19,455 (19,420–24,519) | 4,992 (0–5,120) | 184 (184–184) | 24,703 (24,596–24,759) | 20.4% (0.0–20.8%) | $0.0206310 ($0.0205896–$0.0254390) |
| Review loop | AFTER | 0 | 14,088 (8,097–14,092) | 0 (0–6,016) | 151 (151–151) | 14,243 (14,239–14,264) | 0.0% (0.0–42.6%) | $0.0148430 ($0.0091528–$0.0148470) |

Median worker total-token reductions are **28.3–42.3%** across workloads: −28.3% on no-op (`3,761 → 2,698`), −30.3% on parallel reads (`15,904 → 11,093`), −30.3% on reads + join (`21,163 → 14,745`), −30.2% on model-dispatched workers (`15,890 → 11,089`), and −42.3% on review loop (`24,703 → 14,243`, where `review` also dropped from 3 turns to 2 turns because `bootstrap_read_input` lookup was unnecessary).

**Token savings vs. cost**: Token reductions are 28–42% per workload (and 43.0% end-to-end in model-dispatched reads), but Pi-estimated cost changes are much smaller and noisier because provider-side cache hits vary sharply across single requests. For example, parallel-reads median worker cost moved only −1.8% (`$0.0094112 → $0.0092450`) despite −30.3% fewer total tokens, median cache share fell for parallel reads (`47.1% → 23.4%`) and for the review loop (`20.4% → 0.0%`), and the model-dispatched end-to-end cost ranges overlap (`AFTER` max `$0.0284238` exceeds `BEFORE` max `$0.0280628`). Provider cache-hit variance is the main source of cost noise across these 3-trial groups.

### Model-dispatched parallel reads: parent and end-to-end comparison

As with the worker table, each row takes the independent median across 3 trials, so component rows do not sum to totals.

| Metric (3 trials each; `median (min–max)`) | BEFORE (`e6e59f8`) | AFTER (`a4198cb`) | Median change |
|---|---:|---:|---:|
| Parent LLM turns | 5 (5–5) | 4 (4–5) | −1 turn (−20.0%) |
| Parent uncached input | 10,031 (1,738–12,737) | 6,371 (6,365–18,814) | −3,660 (−36.5%) |
| Parent `cacheRead` | 34,304 (31,616–42,624) | 16,896 (11,136–16,896) | −17,408 (−50.7%) |
| Parent output | 687 (683–689) | 393 (393–444) | −294 (−42.8%) |
| Parent total tokens | 45,040 (45,018–45,051) | 23,660 (23,654–30,394) | −21,380 (−47.5%) |
| Parent Pi-estimated cost | $0.0151612 ($0.0073142–$0.0177528) | $0.0091808 ($0.0091748–$0.0215908) | −$0.0059804 (−39.4%) |
| **End-to-end total tokens** (parent + workers) | **60,930 (60,886–60,955)** | **34,745 (34,743–41,495)** | **−26,185 (−43.0%)** |
| End-to-end cache share of input | 65.0% (63.3–83.2%) | 64.4% (39.7–71.1%) | −0.6 pp |
| End-to-end Pi-estimated cost | $0.0271420 ($0.0167254–$0.0280628) | $0.0159798 ($0.0137930–$0.0284238) | −$0.0111622 (−41.1%) |

Workflow notes and state-dir confound from the retained parent transcripts:
- **Open-run lazy-activation confound in `AFTER`**: The retained `after/model-dispatched` parent `toolsAdded` lists **9 tools** (4 built-in `read`, `bash`, `edit`, `write` plus **5** Bootstrap tools: `bootstrap_generate`, `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, `bootstrap_cleanup`), rather than the idle loadout of 1 Bootstrap tool (`bootstrap_generate`). Because the earlier `AFTER` scripted trials used `cleanup: "manual"` and left open `<task_id>.json` manifests for `/home/deplague/Projects/log-rotator` in the shared variant `PI_BOOTSTRAP_STATE_DIR`, `resources_discover` (`bootstrap.ts` ~line 1850) activated the 4 run-management tools at session start, leaving only `bootstrap_recover`, `factory_inspect`, and `factory_propose_constraint` lazily hidden. Consequently, Turn 1's token drop (`8,126` `BEFORE` → `5,253` `AFTER`) reflects schema trimming across all five active Bootstrap tools plus lazy hiding of `bootstrap_recover`, `factory_inspect`, and `factory_propose_constraint` (not lazy hiding of the four run-management tools).
- Every `BEFORE` trial used 5 parent turns (`bootstrap_generate` dry run → `bootstrap_generate` re-emitting the entire `agents[]` JSON → `bootstrap_status(wait_ms: 60000)` → `bootstrap_report` → final reply), spending 288 + 283 = 571 output tokens on the first two turns.
- In `AFTER`, trials 2 and 3 used 4 turns (`bootstrap_generate` dry run → `bootstrap_generate({ plan_id })` taking 38 / 37 output tokens → `bootstrap_status(wait_ms: 60000)` with automatic `auto_report` and `on_success` settle cleanup → final reply), while trial 1 still called `bootstrap_report` explicitly (5 turns).

### Review-loop KV-cache reuse and wire `systemPrompt` byte comparison

| `build` attempt-2 turn & wire `systemPrompt` | BEFORE (`e6e59f8`, trials 1 / 2 / 3) | AFTER (`a4198cb`, trials 1 / 2 / 3) | Provenance |
|---|---|---|---|
| Pre-redaction wire `systemPrompt` UTF-8 bytes (attempt 1 → attempt 2) | 8,585 → 10,627 (0/3 identical) | 6,891 → 6,891 (3/3 identical) | Recorded pre-redaction metadata (`instructions_bytes`) |
| Pre-redaction wire `systemPrompt` SHA-256 identical across attempts | `false / false / false` | `true / true / true` | Recorded pre-redaction metadata (`instructions_sha256`) |
| Retained redacted `instructions` chars (attempt 1 → attempt 2) | **4,589 → 6,621** (0/3 identical) | **2,899 → 2,899** (3/3 identical) | Measured from retained `*.provider-requests.jsonl` |
| Exposed worker tools (from captured `tools` field) | 12 (`coms_*` + `bootstrap_verify` included) | 7 (`coms_*` + `bootstrap_verify` gated out) | Measured from retained `*.provider-requests.jsonl` |
| `build` attempt-2 uncached input tokens | 5,150 / 5,119 / 5,136 (median **5,136**) | 3,699 / 3,693 / 879 (median **3,693**) | Measured from retained worker `.jsonl` |
| `build` attempt-2 `cacheRead` tokens | 0 / 0 / 0 (median **0**) | 0 / 0 / 2,816 (median **0**, max **2,816**) | Measured from retained worker `.jsonl` |
| `build` attempt-2 cache share | 0.0% / 0.0% / 0.0% | 0.0% / 0.0% / **76.2%** | Measured from retained worker `.jsonl` |
| `build` attempt-2 Pi-estimated cost | $0.0053300 / $0.0052990 / $0.0053160 (median $0.0053160) | $0.0038790 / $0.0038730 / $0.0011998 (median $0.0038730) | Measured from retained worker `.jsonl` |

Byte-level inspection of the retained `a1-build.provider-requests.jsonl` captures:
- **BEFORE**: `instructions` mutates mid-prefix between attempts (`8,585 → 10,627` pre-redaction UTF-8 bytes, differing SHA-256 in 3/3 trials; pre-redaction divergence at character offset `5,178`, recorded; retained redacted `instructions` `4,589 → 6,621` chars, diverging at character `1,214`, measured), where `Attempt: a1-build.1.` changes to `Attempt: a1-build.2.` and revision directives are injected into `systemPrompt` — preventing full-prefix reuse across attempts (though ~5 KB of static prefix + tools before the divergence remain shared, and `review` read `5,120` / `4,992` cached tokens inside its 3-turn attempt sequence). `build` attempt-2 `cacheRead` was `0` in 3/3 `BEFORE` trials and `0` in 2/3 `AFTER` trials, so `0/3` `BEFORE` alone does not isolate the mutation as the sole cause of zero `cacheRead`.
- **AFTER**: `instructions` (`6,891` pre-redaction UTF-8 bytes, recorded; `2,899` redacted chars, measured), `tools` (7 entries), and `prompt_cache_key` are byte-identical across attempt 1 and attempt 2 in all 3/3 trials (`review` is likewise byte-identical across attempts). Server-side OpenAI prompt caching depends on backend routing/timing/TTL across requests: trials 1 and 2 AFTER recorded `cacheRead = 0` despite byte-identical `instructions` and matching `prompt_cache_key`, whereas trial 3 AFTER recorded **2,816 `cacheRead`** (`879` uncached input; **76.2%** cache share on `build` attempt 2) and **3,200 `cacheRead`** (`894` uncached input; **78.2%** cache share on `review` attempt 2). (An earlier pre-benchmark isolated smoke test on `wt-07b` also observed cache reads, but no evidence from that smoke run was retained and it is excluded from supporting evidence.)
- **Conclusion**: the precondition (`systemPrompt` byte-identical with matching `prompt_cache_key` and `tools_sha256` across attempt 1 and attempt 2) is proven 3/3 AFTER and refuted 3/3 BEFORE; a provider cache hit on attempt 2 was observed in 1 of 3 AFTER trials vs. 0 of 3 BEFORE, and the medians are equal (`0`), so KV-cache reuse is shown possible rather than reliably observed across trials.

### Adoption gate & limitations

- **Adoption gate note (`Follow-up optimizations` item 1)**: The earlier Follow-up item 1 gated prompt-layout changes on improving cache share and reducing uncached input and cost while preserving correct results and handoffs. In this rerun, the **uncached-input gate was met in 5 of 6 comparisons** — no-op `−28.7%` (`3,730 → 2,658`), reads + join `−29.4%` (`17,134 → 12,099`), model-dispatched workers `−30.2%` (`8,340 → 5,824`), review loop `−27.6%` (`19,455 → 14,088`), and model-dispatched parent `−36.5%` (`10,031 → 6,371`) — while **parallel reads rose +0.6%** at the median (`8,340 → 8,392`, within a noisy `952–10,948` `AFTER` range; its total tokens still fell `30.3%`, `15,904 → 11,093`). Total tokens fell `28.3%–43.0%` across every workload while preserving results and handoffs, and the prerequisite byte-identical prefix for loop agents is proven; however, the **cache-share part of the gate was not met** (`47.1% → 23.4%` on parallel reads, `18.3% → 16.7%` on reads + join, `47.1% → 46.8%` on model-dispatched workers, `65.0% → 64.4%` end-to-end on model-dispatched reads, and `20.4% → 0.0%` on review loop), and cost savings remain noisy due to provider-side cache-hit variance.
- **Limitations and confounds**:
  1. **Non-interleaved schedule**: On 2026-12-02, `BEFORE` session starts span `16:43:21Z` to `16:51:26Z` and `AFTER` session starts span `16:51:48Z` to `16:54:46Z` (first-to-last session start timestamps in the retained transcripts), so provider-side cache load/routing across time is not interleaved.
  2. **Back-to-back trials within each workload**: Trials 1–3 of a workload ran back-to-back, so later trials can hit warm provider caches (e.g., `AFTER` `parallel-reads` trial 2 at `91.3%` cache share).
  3. **Model-dispatched `AFTER` open-run confound**: Prior `AFTER` scripted runs (`cleanup: "manual"`) left open runs in the shared `PI_BOOTSTRAP_STATE_DIR`, activating 5 of 8 Bootstrap tools instead of 1 on Turn 1 of `after/model-dispatched`.
  4. **Different active tool sets**: `AFTER` workers expose 7 tools vs. 12 in `BEFORE` (gating out `coms_*` and `bootstrap_verify`); `AFTER` `model-dispatched` parents expose 9 tools vs. 12 in `BEFORE` (`bootstrap_recover`, `factory_inspect`, and `factory_propose_constraint` inactive).
  5. **`review-loop` checkout**: Ran on a clean tracked clone of `log-rotator` rather than the dirty checkout with untracked `.pi/bootstrap.json` + 671 MiB `target/`.
  6. **Zero-token aborted join entries**: Each `reads-plus-join` `join` transcript (3 in `BEFORE`, 3 in `AFTER`) retains one zero-usage `stopReason: "aborted"` entry from waiting on its second inbound handoff; these contribute 0 tokens and are excluded from LLM turn counts.

### Evidence and redaction verification

The 78 redacted JSONL files (worker transcripts, `model-dispatched` parent transcripts, and `review-loop` `*.provider-requests.jsonl` wire captures across all 30 trials) are stored under [`evidence/bootstrap-graph-efficiency/`](evidence/bootstrap-graph-efficiency/). All transcripts were processed with [`redact-evidence.py`](redact-evidence.py) (`95` total files under `evidence/`, `project_context=60`, `rules=66`, `home-path replacements=0`, usage snapshots unchanged, and the 17 pre-existing files in `evidence/baseline/` and `evidence/rerun/` unmodified).

Because `redact-evidence.py` only structurally redacts `type: "message"` `role: "system"` entries (`sections`), the `<available_skills>`, `<project_context>`, and `<rules>` blocks inside `instructions` of the 12 `*.provider-requests.jsonl` files were additionally replaced inline with `[REDACTED <label>: <utf8_bytes> bytes]` placeholders during evidence export (outside `redact-evidence.py`) before running `redact-evidence.py`, using the transformation below while retaining pre-redaction `instructions_bytes` and `instructions_sha256` metadata:

```python
import re
for tag, label in (("available_skills", "skills inventory"), ("project_context", "project context"), ("rules", "global rules")):
    instructions = re.sub(rf"<{tag}>[\s\S]*?</{tag}>",
        lambda m: f"<{tag}>\n[REDACTED {label}: {len(m.group(0)[len(tag)+2:-len(tag)-3].strip().encode('utf-8'))} bytes]\n</{tag}>",
        instructions)
```

A post-redaction scan found zero secret tokens and zero unallowed `/home/deplague` paths outside `~/Projects/log-rotator` and the benchmark worktrees.

Reproduce all worker, parent, end-to-end, `build` attempt-2, and redacted `instructions` byte-identity checks directly from the retained files:

```python
import glob, json, statistics

E = "docs/token-benchmark/evidence/bootstrap-graph-efficiency"

def sum_jsonl(path):
    totals = {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "total": 0, "cost": 0.0, "turns": 0}
    per_turn = []
    for line in open(path):
        e = json.loads(line)
        m = e.get("message", {})
        if e.get("type") != "message" or m.get("role") != "assistant":
            continue
        u = m.get("usage") or {}
        if u.get("totalTokens", 0) > 0 or m.get("stopReason") != "aborted":
            per_turn.append(u)
            for k in ("input", "cacheRead", "cacheWrite", "output"):
                totals[k] += u.get(k, 0)
            totals["total"] += u.get("totalTokens", 0)
            totals["cost"] += (u.get("cost") or {}).get("total", 0.0)
            totals["turns"] += u.get("totalTokens", 0) > 0
    return totals, per_turn

def med_rng(vals):
    return f"{statistics.median(vals)} ({min(vals)}–{max(vals)})"

for w in ("noop", "parallel-reads", "reads-plus-join", "model-dispatched", "review-loop"):
    for v in ("before", "after"):
        wi, wcr, wo, wtot, wcs, wcost = [], [], [], [], [], []
        pturns, pi, pcr, po, ptot, pcost, etot, ecs, ecost = [], [], [], [], [], [], [], [], []
        for n in (1, 2, 3):
            files = sorted(glob.glob(f"{E}/{v}/{w}/trial-{n}/*.jsonl"))
            workers = [sum_jsonl(f)[0] for f in files if not f.endswith(".provider-requests.jsonl") and "/parent-" not in f]
            parents = [sum_jsonl(f)[0] for f in files if "/parent-" in f]
            wi.append(sum(x["input"] for x in workers)); wcr.append(sum(x["cacheRead"] for x in workers))
            wo.append(sum(x["output"] for x in workers)); wtot.append(sum(x["total"] for x in workers))
            wcost.append(sum(x["cost"] for x in workers))
            wcs.append(round(100 * wcr[-1] / (wi[-1] + wcr[-1]), 1) if (wi[-1] + wcr[-1]) else 0.0)
            if parents:
                p = parents[0]
                pturns.append(p["turns"]); pi.append(p["input"]); pcr.append(p["cacheRead"])
                po.append(p["output"]); ptot.append(p["total"]); pcost.append(p["cost"])
                etot.append(wtot[-1] + p["total"]); ecost.append(wcost[-1] + p["cost"])
                ecs.append(round(100 * (wcr[-1] + p["cacheRead"]) / (wi[-1] + wcr[-1] + p["input"] + p["cacheRead"]), 1))
        print(f"{w:17s} {v:6s} | in={med_rng(wi)} cr={med_rng(wcr)} out={med_rng(wo)} tot={med_rng(wtot)} share={med_rng(wcs)}% cost={statistics.median(wcost):.7f}")
        if ptot:
            print(f"  parent turns={med_rng(pturns)} in={med_rng(pi)} cr={med_rng(pcr)} out={med_rng(po)} tot={med_rng(ptot)} cost={statistics.median(pcost):.7f} | e2e tot={med_rng(etot)} share={med_rng(ecs)}% cost={statistics.median(ecost):.7f}")

for v in ("before", "after"):
    b2_in, b2_cr, b2_cost, same, diffs, lens, same_key, same_tools = [], [], [], [], [], [], [], []
    for n in (1, 2, 3):
        b_sess = glob.glob(f"{E}/{v}/review-loop/trial-{n}/build-*.jsonl")[0]
        b2 = sum_jsonl(b_sess)[1][1]
        b2_in.append(b2["input"]); b2_cr.append(b2["cacheRead"]); b2_cost.append(round(b2["cost"]["total"], 7))
        reqs = [json.loads(l) for l in open(f"{E}/{v}/review-loop/trial-{n}/a1-build.provider-requests.jsonl")]
        i1, i2 = reqs[0]["instructions"], reqs[1]["instructions"]
        lens.append((len(i1), len(i2)))
        same.append(i1 == i2)
        diffs.append(next((k for k, (a, b) in enumerate(zip(i1, i2)) if a != b), None))
        same_key.append(reqs[0]["prompt_cache_key"] == reqs[1]["prompt_cache_key"])
        same_tools.append(reqs[0]["tools_sha256"] == reqs[1]["tools_sha256"])
    print(f"review-loop build#2 {v:6s}: in={b2_in} cr={b2_cr} cost={b2_cost} redacted_lens={lens} redacted_identical={same} diff_idx={diffs} same_key={same_key} same_tools={same_tools}")
```

## Token efficiency P2 interleaved benchmark (substitute repository)

> **Non-comparability notice:** The original benchmark repository (`/home/deplague/Projects/log-rotator`) is unavailable and has no restorable local clone or recorded Git remote. With explicit user approval, this section ran against a clean local clone of **`/home/deplague/.pi/agent/extensions`** (`87c42bd86b5a4f9e42a5097f318e0a56efc2c379`). **Absolute numbers below are not directly comparable to the earlier `log-rotator` sections** (different checkout size, read targets `GLOSSARY.md` and `ORCHESTRATION.md`, no 671 MiB untracked `target/` directory, Pi `1.10.0`, **`hc 0.1.21`** vs. the spec baseline's **`hc 0.1.23`**). Earlier sections remain unchanged historical records.

### Variants, isolation, and schedule

- **BEFORE**: `d1c82dba1ca2c73f6145b9edf2916339ffe1ca86` (extracted via `git archive` to a temporary directory, removed after the run).
- **HEAD (`AFTER`)**: `fff60dea7e353343a29fbb3885de3a0c70ebdd8f` (`ticket/p2-05` after fast-forward merging `feature/token-efficiency-p2`).
- **Runtime**: Pi `1.10.0`, **`hc 0.1.21`** (note: spec baseline used `hc 0.1.23`), Node `v26.15.0`, model `openai/gpt-6.1-terra`, `thinking: low`, isolated persona `scout` (`tools: read, grep, find, ls, bash`, empty `skills:`).
- **Interleaved schedule**: 3 trials per workload per variant (30 trials total), alternating `AB / BA / AB` (`trial 1: before -> after`, `trial 2: after -> before`, `trial 3: before -> after`).
- **Per-trial isolation**: Each trial ran inside its own private `hc` core server on a temp Unix socket (`HC_SOCKET` / `HC_SESSION`) with fresh isolated `HOME`, `PI_CODING_AGENT_DIR`, `PI_BOOTSTRAP_STATE_DIR`, `PI_COMS_DIR`, `PI_FACTORY_STATE_DIR`, and cleaned `<repo>/.pi/` so no prior `cleanup: "manual"` run could contaminate lazy tool activation.
- **Reproducible scripts**: [`scripts/run-p2-benchmark.mjs`](scripts/run-p2-benchmark.mjs) (hardened post-run driver; tests in [`scripts/run-p2-benchmark.test.mjs`](scripts/run-p2-benchmark.test.mjs)) and [`scripts/measure-schemas.mjs`](scripts/measure-schemas.mjs). The hardened runner auto-extracts `BEFORE` (`d1c82db`, overridable via `P2_BEFORE_DIR`) with `git archive`, pins the substitute repo checkout to `87c42bd86b5a4f9e42a5097f318e0a56efc2c379`, writes to a fresh temp directory outside `docs/token-benchmark/evidence/token-efficiency-p2/` (refusing committed evidence paths and non-empty directories), and runs `docs/token-benchmark/redact-evidence.py` automatically unless `P2_SKIP_REDACT=1` is set. Unlike this hardened default, the original run loaded the scratch `capture-sysprompt.ts` extension into `review-loop` workers (optional via `P2_CAPTURE_EXT`).

### Dispatcher tool schema sizes (real Pi `1.10.0`, `@sinclair/typebox`)

Measured with [`scripts/measure-schemas.mjs`](scripts/measure-schemas.mjs) capturing `before_provider_request` `payload.tools` against a fake `openai-responses` provider (zero LLM tokens; **active** state is forced via `pi.setActiveTools(...)` rather than real activation, so the **Wire** column reflects the fake provider's serialization, not the benchmark provider's):

| Variant & state | Active tools | Definition chars | Est. tokens (`ceil/4`) | Wire `payload.tools` chars | Wire est. tokens |
|---|---:|---:|---:|---:|---:|
| `BEFORE` (`d1c82db`) idle | 1 (`bootstrap_generate`) | 12,864 | 3,216 | 12,882 | 3,221 |
| `BEFORE` (`d1c82db`) active | 8 (all Bootstrap/factory) | 23,588 | 5,897 | 23,732 | 5,933 |
| `HEAD` (`fff60de`) idle | 1 (`bootstrap_generate`) | 13,303 | 3,326 | 13,321 | 3,331 |
| `HEAD` (`fff60de`) active | 8 (all Bootstrap/factory) | 24,027 | 6,007 | 24,171 | 6,043 |
| **Delta (`HEAD - BEFORE`)** | — | **+439** | **+110** | **+439** | **+110** |

The `+439`-char real TypeBox increase reflects the optional `wait_ms` and `auto_report` parameters on `bootstrap_generate` and updated description wording. Separately, the deterministic TypeBox-**stub** baseline pinned in `bootstrap/test-support/schema-baseline.ts` at `fff60de` is **`25,030` chars / `25,036` UTF-8 bytes** (safety bound `25,032`, `2` chars of headroom).

### Matched worker measurements across all five workloads (3 interleaved trials each)

Values are `median (min–max)` computed from the 66 retained redacted session JSONL files under [`evidence/token-efficiency-p2/`](evidence/token-efficiency-p2/). Each column median is taken independently, so components may not sum to the median total. `cacheWrite` was `0` in every trial. **Cache share** is `cacheRead / (uncached input + cacheRead)` (matching the earlier section above).

| Workload | Variant | Worker uncached input | Worker `cacheRead` | Worker output | Uncached `in + out` | Worker total tokens | Cache share | Pi-estimated cost |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| No-op | BEFORE | 1,518 (1,516–1,519) | 0 (0–0) | 26 (26–26) | 1,544 (1,542–1,545) | 1,544 (1,542–1,545) | 0.0% | $0.0016480 |
| No-op | HEAD | 1,483 (1,483–1,484) | 0 (0–0) | 26 (26–26) | 1,509 (1,509–1,510) | 1,509 (1,509–1,510) | 0.0% | $0.0016130 |
| Parallel reads | BEFORE | 3,415 (3,413–3,417) | 3,133 (3,131–3,135) | 139 (137–141) | 3,552 (3,552–3,558) | 6,685 (6,683–6,693) | 47.8% | $0.0042645 |
| Parallel reads | HEAD | 3,343 (3,341–3,343) | 3,061 (3,059–3,061) | 141 (138–144) | 3,482 (3,481–3,487) | 6,542 (6,541–6,548) | 47.8% | $0.0041989 |
| Reads + join (all 3)* | BEFORE | 5,847 (5,837–5,857) | 3,147 (3,145–3,149) | 178 (177–178) | 6,024 (6,015–6,035) | 9,171 (9,160–9,184) | 35.0% | $0.0068893 |
| Reads + join (all 3)* | HEAD | 5,269 (3,355–5,278) | 3,071 (3,071–3,073) | 179 (134–184) | 5,448 (3,489–5,462) | 8,519 (6,562–8,533) | 36.8% | $0.0063175 |
| Reads + join (t1 & t3 only)* | HEAD | 5,274 (5,269–5,278) | 3,071 (3,071–3,071) | 182 (179–184) | 5,455 (5,448–5,462) | 8,526 (8,519–8,533) | 36.8% | $0.0063345 |
| Model-dispatched (workers) | BEFORE | 3,415 (3,415–3,417) | 3,133 (3,133–3,135) | 141 (139–145) | 3,556 (3,554–3,562) | 6,689 (6,687–6,697) | 47.8% | $0.0042766 |
| Model-dispatched (workers) | HEAD | 3,339 (3,339–3,341) | 3,057 (3,057–3,059) | 139 (134–140) | 3,478 (3,475–3,479) | 6,535 (6,534–6,536) | 47.8% | $0.0041868 |
| Review loop | BEFORE | 5,540 (5,536–5,550) | 4,056 (4,055–4,062) | 151 (151–151) | 5,691 (5,687–5,701) | 9,747 (9,742–9,763) | 42.3% | $0.0064978 |
| Review loop | HEAD | 4,738 (4,702–4,739) | 3,771 (3,752–3,771) | 151 (151–151) | 4,889 (4,853–4,890) | 8,660 (8,605–8,661) | 44.3% | $0.0056816 |

*\*`after/reads-plus-join/trial-2` is an incomplete run (`outcome=incomplete`, `90,825 ms`) caused by a **lost second handoff race**, later confirmed as pre-existing (see Limitations item 2 below). Because only 29 of 30 trials completed, ticket 05's first acceptance item is **not** fully met.*

### Model-dispatched parallel reads: parent, end-to-end, and per-turn cache

| Variant / trial | Parent turns | Tool sequence | Turn 1 `in` / `cr` | Turn 2 `in` / `cr` | Parent `in + out` | Parent total | Parent cost | E2E `in + out` | E2E total | E2E cache share | E2E cost |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `BEFORE` t1 | 4 | `dry_run` → `plan_id` → `status(wait_ms)` → reply | 3,968 / 0 | 824 / 3,965 | 8,264 | 21,984 | $0.0105620 | 11,818 | 28,671 | 59.9% | $0.0148287 |
| `BEFORE` t2 | 4 | `dry_run` → `plan_id` → `status(wait_ms)` → reply | 3,968 / 0 | 824 / 3,965 | 8,211 | 21,931 | $0.0105090 | 11,767 | 28,620 | 60.0% | $0.0147857 |
| `BEFORE` t3 | 4 | `dry_run` → `plan_id` → `status(wait_ms)` → reply | 3,968 / 0 | 815 / 3,965 | 8,201 | 21,901 | $0.0104900 | 11,763 | 28,598 | 60.0% | $0.0147887 |
| **`BEFORE` median** | **4 (4–4)** | — | **3,968 / 0** | **824 / 3,965** | **8,211** | **21,931** | **$0.0105090** | **11,767** | **28,620** | **60.0%** | **$0.0147887** |
| `HEAD` t1 | 4 | `dry_run` → `plan_id+wait_ms` → `report` → reply | 4,026 / 0 | 1,943 / 4,023 | 8,170 | 23,264 | $0.0105167 | 11,648 | 29,799 | 62.0% | $0.0147035 |
| `HEAD` t2 | 4 | `dry_run` → `plan_id+wait_ms` → `report` → reply | 4,026 / 0 | 1,946 / 4,023 | 8,181 | 23,285 | $0.0105362 | 11,656 | 29,819 | 62.0% | $0.0147002 |
| `HEAD` t3 (best case) | 3 | `dry_run` → `plan_id+wait_ms` → reply | 4,026 / 0 | 1,943 / 4,023 | 7,852 | 16,622 | $0.0097025 | 11,331 | 23,158 | 52.2% | $0.0138943 |
| **`HEAD` median** | **4 (3–4)** | — | **4,026 / 0** | **1,943 / 4,023** | **8,170** | **23,264** | **$0.0105167** | **11,648** | **29,799** | **62.0%** | **$0.0147002** |
| **Median delta** | **0 (best −1)** | — | **+58 / 0** | **+1,119 / +58** | **−41 (−0.5%)** | **+1,333 (+6.1%)** | **+$0.0000077 (flat)** | **−119 (−1.0%)** | **+1,179 (+4.1%)** | **+2.0 pp** | **−$0.0000885 (−0.6%)** |

- **Expected one-time cache miss after tool activation in both variants (no regression):** On Turn 2, `HEAD` hit `cacheRead = 4,023` against Turn 1 input `4,026` (99.9%), and `BEFORE` hit `3,965 / 3,968` (99.9%). Immediately after the first wait/tool activation, **both** variants show the same **1,219-token** cache-read shortfall: `HEAD` hits it at **Turn 3** (`4,747` cached out of `5,966` prior prompt in t1/t3; `4,750` out of `5,969` in t2), while `BEFORE` hits it one turn later at **Turn 4** (`4,969` out of `6,188` in t1/t2; `4,958` out of `6,177` in t3). This matches the documented expectation in [`bootstrap/README.md`](../../bootstrap/README.md) (`expect one cache miss`). The higher Turn 2 uncached input on `HEAD` (`1,943` vs `824` on `BEFORE`) suggests roughly `~1.1k` tokens for the four run-management tool schemas being loaded one turn earlier; that `~1.1k` figure is **inferred** from the turn delta rather than measured directly (since `measure-schemas.mjs` only measures 1-tool and 8-tool states).
- **Parent turn count improved in 1 of 3 trials (best case `trial 3`):** All 3/3 `HEAD` trials passed `wait_ms` directly to `bootstrap_generate({ plan_id, wait_ms })` on Turn 2. Only `trial 3` skipped `bootstrap_report` (3 turns, `16,622` parent total, `−24.2%` vs. `BEFORE` median; `$0.0097025`, `−7.7%`). Trials 1 and 2 still made a redundant Turn 3 `bootstrap_report` call even though the Turn 2 response already stated `"report saved automatically."` and `"Report saved: ..."`, leaving the median at 4 turns and `+6.1%` parent total tokens (flat cost). Note that the benchmark prompt itself included `"If the report is not already saved, call bootstrap_report without results."`, which likely contributed to those redundant calls.

### Review-loop per-attempt `cacheRead` (Attempt 1 → Attempt 2, revision)

| Node | `BEFORE` Attempt 1 `in` | `BEFORE` Attempt 2 `in` / `cr` (prefix hit / total-input share) | `HEAD` Attempt 1 `in` | `HEAD` Attempt 2 `in` / `cr` (prefix hit / total-input share) |
|---|---:|---:|---:|---:|
| `a1-build` (median) | 1,824 | 748 / 1,821 (99.8% / 70.9%) | 1,793 | 495 / 1,790 (99.8% / 78.3%) |
| `a2-review` (median) | 2,239 | 732 / 2,236 (99.9% / 75.3%) | 1,984 | 466 / 1,981 (99.8% / 81.0%) |

Both variants achieve ~99.8–99.9% prefix hits on Attempt 2 (the revision); `HEAD`'s higher Attempt 2 cache share (`78.3%` vs `70.9%` on `build`, `81.0%` vs `75.3%` on `review`) and lower worker total (`−11.2%`) come from smaller uncached Attempt 2 deltas (`495` vs `748` and `466` vs `732`) due to context/envelope filtering and `<model>` banner stripping.

### Limitations, suspected race, and evidence

1. **Substitute repository & `hc` version:** Run on a clean local clone of `/home/deplague/.pi/agent/extensions` (`87c42bd`) with `hc 0.1.21` (spec baseline used `hc 0.1.23` on `/home/deplague/Projects/log-rotator`). Not directly comparable to the historical `log-rotator` sections above.
2. **Lost-handoff race, pre-existing (`after/reads-plus-join/trial-2`, ticket 05 acceptance item 1 incomplete):** In `a3-join` (`…6efd….jsonl`), the first handoff (`a2-orch`, `bs-360f32e7`) arrived at `21:07:10.541Z`, triggered `assistant stop=aborted` at `.552Z` (waiting for `a1-glossary`), and the second handoff (`a1-glossary`, `bs-81dc10dc`) arrived at **`.567Z`** — the **exact same millisecond** as `outbound_response` for `bs-360f32e7` (`.567Z`), before that response finished logging. `custom_msg:coms-inbound` was never written for `bs-81dc10dc` and `a3-join` idled until timeout (`90,825 ms`). (Note: `a2-orch` logged `orphan_response` at `.567Z` and shut down at `.648Z`; the first sender logs `orphan_response` in all 6 join trials across both variants, so it is normal behavior and does not explain the failure.) In all 5 successful join trials, the second `inbound_prompt` arrived `37–1,036 ms` *after* `outbound_response`. At the time of the benchmark, origin was unconfirmed: `BEFORE` failed 0/3 times and `HEAD` failed 1/3 times, and `bootstrap/worker.ts` changed in the join path. **Follow-up (issue 06):** a deterministic runtime test later reproduced the loss with `coms.ts` byte-identical at `d1c82db` and `fff60de` and no Bootstrap worker loaded, so the race is **pre-existing, not introduced by `HEAD`**. The second handoff arrived while Coms was still sending the aborted turn's reply in `agent_end`. Pi queued it as a follow-up and does not drain follow-ups after an aborted run. `coms.ts` now holds handoffs that arrive in that window and delivers them on `agent_settled`. Handoffs queued *before* an abort (during run startup, or mid-run followed by an abort) could still be stranded at that point. A later change closed both windows without a Pi change: Coms no longer queues a handoff in Pi while the session is busy, and hands it over only at a run's last turn or once the session is idle (checked on Pi `1.11.0`, which does not change Pi's abort behaviour). See [`.scratch/token-efficiency-p2/issues/06-investigate-join-lost-handoff-race.md`](../../.scratch/token-efficiency-p2/issues/06-investigate-join-lost-handoff-race.md). The benchmark evidence and the 29/30 count above are unchanged.
3. **Invalid empty `review-loop` captures removed:** The scratch `capture-sysprompt.ts` observer read `event.payload.instructions` / `event.payload.tools`, which recorded `0` bytes / `0` tools across all 12 `*.provider-requests.jsonl` files during the real-provider benchmark run. Because `measure-schemas.mjs` reads `before_provider_request` `payload.tools` successfully on Pi `1.10.0` with a fake `openai-responses` provider, the empty captures appear specific to the real provider path rather than Pi `1.10.0` generally. Those empty files were removed rather than kept as evidence; wire `<model>` stripping and `systemPrompt` byte-identity rely on `bootstrap/runtime-provider-request.test.ts`.
4. **Incomplete `metadata.json` fields:** In `docs/token-benchmark/evidence/token-efficiency-p2/metadata.json`, the 6 `model-dispatched` entries record `start`, `end`, `elapsed_ms`, and `reply`, but omit `task_id`, `outcome`, and `results` (unlike the 24 scripted entries).
5. **Redaction & home-path note:** All **66 session JSONL files** under `docs/token-benchmark/evidence/token-efficiency-p2/` were redacted with `docs/token-benchmark/redact-evidence.py` (`rules=66`, `skills=0`, `project_context=0`, `home-path replacements=0`, usage snapshots unchanged). Three `HEAD` parent transcripts (`after/model-dispatched/trial-{1,2,3}/parent-*.jsonl`, line 7) retain the worktree path `/home/deplague/.gemini/antigravity-cli/worktrees/token-efficiency-p2/p2-05/coms.ts` because `redact-evidence.py` allowlists `REPOSITORY_ROOT` (consistent with earlier evidence directories), and `metadata.json` records `substitute_repo` (`/home/deplague/.pi/agent/extensions`).
6. **Runner interruption & truncated-JSONL limitations:** During trials, `run-p2-benchmark.mjs` handles `SIGINT` and `SIGTERM` gracefully: it sends `SIGTERM` to active child processes and waits for exit (escalating to `SIGKILL` after `P2_KILL_GRACE_MS`, default `1500 ms`), stops private `hc` servers, redacts any already-copied JSONL transcripts, writes `metadata.json` with `interrupted_by`, and deletes the `p2b-*` scratch directory before exiting `130` (`SIGINT`) or `143` (`SIGTERM`). An interrupted trial may leave an empty `out/<variant>/<workload>/trial-N/` directory with no entry in `runs`. During synchronous setup (`git clone`, `pi --version`, `hc --version`), a terminal `SIGINT` sent to the process group can terminate the sync subprocess directly before Node's handler runs — scratch is still cleaned up and no `hc` server has started yet, though `metadata.json` is not written and the run exits with the failed setup command error. `SIGKILL` cannot be caught by Node.js, so a `SIGKILL`-terminated run can leave private `hc` servers, scratch directories, or unredacted transcripts behind. Separately, `redact-evidence.py` parses all JSONL files before writing any of them (all-or-nothing), so a single truncated or malformed JSONL line causes redaction to fail cleanly with `redacted: false` and `redaction_error` recorded in `metadata.json` (while leaving copied transcripts unredacted).

### Supplementary interleaved `reads-plus-join` pair (trial 4, `BA`)

To provide a complete additional matched pair without replacing any original trial or concealing the `after/reads-plus-join/trial-2` timeout above, one extra isolated pair was run later in the same session continuing the `AB / BA / AB / BA` alternation (`P2_WORKLOADS=reads-plus-join P2_TRIAL_START=4 P2_TRIAL_COUNT=1`). All original 66 session JSONL files and the original `metadata.json` remain untouched; this pair is stored separately under [`evidence/token-efficiency-p2/supplementary/reads-plus-join-t4/`](evidence/token-efficiency-p2/supplementary/reads-plus-join-t4/) (6 JSONL files redacted automatically via `redact-evidence.py`: `rules=6`, `skills=0`, `project_context=0`, `home-path replacements=0`, usage snapshots unchanged).

- **Versions & provenance**: `BEFORE` `d1c82dba1ca2c73f6145b9edf2916339ffe1ca86`, `AFTER` `9aad519b3d2f8e02ae9c22b55d4cc68704a02533` (**dirty working tree** for the benchmark script: the `workloads` and `schedule: "interleaved t4:BA"` fields in `metadata.json` came from the `resolveSchedule` edit subsequently committed as `0c1cf71`; `run-p2-benchmark.mjs` now records `after_dirty` in `metadata.json` for future runs. Runtime code is identical to `fff60de`; commits between `fff60de` and `0c1cf71` only touched `docs/token-benchmark/`), substitute repo pinned at `87c42bd86b5a4f9e42a5097f318e0a56efc2c379`, Pi `1.10.0`, `hc 0.1.21`, Node `v26.15.0`.
- **Chronology & outcomes** (UTC, `2026-12-14`):
  - Original batch completed at `21:11:49.048Z` (`reads-plus-join` t1–t3 ran `21:06:50.623Z`–`21:08:58.380Z`, with `after/trial-2` `incomplete` at `90,825 ms`).
  - Supplementary `after/reads-plus-join/trial-4`: `21:27:52.026Z` → `21:27:59.526Z` (`7,737 ms`), `outcome=succeeded` (second `inbound_prompt` arrived `165 ms` after `outbound_response`).
  - Supplementary `before/reads-plus-join/trial-4`: `21:27:59.824Z` → `21:28:07.946Z` (`8,364 ms`), `outcome=succeeded` (second `inbound_prompt` arrived `439 ms` after `outbound_response`).

| Variant / trial | Worker uncached input | Worker `cacheRead` | Worker output | Uncached `in + out` | Worker total tokens | Cache share | Pi-estimated cost | Outcome |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `HEAD` t4 (supplementary) | 5,290 | 3,077 | 182 | 5,472 | 8,549 | 36.8% | $0.0063538 | `succeeded` |
| `BEFORE` t4 (supplementary) | 5,849 | 3,149 | 178 | 6,027 | 9,176 | 35.0% | $0.0068964 | `succeeded` |

This supplementary pair does **not** reproduce the lost-handoff race (its origin was later confirmed as pre-existing by a deterministic test; see Limitations item 2) and does **not** erase the original `29/30` completion count; across the original 30 scheduled trials plus this 2-trial supplement, **31 of 32** executed trials succeeded (`3/4` `HEAD` and `4/4` `BEFORE` on `reads-plus-join`).
