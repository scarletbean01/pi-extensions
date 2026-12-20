# 06: Steering notes and governance parity

**What to build:** An Antigravity delegate follows the same governance rules as Claude and Codex delegates: it takes **Steering notes** between attempts, refuses intervention, hits **Risk lane** limits as `blocked`, stays a leaf, and can receive a direct Coms handoff. See the [spec](../spec.md) (User Stories 44-49).

**Blocked by:** 01, 05

**Status:** ready-for-agent

- [ ] A pending Steering note targeting an Antigravity delegate is claimed once between attempts and appended to the next turn or revision prompt, and is never applied to a finished attempt.
- [ ] A Steering note submitted while an attempt is running is rejected for a headless delegate.
- [ ] Declaring intervention on an Antigravity delegate is a plan validation error, and a `closed` Risk lane hit settles `blocked`.
- [ ] A delegate that asks a clarifying question settles with its best attempt or fails per its Output contract, without requesting direction.
- [ ] An Antigravity delegate declared as a hierarchical **Parent node** is refused with the leaf-only error.
- [ ] A direct Coms handoff to an Antigravity delegate is delivered, and the pane wake-up and recovery paths behave as for the other delegates.
- [ ] Tests run through the shared end-to-end seam and the existing steering, consumer and planning tests.
