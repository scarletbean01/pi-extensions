# Claude delegates default to subscription auth

[ADR 0015](0015-headless-harness-adapters-for-delegate-nodes.md) launched every Claude Code **Delegate node** with `--bare` for a hermetic, reproducible run. `--bare` never reads OAuth or the keychain, so Anthropic auth was strictly an API key: a node could never bill the operator's Claude subscription, and an exported `ANTHROPIC_API_KEY` silently decided who got billed. We now give a Claude delegate an **Auth mode**, `subscription` or `api_key`, defaulting to `subscription`. `subscription` drops `--bare`, probes the login with `claude auth status` under an environment stripped of every `ANTHROPIC_*` variable, and fails closed as `[configuration]` rather than ever falling back to the API key. Isolation that `--bare` gave is rebuilt from explicit flags in both permission postures. `api_key` keeps the old `--bare` invocation, which is also the path for Bedrock, Vertex and Foundry.

An absent `auth` in a frozen **Factory definition version** or retained plan reads as `api_key`, so what was published keeps its digest and its billing path. New publications record the value explicitly, and the **Auth mode** is recorded in delegate evidence and shown in reports and the viewer. This default is hard to reverse because frozen digests carry it, which is why it is recorded here.

## Considered options

- **Keep `--bare` and only document the API-key requirement.** Rejected: it is the behaviour that caused the surprise bill, and `--bare` cannot reach a subscription at all.
- **Supply a `claude setup-token` token under `--bare`.** Rejected: `--bare` never reads OAuth, so the token would be ignored. The token is accepted only in `subscription` mode, through `passthrough_env`.
- **Isolate with a private `CLAUDE_CONFIG_DIR`.** Rejected: it hides the login, so the node could not authenticate.
- **Default to `api_key` and make subscription opt-in.** Rejected for new authoring: it keeps the surprising default. Frozen versions still read as `api_key`.

## Consequences

- Hermeticity is now only as strong as the explicit flag set, so a live smoke asserts that no CLAUDE.md or hooks leak in and that the init event reports no API-key credential source.
- `--max-budget-usd` only means something under `api_key`; subscription runs have no per-token price.
