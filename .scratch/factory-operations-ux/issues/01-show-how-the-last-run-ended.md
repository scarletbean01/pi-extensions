# 01: Show how the last run ended

**What to build:** an operator running `pi-factory status` or `pi-factory monitor` sees at once how each factory's last **Run** ended, in **Run outcome** words. The single-factory views lead with a line such as `Last run: FAILED (ref-bad, 13:16)`, shown apart from the current state so that a newly running input does not hide it. The list views say how the last run ended instead of `ended (failed, settled)`. See `../spec.md`, user stories 1 to 12.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] `status <factory>` and `monitor <factory>` show the last run's outcome, input reference and end time near the top, for succeeded, failed, partial, skipped, cancelled and blocked runs.
- [x] While another input is running, both the running state and the previous run's outcome are visible.
- [x] When an automatic **Restart** is pending, the line says so.
- [x] A run released by **Operator clearance** reads as cleared, with no outcome.
- [x] A factory with no finished run says that there is none.
- [x] The list views of `status` and `monitor`, including the narrow monitor layout, use the outcome word and no longer say `settled`.
- [x] The queue table keeps its disposition and settlement columns.
- [x] `status --json` carries the same last-run facts for both the list and a named factory.
- [x] It works with the daemon down, and the exit code of `status` is unchanged.
- [x] The operating guide describes the new line.
