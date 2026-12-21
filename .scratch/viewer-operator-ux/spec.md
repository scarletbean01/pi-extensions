# Factory web viewer: an operator-first interface (Overview, Attention items, Stats, plain labels)

Status: ready-for-agent (prepared 2026-12-21 from a grill-with-docs session; 14 decisions, all accepted as recommended). Build order: a throwaway Overview prototype first (kept as a primary source on a `prototype/viewer-overview` branch), then the six tickets listed under Further Notes. Vocabulary follows `GLOSSARY.md`, including the new term **Attention item** and the narrowed **Outstanding attention** (software factory, **Run graph**, **Node**, **Attempt**, **Attempt output**, **Direction request**, **Constraint proposal**, **Deleted factory**, **Outcome record**). Architecture follows ADR 0001: the viewer observes and never drives. The Factory Web Viewer's read-only, loopback-only, strict-CSP and privacy contracts are unchanged.

## Problem Statement

The Factory Web Viewer is built to prove evidence, not to be read. Selecting a factory lands on a Live Graph whose first screen is a grid of identifiers and evidence flags (bound version, run identity, checked-at, execution settlement, capacity release), and nothing that says plainly how far the run has got. There are eight tabs, some of which are lookups (Receipts) or two halves of one job (Requests and Proposals). Metrics is a set of tables with a 17-value unavailable-reason vocabulary, a banner about matching a CLI, and no pictures. The factories page is a bare list of names. As an operator I want to know four things at a glance: is it working, what is it doing, does it need me, and what did it produce. Today I have to read past meta information to answer any of them, and statistics, progress and problems are the hardest things to find.

## Solution

Design the viewer for the operator and keep every piece of evidence one click away.

- **Overview** becomes the default tab for a selected factory: a plain-language status line, a progress bar with elapsed time, the queue state, recent results and a list of **Attention items**.
- The eight tabs become five: **Overview**, **Graph**, **Work** (Queue with Receipts folded into each row), **Needs you** (Requests and Proposals together) and **Stats** (Metrics). **Inspect** remains reachable as a secondary "Definition" link. Old `?view=` URLs keep working by redirecting to their new homes.
- **Stats** leads with four headline tiles and three small inline charts (cycle time per input over time, outcomes, token split). A metric with no data reads "No data yet", never zero. The tables, unavailable reasons and CLI-match banner move to a collapsed "Evidence" section.
- The **Graph** tab's selected-node panel leads with status, the one-line summary of its Attempt output, duration and model or harness, then the full report. Causes, exit codes, signals, policies and lineage go under "Details". Nodes show durations and there is a status legend.
- The **Factories** page becomes a card per factory (state, one-line status, queue depth, attention count), and sidebar rows get a status dot.
- Everywhere, evidence and identifier fields collapse under "Details" and open on their own only when they signal a problem. Wording is plain, supplied by one label table, with the glossary term as a hint.

The viewer stays read-only: Attention items carry a copyable command hint, never a button.

## User Stories

1. As an operator, I want selecting a factory to open an Overview, so that I see status and progress before any identifiers.
2. As an operator, I want a one-line status in plain words (for example "Running, step 3 of 7: reviewer"), so that I know what is happening without decoding states.
3. As an operator, I want a progress bar showing nodes finished out of the nodes in the run's graph, so that I can see how far along the run is.
4. As an operator, I want skipped (dead-path) nodes to count as finished, so that the bar can reach full.
5. As an operator, I want the progress bar never to move backwards when a review loop re-runs a node, so that the display does not look like it is failing.
6. As an operator, I want a re-run node to show a "revision N" chip, so that I can see a loop is working without the bar regressing.
7. As an operator, I want child expansions rolled up into their parent's subtree count, so that a parent node does not look finished while its children run.
8. As an operator, I want elapsed time shown from the run's start (or its first node's start), so that I know how long it has been going.
9. As an operator, I want the Overview to show how many inputs are queued and what is at the head of the queue, so that I know what is waiting.
10. As an operator, I want the last few results on the Overview, so that I see what the factory just produced.
11. As an operator, I want a list of Attention items on the Overview, so that I see everything that needs me in one place.
12. As an operator, I want a blocked queue head shown as an Attention item, so that I know why nothing is launching.
13. As an operator, I want a pending Direction request or exhaustion request shown as an Attention item marked "waiting for you", so that I do not leave a run stuck.
14. As an operator, I want a Constraint proposal awaiting review shown as an Attention item, so that I remember to review it.
15. As an operator, I want a failed or partial attempt shown as an Attention item, so that I notice failures I did not watch.
16. As an operator, I want evidence the viewer cannot confirm shown as an Attention item in plain words, so that I am warned instead of misled.
17. As an operator, I want each Attention item to give a headline, the reason and who must act, so that I can decide what to do.
18. As an operator, I want items that need a person listed before failures and notices, so that the most urgent thing is first.
19. As an operator, I want each Attention item to carry a copyable Pi command hint (or a plain pointer to the managing Pi session where no single command exists), so that I know how to act.
20. As an operator, I want no buttons that act on anything, so that the viewer remains read-only.
21. As an operator, I want Attention items to link to the Work or Needs you tab entry they refer to, so that I can see the detail.
22. As an operator, I want an empty attention list to say plainly that nothing needs me, so that silence is not ambiguous.
23. As an operator, I want five tabs instead of eight, so that I can find things without reading every label.
24. As an operator, I want Receipts reachable from each Work row, so that I do not have to look up a reference by hand.
25. As an operator, I want Requests and Proposals together under "Needs you", so that everything waiting on me is one tab.
26. As an operator, I want a "Definition" link to the old Inspect content, so that I can still read versions and node definitions.
27. As an operator with bookmarks or pasted links, I want old `?view=` URLs to redirect to the new tab, so that existing links keep working.
28. As an operator, I want identifiers and evidence fields (bound and current version, run identity, checked-at, settlement, capacity release, reconciliation, "not a run report" notes) collapsed under "Details", so that they do not crowd the page.
29. As an operator, I want "Details" to open by itself when evidence is damaged, uncertain or unavailable, so that a real problem is not hidden.
30. As an operator, I want plain labels (for example "Running v3" for the bound version, "Finished cleanly" for a clean settlement), so that I do not need the glossary to read the page.
31. As an operator, I want the exact glossary term in a hint or in Details, so that I can still map a label to the docs and Pi output.
32. As an operator, I want a bound version that differs from the current version called out in plain words, so that I notice a run on an older definition.
33. As an operator, I want Stats to open with four headline tiles (runs settled, first-pass approval, typical cycle time, outcomes), so that I see how the factory is doing.
34. As an operator, I want a chart of cycle time per input over time, so that I can see whether it is getting faster or slower.
35. As an operator, I want an outcome chart (merged, reverted, abandoned, escaped-defect, unrecorded), so that I can see how settled work turned out.
36. As an operator, I want a token chart split into input, cache and output, so that I can see usage at a glance.
37. As an operator, I want a metric with no usable data to read "No data yet", never zero, so that I do not read absence as good news.
38. As an operator, I want withheld speed and token figures explained plainly, so that a missing chart is understood.
39. As an operator, I want the metric tables, unavailable reasons, ledger and the CLI-match note kept under a collapsed "Evidence" section, so that audit detail is still there.
40. As an operator, I want the charts to be readable without colour alone and in both light and dark, so that they are accessible.
41. As an operator, I want a selected node to show its status, a one-line summary of its Attempt output, its duration and its model or harness first, so that I get the answer before the detail.
42. As an operator, I want causes, exit codes, signals, policies and lineage ids under "Details" in the node panel, so that the panel is short by default.
43. As an operator, I want each graph node to show how long it ran, so that I can spot slow steps.
44. As an operator, I want a legend for node status colours and symbols, so that I can read the graph without guessing.
45. As an operator, I want the factories page to show a card per factory with state, one-line status, queue depth and attention count, so that I can see all my factories at once.
46. As an operator, I want a status dot on each sidebar factory row, so that I can see which factory needs me from any tab.
47. As an operator, I want the factory cards and sidebar dots to refresh while the page is visible, so that they do not go stale.
48. As an operator viewing a Deleted factory, I want the Overview to say it was permanently retired, show no progress, and keep its retained evidence readable, so that I am not misled about its state.
49. As an operator, I want a Stale or Uncertain snapshot shown on the Overview exactly as it is today (retained last-good snapshot with a Stale banner; an Uncertain banner for storage or evidence problems), so that the distinction is preserved.
50. As an operator, I want pan, zoom, node selection, open disclosures and keyboard focus to survive a live refresh on every tab, so that reading is not interrupted.
51. As a keyboard-only user, I want every new control (tabs, Details disclosures, copy-command buttons, cards) reachable and operable by keyboard, so that I do not need a mouse.
52. As a screen-reader user, I want real headings, native disclosures and polite announcements for meaningful state changes, so that I can navigate by structure.
53. As a user on a phone, I want the Overview, Stats and cards usable at 390px with no sideways page scroll, so that I can check a factory away from my desk.
54. As a security-conscious operator, I want the new fields and views to stay inside the existing privacy projection (no raw prompts, briefs, tokens, endpoint paths, worker configuration, artifact paths or absolute paths), so that a friendlier viewer does not expose more.
55. As a security-conscious operator, I want the viewer to remain loopback-only and read-only with a strict CSP and no external requests, so that the redesign does not widen the attack surface.
56. As a maintainer, I want new API fields to be additive, so that existing consumers and `/factory` output do not break.
57. As a maintainer, I want one label table that every view uses, so that wording is consistent and the exact strings the tests assert remain available.
58. As a maintainer, I want the new section styling to use the Materialize components already vendored, so that the viewer keeps one visual language and the custom-selector guard keeps passing.
59. As a maintainer, I want the viewer guide, glossary, ADR cross-references and acceptance checklist updated with each change, so that the docs never describe a viewer that no longer exists.

## Implementation Decisions

- **Audience.** The first screen of every view serves the operator who submits inputs. The auditor's evidence is preserved in full but is never what a view opens with.
- **Progressive disclosure.** Meta information is moved, not removed. Each view and card has a collapsed native "Details" (or "Evidence") disclosure. It opens automatically only when evidence is damaged, uncertain or unavailable, or when a bound version differs from the current version. The privacy and evidence guarantees, typed absences and exact test-asserted strings are unchanged and stay available inside Details.
- **Overview content.** One Overview per selected factory, driven by the existing live snapshot plus the attention and queue summaries already computed for Inspect and Queue. It holds the status line, progress bar, elapsed time, queue depth and head, recent results and the Attention list. It polls on the same visible-page 2-second cadence Live Graph uses today, and patches in place.
- **Progress.** Progress is nodes finished divided by the nodes of the run's bound-version graph. Skipped nodes count as finished. The bar is monotonic: a node re-run by a review loop adds a "revision N" chip and does not reduce progress. Child expansions roll up into the parent's Subtree count. Elapsed time runs from the run's start, falling back to the first node's recorded start, and stops at the run's end. No new data is needed; nodes already record start and end times.
- **Attention items.** A new concept in the glossary: one thing that needs the operator's eyes or a decision. **Outstanding attention** is now the Attention items still open after settlement. Sources are a blocked queue head, a pending Direction request or exhaustion request, a Constraint proposal awaiting review, a failed or partial attempt, and uncertain evidence. Each carries a plain headline, the reason, who must act and a link to its detail. Order is "needs a person" first, then failures, then notices. The command hint is a copyable text snippet naming the Pi surface; the exact command text must be verified against the factory command docs, and where no single command exists the hint says to respond in the managing Pi session. No control acts on anything.
- **Tabs.** Five tabs: Overview, Graph, Work, Needs you and Stats, plus a secondary "Definition" link for the current Inspect content. Receipts content appears inside each Work row's expandable detail (the lookup-by-reference route continues to exist for deep links). Requests and Proposals appear as two sections of Needs you. Every existing `?view=` value (`live`, `inspect`, `queue`, `receipts`, `requests`, `proposals`, `metrics`, `factories`) redirects client-side to its new home with its other parameters preserved, so saved URLs keep working. The HTTP API routes themselves do not change.
- **Stats.** Four headline tiles (runs settled, first-pass approval, typical cycle time, outcomes) and three inline-SVG charts: cycle time per input over time, outcomes, and token split. Charts are drawn by the page's own script (no library, no inline script, strict CSP unchanged), follow the dataviz palette and accessibility rules, and carry text alternatives and a data table in Evidence. A metric with no usable sample reads "No data yet", never zero, and withheld figures are explained plainly. The unavailable-reason table, ledger tables and the CLI-match note live under the collapsed Evidence section. If the existing metrics payload lacks per-input series for the cycle-time or outcome charts, the endpoint gains additive fields inside the existing privacy projection, which keeps its shared source with `/factory metrics --json`.
- **Graph panel.** The selected-node panel leads with status, the one-line Attempt output summary, duration and model or harness, then the full Attempt output. Causes, exit code, signal, policies and lineage ids move under Details. Node durations are drawn on the graph and a status legend is added. In-place patching rules (pan, zoom, selection, open disclosures and focus preserved across a poll) are unchanged.
- **Factories page and sidebar.** `GET /api/factories` gains an additive `summary` object per factory (state, one-line status, queue depth, attention count), computed read-only from the same sources as the Overview. The page renders a card per factory; sidebar rows show a status dot. While the page is visible, the list and sidebar refresh on a poll. Deleted and damaged entries keep their existing sections and wording, and a damaged entry shows "evidence unavailable" instead of a summary.
- **Labels.** One label table in the page assets maps each internal term to `{ label, hint, glossaryTerm }`. Every view takes display wording from it. Sentences tests currently assert (for example the receipt "not a run report" note) stay verbatim in Details. Labels follow the glossary; the glossary does not gain UI wording.
- **Deleted and uncertain factories.** A Deleted factory's Overview says it was permanently retired, shows no progress or head, and keeps retained evidence reachable. A Stale overlay (client refresh failure) and an Uncertain snapshot (server-side evidence state) keep their present, distinct treatment, on the Overview as elsewhere.
- **Fixed constraints.** Read-only and loopback-only; strict CSP with no external requests; vendored Materialize with no Materialize JavaScript; plain JavaScript with no build step or framework; in-place patching; existing accessibility behaviour (skip link, drawer inert handling, focus trapping, polite announcer, native disclosures); no new custom CSS selector outside the categories the Materialize guard test allows. API changes are additive only.
- **Documentation.** The viewer guide's views table, navigation, state model, polling and acceptance checklist are rewritten with each ticket. `GLOSSARY.md` already carries **Attention item** and the narrowed **Outstanding attention**. No ADR is needed: nothing here is hard to reverse.

## Testing Decisions

- **What a good test is.** Assert what the viewer serves: HTTP responses, and the DOM the served scripts produce in the existing harness. Do not assert on helper structure or on the label table directly; assert the rendered wording.
- **Seam 1: the viewer's HTTP snapshot API with seeded fixtures.** Covers the additive `summary` on the factories list, any additive metrics series, attention and timing data the Overview consumes, damaged and deleted factories, and unchanged behaviour of every existing field. Every endpoint keeps its whole-body sentinel scans for raw prompts, briefs, tokens, endpoint paths, worker configuration, artifact paths and absolute paths. Prior art: the live, queue, requests-proposals, metrics, steering and output viewer tests.
- **Seam 2: the served assets and the DOM harness.** Covers everything the user sees: Overview status line, progress (monotonic, revision chip, skipped nodes, subtree rollup), elapsed time, attention ordering and wording, command hints and their copy control, empty states; five-tab navigation, Work row expansion with receipts, Needs you sections, Definition link and every old-URL redirect with parameters preserved; Details opening by itself on problem evidence and staying closed otherwise; plain wording with the exact legacy strings present in Details; Stats tiles, charts (text alternatives, "No data yet", never zero), Evidence section; Graph panel ordering, node durations and legend; factory cards and sidebar dots; Deleted, Stale and Uncertain treatments; and that pan, zoom, selection, open disclosures and focus survive a poll. Prior art: the Materialize guard test and its DOM harness, the served-app wiring test, the asset hygiene test and the in-place patching (Scenario 5) test.
- **Existing tests change deliberately.** Many viewer tests assert current labels, tab names and structure. Each ticket updates the tests it invalidates in the same change, and the Materialize guard keeps rejecting any new custom selector outside its allowlist.
- **Leak tests.** New fields are asserted present and bounded with non-private sentinels; everything that must stay private keeps its sentinel scans on every endpoint.
- **Manual acceptance (browser).** Against the manual fixture extended with a running, a blocked, an idle and a Deleted factory: read the Overview, Work, Needs you, Stats and Graph at 1280px and 390px with no horizontal page scroll; keyboard-only use of tabs, Details and copy buttons; no CSP errors or external requests; contrast of every text and chart pair in light and dark; a run progressing during a poll without disturbing pan, zoom, selection, open sections or focus. No browser is installed on the development machine, so each item stays recorded as "not yet run" in the viewer guide until someone runs it. Record only what was actually run.

## Out of Scope

- Any control that acts: responding to requests, confirming proposals, retrying, redelivering, resuming, discarding or editing. The viewer stays read-only.
- Session transcripts, terminal capture, logs and live streaming of a running attempt.
- A historical run browser, run-to-run comparison or cross-factory aggregate dashboards.
- Currency cost, price tables and any derived money figure.
- Changing the Pi-side `/factory` commands or their output, or the data recorded by the factory store, beyond additive read-only fields already recorded.
- A JavaScript framework, build step, charting library, new CSS framework, or any external network request.
- Authentication, remote access or non-loopback binding.
- Renaming internal API fields or the glossary's domain terms to match the new labels.

## Further Notes

- **Prototype first.** Build a throwaway static Overview (one running, one blocked, one idle factory) from fixture data on a `prototype/viewer-overview` branch and review it with the owner. The answer folds into ticket 2; the prototype stays as a primary source and is pointed at from that ticket.
- **Ticket order (tracer bullets).**
  1. Label table and Details disclosure.
  2. Overview and Attention items (includes progress and elapsed time).
  3. Tab consolidation and URL redirects.
  4. Stats tiles and charts.
  5. Graph panel and node durations.
  6. Factory cards and sidebar status (additive `summary`).
- **Sequencing risk.** All tickets touch the same client script, stylesheet, viewer guide and many tests; build them serially on one integration branch, not in parallel.
- **Name check.** The Overview's list is called "Attention" and its items "Attention items". The glossary's **Outstanding attention** is the subset still open after settlement; keep the two terms distinct in UI text and docs.
- **Related prior work.** `.scratch/factory-web-viewer/` (the viewer), `.scratch/viewer-agent-output/` (Attempt output), `.scratch/viewer-materialize-components/` (component and guard rules), and `.scratch/graph-evolution/issues/09-define-hierarchical-graph-rendering-and-viewer-ux.md` (hierarchical Subtree rendering, which this spec's progress rollup must stay consistent with).
