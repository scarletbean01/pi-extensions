# 04: Unify Command and Delegate node failure summaries

Spec: `../spec.md` (story 5)

**What to build:** **Command nodes** and **Delegate nodes** produce the same normalized failing-node summary as Pi **Agents**, so operators see real command error excerpts and delegate failure responses in `pi-factory status <factory>`, viewer node output, `bootstrap_status`, and `bootstrap_report`.

**Blocked by:** 03 (Mount latest settled runs in viewer and `pi-factory status`)

**Status:** ready-for-agent

- [ ] A single shared failing-node summary extractor projects bounded, scrubbed failure summaries uniformly across Pi **Agents** (**Attempt output** or **Failure trace**), **Command nodes** (`spawn_error`, `termination_error`, `stderr_excerpt`), and **Delegate nodes** (bounded failure response/detail extracted from saved delegate transcript/evidence alongside `error_class`)
- [ ] `pi-factory status <factory>`, viewer node output, `bootstrap_status`, and `bootstrap_report` use the shared extractor so failed **Command nodes** and **Delegate nodes** display concrete failure reasons rather than generic metadata
- [ ] All extracted text passes through operator text sanitization and blocked-path/artifact redaction before leaving the reader boundary
- [ ] Covered via the Factory CLI + Viewer HTTP/SPA seam for failed **Command nodes** and **Delegate nodes** (both active and settled)
