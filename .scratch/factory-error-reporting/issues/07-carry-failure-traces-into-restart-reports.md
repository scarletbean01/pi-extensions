# 07: Carry Failure traces into automatic Restart reports

Spec: `../spec.md` (story 16)

**What to build:** When a **Software factory** **Run** fails because an **Agent** died without calling `bootstrap_complete` (or a **Command node** / **Delegate node** failed) and triggers an automatic **Restart**, the carried-over previous-run report delivered in the next **Run**'s shared brief includes each failing **Node**'s scrubbed **Failure trace**.

**Blocked by:** 04 (Unify Command and Delegate node failure summaries)

**Status:** ready-for-agent

- [ ] Previous-run report generation includes each failing **Node**'s scrubbed **Failure trace** (and **Command**/**Delegate** failure summary) alongside saved **Attempt outputs** and causes
- [ ] Carried-over reports respect the existing 8 KiB byte cap, UTF-8 truncation marker, and digest integrity checks
- [ ] When a **Run** had no `bootstrap_complete` results and only **Failure traces** on disk, automatic **Restart** still builds a valid previous-run report instead of failing report generation or giving the next **Run** only generic error text
- [ ] Covered via the Factory CLI + Viewer / Restart seam with a crashed Pi **Agent** followed by an automatic **Restart**
