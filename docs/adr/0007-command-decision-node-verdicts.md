# Command decision nodes map expected non-zero exits to rejection verdicts

Bootstrap's decision-routing invariant (`GRAPH-SPEC.md`) routes only on a `success` decision attempt carrying a structured verdict, while a `failure` attempt settles the loop without consuming revision budget. Previously, command nodes (`kind: "command"`) were forbidden from declaring `decision` and treated any non-zero exit code as `failure`, forcing deterministic build→test/lint→fix loops to insert an LLM reviewer node just to emit a rejection verdict.

Command nodes may now declare `decision`. Exit code `0` records `status: "success"` with the `approve` verdict; an expected non-zero exit (`1..255`, or matching optional `reject_exit_codes`) records `status: "success"` with the `reject` verdict and forwards stdout/stderr excerpts along the feedback edge, spending one revision; infrastructure errors (spawn failure, timeout, signal termination, unconfirmed process-group termination, or an exit code outside `reject_exit_codes`) record `status: "failure"` with no verdict and settle the loop immediately without wasting revision budget.

## Considered options

- **Add a separate failure-routing edge for command nodes.** Rejected: introduces a second loop-routing mechanism beside verdicts and blurs the distinction between a failing test suite (actionable revision) and a broken runner (infrastructure failure).
- **Keep command nodes non-routing and require an LLM reviewer after every test command.** Rejected: burns model tokens and latency on purely deterministic pass/fail gates.

## Consequences

- `command-runner.ts` synthesizes `outputs[field]` automatically for command decision nodes while preserving optional artifact checks in `output_contract`.
- Shipped `128+n` behavior: only a real OS signal terminating the direct child process (`signal !== null`) records `failure` without spending revision budget; exit codes such as `143` (from a script trapping `SIGTERM`) or `137` (from a `/bin/sh -c` wrapper whose child was killed by `SIGKILL`) arrive as normal non-zero exit codes and record `reject`, spending a revision unless excluded. Set `reject_exit_codes` (e.g. `[1]`) on wrapper scripts when `128+n` exits should fail instead of rejecting.
- [ADR 0016](0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md) extends the same verdict rules to `cicd` Decision nodes, routing only on parsed remote conclusions.
- In software factories with risk lanes, an approving command decision node evaluates risk lanes identically to an agent decision node; a `closed` risk lane settles `blocked` because a command node cannot request human approval.
