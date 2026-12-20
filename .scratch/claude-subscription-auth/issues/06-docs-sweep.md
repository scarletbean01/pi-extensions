# 06: Docs sweep

**What to build:** No document still says Claude delegates require an API key or always run under `--bare`. See the [spec](../spec.md) (Implementation Decisions: Out-of-band edits; User Stories 31, 35) and ADR 0018.

**Blocked by:** 04, 05

**Status:** done

- [x] ADR 0015's statements about `--bare`, resume under `--bare`, and env-based credential preflight are edited to match ADR 0018, with a pointer to it.
- [x] The Claude paragraphs in the bootstrap README and the host document describe the two Auth modes, the subscription preflight, the environment scrubbing and the isolation flags accurately, and state the default and the frozen-version rule.
- [x] The release notes gain an entry that calls out the default change and how to keep the old behaviour with `auth: "api_key"`.
- [x] `--max-budget-usd` is documented as meaningful only under `api_key`.
- [x] The glossary entry for **Auth mode** matches the final behaviour, with no implementation detail.
- [x] A final search of the docs and tests confirms nothing still describes an API key as required for Claude delegates, and the full test suite passes.

## Notes

- Docs edited: ADR 0015 (a banner pointing to ADR 0018, the Claude preflight clause, the provider-env clause, the resume bullet and the config-surface list), `bootstrap/README.md` (the `auth` paragraph, which still said `subscription` was "not yet runnable", the Claude adapter paragraph, evidence/report/viewer text), `bootstrap/HOST.md`, `docs/factory-guide.md` (also a new "Claude Auth mode" paragraph), `docs/factory-versions.md`, `docs/factory-web-viewer.md`, `GRAPH-SPEC.md`, `GLOSSARY.md` (behaviour only, no flags or commands) and a new entry at the top of `bootstrap/RELEASE-NOTES.md`.
- Checked against the code, not the notes: `bootstrap/delegate-claude.ts` (isolation set, preflight, env builder, args), `bootstrap/delegate-config.ts` (provenance) and `factory/publication.ts` (the republish refusal). Documented as such: `--max-budget-usd` meaningful only under `api_key`; `CLAUDE_CODE_OAUTH_TOKEN` accepted only under `subscription` through `passthrough_env` (scoped nodes; `bypass` refuses `passthrough_env`); env scrubbing even of passed-through `ANTHROPIC_*`/`CLAUDE_CODE_USE_*`/provider variables.
- Final search (`API key`, `ANTHROPIC_API_KEY`, `--bare`, `ANTHROPIC_AUTH_TOKEN` across `*.md` and `*.test.ts`): no remaining text says an API key is required for Claude delegates or that they always run under `--bare`. Remaining `--bare` mentions are explicitly scoped to `api_key` or to ADR 0018's history; the old `.scratch` notes for earlier features are historical records and were left alone. Test hits use `ANTHROPIC_API_KEY` as a test input (the api_key path, or proving subscription ignores it); `delegate-plan.test.ts` has a stub preflight reason "credentials unavailable under --bare" that is only an arbitrary failure string for the api_key path and was left as is. No docs test pins the old wording, so no red step applied.
- Not touched: `docs/factory-publication.md` line 9 (says publication rejects delegates unless the stub is enabled) is stale for reasons unrelated to Auth mode.
