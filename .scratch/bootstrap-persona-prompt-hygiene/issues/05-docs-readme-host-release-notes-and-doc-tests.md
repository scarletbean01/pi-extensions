# 05: Update Bootstrap README, Host reference, release notes, and doc tests

**What to build:** Sync all Bootstrap user-facing and operational documentation with the shipped prompt-hygiene and execution-contract changes — updating the Bootstrap README, Host launch reference, release notes, affected factory-version node-policy docs, and automated documentation consistency tests so no stale claims remain.

**Blocked by:** 01: Default omitted `skills:` to `--no-skills` with `inherit_skills` opt-in; 02: Opt-out project context files (`context_files: false` / `--no-context-files`); 03: Dry-run planning warning for read-only nodes with write tools; 04: Clarify execution contract `Attempt status` and trim worker tool descriptions

**Status:** ready-for-agent

- [ ] Bootstrap README updates the `skills:` table and isolation summary to reflect that omitting `skills:` defaults to `--no-skills` and that `inherit_skills: true` / `isolation.inheritSkills: true` opts into ambient **Skills**.
- [ ] Bootstrap README documents `context_files: false` / `isolation.contextFiles: false` (`--no-context-files`), the dry-run read-only write-tool warning, the updated **Attempt status** execution contract, and caller guidance to keep completion procedures in the contract, put only task-specific success/failure criteria in `sub_task`, and prefer **Command nodes** for deterministic commands or delays.
- [ ] The Host launch reference updates its Pi launch flags description to reflect `--no-skills` by default (when `skills:` is omitted unless `inherit_skills: true`) and `--no-context-files` when `context_files: false`.
- [ ] Release notes include a new entry summarizing the omitted-`skills:` default change, opt-in `inherit_skills`, opt-out `context_files: false`, dry-run read-only write-tool warnings, description-only worker tool trimming, and clarified `partial`/`failure` execution contract.
- [ ] Factory version node-policy documentation reflects newly recorded `skills` default and `context_files` modes where applicable.
- [ ] Automated documentation consistency tests guard against stale omitted-`skills:` claims (such as claiming a missing `skills:` field keeps every skill) and the full relevant test suite passes.
