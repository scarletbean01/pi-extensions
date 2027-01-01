# 03: Mount latest settled runs in viewer and `pi-factory status`

Spec: `../spec.md` (stories 4, 7–9, 11, 12, 18)

**What to build:** Once a **Software factory** **Run** settles or is cleared (and no newer **Run** or unreleased **Launch attempt** supersedes it), the viewer and `pi-factory status <factory>` mount that run from its retained session directory so operators can inspect the full graph, **Attempt outputs** (including `failure` and `partial` `bootstrap_complete` results), and **Failure traces** after settlement.

**Blocked by:** 01 (Capture and surface Failure trace for uncompleted Pi Agents)

**Status:** ready-for-agent

- [ ] Viewer live snapshot and node output endpoints mount the latest settled or cleared **Run**'s graph and per-attempt node outputs for any **Run outcome** when no newer run is active, keeping `state: "ended"` and **Settlement** metadata intact
- [ ] When the settled **Run**'s retained session directory is missing or marked removed, viewer endpoints keep `state: "ended"` and degrade graph/output evidence cleanly to `"unavailable"` without crashing
- [ ] `pi-factory status <factory>` keeps succeeded settled **Runs** compact (hiding the graph and nodes unless `--verbose` is passed)
- [ ] For non-succeeded settled or active **Runs** (`failed`, `blocked`, `partial`, `needs_attention`), `pi-factory status <factory>` renders failing and blocked **Nodes** with their **Attempt output** (`summary`/`detail`) or **Failure trace**, showing concise excerpts by default and full bounded text under `--verbose`, with `--json` gaining fields additively
- [ ] Viewer documentation reflects mounting the latest settled **Run** from its retained session directory
- [ ] Covered via the Factory CLI + Viewer HTTP/SPA seam across `status` (default, `--verbose`, `--json`), `/live`, `/output`, and removed-session-directory cases
