# Performance improvements

Analysis of `bootstrap/` and `factory/`, 2026-12-30, at commit `74e38c0`. PERF-1, PERF-2 and PERF-3 were implemented on 2026-12-30 (see their **Outcome** parts); the rest is not implemented. The descriptions, measurements and line numbers below describe the code before that change. Area IDs (B9, F1, ...) refer to [INDEX.md](INDEX.md). Line numbers are from that commit.

## Summary

The main problem is that status polling re-scans the whole checkout once an agent has recorded a check. The scan is synchronous and runs in the Pi process, so the UI freezes for as long as it takes. PERF-1 and PERF-2 are small changes that remove most of that cost.

After the change, a background poll takes 7 ms at 12,000 files and 14 ms at 30,000, with or without a recorded check.

| ID | Improvement | Area | Measured cost today | Effect of the fix | Size | Priority |
| --- | --- | --- | --- | --- | --- | --- |
| [PERF-1](#perf-1-status-polls-re-scan-the-checkout) | **Done.** Stop evaluating check evidence on background polls | B10, B9 | 361 ms per poll at 12,000 files | 7 ms (prototype) | Small | 1 |
| [PERF-2](#perf-2-file-hash-cache-stops-working-above-10000-files) | **Done.** Raise the file-hash cache limit | B9 | Every file re-read above 10,000 files | 361 → 145 ms per poll (prototype) | Small | 2 |
| [PERF-3](#perf-3-live-risk-lane-assessment-also-scans-on-polls) | **Done.** Avoid live risk-lane scans on polls | B10, B7 | Not measured | Not measured | Medium | 3 |
| [PERF-4](#perf-4-checks-and-attempts-hash-the-checkout-repeatedly) | Reuse hashes across checks and attempts | B3, B5, B9 | About 830 ms added per check at 12,000 files | Not measured | Medium | 4 |
| [PERF-5](#perf-5-check-records-store-full-file-lists-and-keep-growing) | Store smaller check records | B9 | About 5 MB per check run at 12,000 files | Not measured | Medium | 5 |
| [PERF-6](#perf-6-factory-inspection-re-reads-every-finished-run) | Cache node counts of finished factory runs | F1, F3 | 0.17 ms per finished run, on every inspection | Not measured | Medium | 6 |
| [PERF-7](#perf-7-waiting-command-nodes-poll-every-50-ms) | Poll less often in waiting command nodes | B5 | About 1% CPU per waiting node | Not measured | Small | 7 |
| [PERF-8](#perf-8-a-few-tests-dominate-the-suite) | Shorten the slowest tests | B11 | 141 s for the suite | Not measured | Medium | 8 |

## How this was measured

- **Machine:** AMD Ryzen 7 5700X3D (16 logical CPUs), Node v26.15.0.
- **Checkouts:** generated trees of 4 KB files on tmpfs (storage in memory). First reads from a real disk could be slower.
- **Method:** benchmark scripts drove the real service and worker code through the repo's test fixtures, and counted filesystem calls.
- **Prototypes:** the PERF-1 and PERF-2 fixes were tried separately on scratch copies of the source. The two were not measured together.
- **Not covered:** the typecheck, runtime and live suites were not run. Items marked "not measured" come from reading the code.

## PERF-1: Status polls re-scan the checkout

**Where:** [`bootstrap/observation.ts:2073-2102`](bootstrap/observation.ts), with snapshot options at line 1436.

### What happens

For each agent with a verification record, `observeStatus` calls `evaluateNodeVerification`. Agents with required checks but no record of their own go through `verifyEvidence`. To decide whether a check is still current, both:

1. read and validate the whole verification record;
2. snapshot the checkout, which walks the tree twice and hashes files that are not in the cache;
3. compare the result with the snapshot stored in the record.

Snapshots are shared between agents within one status call, but not between calls. Every poll therefore pays again:

| Poller | Interval | Location |
| --- | --- | --- |
| Run widget | 2 s | [`bootstrap/graph-widget.ts:244`](bootstrap/graph-widget.ts) |
| Waiting for a run (`waitForStatus`) | 1 s | [`bootstrap/repair-cleanup.ts:878`](bootstrap/repair-cleanup.ts) |
| Factory scheduler | 3 s | [`bootstrap.ts:756`](bootstrap.ts) |

A factory tick on a released run scans twice, because `inspect` calls both `readPassiveStatus` and `settlementObservations` ([`factory/inspection.ts:884`](factory/inspection.ts) and line 1073), and each one is a full status observation.

The only production readers found for the results, `agent.verification` and `agent.evidence`, are in the status text ([`bootstrap/reporting.ts:257`](bootstrap/reporting.ts) and line 263). The pollers compute them and do not use them.

### Measurements

One status poll of a two-node graph:

| Files | Before any check | After one check | PERF-2 prototype | PERF-1 prototype |
| --- | --- | --- | --- | --- |
| 5,000 | 4 ms | 59 ms | - | - |
| 12,000 | 7 ms | 361 ms | 145 ms | 7 ms |
| 30,000 | 15 ms | 977 ms | 355 ms | 14 ms |

One factory scheduler tick:

| Files | Before any check | After one check | PERF-2 prototype | PERF-1 prototype |
| --- | --- | --- | --- | --- |
| 5,000 | 14 ms | about 130 ms | - | - |
| 12,000 | 20 ms | about 780 ms | about 280 ms | about 20 ms |

At 12,000 files the tick opened 24,034 files, which matches two full scans.

### Proposed change

Add an option to status observation that says whether to evaluate evidence. Turn it on when the status text is produced for a user or agent, and off for the widget, the wait loop, the scheduler and settlement.

### What must stay the same

- **Unreadable records are still reported.** Today a bad record adds an "unusable verification record" entry to `workerErrors`. Pollers must keep doing that. The prototype skipped it, so the real saving will be slightly smaller. Validating a record again only when its file changes would keep this cheap.
- **Skipped is not "missing".** The prototype reported evidence as `missing` when it was not evaluated. The real change should leave the fields out, or mark them as not evaluated.
- **Enforcement is unchanged.** Checks that gate completion or admission (`worker.ts:3393`, `node-admission.ts:426`, `contracts.ts:1438`, `node-runner-command.ts:289`) must still take a fresh snapshot.
- **The final result of a wait** should still include evidence if it is shown as status text.

### Tests to add

- Background polling opens no checkout files after a check is recorded.
- `bootstrap_status` still shows `current`, `stale` and `unknown` correctly.
- A corrupt record still appears in `workerErrors` on background polls.

### Outcome

Status observation now takes `assessCheckout`. Without it, `verification`, `evidence` and `risk_lane` are left out, and unreadable records are still reported.

Three points above were wrong or missing:

- **Reports need the assessment too.** Automatic, manual and factory read-only reports build their entries from a live status, so they ask for it, as do `bootstrap_status` (including the result of a wait) and `/boot <task_id>`.
- **The prototype's 7 ms left out record reading.** Pollers must still read each record to report a bad one. In a synthetic test, reading and validating one record took 18 ms after one check run and 72 ms after four at 12,000 files (43 ms and 210 ms at 30,000). A record that validated is now not read again until its file changes (`bootstrap/record-cache.ts`). Failures are not remembered, so a passing read error cannot stick.
- **Status also re-read lane records for past reviewer attempts** and discarded the result. It no longer does.

Measured after the change, median of 7 calls, two-node graph. "Status text" is a call that asks for the assessment.

| Files | Check runs in record | First poll | Later polls | Status text |
| --- | --- | --- | --- | --- |
| 12,000 | 1 | 33 ms | 7 ms | 115 ms |
| 12,000 | 4 | 84 ms | 6 ms | 180 ms |
| 30,000 | 1 | 68 ms | 14 ms | 293 ms |
| 30,000 | 4 | 258 ms | 14 ms | 490 ms |

The status text still parses the whole record each time, which PERF-5 would reduce.

## PERF-2: File-hash cache stops working above 10,000 files

**Where:** [`bootstrap/snapshot.ts:11`](bootstrap/snapshot.ts), with eviction at line 621.

### What happens

The cache holds 10,000 entries (`MAX_SNAPSHOT_HASH_CACHE_ENTRIES`), while a snapshot may contain 250,000 files (`DEFAULT_SNAPSHOT_MAX_FILES`). It evicts the least recently used entry, and files are always visited in the same order. Once the tree is larger than the cache, each entry is evicted just before it is needed again, so the hit rate drops to zero rather than declining gradually.

Repeat snapshot with a warm cache:

| Files | Limit 10,000 | Limit 250,000 |
| --- | --- | --- |
| 9,900 | 77 ms, 0 files opened | - |
| 10,100 | 217-241 ms, 10,100 files opened | 73 ms, 0 files opened |
| 30,000 | 815-885 ms | 228-246 ms |

It is easy to exceed 10,000 files. Snapshots exclude only `.git`, the root `node_modules` and `.pi/agent-sessions`, so nested `node_modules`, `dist`, `target` and other ignored output all count.

`docs/factory-guide.md:267` already records zero cache hits in the 100,000-file benchmark.

### Proposed change

Raise the limit to match `DEFAULT_SNAPSHOT_MAX_FILES`, so any tree that can be snapshotted can also be cached.

**Memory cost:** in a synthetic test, about 3 MB at 10,000 entries, 13 MB at 50,000 and 62 MB at 250,000. Memory is used only as files are cached. The Pi process shares one cache across all its runs, so several large checkouts would still compete for it.

### What else to update

- `bootstrap/lanes.test.ts:1870` asserts the value 10,000, and lines 1879-1887 fill the cache to its limit.
- `docs/factory-guide.md:267` describes the 10,000-entry behaviour and its timings. Rerun `node bootstrap/snapshot-benchmark.ts` and update it.

### Limits of this fix

It avoids re-reading files, but still checks the metadata of every file twice per snapshot. That is why a poll at 30,000 files still takes 355 ms, and why PERF-1 matters more.

### Outcome

The limit is now `DEFAULT_SNAPSHOT_MAX_FILES` (250,000). `bootstrap/README.md` also stated the old limit and was updated with the guide. In the 100,000-file benchmark, warm scans went from 2,280-2,326 ms with no cache hits to 753-789 ms reading no files. The 5,000 ms ceiling is unchanged.

## PERF-3: Live risk-lane assessment also scans on polls

**Where:** [`bootstrap/observation.ts:2157-2175`](bootstrap/observation.ts) and [`bootstrap/lanes.ts:839`](bootstrap/lanes.ts), also line 852.

**Not measured.** I found this in the code while writing this document.

### What happens

When a run uses risk lanes and a reviewer is active without a result, status assesses the lane against the live checkout. That takes a snapshot on each poll. It uses the shared hash cache, but not the per-call snapshot memo, so it adds a scan to the one in PERF-1. PERF-1 alone does not remove it.

The web viewer also calls `assessRiskLane`, but with live scanning turned off ([`factory/viewer/requests.ts:436`](factory/viewer/requests.ts), lines 676 and 748), so it is not affected.

### Proposed change

1. Measure a poll with lanes enabled and a reviewer running.
2. Pass the per-call snapshot memo into the lane assessment, so one status call scans at most once.
3. Check who uses `risk_lane` on background polls. If nothing needs the live value there, skip it as in PERF-1. Lane errors also go to `workerErrors` and must still be reported.

PERF-2 already helps here on trees above 10,000 files.

### Outcome

Measured before the change, one live assessment took 56 ms at 5,000 files, 335 ms at 12,000 and 953 ms at 30,000.

Sharing the snapshot (step 2) was dropped: after PERF-1, background polls have no other snapshot to share. Instead they do not derive the lane at all. They still read the saved records, so every lane error reaches `workerErrors`; a failed live snapshot never did. Only status text and reports use the computed lane.

**Direction requests (BUG-222, fixed):** factory inspection also derived a live lane while a direction request was waiting (`directionRouting` and `directionExhaustions` in `bootstrap/observation.ts`), with no hash cache. It now does so only where the request is shown, and that path uses the shared hash cache.

With a live reviewer, a poll now takes 7 ms at 12,000 files and 16 ms at 30,000, and a call that asks for the lane takes 129 ms and 327 ms.

## PERF-4: Checks and attempts hash the checkout repeatedly

**Where:** [`bootstrap/verification.ts:131`](bootstrap/verification.ts), lines 180 and 361; [`bootstrap/worker.ts:4339-4395`](bootstrap/worker.ts).

### What happens

One `bootstrap_verify` run takes three full snapshots: before the command, after it, and once more to report whether the result is current. None of them uses a hash cache.

Time added by a check whose command is just `true`:

| Files | Added time |
| --- | --- |
| 5,000 | 359 ms |
| 12,000 | 829 ms |
| 30,000 | 2,063 ms |

Other uncached snapshots, found by reading the code:

- The completion check in the worker (`worker.ts:3393`).
- Risk-lane snapshots before and after an attempt (`worker.ts:2765` and 3451). Write-scope snapshots of the same tree do use a cache (`worker.ts:2820` and 3313).
- Snapshots in the command and delegate node runner (`node-runner.ts:724` and 1257), which never uses a hash cache.

### Proposed change

1. Pass the worker's existing `writeScopeHashCache` to checks, the completion check and lane snapshots, and rename it to reflect the wider use.
2. Give the node runner one cache for the lifetime of its process.
3. PERF-2, which this needs above 10,000 files, is done.

### Decision needed

A cached hash is trusted when a file's device, inode, size, mode, modification time and change time all match, and both times are at least 2 seconds old. Write scope already relies on this rule. Using it for checks means evidence no longer re-reads the bytes of unchanged files. I think that is acceptable, but it changes a deliberate "byte-exact" guarantee, so it should be an explicit choice.

**Available today:** passing a `scope` to a check limits what is scanned and stored.

## PERF-5: Check records store full file lists and keep growing

**Where:** [`bootstrap/verification.ts:143-164`](bootstrap/verification.ts) and `atomicJson` in [`bootstrap/session-store.ts:713`](bootstrap/session-store.ts).

### What happens

Each check run stores two complete file lists, before and after, as indented JSON. New runs are appended, so the whole file is read, validated and rewritten each time.

| Files | Record size after one run |
| --- | --- |
| 5,000 | 2.1 MB |
| 12,000 | 5.1 MB |
| 30,000 | 12.9 MB |

After four runs at 12,000 files, the record was 20.5 MB and a status poll had grown from 361 to 466 ms.

Most of this data is redundant:

- When nothing changed during a check, the before and after file lists are identical.
- The readers I found (`evaluateNodeVerification`, `verifyEvidence` and `non-convergence.ts`) use only the latest record of each check for file comparisons.

### Proposed change

In order of increasing effort:

1. **Write compact JSON** for this file. No format change.
2. **Store the before snapshot only when it differs** from the after snapshot. Needs a new record version.
3. **Drop file lists from superseded records**, keeping their result, times and changed paths. Needs a new record version, and gives up the ability to inspect old snapshots.

The parser must keep accepting the current version, because existing sessions contain it.

## PERF-6: Factory inspection re-reads every finished run

**Where:** [`factory/inspection.ts:782-800`](factory/inspection.ts) and `deriveAttemptNodeCounts` in [`factory/telemetry.ts:23`](factory/telemetry.ts).

### What happens

For every settled or cleared run, `inspect` reads and validates `manifest.json` and `upstream-index.json` to count node attempts, although the run is finished. Most of the filesystem calls come from `assertNoSymlinkPath` ([`bootstrap/session-store.ts:677`](bootstrap/session-store.ts)), which checks every folder in the path.

| Finished runs | Time per inspection | Filesystem calls |
| --- | --- | --- |
| 0 | 1.6 ms | 42 |
| 10 | 3.6 ms | 571 |
| 50 | 9.5 ms | 2,611 |
| 100 | 18.2 ms | 5,161 |
| 200 | 35.3 ms | 10,261 |

These were single-node runs. Larger graphs have larger files, so they may cost more. The scheduler inspects every 3 s, sometimes more than once per tick, and the web viewer refreshes every 2 s.

### Proposed change

Keep the counts of finished runs in memory, keyed by attempt ID and checked against the size and modification time of both files. A missing or damaged file must still produce `node_counts_error`. Storing the counts in SQLite at settlement would also survive restarts, but needs a schema change.

### Related, not measured

- `loadFactoryVersionCatalog` ([`factory/storage.ts:1466`](factory/storage.ts)) parses and verifies the retained factory versions on each inspection. This would matter for factories with many published versions.
- `factory_attempts` has no index on `factory_id`. The effect is probably small at realistic sizes.

This only matters once a factory has a long history.

## PERF-7: Waiting command nodes poll every 50 ms

**Where:** [`bootstrap/node-runner.ts:229`](bootstrap/node-runner.ts), with idle polls at lines 1889, 1933 and 2334.

| Waiting process | Filesystem calls per second | CPU |
| --- | --- | --- |
| Command node | 729 | 0.94% |
| Pi agent worker | 57 | 0.14% |

The cancel check runs every 50 ms and the predecessor check every 100 ms, even when nothing is happening.

**Proposed change:** use 250-500 ms while waiting for predecessors or ownership, and keep 50 ms while a command is running, so cancellation stays quick. The cost is up to half a second of extra delay when a dependency finishes. This is worth doing only if you run graphs with many waiting command nodes.

## PERF-8: A few tests dominate the suite

The deterministic suite takes 141 s and uses about 5.8 CPU cores on average. Result: 3,063 tests, 3,058 passed, 0 failed, 5 skipped.

| Test | Time | File |
| --- | --- | --- |
| r4 table: shared wait evaluator | 44.0 s | `bootstrap/model-ladder-run.test.ts:1379` |
| Property test: extended horizontal and vertical layouts | 28.3 s | `bootstrap/graph-view.test.ts:1891` |
| Slice 5a: conflict resolution | 17.1 s | `bootstrap/factory-constraint-proposals.test.ts:1055` |
| B1-B5: pre-planted after-snapshot refusal | 16.4 s | `bootstrap/lanes.test.ts:1734` |
| r3 Finding 3: hung ladder agent | 13.9 s | `bootstrap/model-ladder-run.test.ts:1269` |

**Proposed change:** find out what these tests spend their time on, which I did not do. If it is real waiting, use mocked timers or shorter configured timeouts. If it is computation, split the test into files that can run in parallel, or reduce the number of random cases in the default run.

## Not worth optimizing

- **Status without recorded checks:** 8 ms for a 32-node chain, and 18 ms for 32 nodes with review loops.
- **SQLite durability settings:** the DELETE journal and `synchronous=EXTRA` are deliberate, and nothing measured pointed to SQLite as a bottleneck.
- **Waiting Pi agents:** 0.14% CPU each.

## Suggested order

1. **PERF-1 and PERF-2 together**, with regression tests.
2. **Measure PERF-3**, then fix it if lanes are in regular use.
3. **PERF-4 and PERF-5**, after deciding on cached hashes for evidence and on the record format.
4. **PERF-6** when a factory builds up history.
5. **PERF-7 and PERF-8** when convenient.
