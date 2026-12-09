# 05: Viewer metrics endpoint and summary card

**What to build:** An operator using the web viewer sees a read-only metrics summary card for a factory, showing the same numbers as `/factory metrics`. It is served by a `GET`-only, identifier-only endpoint that uses the same shared projection, so the viewer and the command can never disagree. The card keeps speed and cost beside quality, with denominators, unavailable counts and "N settled, M with outcome". See the Surfaces decisions in the [P2 spec](../../factory-alignment/spec-p2.md).

**Blocked by:** 04 (`/factory outcome` and quality coverage in the report).

**Status:** ready-for-agent

- [ ] `GET /api/factories/:id/metrics` returns the shared projection's data; any other method returns `405`. The endpoint accepts identifiers only and no free-form input.
- [ ] The viewer renders a read-only summary card from that endpoint with store-only metrics, run-evidence metrics, the token and cache ledger and outcome coverage.
- [ ] The card never shows speed or cost without the quality numbers beside them, and never shows a rate without its denominator and unavailable count; "evidence unavailable" appears instead of a number when no run can contribute.
- [ ] The viewer path performs no writes and calls no repair-capable status path, and the card has no controls that change a run.
- [ ] The viewer does not carry a separate computation of any metric.
- [ ] Zero added dispatcher schema bytes.
- [ ] Tests at the viewer HTTP seam: `GET` returns data matching the command's JSON; `POST`, `PUT`, `PATCH` and `DELETE` return `405`; a non-identifier input is rejected; the asset test covers the card.
- [ ] Behavior described in `docs/factory-web-viewer.md`, `bootstrap/README.md` and `bootstrap/HOST.md` is updated where this ticket changes it, and stale claims are removed.
