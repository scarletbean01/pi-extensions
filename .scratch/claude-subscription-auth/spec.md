# Let Claude Delegate nodes run on the Claude subscription

Status: ready-for-agent. Prepared 2026-12-20 from a grill-with-docs session (every recommendation accepted, plus a seam check). Vocabulary follows `GLOSSARY.md` (**Delegate node**, **Harness adapter**, **Auth mode**, **Node runner**, **Factory definition version**, **Factory blueprint**, **Run**, **Attempt**, **Write scope**). One new term was added, **Auth mode**, and ADR 0018 records the decision. ADR 0015 needs an edit for the `--bare` and credential statements it now contradicts.

## Problem Statement

An operator who is signed in to Claude Code with a Claude subscription hands a **Node** to a Claude **Delegate node** and expects it to run on that subscription. It does not. The Claude **Harness adapter** always launches the CLI with `--bare`, and `--bare` never reads OAuth or the keychain, so Anthropic auth is strictly an API key. Planning also refuses a Claude delegate unless `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` (or a cloud-provider variable set) is present, and the delegate environment copies those variables in.

The result is that Claude delegates bill the API key. On this machine the operator's shell exports `ANTHROPIC_API_KEY`, so even a plain `claude` reports `api_key` auth, while a valid subscription login sits unused underneath (it reports `claude.ai` once the variable is unset). Nothing in a report says which account a node billed, so the cause is only discoverable by reading the adapter.

## Solution

A Claude **Delegate node** gets an **Auth mode**: `subscription` or `api_key`. `subscription` is the default for new authoring. It launches the CLI without `--bare` so the stored login is used, strips every `ANTHROPIC_*` credential and provider switch from the delegate environment, and fails closed with a `[configuration]` error at planning time if the CLI does not report a subscription login. It never falls back to billing the API. `api_key` keeps today's `--bare` invocation exactly, which is also the route for Bedrock, Vertex and Foundry.

Isolation that `--bare` provided (no ambient hooks, CLAUDE.md, auto-memory or plugin state) is rebuilt from explicit flags and applied in both permission postures. Frozen **Factory definition versions** and retained plans that predate the setting read as `api_key`, so what was published keeps its digest and billing path. Reports and the viewer show the **Auth mode** each node ran under.

## User Stories

1. As an operator, I want a Claude Delegate node to run on my Claude subscription by default, so that delegated work does not silently bill an API key.
2. As an operator, I want to set `auth: "api_key"` on a node, so that I can still choose the API key when I need it.
3. As an operator, I want `auth: "api_key"` to behave exactly as Claude delegates do today, so that nothing I rely on changes.
4. As an operator using Bedrock, Vertex or Foundry, I want those providers to keep working under `api_key`, so that this change does not break my cloud setup.
5. As an operator, I want an unknown `auth` value rejected at planning with a message listing the allowed values, so that a typo never reaches a run.
6. As an operator, I want planning to fail with a `[configuration]` error when I am signed out of Claude Code, so that a subscription node cannot burn an attempt or a revision.
7. As an operator, I want that error to say how to sign in and how to check, so that I can fix it without reading code.
8. As an operator, I want a subscription node to ignore an exported `ANTHROPIC_API_KEY`, so that my shell environment cannot decide which account is billed.
9. As an operator, I want a subscription node to ignore an exported `ANTHROPIC_AUTH_TOKEN` and any Bedrock, Vertex or Foundry switch, so that no other provider path can take over.
10. As an operator, I want the preflight to confirm the CLI itself reports a subscription login, so that a node fails before spend rather than quietly billing the API.
11. As an operator, I want the login probe to run with an environment that has no `ANTHROPIC_*` variables, so that the probe reports the subscription and not the shadowing key.
12. As an operator, I want a node to fail as `[configuration]` and never fall back to the API key, so that subscription mode cannot cost money I did not intend to spend.
13. As an operator, I want the preflight never to read, copy or hash credential files, so that my login stays outside Bootstrap's reach (matching the Antigravity adapter).
14. As an operator running unattended or in CI, I want to supply a token from `claude setup-token` through `passthrough_env`, so that subscription auth works without an interactive login.
15. As an operator, I want a Claude Code version below the supported minimum rejected at planning, so that an untested CLI never runs a node.
16. As an operator, I want a subscription node not to load ambient hooks, CLAUDE.md files, auto-memory or plugin state, so that the run is as reproducible as it was under `--bare`.
17. As an operator, I want that isolation to hold under `bypass` posture too, so that opting into bypass does not make a node weaker on isolation than it was.
18. As an operator, I want `scoped` posture to keep its restricted tools, strict MCP config and write limits, so that moving to the subscription adds no new reach.
19. As an operator, I want `bypass` to keep rejecting extra `passthrough_env`, so that the existing exfiltration guard still holds.
20. As an operator, I want session resume and the stable system-prompt snapshot to keep working in subscription mode, so that review revisions still reuse the session.
21. As an operator, I want review and decision delegates to work in subscription mode, so that a Claude reviewer can run on the subscription as well.
22. As an operator, I want structured output and token telemetry to keep working in subscription mode, so that evidence and settlement are unchanged.
23. As an operator, I want the Auth mode recorded in each node's delegate evidence, so that I can see which account an attempt billed.
24. As an operator, I want the run report and the factory viewer to show the Auth mode, so that I can see it without opening a transcript.
25. As an operator, I want a node using a cloud provider to show that provider rather than a bare `api_key`, so that the report tells me where it billed.
26. As a Factory author, I want publication to store the Auth mode explicitly in the Factory definition version, so that a published version states how it bills.
27. As a Factory author, I want changing a node's Auth mode to change the definition digest, so that a billing change is a visible new version.
28. As a Factory operator, I want a Factory definition version published before this change to keep running on `api_key`, so that its digest and billing path do not change underneath it.
29. As an operator with an old retained plan, I want a missing `auth` in it read as `api_key`, so that it behaves as it did when it was written.
30. As an operator writing a new plan file or dispatcher declaration, I want a missing `auth` to mean `subscription`, so that the default matches what I expect.
31. As an operator, I want `--max-budget-usd` documented as meaningful only under `api_key`, so that I do not expect a dollar cap on a subscription run.
32. As a maintainer, I want an opt-in live test that runs a node on my subscription login and asserts the run's init event reports no API-key credential source, so that a regression cannot silently bill the key again.
33. As a maintainer, I want that live test to check no CLAUDE.md or hook leaked into the session, so that the replacement for `--bare` is proven rather than assumed.
34. As a maintainer, I want unit tests for the invocation flags per Auth mode and posture, so that the flag sets cannot drift unnoticed.
35. As a maintainer, I want ADR 0018 and the `README.md` and `HOST.md` Claude paragraphs to state the new behaviour, so that no document still says Claude delegates require an API key.

## Implementation Decisions

- **Auth mode is a per-node delegate setting**, `subscription` or `api_key`, validated with the other delegate config fields. It is an ordinary setting like the permission posture, not plan-only. Only the Claude harness accepts it; setting it on another harness is a validation error.
- **Defaulting is split by provenance.** New authoring and direct-run plans without `auth` resolve to `subscription`. A frozen Factory definition version or retained plan without `auth` resolves to `api_key`. Publication always stores the resolved value, and changing it changes the definition digest.
- **`api_key` is the current behaviour, unchanged**: the `--bare` invocation, the existing credential preflight (API key, auth token, or the selected Bedrock, Vertex or Foundry variables) and the existing environment copying.
- **`subscription` invocation drops `--bare`.** It rebuilds isolation from explicit flags: ignore user, project and local setting sources, disable slash commands and skills, disable Claude in Chrome, disable auto-memory through the environment, and disable CLAUDE.md auto-discovery, with the exact set confirmed by a live probe. The same isolation flags apply in both `scoped` and `bypass`. `scoped` additionally keeps restricted mode, strict MCP config, the tool allowlist and the permission mode it has today. The stable system-prompt snapshot is requested explicitly if the CLI no longer defaults it on outside `--bare`.
- **`subscription` environment.** The delegate environment starts from the same scrubbed base as today, then removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, the Bedrock, Vertex and Foundry switches and their variables, and every token-shaped variable. Explicit `passthrough_env` is still honoured in `scoped` posture, which is how a `claude setup-token` token (`CLAUDE_CODE_OAUTH_TOKEN`) reaches the node. `bypass` still rejects any extra `passthrough_env`.
- **`subscription` preflight** checks, in order: `claude` on `PATH`, supported version, then the CLI's own auth-status output, run with an environment containing no `ANTHROPIC_*` variables. It requires an auth method of `claude.ai` (a subscription login). A supplied `CLAUDE_CODE_OAUTH_TOKEN` is accepted as an alternative. Any failure is a `[configuration]` error. The preflight never reads, copies or hashes credential files and never falls back to the API key.
- **The probe runs in the shared probe seam.** The pure Claude preflight keeps taking probe results as plain input. The shared adapter registry gains one more probe result for Claude (the auth-status output, run with the stripped environment), alongside the version probe and the auth flag Antigravity already uses. The adapter stays pure and never spawns.
- **Evidence and reporting.** Delegate evidence records the Auth mode, and the cloud provider when one is active. The run report and the factory viewer show it next to the permission posture. Token telemetry is unchanged. The evidence shape change is backward compatible: older evidence without the field displays as `api_key`.
- **`--max-budget-usd` stays on the extra-flag allowlist.** Documentation notes it only has meaning under `api_key`.
- **Out-of-band edits:** ADR 0018 (written with this spec) records the decision. ADR 0015's statements about `--bare`, resume under `--bare` and env-based credential preflight are edited to match. The Claude paragraphs in `bootstrap/README.md` and `bootstrap/HOST.md` are corrected. `GLOSSARY.md` gains **Auth mode** (written with this spec).

## Testing Decisions

- A good test here asserts external behaviour only: the preflight outcome, the argument list and environment the adapter would hand the runner, the evidence it returns, and what plan normalization and Factory publication accept, store and digest. It does not assert how the code builds them.
- **Seam 1, the Claude Harness adapter's pure interface** (prior art: the existing Claude adapter tests). Cases: preflight outcomes (missing binary, old version, signed out, API-key login instead of subscription, subscription login, setup-token supplied); argument lists for each Auth mode and posture, including the isolation flags in `bypass` and the unchanged `api_key` invocation; environment scrubbing so no `ANTHROPIC_*` or provider variable survives in `subscription` and `passthrough_env` still reaches a `scoped` node; evidence carrying the Auth mode.
- **Seam 2, plan normalization and Factory publication** (prior art: the existing delegate plan tests and the Factory definition tests that freeze the permission posture and change the digest with it). Cases: default `subscription` for new authoring; validation of `auth`; rejection on non-Claude harnesses; an absent `auth` in a frozen or retained version reading as `api_key`; explicit storage on publication; digest changing when `auth` changes.
- **Live check** (prior art: the existing opt-in Claude live test, skipped unless its environment flag is set). A subscription run on the operator's login that asserts the init event reports no API-key credential source and that no CLAUDE.md or hook leaked into the session. It stays opt-in; the unit tests cover the default run.
- No new seams are introduced.

## Out of Scope

- Codex CLI and Antigravity CLI auth. Antigravity already uses its login; Codex is untouched.
- Removing or overriding the operator's own shell `ANTHROPIC_API_KEY`, which affects plain `claude` outside Bootstrap. Subscription nodes ignore it; the shell is not changed.
- `apiKeyHelper` through `--settings`, which stays unsupported in `scoped` mode.
- A private `CLAUDE_CONFIG_DIR` per node, and any reading, copying or refreshing of credential files.
- Running `claude setup-token` or logging in on the operator's behalf.
- Dollar budgeting or cost estimates for subscription runs.
- Changing how Bedrock, Vertex or Foundry are configured.

## Further Notes

- Assumption to verify early: Claude Code 2.1.353 and later has no flag outside `--bare` that forces API-key use, and the stream's init event exposes the credential source. The live probe settles both before the default is flipped.
- Assumption not discussed in the grill: `auth` rides the dispatcher's nested delegate declaration like `permission_posture`. It is a small enum, but the implementer should confirm it stays within the existing eight-tool schema ceiling.
- Facts gathered locally: `claude` 2.1.353 is installed; `--bare` help states OAuth and keychain are never read; `--restricted` already ignores user, project and local settings files; `claude auth status` reports `api_key` with the shell variable set and `claude.ai` with it unset.
- The decision log lives in ADR 0018. If the grill and this spec disagree, the grill's accepted answers (Q1 to Q10) win.
