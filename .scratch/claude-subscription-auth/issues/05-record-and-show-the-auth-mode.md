# 05: Record and show the Auth mode

**What to build:** An operator can see which account each Claude node billed without opening a transcript: the Auth mode is part of delegate evidence and appears in the run report and the factory viewer. See the [spec](../spec.md) (Implementation Decisions: Evidence and reporting; User Stories 23-25).

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] Delegate evidence records the Auth mode, and the cloud provider (Bedrock, Vertex or Foundry) when one is active, in a backward-compatible way.
- [ ] Older evidence without the field is read and displayed as `api_key`.
- [ ] The run report shows the Auth mode next to the permission posture, and a node on a cloud provider shows that provider rather than a bare `api_key`.
- [ ] The factory viewer shows the same, following the existing posture display.
- [ ] Token telemetry and the rest of the evidence payload are unchanged.
- [ ] Tests cover evidence recording under each Auth mode and the provider case, report and viewer rendering, and reading old evidence.
