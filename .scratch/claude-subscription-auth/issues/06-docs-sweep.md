# 06: Docs sweep

**What to build:** No document still says Claude delegates require an API key or always run under `--bare`. See the [spec](../spec.md) (Implementation Decisions: Out-of-band edits; User Stories 31, 35) and ADR 0018.

**Blocked by:** 04, 05

**Status:** ready-for-agent

- [ ] ADR 0015's statements about `--bare`, resume under `--bare`, and env-based credential preflight are edited to match ADR 0018, with a pointer to it.
- [ ] The Claude paragraphs in the bootstrap README and the host document describe the two Auth modes, the subscription preflight, the environment scrubbing and the isolation flags accurately, and state the default and the frozen-version rule.
- [ ] The release notes gain an entry that calls out the default change and how to keep the old behaviour with `auth: "api_key"`.
- [ ] `--max-budget-usd` is documented as meaningful only under `api_key`.
- [ ] The glossary entry for **Auth mode** matches the final behaviour, with no implementation detail.
- [ ] A final search of the docs and tests confirms nothing still describes an API key as required for Claude delegates, and the full test suite passes.
