# External Harness CLI Execution, Session, and Cancellation Contracts

**Scope:** Primary-source technical contract research for **Claude Code**, **OpenAI Codex CLI**, and **Google Gemini CLI** to inform a harness-agnostic delegate-wrapper adapter alongside Bootstrap's existing Host terminal launcher ([ADR 0004](../../../docs/adr/0004-nodes-launch-through-a-host-seam.md)) and deterministic command runner ([`bootstrap/command-runner.ts`](../../../bootstrap/command-runner.ts)).

**Primary sources consulted:**
- **Local binary (live verification):** `/usr/bin/claude` (`2.1.340 (Claude Code)`) via `--version`, `--help`, and non-network flag/missing-auth probes (`codex` and `gemini` binaries are not installed in this environment).
- **Local repository baseline:** [`bootstrap/command-runner.ts`](../../../bootstrap/command-runner.ts), [`bootstrap/session-store.ts`](../../../bootstrap/session-store.ts), [`docs/factory-alignment-roadmap.md`](../../../docs/factory-alignment-roadmap.md).
- **Claude Code first-party docs & repo:** `https://code.claude.com/docs/en/headless`, `https://code.claude.com/docs/en/cli-reference`, `https://code.claude.com/docs/en/permissions`, `https://code.claude.com/docs/en/sandboxing`, `https://platform.claude.com/docs/en/agent-sdk/overview`, `https://github.com/anthropics/claude-code`.
- **OpenAI Codex CLI first-party docs & repo:** `https://developers.openai.com/codex/noninteractive`, `https://developers.openai.com/codex/cli/reference`, `https://github.com/openai/codex` (`codex-rs/exec/src/cli.rs`, `codex-rs/exec/src/exec_events.rs`, `codex-rs/exec/src/lib.rs`, `codex-rs/git-utils/src/git_process.rs`).
- **Google Gemini CLI first-party docs & repo:** `https://geminicli.com/docs/cli/headless`, `https://geminicli.com/docs/cli/session-management`, `https://geminicli.com/docs/core/policy-engine`, `https://github.com/google-gemini/gemini-cli` (`packages/cli/src/config/config.ts`, `packages/core/src/output/types.ts`, `packages/core/src/core/prompts.ts`, `packages/core/src/services/shellExecutionService.ts`, `packages/core/src/utils/errors.ts`, `docs/resources/troubleshooting.md`).

> **Verification discipline:** Claims verified directly against local `/usr/bin/claude` v2.1.340 or official primary docs/repositories are cited inline. Gaps that could not be live-executed (because `codex` and `gemini` are absent locally) or where source-level semantics could not be confirmed line-by-line are explicitly flagged in **§8. Verification Ledger**.

---

## Executive Comparison Matrix

| Dimension | Claude Code (`claude`, verified v2.1.340) | OpenAI Codex CLI (`codex`) | Google Gemini CLI (`gemini`) | Baseline (`bootstrap/command-runner.ts`) |
|---|---|---|---|---|
| **Headless mode** | `-p` / `--print` (also non-TTY stdout) | `codex exec` subcommand | `-p` / `--prompt`, positional prompt, or non-TTY stdin | `spawn(cmd, args, { shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] })` |
| **Prompt inputs** | Positional arg, stdin (piped), `--input-format stream-json` | Positional arg, stdin via `-` (piped stdin + arg = context); **hangs if stdin left open non-TTY** | Positional arg / `-p`, piped stdin | Argv only (`stdin: "ignore"`) |
| **System prompt control** | `--system-prompt[-file]` (override), `--append-system-prompt[-file]` (append), `--bare` (strip ambient config) | `-c developer_instructions=...` (developer role), `-c model_instructions_file=...` (override), `AGENTS.md` | `GEMINI_SYSTEM_MD` env var (full override only), `GEMINI.md` (context) | N/A |
| **Working directory** | Process `cwd` + `--add-dir <dirs...>` (no `--cwd` flag) | `-C` / `--cd <dir>` + `--add-dir` + `--skip-git-repo-check` | Process `cwd` + `--include-directories` (no verified `--cwd` flag) | `spawn(..., { cwd: wd })` |
| **Model & reasoning** | `--model <id\|alias>`, `--fallback-model`, `--effort <low\|medium\|high\|xhigh\|max>` | `-m <model>`, `-c model_reasoning_effort="<level>"` | `-m <model>`; thinking/routing via `settings.json` (no verified CLI effort flag) | N/A |
| **Machine output** | `--output-format json` (single object) or `stream-json` (**requires `--verbose`**) | Plain final text on stdout (progress on stderr); `--json` (JSONL); `-o <file>` | `--output-format json` (single object) or `stream-json` (JSONL) | Captures up to **512 KiB** stdout/stderr (`MAX_STDOUT_CAPTURE_BYTES`) |
| **Native JSON Schema** | **Yes:** `--json-schema <json>` -> `.structured_output` | **Yes:** `--output-schema <file>` (validates final message) | **No** (open feature requests `#5021`, `#13388`; `--output-format json` wraps free-form `response` string only) | Parses stdout JSON envelope (`parseStdoutJsonPayload`) |
| **Exit-code contract** | `0` ok / `1` error; **trap:** `subtype: "success"` can coexist with `is_error: true` (live-verified) | Reflects protocol/stream health, **not** inner tool/task success (exit `0` possible even on failed inner commands); must inspect `turn.completed` vs `turn.failed` | Typed codes: `0` ok, `1` general, `41` auth, `42` input, `44` sandbox, `52` config, `53` turn limit | `0` = success (or decision approve); non-zero = failure (or decision reject) |
| **Session resume** | `--session-id <uuid>`, `-r/--resume <id>`, `--fork-session`, `--no-session-persistence`; **`--system-prompt-snapshot on`** preserves prompt verbatim across resumes | `thread_id` in `thread.started`; `codex exec resume <id> "<prompt>"` / `--last`; `--ephemeral` | `session_id` in JSON / `init`; `-r/--resume <uuid\|index\|latest>`, `--list-sessions` | Stateless per attempt |
| **Non-interactive safety** | `--permission-mode dontAsk` or `--permission-prompts none` (auto-denies prompts); `--restricted`; `--bare` missing auth fails fast (61ms, exit `1`) | Default `codex exec`: `--sandbox read-only`, `-a never` (auto-fails out-of-bounds back to model); requires closed stdin | Headless mode is **fail-closed** (denies `ask_user` prompts); `--approval-mode plan\|auto_edit\|yolo`; Policy Engine TOML | Filtered env (`ALLOWED_COMMAND_ENV_VARS` strips all API keys!) |
| **Telemetry fields** | Full: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (+ 5m/1h split), `output_tokens` (+ `thinking_tokens`), `modelUsage.<id>`, `total_cost_usd`, `duration_ms`, `duration_api_ms` | Partial: `turn.completed.usage.{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens}`; **no model ID, cost, or duration in event** | Partial: JSON `stats.models.<id>.tokens.{input, output/candidates, cached, thoughts, tool, total}` + latency; `stream-json` `result.stats.{total_tokens, input_tokens, output_tokens, cached, input, duration_ms, tool_calls}`; **no cache-write or cost USD** | None (command timing/byte counts only) |
| **PGID cancellation safety** | **Unsafe with `-pgid` alone:** MCP servers & Bash children can detach/orphan on abrupt `SIGKILL`/`SIGHUP` | **Unsafe with `-pgid` alone:** `codex-rs` spawns child tools with `process_group(0)` (`setpgid(0, 0)`); needs `SIGTERM` grace for `Drop`/`killpg` cleanup | **Unsafe with `-pgid` alone:** `ShellExecutionService` spawns with `detached: true` / `node-pty` (new PGID/SID); `#16007` documents `SIGTERM` unresponsiveness | `killProcessGroup(-pgid)` caps `SIGTERM` grace at **1000 ms** (`session-store.ts:655`), then `SIGKILL` |

---

## 1. Invocation & I/O Modes

### 1.1 Claude Code (`claude`)
Verified locally against `/usr/bin/claude --version` (`2.1.340 (Claude Code)`) and `/usr/bin/claude --help`, plus `https://code.claude.com/docs/en/headless` and `https://code.claude.com/docs/en/cli-reference`:
- **Headless vs. interactive:** Interactive TUI by default; `-p` / `--print` enters non-interactive headless mode, outputs the result, and exits. Non-TTY stdout (piped/redirected) also suppresses interactive workspace trust dialogs (local `--help`).
- **Prompt input:** Positional `[prompt]` argument, piped `stdin` (docs note 10 MB cap), or `--input-format stream-json` (realtime streaming input, requires `--print`; paired with `--replay-user-messages` for ack).
- **System prompt & ambient-config isolation:**
  - `--system-prompt <prompt>` replaces the default system prompt; `--append-system-prompt <prompt>` appends to it (local `--help`).
  - `--system-prompt-file <file>` and `--append-system-prompt-file <file>` are referenced in `--bare` help text and **confirmed accepted by local v2.1.340** via dry probe (`--output-format stream-json` validation ran after option parsing succeeded), even though omitted from top-level `--help` output.
  - `--bare` (local `--help`): sets `CLAUDE_CODE_SIMPLE=1`, skips user/plugin hooks, LSP, plugin sync, attribution, auto-memory, background prefetches, keychain/OAuth reads, and `CLAUDE.md` auto-discovery. Auth becomes strictly `ANTHROPIC_API_KEY` or `apiKeyHelper` via `--settings` (or Bedrock/Vertex/Foundry credentials). **High value for deterministic delegate nodes.**
  - `--exclude-dynamic-system-prompt-sections` (local `--help`): moves per-machine sections (`cwd`, env info, memory paths, git status) out of the default system prompt into the first user message for cross-user prompt-cache reuse (ignored when `--system-prompt` is set).
  - `--setting-sources <user,project,local>` and `--settings <file-or-json>` control settings loading.
- **Working directory:** Controlled via child process `cwd` (no `--cwd` flag in local `--help`). Additional readable/accessible roots are granted with `--add-dir <directories...>`. Also offers `-w/--worktree [name]` for git worktree isolation.
- **Model & reasoning effort:**
  - `--model <model>` (alias such as `opus`, `sonnet`, `fable`, or full model ID) and `--fallback-model <comma-separated>` (retried per turn; local `--help`).
  - `--effort <level>` with choices `low`, `medium`, `high`, `xhigh`, `max` (local `--help`).
  - Budget/turn guards: `--max-budget-usd <amount>` (local `--help`) and `--max-turns <n>` (documented in `code.claude.com/docs/en/cli-reference` and **confirmed accepted** by local v2.1.340 option parser).

### 1.2 OpenAI Codex CLI (`codex`)
Verified from `https://developers.openai.com/codex/noninteractive`, `https://developers.openai.com/codex/cli/reference`, and `https://github.com/openai/codex` (`codex-rs/exec/src/cli.rs`, `codex-rs/exec/src/lib.rs`):
- **Headless vs. interactive:** `codex` launches the interactive TUI; `codex exec` runs non-interactively without TUI, streaming progress to `stderr` and emitting only the final agent message to `stdout` (unless `--json` is passed).
- **Prompt input:**
  - Positional prompt argument, or `-` (`codex exec -`) to read the prompt from `stdin`.
  - Piping `stdin` *together* with a positional prompt supplies `stdin` as supplementary context.
  - **Non-TTY stdin hang caveat:** `openai/codex` issues document `codex exec` waiting indefinitely for `stdin` EOF (`Reading additional input from stdin...`) when spawned non-interactively with an open pipe. Adapters **must** close `stdin` (`stdio: ["ignore", ...]` or `< /dev/null`) when passing prompts via argv.
- **System / developer prompt control:**
  - `-c developer_instructions="..."` (or `config.toml`): injects instructions under the `developer` role ahead of `AGENTS.md`.
  - `-c model_instructions_file="<path>"` (historically `experimental_instructions_file`): overrides base model instructions from a Markdown file (`codex-rs/exec/src/lib.rs`).
- **Working directory:** `-C` / `--cd <dir>` overrides working directory; `--add-dir <dir>` adds writable roots; `--skip-git-repo-check` allows execution outside an initialized Git repository (`codex-rs/exec/src/cli.rs`).
- **Model & reasoning effort:** `-m` / `--model <model>` and `-c model_reasoning_effort="<level>"` (e.g., `low`, `medium`, `high`, `xhigh`, configurable per-run via `-c` or in `~/.codex/config.toml`).

### 1.3 Google Gemini CLI (`gemini`)
Verified from `https://geminicli.com/docs/cli/headless` and `https://github.com/google-gemini/gemini-cli` (`packages/cli/src/config/config.ts`, `packages/core/src/core/prompts.ts`):
- **Headless vs. interactive:** Headless mode activates automatically in non-TTY environments (piped `stdin`) or explicitly via `-p` / `--prompt "<text>"` (or positional prompt argument).
- **Prompt input:** `-p` / `--prompt`, positional prompt, and piped `stdin` (stdin can be combined with `-p` as appended context).
- **System prompt control:**
  - `GEMINI_SYSTEM_MD` environment variable points to a Markdown file that **completely replaces** the built-in core system prompt in `packages/core/src/core/prompts.ts` (`getCoreSystemPrompt`) — it is a full override, not an append (`geminicli.com/docs`).
  - `GEMINI.md` files provide hierarchical project/user context appended to the session.
- **Working directory:** Inherited from process `cwd`; extra workspace directories are added via `--include-directories` (no dedicated `--cwd` CLI flag was verified in `config.ts`).
- **Model & reasoning effort:** `-m` / `--model <model>` selects the model. Plan-mode / model routing and thinking parameters live in `settings.json` (`schemas/settings.schema.json`); **no standalone CLI reasoning-effort flag was verified** from primary sources (see §8).

### 1.4 Comparison to `bootstrap/command-runner.ts`
`buildCommandEnv()` ([`bootstrap/command-runner.ts:88-103`](../../../bootstrap/command-runner.ts#L88-L103)) strictly allowlists only `PATH, HOME, USER, LOGNAME, SHELL, TERM, LANG, TZ, TMPDIR, TMP, TEMP, PWD, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, SSL_CERT_DIR` plus `LC_*` and `XDG_*`. **It strips every harness credential and config env var** (`ANTHROPIC_API_KEY`, `CODEX_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GEMINI_SYSTEM_MD`, `CLAUDE_CODE_*`, Bedrock/Vertex vars). A delegate adapter cannot reuse `buildCommandEnv()` unmodified; it needs an explicit per-harness credential/config env allowlist.

---

## 2. Structured Output & Contract Enforcement

### 2.1 Claude Code
Verified locally against `/usr/bin/claude` v2.1.340 and `https://code.claude.com/docs/en/headless`:
- **Output modes (`--output-format`, requires `--print`):**
  - `text` (default): plain text final answer on `stdout`.
  - `json`: single terminal JSON object (`SDKResultMessage`) on `stdout`.
  - `stream-json`: NDJSON stream of lifecycle events (`system` init, `assistant`, `user`, `result`) on `stdout`. **Live-verified requirement:** running `/usr/bin/claude -p --bare --output-format stream-json "hi"` without `--verbose` exits `1` with `Error: When using --print, --output-format=stream-json requires --verbose`. Optional flags: `--include-partial-messages`, `--include-hook-events`, `--forward-subagent-text`.
- **JSON Schema enforcement:** `--json-schema '<json-schema>'` (requires `--print`; local `--help`). Validated output is placed under `.structured_output` in the terminal `result` JSON object (`code.claude.com/docs/en/headless`). If retries are exhausted without valid schema output, `subtype` becomes `"error_max_structured_output_retries"` and `.structured_output` is omitted.
- **Exit-code & error-detection trap (live-verified!):**
  Running `ANTHROPIC_API_KEY="" /usr/bin/claude -p --bare --output-format json "hi" </dev/null` on v2.1.340 exited with code **`1`** and emitted:
  ```json
  {
    "type": "result",
    "subtype": "success",
    "is_error": true,
    "terminal_reason": "api_error",
    "api_error": "no_credential",
    "result": "Not logged in · Please run /login",
    "duration_ms": 61,
    "duration_api_ms": 0,
    "num_turns": 1
  }
  ```
  **Critical finding:** `subtype: "success"` can appear **even when `is_error: true` and exit code is `1`**. An adapter must require **all three**: `exitCode === 0`, `payload.is_error === false`, and `payload.subtype === "success"` (and non-null `payload.structured_output` when `--json-schema` is requested). Known error subtypes from `code.claude.com/docs/en/headless`: `error_max_turns`, `error_max_budget_usd`, `error_max_structured_output_retries`, `error_during_execution`.

### 2.2 OpenAI Codex CLI
Verified from `https://developers.openai.com/codex/noninteractive` and `https://github.com/openai/codex` (`codex-rs/exec/src/cli.rs`, `codex-rs/exec/src/exec_events.rs`):
- **Output modes & stream separation:**
  - Default `codex exec`: progress/diagnostics stream to `stderr`; only the final agent message prints to `stdout`.
  - `-o` / `--output-last-message <FILE>`: writes the final agent message directly to a file (cleanest separation when combining with `--json` on `stdout`).
  - `--json`: streams JSONL `ThreadEvent` records on `stdout` (`thread.started`, `turn.started`, `item.started`, `item.updated`, `item.completed`, `turn.completed`, `turn.failed`, `error`).
- **JSON Schema enforcement:** `--output-schema <FILE>` (`codex-rs/exec/src/cli.rs`) accepts a **file path** (unlike Claude Code's inline JSON string) and constrains the final agent message to match the schema before exit.
- **Exit-code trap:** `openai/codex` issues (`#15536`, `#37717`) confirm `codex exec` exit codes reflect **protocol/stream health**, not whether internal commands/tools or the task succeeded: exit code `0` is returned whenever a turn finishes cleanly at the protocol layer. Non-zero exit codes occur on fatal init/stream/preflight errors. Adapters **must** parse `--json` JSONL to confirm a terminal `turn.completed` (and absence of `turn.failed` / `error`) rather than trusting exit code `0` alone.

### 2.3 Google Gemini CLI
Verified from `https://geminicli.com/docs/cli/headless` and `https://github.com/google-gemini/gemini-cli` (`packages/core/src/output/types.ts`, `docs/resources/troubleshooting.md`):
- **Output modes:**
  - `--output-format text` (default): human-readable text.
  - `--output-format json`: single JSON object (`{ session_id, response, stats, error?, warnings? }`) on `stdout`.
  - `--output-format stream-json`: JSONL stream with event types `init`, `message`, `tool_use`, `tool_result`, `error`, `result`.
- **JSON Schema enforcement:** **Not natively supported on the CLI.** Open upstream feature requests (`google-gemini/gemini-cli` `#5021`, `#13388`) track adding `--output-schema` / `response_schema`. With `--output-format json`, `response` is an unconstrained string; the delegate wrapper must prompt-instruct JSON and validate the extracted JSON externally (or enforce via Bootstrap's `output_contract` / artifact file contract).
- **Exit-code conventions (`docs/resources/troubleshooting.md`):**
  - `0`: Success
  - `1`: General error / API failure
  - `41`: `FatalAuthenticationError`
  - `42`: `FatalInputError` (non-interactive invalid/missing input)
  - `44`: `FatalSandboxError` (container/sandbox failure)
  - `52`: `FatalConfigError` (invalid `settings.json`)
  - `53`: `FatalTurnLimitedError` (non-interactive turn limit reached)

### 2.4 Stdout Capture Limit vs. `command-runner.ts`
[`bootstrap/command-runner.ts:57`](../../../bootstrap/command-runner.ts#L57) truncates captured `stdout` and `stderr` at `MAX_STDOUT_CAPTURE_BYTES = 512 * 1024` (512 KiB). Streaming JSONL traces (`stream-json` / `codex exec --json`) for multi-turn coding tasks routinely exceed 512 KiB. Delegate adapters must **stream-parse NDJSON incrementally line-by-line** (retaining only the terminal event, session ID, usage accumulator, and bounded excerpts) and/or consume file-backed final outputs (`codex -o <file>`, or a Bootstrap artifact file) rather than buffering full `stdout` in memory.

---

## 3. Session Continuity for Loop Revisions

Bootstrap's review loops currently keep in-loop Pi agents **Parked** to preserve KV-cached prompt prefixes across bounded revisions ([ADR 0005](../../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md)). Evaluating whether external CLIs can support parked/resumed revisions without busting KV cache:

### 3.1 Claude Code — Strongest Resume & KV-Cache Contract
Verified locally from `/usr/bin/claude --help` (v2.1.340):
- **Session ID lifecycle:**
  - Caller can pre-assign a deterministic UUID via `--session-id <uuid>`, or read the generated `session_id` from `--output-format json` / `stream-json` (`init` and `result` events).
  - Resume via `-r <id>` / `--resume <id>` (or `-c`/`--continue` for latest in `cwd`).
  - Branch without mutating the original transcript via `--fork-session` (with `--resume`).
  - Clean-slate opt-out via `--no-session-persistence` (print mode only; skips writing session to disk).
- **System-prompt immutability across resumes (direct ADR 0005 match!):**
  Local v2.1.340 `--help` explicitly documents `--system-prompt-snapshot <on|off>`:
  > *"Record the system prompt once per conversation and reuse it verbatim on every request and resume. `on` (the default, except under `--bare` outside cloud and background sessions): the prompt is rendered on the conversation's first request — a `--system-prompt` or `--append-system-prompt` included — sent, and recorded; every later request and resume sends the record as-is, even when a later launch passes different text, until the conversation is compacted."*
- **Critical `--bare` footgun:** Under `--bare`, `--system-prompt-snapshot` defaults to **`off`**! If a delegate wrapper runs Claude Code with `--bare` and plans to `--resume` for loop revisions, it **must explicitly pass `--system-prompt-snapshot on`** (and keep `--tools` / `--mcp-config` / `--model` identical across revisions) so the KV-cache prefix stays byte-identical.
- **Note on cumulative cost:** Per `code.claude.com/docs/en/headless`, `total_cost_usd` accumulates across resumed turns in a session; adapters recording per-attempt telemetry must subtract prior-attempt totals (or record deltas) on resumed revisions.

### 3.2 OpenAI Codex CLI — Supported via `codex exec resume`, Policy Stability Needs Live Verification
Verified from `https://developers.openai.com/codex/noninteractive` and `https://github.com/openai/codex` (`codex-rs/exec/src/cli.rs`, `codex-rs/exec/src/lib.rs`, `codex-rs/exec/src/exec_events.rs`):
- **Session ID lifecycle:**
  - First `--json` event is `{"type":"thread.started","thread_id":"<uuid>"}`.
  - Resume non-interactively via `codex exec resume <thread_id> "<revision prompt>"` (or `--last`).
  - Clean-slate opt-out via `--ephemeral` (does not persist rollout files to disk).
- **Continuity caveats:**
  - `codex exec resume` replays historical rollouts via `ThreadResumeParams` (`codex-rs/exec/src/lib.rs`).
  - Upstream `openai/codex` issues document edge cases around `cwd`, config profiles, and overrides on cold resumes, as well as `codex exec resume` requiring an explicit follow-up prompt (e.g., `#24016`).
  - **Unverified (see §8):** Whether `--output-schema`, `--sandbox`, and `-c developer_instructions=...` are preserved verbatim from the rollout or re-applied/overridable on `codex exec resume`, and how this interacts with OpenAI prompt-cache hit rates.

### 3.3 Google Gemini CLI — Supported via `--resume`, Prompt Snapshot Unverified
Verified from `https://geminicli.com/docs/cli/session-management`, `https://geminicli.com/docs/cli/headless`, and `https://github.com/google-gemini/gemini-cli`:
- **Session ID lifecycle:**
  - `session_id` is emitted in `--output-format json` and in the `stream-json` `init` event.
  - Sessions auto-save per project under `~/.gemini/tmp/<project_hash>/chats/`.
  - Resume via `-r <uuid>` / `--resume <uuid>` (or numeric index from `--list-sessions`, or latest).
- **Continuity caveats:**
  - **Unverified (see §8):** Recorded chats store conversation messages, tool outputs, and token stats, while `getCoreSystemPrompt()` / `GEMINI_SYSTEM_MD` and Policy Engine TOML are initialized at process startup. Whether Gemini CLI snapshots the original system prompt/tool declarations for KV-cache stability or reconstructs them from current env/flags on `--resume` requires source/live verification.

### 3.4 Recommendation for Bootstrap Review Loops
- Model session continuity as an **adapter capability flag (`supports_resume: boolean`, `preserves_prompt_snapshot: boolean`)**:
  - **Claude Code:** Enable resumed revisions with explicit `--session-id <uuid>` on attempt 1 + `--resume <uuid> --system-prompt-snapshot on` on revisions, pinning `--tools`, `--mcp-config`, and `--model`.
  - **Codex CLI & Gemini CLI:** Support clean-slate revisions by default (`--ephemeral` on Codex; fresh session on Gemini) and gate `--resume` behind live verification of prompt/policy/schema stability (and pinned env/flags).

---

## 4. Tool, Permission, and Sandbox Flags

### 4.1 Claude Code
Verified locally (`/usr/bin/claude --help` v2.1.340) and `https://code.claude.com/docs/en/permissions`, `https://code.claude.com/docs/en/sandboxing`:
- **Permission modes (`--permission-mode`):** `manual`, `acceptEdits`, `auto`, `dontAsk`, `plan`, `bypassPermissions`.
- **Headless prompt policy (`--permission-prompts <host|none>`):** `none` automatically denies anything that would prompt while letting `--permission-mode` govern everything else (local `--help`). `--permission-mode dontAsk` similarly auto-denies any unapproved tool call without blocking on TTY.
- **Tool allow/deny & read-only controls:**
  - `--tools <tools...>`: restricts built-in toolset (`""` for none, `"default"`, or explicit names like `"Read,Grep,Glob"`).
  - `--allowedTools` / `--disallowedTools`: pattern-scoped allow/deny (e.g. `"Bash(git *)"`, `"Edit"`). Explicit `deny` rules in settings override even `bypassPermissions`.
  - `--restricted` (local `--help`): removes code-running tools (`Bash`, `PowerShell`, etc.) and `WebFetch` unless named in `--tools`, ignores user/project/local settings, skips plugin LSPs, confines file tools to `cwd` + `--add-dir`, and **refuses `bypassPermissions`**. Ideal for read-only verifier/reviewer nodes!
  - `--strict-mcp-config`: ignores ambient MCP configs unless passed via `--mcp-config`.
  - `--permission-prompt-tool mcp__<server>__<tool>`: delegates approval prompts to an MCP tool in headless mode (waits up to 30s for MCP startup; `code.claude.com/docs/en/cli-reference`).
- **Bypass & root guard:** `--dangerously-skip-permissions` / `--permission-mode bypassPermissions` refuses to run under `root`/`sudo` unless `IS_SANDBOX=1` (`github.com/anthropics/claude-code`), and still enforces explicit `deny` rules and critical-path protections.
- **Built-in OS sandbox:** Configured in settings (`sandbox.enabled: true`, `sandbox.failIfUnavailable: true`), using macOS Seatbelt or Linux `bubblewrap` + `socat` network proxy; confines Bash tool subprocesses to `cwd` + allowed paths and blocks direct network (`code.claude.com/docs/en/sandboxing`).
- **Missing auth / permission prompt behavior in `-p`:**
  - Missing auth under `--bare`: **live-verified fail-fast** (61ms, exit `1`, JSON `is_error: true, api_error: "no_credential"`, does not hang on stdin).
  - Unapproved tool calls under `--permission-mode dontAsk` or `--permission-prompts none`: auto-denied and logged in `permission_denials[]` rather than hanging.

### 4.2 OpenAI Codex CLI
Verified from `https://developers.openai.com/codex/noninteractive`, `https://developers.openai.com/codex/cli/reference`, and `https://github.com/openai/codex`:
- **Sandbox modes (`-s` / `--sandbox`):**
  - `read-only` (**default for `codex exec`**): read/analyze only.
  - `workspace-write`: writable workspace + temp dirs; protects `.git`/config paths.
  - `danger-full-access`: disables OS sandbox (Linux namespaces/Landlock/seccomp, macOS Seatbelt).
- **Approval policies (`-a` / `--ask-for-approval`):**
  - `never` (**default for `codex exec`**): suppresses all prompts; out-of-bounds commands fail and return an error to the model loop rather than hanging.
  - `on-request`, `untrusted` (`UnlessTrusted`), and granular policies (`AskForApproval::Granular`).
  - `--dangerously-bypass-approvals-and-sandbox` (alias `--yolo`): disables both approvals and OS sandbox.
  - *Deprecation warning:* `--full-auto` (historically shorthand for workspace-write + on-request) is reported deprecated/retired in newer CLI releases; adapters should pass explicit `--sandbox` and approval settings rather than `--full-auto`.
- **Auth & non-interactive prompt behavior:**
  - `codex exec` specifically honors `CODEX_API_KEY` (relying solely on `OPENAI_API_KEY` has caused 401/missing-bearer issues in some `codex exec` versions; `github.com/openai/codex`).
  - With default `-a never` and closed `stdin`, Codex does not hang on tool prompts; missing credentials fail with auth error / 401 rather than blocking on interactive login.

### 4.3 Google Gemini CLI
Verified from `https://geminicli.com/docs/cli/headless`, `https://geminicli.com/docs/core/policy-engine`, and `https://github.com/google-gemini/gemini-cli`:
- **Approval modes (`--approval-mode`):**
  - `default`: requires confirmation for mutating/shell tools — in headless mode, **fail-closed** (any `ask_user` confirmation is automatically denied without hanging).
  - `plan`: read-only analysis/planning mode.
  - `auto_edit`: auto-approves file edits; shell commands still governed by policy.
  - `yolo` (or `-y` / `--yolo`): auto-approves all tools (CLI-flag-only; cannot be set as persistent `defaultApprovalMode`).
- **Fine-grained tool control:**
  - **Policy Engine** (`~/.gemini/policies/*.toml` and workspace/CLI policies): priority-ordered `[[rule]]` blocks matching `toolName`, `commandPrefix`, etc., with decisions `allow`, `deny`, or `ask_user` (`geminicli.com/docs/core/policy-engine`).
  - MCP tool filtering via `includeTools` / `excludeTools` in `settings.json`.
- **OS sandbox:** `-s` / `--sandbox` runs inside Docker/Podman containers on Linux or Seatbelt on macOS; sandbox failures return exit code `44` (`FatalSandboxError`).
- **Missing auth / permission prompt behavior in headless mode:**
  - Permission prompts: **fail-closed** (auto-denied, never hangs).
  - Auth failures: fail fast with exit code `41` (`FatalAuthenticationError`).

---

## 5. Token, Cache, and Cost Telemetry (`factory-alignment` P2 Alignment)

Bootstrap's `factory-alignment` P2 target schema ([`docs/factory-alignment-roadmap.md:206`](../../../docs/factory-alignment-roadmap.md#L206)) requires per-attempt recording in `WorkerCompletion`:
```ts
{ input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, model }
```

### 5.1 Field-by-Field Mapping

| P2 Target Field | Claude Code (`--output-format json` / `stream-json` `result`) | Codex CLI (`--json` `turn.completed.usage`) | Gemini CLI (`--output-format json` vs `stream-json`) |
|---|---|---|---|
| `input_tokens` | `usage.input_tokens` *(uncached only!)* or `modelUsage[m].inputTokens` | `usage.input_tokens` *(total input, incl. cached!)* | JSON: `stats.models[m].tokens.input` (uncached); `stream-json`: `result.stats.input_tokens` (total) & `result.stats.input` (uncached) |
| `cached_input_tokens` | `usage.cache_read_input_tokens` / `modelUsage[m].cacheReadInputTokens` | `usage.cached_input_tokens` | JSON: `stats.models[m].tokens.cached`; `stream-json`: `result.stats.cached` |
| `cache_write_tokens` | `usage.cache_creation_input_tokens` (plus `usage.cache_creation.ephemeral_5m_input_tokens` & `ephemeral_1h_input_tokens`) / `modelUsage[m].cacheCreationInputTokens` | `usage.cache_write_input_tokens` (`#[serde(default)]` in `codex-rs/exec/src/exec_events.rs`) | **Not emitted** (Gemini implicit caching does not expose a separate cache-write counter; map to `0` or `undefined`) |
| `output_tokens` | `usage.output_tokens` (plus `usage.output_tokens_details.thinking_tokens`) / `modelUsage[m].outputTokens` | `usage.output_tokens` (+ `usage.reasoning_output_tokens`) | JSON: `stats.models[m].tokens.output` (or `candidates`) + `thoughts` + `tool`; `stream-json`: `result.stats.output_tokens` |
| `model` | Keys of `modelUsage` (e.g. `"claude-sonnet-4-5"`); also `system:init` in `stream-json` | **Not emitted in `exec_events.rs` (`ThreadStartedEvent` / `TurnCompletedEvent`)** — wrapper must record requested `-m` / resolved config model | JSON: keys of `stats.models`; `stream-json`: `init.model` |
| **Duration / Cost** | `duration_ms`, `duration_api_ms`, `total_cost_usd` (client-estimated, cumulative across resumes!), `modelUsage[m].costUSD` | **Not emitted in `TurnCompletedEvent`** — wrapper must measure wall-clock `duration_ms` and compute estimated cost from price table if needed | JSON: per-model API latency; `stream-json`: `result.stats.duration_ms`, `tool_calls`; **no `cost_usd` verified** |

### 5.2 Critical Normalization Rules for P2 Telemetry
1. **Input-token semantics differ across providers!**
   - **Claude Code (Anthropic Messages API):** `input_tokens` is **uncached** input only; total prompt input = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.
   - **Codex CLI (OpenAI Responses API):** `input_tokens` is **total** input (already includes `cached_input_tokens`); uncached input = `input_tokens - cached_input_tokens`.
   - **Gemini CLI:** `stream-json` emits both `input_tokens` (total) and `input` (uncached) alongside `cached`.
   - **Adapter contract requirement:** Normalize every harness explicitly to a single invariant before writing `WorkerCompletion` (and document whether `input_tokens` in P2 means *total* or *uncached* so KV-cache hit share `cached / total_input` is never double-counted or > 100%).
2. **Multi-turn aggregation:** Codex emits `turn.completed` per turn (sum across turns for the invocation); Claude's `result.total_cost_usd` accumulates across `--resume` invocations (subtract prior session total to avoid double-counting cost across loop revisions).
3. **Thinking/reasoning tokens:** Preserve `thinking_tokens` (Claude), `reasoning_output_tokens` (Codex), and `thoughts` (Gemini) as optional breakdown metadata where needed, while keeping consistent whether `output_tokens` includes reasoning tokens.

---

## 6. Cancellation & Process-Group Behavior

### 6.1 Bootstrap Baseline (`command-runner.ts` + `session-store.ts`)
- [`bootstrap/command-runner.ts:893-899`](../../../bootstrap/command-runner.ts#L893-L899) spawns commands with `shell: false`, `detached: true`, `stdio: ["ignore", "pipe", "pipe"]`, placing the child in its own process group (`pgid = child.pid`).
- [`bootstrap/session-store.ts:652-673`](../../../bootstrap/session-store.ts#L652-L673) implements `killProcessGroup(pgid, graceMs, leaderStartTime)`:
  1. Bounds grace strictly to **`Math.min(Math.max(graceMs, 0), 1000)` ms** (hard 1-second ceiling!).
  2. Sends `process.kill(-pgid, "SIGTERM")`, polls every 10 ms until `termDeadline`.
  3. If still alive, sends `process.kill(-pgid, "SIGKILL")` and waits up to 2000 ms.

### 6.2 Why `-pgid` Termination Alone Fails for All Three Harnesses

All three CLIs spawn nested child processes (shell/bash tools, test runners, git subprocesses, MCP stdio servers) that **leave the parent CLI's process group**:

1. **OpenAI Codex CLI (`codex-rs`):**
   - Explicitly isolates spawned tool/git subprocesses into their **own process groups** via `command.process_group(0)` (`setpgid(0, 0)`) — e.g. `codex-rs/git-utils/src/git_process.rs` and `codex_utils_pty::process_group`.
   - Relies on Rust `Drop` guards (`KillGitProcessTreeOnDrop`) and `killpg` (`SIGTERM` -> `SIGKILL`) to clean up descendant process groups.
   - **Consequence:** `kill(-codex_pgid, SIGKILL)` kills the `codex` binary *without* running its `Drop` cleanup, stranding any active tool subprocesses in their separate PGIDs!
2. **Google Gemini CLI (`packages/core/src/services/shellExecutionService.ts`):**
   - Spawns `run_shell_command` children with `detached: !isWindows && !isBun` (creating a new PGID) or via `node-pty` (creating a new session via `setsid`).
   - Upstream issues (`google-gemini/gemini-cli` `#16007` and headless signal-propagation reports) document cases where `SIGTERM` to headless `gemini` fails to propagate cleanly to detached shell children or hangs until `SIGKILL`.
   - **Consequence:** Neither `kill(-gemini_pgid, SIGTERM)` nor `kill(-gemini_pgid, SIGKILL)` reaches detached shell/PTY tool children unless `gemini` itself traps `SIGTERM` and aborts `ShellExecutionService`.
3. **Claude Code (`github.com/anthropics/claude-code`):**
   - Spawns Bash tool commands and stdio MCP servers (frequently wrapped by `npm exec` / `npx` / Node subprocesses).
   - Upstream `anthropics/claude-code` issues document orphaned MCP server processes reparented to PID 1 on crashes, `Ctrl+C`/`SIGHUP`, or abrupt `SIGKILL` when children are in different process groups or lack Linux `PR_SET_PDEATHSIG`.
   - **Consequence:** Abrupt `SIGKILL` on `-claude_pgid` reliably leaks MCP servers and detached Bash children.

### 6.3 Required Cancellation Architecture for Delegate Adapters
1. **Graceful `SIGTERM` first with adequate grace:** Send `SIGTERM` to the harness leader/PGID and allow **3,000–5,000 ms** (exceeding `session-store.ts:655`'s current 1,000 ms cap) so the CLI's own signal handlers (`Drop` / `killpg` / `ShellExecutionService` abort / MCP stdin-close+SIGTERM) can tear down child PGIDs cleanly.
2. **Disable unnecessary MCP servers in delegate runs:** Use Claude `--bare` / `--strict-mcp-config`, Codex minimal config, and Gemini policy/extension isolation to eliminate avoidable stdio MCP child processes.
3. **OS-level containment for leak-proof hard kill on Linux:** Because `kill(-pgid, SIGKILL)` cannot reach children that called `setpgid(0, 0)` or `setsid()`, hard cancellation guarantees on Linux require either:
   - Running each delegate inside a transient **cgroup v2** scope (e.g., `systemd-run --user --scope` and killing via cgroup `cgroup.kill` / `systemctl --user stop`), **or**
   - A lightweight wrapper process using Linux `PR_SET_CHILD_SUBREAPER` + `/proc` descendant-tree harvest (`SIGTERM` -> `SIGKILL` across all descendants), **or**
   - Container/sandbox boundary isolation (which already binds lifecycle to the container PID namespace).

---

## 7. Delegate-Wrapper Adapter Contract Implications

To integrate Claude Code, Codex CLI, and Gemini CLI behind a single Bootstrap delegate-wrapper seam:

1. **Adapter Interface (`HarnessAdapter`):** Separate CLI-specific invocation, stream parsing, telemetry normalization, and resume support behind a small per-harness adapter rather than shelling out via generic `command-runner.ts`:
   - `buildInvocation(req) -> { bin, args, cwd, env, stdinMode: "ignore" | "pipe", outputFile? }`
   - `parseStreamLine(line) -> ProgressEvent | SessionId | TelemetryDelta | FinalResult` (incremental NDJSON parsing; avoids `command-runner.ts`'s 512 KiB buffer truncation)
   - `finalizeResult(exitCode, signal, parsedState, outputFile?) -> NormalizedDelegateResult` (enforces harness-specific success invariants: Claude `exit===0 && !is_error && subtype==="success"`, Codex `exit===0 && sawTurnCompleted && !sawTurnFailed`, Gemini `exit===0 && !error`)
2. **Environment Allowlist:** Do **not** inherit `command-runner.ts`'s `ALLOWED_COMMAND_ENV_VARS` verbatim; pass explicit per-harness auth/config variables (`ANTHROPIC_API_KEY`, `CODEX_API_KEY` + `OPENAI_API_KEY`, `GEMINI_API_KEY` + `GEMINI_SYSTEM_MD`, cloud provider credentials) while still stripping unrelated host secrets.
3. **Structured Output Fallback:** Use native schema flags on Claude (`--json-schema`) and Codex (`--output-schema` + `-o`), and enforce schema via wrapper-side JSON extraction + validation (or required artifact file) on Gemini until Gemini CLI ships native `--output-schema`.
4. **Read-Only vs. Write Roles:** Map Bootstrap node permissions cleanly to harness guardrails:
   - *Read-only / verifier / reviewer:* Claude `--bare --restricted --permission-mode dontAsk --tools "Read,Grep,Glob"`; Codex `--sandbox read-only -a never`; Gemini `--approval-mode plan` (or read-only Policy Engine TOML).
   - *Scoped writer:* Claude `--bare --permission-mode acceptEdits` or `dontAsk` + explicit `--allowedTools` + OS `sandbox.enabled: true`; Codex `--sandbox workspace-write -a never`; Gemini `--approval-mode auto_edit` + Policy Engine TOML + `-s/--sandbox`.
5. **Cancellation:** Extend grace beyond 1000 ms for `SIGTERM` teardown and pair with cgroup v2 / subreaper descendant reaping on Linux so detached tool/MCP child process groups cannot leak.

---

## 8. Verification Ledger (Verified vs. Unverified)

| Claim Area | Status | Evidence / Gap |
|---|---|---|
| Claude Code v2.1.340 flags (`-p`, `--bare`, `--restricted`, `--system-prompt-snapshot`, `--permission-mode`, `--permission-prompts`, `--effort`, `--json-schema`, `--session-id`, `--resume`, `--fork-session`, `--no-session-persistence`, `--tools`, `--add-dir`) | **Verified (local binary)** | `/usr/bin/claude --version` (`2.1.340`) & `/usr/bin/claude --help` |
| Claude Code `--output-format stream-json` requires `--verbose` with `-p`; hidden flags (`--max-turns`, `--system-prompt-file`, `--append-system-prompt-file`, `--permission-prompt-tool`) accepted | **Verified (local binary)** | Live CLI probes on `/usr/bin/claude` v2.1.340 |
| Claude Code missing-auth under `--bare` fails fast (61ms, exit `1`) and emits `subtype: "success"` alongside `is_error: true`, `api_error: "no_credential"`, and exact `usage` schema | **Verified (local binary)** | `ANTHROPIC_API_KEY="" /usr/bin/claude -p --bare --output-format json "hi" </dev/null` |
| Claude Code `SDKResultMessage` success fields (`modelUsage`, `total_cost_usd`, `duration_ms`, `duration_api_ms`, `structured_output`, error `subtype`s) & OS Bash sandbox (`bubblewrap`/`socat`/Seatbelt) | **Verified (primary docs)** | `code.claude.com/docs/en/headless`, `sandboxing`, `permissions`, `platform.claude.com/docs/en/agent-sdk` |
| Codex CLI `codex exec`, `--json` `ThreadEvent` + `Usage` struct fields (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`), `--output-schema`, `-o`, `-C`, `--sandbox`, `-a`, `--ephemeral`, `--skip-git-repo-check`, `process_group(0)` + `killpg` | **Verified (primary docs & source)** | `developers.openai.com/codex/noninteractive`, `github.com/openai/codex` (`codex-rs/exec/src/{cli.rs,exec_events.rs,lib.rs}`, `git_process.rs`) |
| Gemini CLI `-p`/headless, `--output-format json\|stream-json`, `init`/`result` stats, `--resume`/`--list-sessions`, `--approval-mode`, Policy Engine TOML, `GEMINI_SYSTEM_MD`, `ExitCodes` (`41/42/44/52/53`), `ShellExecutionService` `detached`/PTY behavior, absence of `--output-schema` | **Verified (primary docs & source)** | `geminicli.com/docs/cli/{headless,session-management}`, `core/policy-engine`, `github.com/google-gemini/gemini-cli` (`config.ts`, `types.ts`, `prompts.ts`, `shellExecutionService.ts`, `troubleshooting.md`) |
| **Codex CLI exact `codex exec resume` flag matrix & prompt/policy/schema immutability** (e.g., whether `--output-schema`, `-s`, `-c developer_instructions` can/must be re-passed on resume, and exact `--full-auto` deprecation status in current release) | **Unverified locally** | `codex` binary not installed locally; verify with `codex exec --help` and `codex exec resume --help` before implementing Codex adapter |
| **Gemini CLI exact `--resume` system-prompt / policy snapshot stability & CLI thinking-budget flag** (whether `GEMINI_SYSTEM_MD` changes on resume bust KV cache; whether any CLI flag controls thinking effort/budget directly; exact `130` SIGINT exit code) | **Unverified locally** | `gemini` binary not installed locally; verify with `gemini --help` and a 2-turn `--resume` probe before enabling Gemini loop resume |
| **Claude Code `SIGTERM` live teardown timing** for active Bash tool + MCP children under `-p --bare` | **Unverified locally** | Requires live API/tool execution probe to measure exact teardown latency vs. grace window |
