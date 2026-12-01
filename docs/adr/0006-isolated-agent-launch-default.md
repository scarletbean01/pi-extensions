# Isolated Pi launch by default for new runs and factory definition versions

Bootstrap agents previously launched Pi without `--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, or `--no-skills`, causing every agent to discover ambient global/project extensions, MCP servers, and skills at startup. That slowed readiness, risked leaking unrelated extension tools when a persona omitted `tools:`, and diverged from `subagent-widget`'s lean child launch.

Newly planned runs and newly published factory definition versions default to isolated agent launches (`--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, plus `--no-skills` when allowed skills are empty), loading only Coms, `worker.ts`, and extensions explicitly declared by the persona. Personas and `bootstrap.json` (`isolation: { inheritExtensions, inheritMcp }`) offer an explicit opt-in escape hatch, and new factory definition versions record the resolved policy in `node_policies` (`extensions: "isolated" | "inherit"`, `mcp: "disabled" | "inherit"`).

## Considered options

- **Keep ambient extension and MCP inheritance as the default and make isolation opt-in.** Rejected: leaves most new graph runs paying startup and tool-hygiene overhead unless every persona opts in.
- **Force isolation retroactively on already-published factory definition versions.** Rejected: existing bound versions explicitly record ambient extension inheritance (`docs/factory-versions.md`) and must keep their bound behavior unchanged.

## Consequences

- Pre-change bound factory definition versions automatically keep `"inherit"` semantics; newly published versions record their isolation policy explicitly.
- Standalone legacy `chain` and `team` plans keep their existing fingerprints when isolation settings are not explicitly overridden.
