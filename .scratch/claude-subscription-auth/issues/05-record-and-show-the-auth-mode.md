# 05: Record and show the Auth mode

**What to build:** An operator can see which account each Claude node billed without opening a transcript: the Auth mode is part of delegate evidence and appears in the run report and the factory viewer. See the [spec](../spec.md) (Implementation Decisions: Evidence and reporting; User Stories 23-25).

**Blocked by:** 02

**Status:** done

- [x] Delegate evidence records the Auth mode, and the cloud provider (Bedrock, Vertex or Foundry) when one is active, in a backward-compatible way.
- [x] Older evidence without the field is read and displayed as `api_key`.
- [x] The run report shows the Auth mode next to the permission posture, and a node on a cloud provider shows that provider rather than a bare `api_key`.
- [x] The factory viewer shows the same, following the existing posture display.
- [x] Token telemetry and the rest of the evidence payload are unchanged.
- [x] Tests cover evidence recording under each Auth mode and the provider case, report and viewer rendering, and reading old evidence.

## Notes

- **Evidence shape:** `DelegateEvidence` gained optional `auth` (`subscription` | `api_key`) and `provider` (`bedrock` | `vertex` | `foundry`); additive v1, no version bump. The Claude adapter always records the *resolved* mode (`delegate.auth ?? "api_key"` today; after ticket 04 materializes the default the config value is used as is). `provider` is recorded only for `api_key` and is read from the invocation environment actually handed to the process, so a subscription node (provider switches scrubbed) never reports one. `checkDelegateEvidence` rejects unknown `auth`/`provider` values and a provider on a subscription record; records without the fields stay valid. Other harnesses record neither field.
- **Seam change:** `NodeRunnerAdapter.openEventStream(config, invocation?)` takes the built invocation as an optional second argument (node-runner passes it) so the stream can see the real environment. Other adapters ignore it.
- **Display:** `delegateEvidenceAuth` / `delegateAuthLabel` in `delegate-evidence.ts`: Claude evidence without the field reads as `api_key`; other harnesses show no Auth mode. Run report/digest/status: `posture=...; auth=subscription|api_key|api_key via <provider>`. Viewer attempt output projects `auth` (resolved) and `provider`, the client shows an "Auth mode" row after "Permission posture". Node-level surfaces (viewer inspect `delegate.auth`, node fact `auth=...`, `node_policies`, Pi footer line) show the *configured* mode for Claude nodes, with a definition lacking the setting resolved to `api_key`; provider is a runtime fact and is not shown there.
- TDD note: the provider e2e test through the real node-runner was green on first run (the wiring was written with the adapter slice); the adapter-level provider test was red first.
