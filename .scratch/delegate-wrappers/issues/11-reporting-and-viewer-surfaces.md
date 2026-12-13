# 11: Reporting and viewer surfaces for delegates

**What to build:** Reports, the status tool, the widget and the read-only viewer treat a delegate as a normal node and surface what is specific to it: harness and posture, a transcript reference, normalized usage (so cache-hit share and tokens compare with Pi agents), and the unbounded-external-effects flag for bypass. No new controls are added. See Reporting and surfaces in the [spec](../../graph-evolution/spec-delegate-wrappers.md) and [docs/factory-web-viewer.md](../../../docs/factory-web-viewer.md).

**Blocked by:** 03, 06

**Status:** ready-for-agent

- [ ] The report entry for a delegate shows harness, CLI version, posture, error class, transcript reference with digest, and normalized usage; unknown usage fields render as unavailable, never zero.
- [ ] A bypassed delegate is flagged as having unbounded external effects in reports and in the viewer.
- [ ] The widget and status tool show a delegate as a normal node without a special-purpose screen; transcript is reachable through existing read-only surfaces.
- [ ] The viewer adds no mutating controls; the existing read-only guard and web-viewer tests still pass.
- [ ] Runs without delegates render exactly as before; older manifests load unchanged.
- [ ] Tests: report output for a successful, failed and bypassed delegate; viewer inspect output for a delegate.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-web-viewer.md` is updated where this ticket changes it, and stale claims are removed.
