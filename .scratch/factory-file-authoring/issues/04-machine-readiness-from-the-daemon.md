# 04: Machine readiness from the daemon

Spec: `../spec.md` (stories 15-17)

**What to build:** When the Factory daemon is running, `validate` judges readiness in the daemon's environment, because that is where the work will run.

**Blocked by:** 03 (Machine readiness in your shell)

**Status:** ready-for-agent

- [ ] With a daemon whose `PATH` differs from the shell's, the answer matches the daemon's, and the output says the daemon was judged
- [ ] Without a daemon the shell is judged, as before
- [ ] A daemon that does not know the request leads to the shell being judged and a hint to restart the daemon
- [ ] The request is read-only: it publishes nothing, takes no management and does not disturb running work
- [ ] Validity never depends on the daemon
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
