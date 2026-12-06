# Bootstrap Persona Prompt Hygiene and Execution Contract Clarity

Status: ready-for-agent. Prepared 2026-12-06 from a `grill-with-docs` session and confirmed testing seams. Vocabulary follows `GLOSSARY.md` (**Persona**, **Agent**, **Skill**, **Allowed skills**, **Run**, **Node**, **Attempt**, **Attempt output**, **Attempt status**, **Host**). Architectural decisions are recorded in ADRs 0005, 0006, and 0008.

## Problem Statement

Bootstrap **Agents** currently pay avoidable prompt overhead and receive ambiguous completion instructions:

1. **Hidden ambient skill bloat**: Whenever a **Persona** omits `skills:`, Bootstrap advertises every discovered global and project **Skill** in the **Agent**'s prompt (~3,000+ tokens per turn on a typical environment), diverging from subagents' lean no-skills default.
2. **Unavoidable project context overhead for focused nodes**: Pi loads repository context files (`AGENTS.md` / `CLAUDE.md`) unconditionally on every **Agent** (~975+ tokens, ~37% of a lean read-only scout's turn-1 input in benchmark evidence), with no opt-out for read-only scouts, join synthesizers, or self-contained assignments that do not need project-wide editing rules.
3. **Silent write-tool leaks on read-only nodes**: A **Node** declared as read-only (`read_paths` without `write_paths`) receives no planning feedback if its **Persona** omits `tools:` (inheriting `edit`/`write` schemas and editing rules) or explicitly lists `edit`/`write`.
4. **Verbose worker tool descriptions**: Bootstrap runtime tools registered inside each **Agent** carry lengthy descriptions (e.g., `bootstrap_complete` at ~1,554 characters and `bootstrap_read_input` at ~1,095 characters) on every turn even where much tighter wording preserves the exact contract.
5. **Contradictory status and completion wording**: The static Bootstrap execution contract defines `partial` as "gaps remain" and five lines later instructs "If you cannot finish, call `bootstrap_complete` with status `failure`" (repeated in the settle reminder), blurring when an **Agent** should report `partial` versus `failure` under `require_success` vs `allow_partial` dependency policies. It also uses a typo (`dependant`), lacks a clear alive-versus-terminated reporting boundary, and leaves callers without explicit guidance to keep completion procedures out of `sub_task`.

## Solution

Tighten **Persona** prompt hygiene and execution-contract clarity through strictly non-breaking changes plus one approved default change for omitted `skills:`:

1. **No ambient skills by default**: Omitting `skills:` on a **Persona** advertises no skills (`--no-skills`) on new **Runs**, with an explicit opt-in escape hatch (`inherit_skills: true` in **Persona** frontmatter or `isolation.inheritSkills: true` in Bootstrap configuration) and fail-closed validation on invalid or conflicting settings (ADR 0008).
2. **Opt-out project context files**: Keep repository context files loaded by default so existing coding **Personas** are unaffected, and add an opt-out (`context_files: false` in **Persona** frontmatter or `isolation.contextFiles: false` in Bootstrap configuration) that passes `--no-context-files` to Pi without expanding the dispatcher's `bootstrap_generate` tool schema.
3. **Informational dry-run warning for read-only nodes with write tools**: Emit a dry-run planning warning naming any documented read-only **Agent** **Node** (`read_paths` without `write_paths`) whose **Persona** omits `tools:` or lists `edit`/`write`, leaving `bash`-only read-only **Personas** unwarned and never blocking launch.
4. **Description-only worker tool trimming**: Tighten verbose descriptions on `bootstrap_complete`, `bootstrap_read_input`, `bootstrap_verify`, and `bootstrap_request_direction` while keeping every parameter name, type, optionality, and runtime validation rule unchanged.
5. **Unambiguous execution contract and documentation**: Replace the conflicting status lines in the static execution contract and settle reminder with the canonical **Attempt status** boundary (`success`, `partial`, `failure`), clarify that an **Agent** self-reports errors or failures only while still able to act while unexpected termination is recorded externally, fix `dependant` → `dependent`, and update Bootstrap documentation with the new `skills:` default, `context_files: false`, and task-specific `sub_task` guidance.

## User Stories

### Allowed skills default and inheritance opt-in

1. As a **Persona** author who omits `skills:`, I want launched **Agents** to advertise no ambient **Skills** by default, so that every turn avoids ~3,000+ tokens of unrelated skill descriptions.
2. As a **Persona** author who lists `skills: foo, bar`, I want launched **Agents** to advertise only those named **Skills**, so that explicit allowlists keep working identically.
3. As a **Persona** author who sets an empty `skills:` field, I want launched **Agents** to advertise no **Skills**, so that existing lean **Personas** behave identically to omitting `skills:`.
4. As a **Persona** author who intentionally wants all ambient **Skills**, I want to set `inherit_skills: true` in **Persona** frontmatter, so that I have an explicit opt-in escape hatch.
5. As a project or user administrator who wants ambient **Skills** across multiple **Personas**, I want to configure `isolation.inheritSkills: true` in project or global Bootstrap configuration, so that I do not have to edit every **Persona** file individually.
6. As a **Persona** author in a project with `isolation.inheritSkills: true`, I want `inherit_skills: false` in a **Persona**'s frontmatter to override the project and global settings, so that individual **Personas** can stay lean.
7. As a **Persona** author in a project with `isolation.inheritSkills: true`, I want an explicit `skills:` list (including empty `skills:`) on a **Persona** to take precedence over project/global `isolation.inheritSkills` without failing, so that a specific **Persona** can still pin or clear its **Allowed skills**.
8. As a **Persona** author who mistakenly writes both `skills:` and `inherit_skills: true` in the same **Persona** file, I want planning to fail closed with a clear validation error naming the **Persona** file and conflicting fields, so that contradictory frontmatter never silently picks an unintended skill set.
9. As a **Persona** author who writes a duplicate or non-boolean `inherit_skills` value (or a non-boolean `isolation.inheritSkills` in Bootstrap configuration), I want planning to fail closed with a clear error, so that typos never silently leak ambient **Skills**.
10. As a user retrying an existing standalone legacy `chain` or `team` **Run** with the same `request_id`, I want request fingerprinting to stay unchanged when no skill or context-file override is configured, so that idempotent retries continue matching existing runs.
11. As a user reviewing a dry-run plan, I want each **Agent** **Node**'s resolved **Allowed skills** and `inherit_skills` policy to be visible in the dry-run output, so that I can verify what Pi will load before launch.

### Opt-out project context files

12. As a coding **Persona** author who does not set `context_files`, I want Pi to continue loading repository context files (`AGENTS.md` / `CLAUDE.md`) by default, so that existing **Personas** do not silently lose project rules.
13. As a scout or join **Persona** author whose brief is self-contained, I want to set `context_files: false` in **Persona** frontmatter so that Pi launches with `--no-context-files` and skips loading repository context files.
14. As a project or user administrator, I want to configure `isolation.contextFiles: false` in project or global Bootstrap configuration (with precedence **Persona** → project → global → `true`), so that a workspace can disable ambient context files by default while allowing individual coding **Personas** to opt back in with `context_files: true`.
15. As a **Persona** author who writes a duplicate or non-boolean `context_files` value (or a non-boolean `isolation.contextFiles` in Bootstrap configuration), I want planning to fail closed with a clear error, so that malformed configuration is never silently ignored.
16. As a dispatcher model planning **Runs**, I want `context_files` to remain out of the `bootstrap_generate` tool schema, so that adding this opt-out costs zero extra schema tokens on dispatcher turns.
17. As a user reviewing a dry-run plan, I want each **Agent** **Node**'s resolved `context_files` policy to be visible in the dry-run output, so that I can confirm whether `--no-context-files` will be passed before launch.
18. As a user retrying a plan after changing `context_files` (or `inherit_skills`), I want the plan's request fingerprint to reflect the changed isolation policy, so that a fresh launch is not conflated with a prior run under a different prompt configuration.

### Dry-run planning warning for read-only nodes with write tools

19. As a dispatcher dry-running a graph containing a read-only **Agent** **Node** (`read_paths` without `write_paths`) whose **Persona** omits `tools:`, I want an informational dry-run warning naming the affected **Node**, so that I notice it will inherit `edit` and `write` tools and editing prompt rules.
20. As a dispatcher dry-running a graph containing a read-only **Agent** **Node** whose **Persona** explicitly lists `edit` or `write`, I want an informational dry-run warning naming the affected **Node**, so that I can tighten the **Persona**'s `tools:` list if unintended.
21. As a dispatcher dry-running a graph containing a read-only **Agent** **Node** whose **Persona** restricts `tools:` to read-only tools plus `bash` (without `edit` or `write`), I want no write-tool warning, so that standard scout **Personas** stay noise-free.
22. As a dispatcher launching a plan that triggers the read-only write-tool warning, I want the warning to remain purely informational and never block launch, so that existing workflows keep running without friction.

### Description-only worker tool schema trimming

23. As a user running multi-turn Bootstrap **Agents**, I want concise descriptions on `bootstrap_complete`, `bootstrap_read_input`, `bootstrap_verify`, and `bootstrap_request_direction`, so that every **Agent** turn spends fewer input tokens on tool schemas.
24. As a user relying on existing **Personas** and assignments, I want every parameter name, type, optionality, and validation rule on those four tools to remain completely unchanged, so that no existing **Agent** call or report consumer can break.
25. As a maintainer enforcing domain vocabulary, I want the shortened tool descriptions to keep all required glossary terms and avoid all glossary-prohibited synonyms, so that model-facing terminology stays consistent.

### Execution contract clarity and documentation

26. As a Bootstrap **Agent** deciding which **Attempt status** to report, I want the static execution contract to clearly distinguish `success` (all required assignment criteria met), `partial` (usable work delivered, non-mandatory criteria unmet; dependents requiring success will not start), and `failure` (no usable result or a mandatory criterion failed) without a contradictory "if you cannot finish, report failure" rule, so that I classify incomplete-but-useful work accurately.
27. As a Bootstrap **Agent** nudged by the settle reminder after ending a turn without calling `bootstrap_complete`, I want the reminder to match the updated status distinction rather than instructing me to report `failure` for any unfinished work, so that the reminder never contradicts the execution contract.
28. As a Bootstrap **Agent** encountering a tool error versus external termination, I want the execution contract to state that I report a tool error or failure via `bootstrap_complete` only if I can still act (while unexpected termination is recorded externally), so that prompts do not imply impossible post-termination behavior.
29. As a Bootstrap **Agent** in a review loop, I want the static execution contract wording changes to preserve the ADR 0005 prompt prefix order and byte-identical `systemPrompt` across attempts, so that KV-cache reuse is unaffected.
30. As a user or orchestrating model reading Bootstrap documentation, I want clear documentation of the new omitted-`skills:` default (`--no-skills`), `inherit_skills`, `context_files: false`, and guidance to keep completion procedures in the contract while placing only task-specific success/failure criteria in `sub_task`, so that assignments stay concise and non-contradictory.
31. As an operator upgrading Bootstrap, I want the Bootstrap README, Host launch reference, release notes, and affected factory-version documentation to reflect the new omitted-`skills:` default, `inherit_skills`, `context_files`, dry-run read-only warnings, and `Attempt status` contract (with automated doc checks passing), so that no reference guide or release note stays stale.

## Implementation Decisions

### Isolation policy expansion (`inherit_skills` and `context_files`)

- Extend **Persona** frontmatter parsing with two optional boolean fields — `inherit_skills` and `context_files` — reusing the existing fail-closed boolean parser so duplicate keys or non-`"true"`/`"false"` values record deferred frontmatter errors and fail planning cleanly.
- Extend the Bootstrap configuration `isolation` validator with two optional boolean keys: `inheritSkills` (default `false`) and `contextFiles` (default `true`), preserving fail-closed rejection of unknown keys or non-boolean values.
- Resolve isolation policy per **Agent** **Node** in strict precedence order matching ADR 0006:
  - `inheritExtensions`: **Persona** `inherit_extensions` → project `isolation.inheritExtensions` → global `isolation.inheritExtensions` → `false`.
  - `inheritMcp`: **Persona** `inherit_mcp` → project `isolation.inheritMcp` → global `isolation.inheritMcp` → `false`.
  - `inheritSkills`: **Persona** `inherit_skills` → project `isolation.inheritSkills` → global `isolation.inheritSkills` → `false`.
  - `contextFiles`: **Persona** `context_files` → project `isolation.contextFiles` → global `isolation.contextFiles` → `true`.
- **Conflict rule for `skills:` + `inherit_skills: true`**: If a **Persona** defines both a `skills:` frontmatter line (whether empty or non-empty) and `inherit_skills: true` on the same **Persona**, fail closed during planning with an error naming the **Persona** file and the conflicting keys. When `isolation.inheritSkills: true` comes from project/global Bootstrap configuration and a **Persona** declares an explicit `skills:` field, the **Persona**'s explicit `skills:` list wins cleanly without error.
- **Effective `allowedSkills` resolution during fresh planning**:
  - Explicit `skills:` declared on the **Persona** → use that declared list (`[]` passes `--no-skills`, non-empty passes `--allowed-skills <csv>`).
  - `skills:` omitted and resolved `inheritSkills === true` → keep `allowedSkills` unrestricted (`undefined`), omitting `--no-skills` and `--allowed-skills`.
  - `skills:` omitted and resolved `inheritSkills === false` (the new default) → resolve effective `allowedSkills` to `[]` so Pi launches with `--no-skills` (and skips `--allowed-skills` startup filtering when `--no-skills` already disables skill discovery, or keeps the exact empty-list launcher behavior already used for `skills:` empty).
- **Pi launcher flag for context files**: When resolved `contextFiles === false`, include `--no-context-files` in the isolated Pi argument list built for the **Agent** launcher. When `contextFiles === true`, omit `--no-context-files`.
- **Dry-run preview and request fingerprinting**:
  - Surface `inherit_skills` and `context_files` alongside `inherit_extensions` and `inherit_mcp` in dry-run **Node** metadata.
  - Keep standalone legacy `chain`/`team` `request_id` fingerprints unchanged when isolation stays at defaults (`inheritExtensions === false`, `inheritMcp === false`, `inheritSkills === false`, `contextFiles === true`) and no explicit `skills:` list is set. When `inheritSkills === true` or `contextFiles === false`, include the non-default isolation settings in the canonical fingerprint so changed policies do not collide with prior `request_id` runs.
  - In newly published factory definitions, record resolved `skills` (`declared` with `[]` when omitted and not inheriting, `inherit` when `inheritSkills === true`) and `context_files` (`{ mode: "disabled" | "inherit" }`), keeping command nodes rejected if they carry any agent-only settings. No special migration path for pre-change published factory versions is needed.

### Dry-run planning warning for read-only nodes with write tools

- Add a read-only tool-hygiene warning pass alongside the existing shared-checkout planning warnings.
- An **Agent** **Node** triggers the warning only when all of the following hold:
  - It is an **Agent** **Node** (not a **Command node**).
  - It is declared read-only (`read_paths` is non-empty and `write_paths` is empty/omitted).
  - Its resolved **Persona** toolset either omits `tools:` (inheriting Pi's default `edit`/`write` tools) or explicitly includes `edit` or `write`.
- **Personas** whose `tools:` list contains read-only tools plus `bash` (and neither `edit` nor `write`) do not trigger this warning.
- The warning is strictly informational in dry-run output and never blocks launch.

### Description-only worker tool schema trimming

- Shorten the tool-level and parameter-level `description` strings on `bootstrap_complete`, `bootstrap_read_input`, `bootstrap_verify`, and `bootstrap_request_direction` (plus shared result-field descriptions where verbose).
- Keep all parameter keys, TypeBox types, optional/required flags, enums, minimums/maximums, and runtime validation logic identical.
- Preserve every required glossary term and avoid every prohibited synonym checked by the documentation vocabulary test suite (for example, keeping `fan-out`, `join`, and `decision` in `bootstrap_complete` and `earlier node` in `bootstrap_read_input`, and avoiding `worker`, `subagent`, `step`, `stage`, `member`, `gate`, and `router`).

### Static execution contract and settle reminder

- Update the static execution contract emitted by the worker extension to:
  - Replace the two conflicting status lines with one explicit **Attempt status** rule: `success` means all required assignment criteria are met; `partial` means usable work was delivered but non-mandatory criteria remain unmet (a dependent requiring success will not start); `failure` means no usable result was produced or a mandatory criterion failed.
  - Clarify that if a tool error or blocker prevents completing the assignment and the **Agent** can still act, it must call `bootstrap_complete` with `partial` or `failure` accordingly (while unexpected termination is recorded externally).
  - Fix the `dependant` → `dependent` typo and use **Agent** rather than *worker* in the updated contract prose.
  - Keep the ADR 0005 prompt prefix order (`basePrompt` → static Bootstrap contract → **Persona** → shared run brief → node-static assignment) and byte-identical `systemPrompt` across loop attempts untouched.
- Update the settle reminder (`agent_before_settle`) to refer to reporting `partial` or `failure` as appropriate instead of `(or status: "failure" if you cannot finish)`.

### Documentation, README, and release notes

- Include a dedicated documentation update task covering:
  - **Bootstrap README**: update the `skills:` table and isolation summary (omitted `skills:` now defaults to `--no-skills`, `inherit_skills: true` / `isolation.inheritSkills: true` opts in), document `context_files: false` / `isolation.contextFiles: false` (`--no-context-files`), document the dry-run read-only write-tool warning, align prompt-contract prose with **Attempt status**, and add caller guidance to keep completion procedures in the contract, put only task-specific success/failure criteria in `sub_task`, and prefer **Command nodes** for deterministic commands or delays.
  - **Host launch reference**: update the Launch flags description so `--no-skills` (by default when `skills:` is omitted unless `inherit_skills: true`) and `--no-context-files` (when `context_files: false`) match the actual launcher arguments.
  - **Release notes**: add a new release-notes entry summarizing the omitted-`skills:` default change, opt-in `inherit_skills`, opt-out `context_files: false`, dry-run read-only write-tool warnings, description-only worker tool trimming, and clarified `partial`/`failure` execution contract.
  - **Factory version docs**: update the node-policy documentation if `context_files` or `inherit_skills` resolution changes what newly published definitions record.
  - **Automated doc verification**: extend documentation consistency tests so stale claims (such as "missing `skills:` keeps every skill") cannot regress.

## Testing Decisions

A good test verifies observable external behavior at the highest practical seam — launcher arguments, dry-run outputs, fail-closed planning errors, emitted `systemPrompt`/tool definitions, and real-Pi provider requests — without coupling to private helper internals.

Three existing seams cover the entire feature with no new test seams required:

1. **Planning, policy resolution, launcher generation, and dry-run warnings** (prior art: lifecycle unit/service tests using mocked Host execution):
   - Verify omitted `skills:` emits `--no-skills` in generated launchers and reports no advertised skills in dry-run preview.
   - Verify `inherit_skills` / `isolation.inheritSkills` precedence (`persona → project → global → false`), fail-closed rejection of duplicate/non-boolean values, fail-closed rejection of `skills:` + `inherit_skills: true` on the same **Persona**, and clean **Persona** `skills:` override over project/global `isolation.inheritSkills: true`.
   - Verify `context_files` / `isolation.contextFiles` default (`true`, no `--no-context-files`), opt-out (`false`, adds `--no-context-files`), precedence, and fail-closed validation.
   - Verify legacy `chain`/`team` `request_id` fingerprint preservation when overrides are unset and fingerprint differentiation when `inherit_skills` or `context_files` changes.
   - Verify dry-run warnings trigger for read-only **Agent** **Nodes** with omitted `tools:` or explicit `edit`/`write`, do not trigger for `bash`-only read-only **Personas**, and do not block launch.
2. **Worker prompt contract, settle reminder, and tool schema definitions** (prior art: worker hook tests and documentation vocabulary tests):
   - Verify `before_agent_start` emits the unified `success`/`partial`/`failure` rule, `dependent` spelling, alive-vs-terminated boundary, no contradictory `"If you cannot finish, call bootstrap_complete with status failure."` line, and intact ADR 0005 prefix order.
   - Verify `agent_before_settle` emits the aligned reminder wording.
   - Verify shortened descriptions on `bootstrap_complete`, `bootstrap_read_input`, `bootstrap_verify`, and `bootstrap_request_direction` reduce serialized character count while keeping parameter schemas identical and passing all glossary-vocabulary and documentation tests.
   - Verify documentation consistency tests assert the updated README, Host launch reference, release notes, and glossary alignment without stale omitted-`skills:` claims.
3. **Isolated real-Pi runtime verification** (prior art: runtime isolation and provider-request capture tests against the local fake provider):
   - Verify a **Persona** omitting `skills:` launched via `BootstrapService` sends no `<skills>` / `<available_skills>` block to the provider, while `inherit_skills: true` includes discovered ambient skills.
   - Verify a **Persona** setting `context_files: false` sends no `<project_context>` block even when `AGENTS.md` is present in the project directory, while default **Personas** still load `AGENTS.md`.

## Out of Scope

- Changing omitted `tools:` defaults on Bootstrap **Personas** (remains inherited to avoid breaking existing **Personas**).
- Stripping editing prose out of Pi's `basePrompt` per **Persona** (rejected to preserve ADR 0005's shared KV-cache prefix).
- Conditionally omitting `outputs`, `artifacts`, or `metrics` fields from `bootstrap_complete`'s parameter schema (rejected to avoid breaking ad-hoc assignments or reference artifacts).
- Pre-change published software-factory migration or compatibility shims (none exist in the target environment).
- Adding `context_files` or `inherit_skills` parameters to `bootstrap_generate`'s dispatcher tool schema.
- Changes to `subagent-widget` (which already defaults to `--no-skills` and read-only tools).

## Further Notes

- `GLOSSARY.md` (**Allowed skills** and **Attempt status**) and ADR 0008 (`docs/adr/0008-no-ambient-skills-by-default.md`) were already updated during `grill-with-docs` and verified against `docs.test.ts`.
- Keep existing baseline test behavior in mind during implementation: check any existing tests that deliberately test omitted `skills:` inheriting ambient skills (for example, legacy launcher/isolation tests) and update them to reflect the new default + `inherit_skills: true` opt-in.
