# 13: `run` survives interruption

**What to build:** an operator can stop a `pi-factory run`, and can pick up after one that died, without leaving a factory stuck or doing the work twice. See `../spec.md`, user stories 46, 48 and 49.

**Blocked by:** 11 (Run one input without a daemon).

**Status:** ready-for-agent

- [ ] The first Ctrl-C cancels the run, waits for settlement and releases the factory.
- [ ] A second Ctrl-C releases management, exits at once and says what is still running.
- [ ] Termination and hang-up signals leave no private manager process and release the factory.
- [ ] After a hard kill, rerunning with the same `--reference` and brief reaches the same input and does not create a second one.
- [ ] A factory left managed by a dead process is taken over only with an explicit flag; without it `run` refuses and names the flag.
- [ ] A live manager is never replaced, with or without the flag.
- [ ] Usage text and the operating guide describe the flag and Ctrl-C.
