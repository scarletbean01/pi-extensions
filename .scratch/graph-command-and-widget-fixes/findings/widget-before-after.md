# Graph widget acceptance renders

Before: `git archive 62c0c26` in a scratch directory. After: the ticket branch. Both run the same twelve checked-in [repro fixtures](repro-graph-widget.ts) with the import redirected in a scratch copy to the renderer under test (not the installed extension). The fixture supplies the same fake theme to both renderers and strips ANSI from the text shown below. Renderer height is left at its default (24), not a live TUI height.

H = horizontal; V = vertical. The arrows compare before → after.

| Scenario | 60 columns | 100 columns | 160 columns |
| --- | :---: | :---: | :---: |
| 1. Wide fan-out/fan-in | V → V | H → H | H → H |
| 2. Diamond of diamonds | V → V | V → H | V → H |
| 3. Long skip edges | V → V | V → H | V → H |
| 4. Parallel review loops | V → V | H → H | H → H |
| 5. Convoluted 18-node DAG | V → V | V → V | V → V |
| 6. Explicit feedback edges | V → V | V → V | V → H |
| 7. Up-skew and annotation | H → H | H → H | H → H |
| 8. Star trunks and annotations | H → H | H → H | H → H |
| 9. Twelve parallel services | V → H | V → H | V → H |
| 10. Complete 2×2 join | V → H | V → H | V → H |
| 11. Loop plus skip edge | H → H | H → H | H → H |
| 12. Mid-run width change | V → V | H → H | H → H |

The fixtures feed the renderer directly. Historical fixture verdicts (e.g. on `build-a` in scenario 4) are left intact for a like-for-like comparison; the live widget supplies verdicts only for decision nodes. The scenario 12 description says it snaps to vertical at 100, but the archived base already rendered this exact fixture horizontally there.

## 2. Diamond of diamonds

Correct: the planar drawing stays horizontal at 100 and 160; at 60 the horizontal routing does not fit, so the intact vertical listing remains.

Before — 60, 100, 160 columns:

```text
● run r-dod · graph · 10 nodes · running · 01:32
✓ root
↓ root→branch-a✓,branch-b✓
✓ branch-a  ✓ branch-b
↓ branch-a→a1✓,a2✓ · branch-b→b1✓,b2✓
✓ a1  ● a2 00:18  ✓ b1  ● b2 00:24
↓ a1→join-a✓ · a2→join-a… · b1→join-b✓ · b2→join-b…
◌ join-a  ◌ join-b
↓ join-a→final… · join-b→final…
◌ final
4 pending · 0 errors · bootstrap_status
```

After — 60 columns:

```text
● run r-dod · graph · 10 nodes · running · 01:32
✓ root
↓ root→branch-a✓,branch-b✓
✓ branch-a  ✓ branch-b
↓ branch-a→a1✓,a2✓ · branch-b→b1✓,b2✓
✓ a1  ● a2 00:18  ✓ b1  ● b2 00:24
↓ a1→join-a✓ · a2→join-a… · b1→join-b✓ · b2→join-b…
◌ join-a  ◌ join-b
↓ join-a→final… · join-b→final…
◌ final
4 pending · 0 errors · bootstrap_status
```

After — 100, 160 columns:

```text
● run r-dod · graph · 10 nodes · running · 01:32
✓ root ──┬──▶ ✓ branch-a ──┬──▶ ✓ a1       ──┬╌╌▶ ◌ join-a ╌╌┬╌╌▶ ◌ final
         │                 └──▶ ● a2 00:18 ╌╌┘               │
         └──▶ ✓ branch-b ──┬──▶ ✓ b1       ──┬╌╌▶ ◌ join-b ╌╌┘
                           └──▶ ● b2 00:24 ╌╌┘
4 pending · 0 errors · bootstrap_status
```

## 3. Long skip edges

Correct: both skip paths route across levels at 100 and 160; at 60 the layout stays vertical rather than clipping the routes.

Before — 60, 100, 160 columns:

```text
● run r-skip-multi · graph · 6 nodes · running · 01:15
✓ spec
↓ spec→fast-lint✓,build-core✓,release✓
✓ fast-lint  ✓ build-core
↓ fast-lint→release✓ · build-core→test-core✓
● test-core 00:31
↓
◌ review-core
↓ review-core→release…
◌ release
2 pending · 0 errors · bootstrap_status
```

After — 60 columns:

```text
● run r-skip-multi · graph · 6 nodes · running · 01:15
✓ spec
↓ spec→fast-lint✓,build-core✓,release✓
✓ fast-lint  ✓ build-core
↓ fast-lint→release✓ · build-core→test-core✓
● test-core 00:31
↓
◌ review-core
↓ review-core→release…
◌ release
2 pending · 0 errors · bootstrap_status
```

After — 100, 160 columns:

```text
● run r-skip-multi · graph · 6 nodes · running · 01:15
✓ spec ──┬──▶ ✓ build-core ──▶ ● test-core 00:31 ╌╌▶ ◌ review-core ╌╌┬╌╌▶ ◌ release
         ├───────────────────────────────────────────────────────────┤
         └──▶ ✓ fast-lint  ──────────────────────────────────────────┘
2 pending · 0 errors · bootstrap_status
```

## 4. Parallel review loops

Corrected at 100 and 160: annotation rows no longer overwrite the merge trunk; 60 stays vertical when these columns do not fit.

Before — 60 columns:

```text
● run r-loops · graph · 8 nodes · running · 02:14
✓ scout-a  ✓ scout-b
↓ scout-a→build-a✓ · scout-b→build-b✓
● build-a 00:45  ⏸ build-b
↺ 2/4 (changes_requested)  ↺ 1/4
↓ build-a→review-a… · build-b→review-b✓
⏸ review-a  ✓ review-b
↺ 2/4 (changes_requested)  ↺ 1/4 (approve)
↓ review-a→merge… · review-b→merge✓
◌ merge
↓
◌ next
3 pending · 0 errors · bootstrap_status
```

Before — 100, 160 columns:

```text
● run r-loops · graph · 8 nodes · running · 02:14
✓ scout-a ──▶ ● build-a 00:45       ╌╌▶ ⏸ review-a ╌╌┬╌╌▶ ◌ merge ╌╌▶ ◌ next
              ↺ 2/4 (changes_requested) ↺ 2/4 (changes_requested)
✓ scout-b ──▶ ⏸ build-b             ──▶ ✓ review-b ──┘
              ↺ 1/4                     ↺ 1/4 (approve)
3 pending · 0 errors · bootstrap_status
```

After — 60 columns:

```text
● run r-loops · graph · 8 nodes · running · 02:14
✓ scout-a  ✓ scout-b
↓ scout-a→build-a✓ · scout-b→build-b✓
● build-a 00:45 ↺ 2/4 (changes_requested)  ⏸ build-b ↺ 1/4
↓ build-a→review-a… · build-b→review-b✓
⏸ review-a ↺ 2/4 (changes_requested)
✓ review-b ↺ 1/4 (approve)
↓ review-a→merge… · review-b→merge✓
◌ merge
↓
◌ next
3 pending · 0 errors · bootstrap_status
```

After — 100, 160 columns:

```text
● run r-loops · graph · 8 nodes · running · 02:14
✓ scout-a ──▶ ● build-a 00:45       ╌╌▶ ⏸ review-a                ╌╌┬╌╌▶ ◌ merge ╌╌▶ ◌ next
              ↺ 2/4 (changes_requested) ↺ 2/4 (changes_requested)   │
✓ scout-b ──▶ ⏸ build-b             ──▶ ✓ review-b                ──┘
              ↺ 1/4                     ↺ 1/4 (approve)
3 pending · 0 errors · bootstrap_status
```

## 5. Convoluted 18-node DAG

Correct fallback: the readable horizontal routing does not fit at these widths (the fixture fits at 180); even at 60 all 18 nodes now fit vertically, instead of hiding `deploy-prod`.

Before — 60 columns:

```text
● run r-conv18 · graph · 18 nodes · running · 06:52
✓ intake
↓ intake→scout-fe✓,scout-be✓,scout-db✓,smoke-check✓
✓ scout-fe  ✓ scout-be  ✓ scout-db
↓ scout-fe→contract✓,impl-fe✓ · scout-be→contract✓,schema✓
  scout-db→schema✓
✓ contract  ✓ schema
↓ contract→impl-fe✓,impl-be✓,rev-be✓,release-notes✓
  schema→impl-be✓,migrate-db✓,security✓
● impl-fe 00:55  ✗ migrate-db  ⏸ impl-be
↺ 2/4 (changes_requested)  ↺ 1/4
↓ impl-fe→rev-fe… · migrate-db→e2e-test✗ · impl-be→rev-be✓
⏸ rev-fe  ● rev-be 00:22
↺ 2/4 (changes_requested)  ↺ 1/4
↓ rev-fe→e2e-test…,perf-bench…
  rev-be→e2e-test…,security…,perf-bench…
⊘ e2e-test  ◌ security  ◌ perf-bench
↓ e2e-test→stage-env✗ · security→stage-env…
  perf-bench→stage-env…
⊘ stage-env
↓ stage-env→smoke-check✗,release-notes✗
◌ smoke-check  ◌ release-notes
+1 more
9 pending · 1 error · bootstrap_status
```

Before — 100, 160 columns:

```text
● run r-conv18 · graph · 18 nodes · running · 06:52
✓ intake
↓ intake→scout-fe✓,scout-be✓,scout-db✓,smoke-check✓
✓ scout-fe  ✓ scout-be  ✓ scout-db
↓ scout-fe→contract✓,impl-fe✓ · scout-be→contract✓,schema✓ · scout-db→schema✓
✓ contract  ✓ schema
↓ contract→impl-fe✓,impl-be✓,rev-be✓,release-notes✓ · schema→impl-be✓,migrate-db✓,security✓
● impl-fe 00:55  ✗ migrate-db  ⏸ impl-be
↺ 2/4 (changes_requested)  ↺ 1/4
↓ impl-fe→rev-fe… · migrate-db→e2e-test✗ · impl-be→rev-be✓
⏸ rev-fe  ● rev-be 00:22
↺ 2/4 (changes_requested)  ↺ 1/4
↓ rev-fe→e2e-test…,perf-bench… · rev-be→e2e-test…,security…,perf-bench…
⊘ e2e-test  ◌ security  ◌ perf-bench
↓ e2e-test→stage-env✗ · security→stage-env… · perf-bench→stage-env…
⊘ stage-env
↓ stage-env→smoke-check✗,release-notes✗
◌ smoke-check  ◌ release-notes
↓ smoke-check→deploy-prod… · release-notes→deploy-prod…
◌ deploy-prod
9 pending · 1 error · bootstrap_status
```

After — 60 columns:

```text
● run r-conv18 · graph · 18 nodes · running · 06:52
✓ intake
↓ intake→scout-fe✓,scout-be✓,scout-db✓,smoke-check✓
✓ scout-fe  ✓ scout-be  ✓ scout-db
↓ scout-fe→contract✓,impl-fe✓ · scout-be→contract✓,schema✓
  scout-db→schema✓
✓ contract  ✓ schema
↓ contract→impl-fe✓,impl-be✓,rev-be✓,release-notes✓
  schema→impl-be✓,migrate-db✓,security✓
● impl-fe 00:55 ↺ 2/4 (changes_requested)  ✗ migrate-db
⏸ impl-be ↺ 1/4
↓ impl-fe→rev-fe… · migrate-db→e2e-test✗ · impl-be→rev-be✓
⏸ rev-fe ↺ 2/4 (changes_requested)  ● rev-be 00:22 ↺ 1/4
↓ rev-fe→e2e-test…,perf-bench…
  rev-be→e2e-test…,security…,perf-bench…
⊘ e2e-test  ◌ security  ◌ perf-bench
↓ e2e-test→stage-env✗ · security→stage-env…
  perf-bench→stage-env…
⊘ stage-env
↓ stage-env→smoke-check✗,release-notes✗
◌ smoke-check  ◌ release-notes
↓ smoke-check→deploy-prod… · release-notes→deploy-prod…
◌ deploy-prod
9 pending · 1 error · bootstrap_status
```

After — 100, 160 columns:

```text
● run r-conv18 · graph · 18 nodes · running · 06:52
✓ intake
↓ intake→scout-fe✓,scout-be✓,scout-db✓,smoke-check✓
✓ scout-fe  ✓ scout-be  ✓ scout-db
↓ scout-fe→contract✓,impl-fe✓ · scout-be→contract✓,schema✓ · scout-db→schema✓
✓ contract  ✓ schema
↓ contract→impl-fe✓,impl-be✓,rev-be✓,release-notes✓ · schema→impl-be✓,migrate-db✓,security✓
● impl-fe 00:55 ↺ 2/4 (changes_requested)  ✗ migrate-db  ⏸ impl-be ↺ 1/4
↓ impl-fe→rev-fe… · migrate-db→e2e-test✗ · impl-be→rev-be✓
⏸ rev-fe ↺ 2/4 (changes_requested)  ● rev-be 00:22 ↺ 1/4
↓ rev-fe→e2e-test…,perf-bench… · rev-be→e2e-test…,security…,perf-bench…
⊘ e2e-test  ◌ security  ◌ perf-bench
↓ e2e-test→stage-env✗ · security→stage-env… · perf-bench→stage-env…
⊘ stage-env
↓ stage-env→smoke-check✗,release-notes✗
◌ smoke-check  ◌ release-notes
↓ smoke-check→deploy-prod… · release-notes→deploy-prod…
◌ deploy-prod
9 pending · 1 error · bootstrap_status
```

## 9. Twelve parallel services

Correct: all 12 services, the loop badge, and the bypass appear horizontally even at 60, with no silent node or colour loss.

Before — 60 columns:

```text
● run r-drop12 · graph · 15 nodes · running · 00:50
✓ root
↓ root→svc-1✓,svc-2✓,svc-3✓,svc-4✓,svc-5✓,svc-6✓,svc-7✓,svc…
● s…  ✓ s…  ◌ s…  ● s…  ✓ s…  ◌ s…  ● s…  ✓ s…  ◌ s…  ● s… …
↺ 2/4 (reject)
↓ svc-1→sink… · svc-2→sink… · svc-3→sink… · svc-4→sink…
  svc-5→sink… · svc-6→sink… · svc-7→sink… · svc-8→sink…
  svc-9→sink… · svc-10→sink… · svc-11→sink… · svc-12→sink…
◌ sink
↓ sink→after…
◌ after
10 pending · 0 errors · bootstrap_status
```

Before — 100 columns:

```text
● run r-drop12 · graph · 15 nodes · running · 00:50
✓ root
↓ root→svc-1✓,svc-2✓,svc-3✓,svc-4✓,svc-5✓,svc-6✓,svc-7✓,svc-8✓,svc-9✓,svc-10✓,svc-11✓,svc-12✓,after…
● svc…  ✓ svc…  ◌ svc…  ● svc…  ✓ svc…  ◌ svc…  ● svc…  ✓ svc…  ◌ svc…  ● svc…  ✓ svc…  ◌ svc…
↺ 2/4 (reject)
↓ svc-1→sink… · svc-2→sink… · svc-3→sink… · svc-4→sink… · svc-5→sink… · svc-6→sink… · svc-7→sink…
  svc-8→sink… · svc-9→sink… · svc-10→sink… · svc-11→sink… · svc-12→sink…
◌ sink
↓ sink→after…
◌ after
10 pending · 0 errors · bootstrap_status
```

Before — 160 columns:

```text
● run r-drop12 · graph · 15 nodes · running · 00:50
✓ root
↓ root→svc-1✓,svc-2✓,svc-3✓,svc-4✓,svc-5✓,svc-6✓,svc-7✓,svc-8✓,svc-9✓,svc-10✓,svc-11✓,svc-12✓,after…
● svc-1 00…  ✓ svc-2  ◌ svc-3  ● svc-4 00…  ✓ svc-5  ◌ svc-6  ● svc-7 00…  ✓ svc-8  ◌ svc-9  ● svc-10 0…  ✓ svc-11  ◌ svc-12
↺ 2/4 (reject)
↓ svc-1→sink… · svc-2→sink… · svc-3→sink… · svc-4→sink… · svc-5→sink… · svc-6→sink… · svc-7→sink… · svc-8→sink… · svc-9→sink… · svc-10→sink… · svc-11→sink…
  svc-12→sink…
◌ sink
↓ sink→after…
◌ after
10 pending · 0 errors · bootstrap_status
```

After — 60, 100, 160 columns:

```text
● run r-drop12 · graph · 15 nodes · running · 00:50
✓ root ──┬──▶ ● svc-1 00:07  ╌╌┬╌╌▶ ◌ sink ╌╌┬╌╌▶ ◌ after
         ├──▶ ✓ svc-2        ╌╌┤             │
         ├──▶ ◌ svc-3        ╌╌┤             │
         ├──▶ ● svc-4 00:28  ╌╌┤             │
         ├──▶ ✓ svc-5        ╌╌┤             │
         ├──▶ ◌ svc-6        ╌╌┤             │
         │    ↺ 2/4 (reject)   │             │
         ├──▶ ● svc-7 00:49  ╌╌┤             │
         ├──▶ ✓ svc-8        ╌╌┤             │
         ├──▶ ◌ svc-9        ╌╌┤             │
         ├──▶ ● svc-10 01:10 ╌╌┤             │
         ├──▶ ✓ svc-11       ╌╌┤             │
         ├──▶ ◌ svc-12       ╌╌┘             │
         └╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘
10 pending · 0 errors · bootstrap_status
```

## 10. Complete 2×2 join

Correct: all four edges route horizontally at every tested width; `┼` marks a crossing, not a junction.

Before — 60, 100, 160 columns:

```text
● run r-k22 · graph · 4 nodes · running · 00:15
✓ a  ✓ b
↓ a→c✓,d✓ · b→c✓,d…
● c 00:05  ◌ d
2 pending · 0 errors · bootstrap_status
```

After — 60, 100, 160 columns:

```text
● run r-k22 · graph · 4 nodes · running · 00:15
✓ a ────┬─┬────▶ ● c 00:05
      ┌─┼─┘
      │ └───┐
✓ b ──┴╌╌╌╌╌┴╌╌▶ ◌ d
2 pending · 0 errors · bootstrap_status
```
