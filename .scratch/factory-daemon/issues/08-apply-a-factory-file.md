# 08: Apply a Factory file

**What to build:** `pi-factory apply <file>` makes a factory match its **Factory file**: it creates the factory, publishes a new version, or does nothing. See the [spec](../spec.md) (user stories 18-27, 31-34; apply; Factory file format) and ADR 0021.

**Blocked by:** 02

**Status:** ready-for-review

- [ ] A Factory file holds the factory name and the publish draft, using the same graph, Persona and limit fields as a **Factory blueprint**.
- [ ] A relative checkout path resolves against the file's own directory.
- [ ] For a new name, `apply` publishes `v1` and adds the factory to the daemon.
- [ ] When the resolved definition differs, including through a changed Persona file or model alias, the next version is published. Queued inputs keep theirs.
- [ ] When nothing differs, nothing is published.
- [ ] The output says which of the three happened, and the version.
- [ ] Which versions `apply` published is recorded, so that ticket 09 can use it.
- [ ] An invalid file, or an agent node with no explicit model, is rejected with the problem named and nothing published.
- [ ] `apply` never submits work or deletes a factory, and refuses a factory that a live Pi session manages.
