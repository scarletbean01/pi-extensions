# 09: Protect manual tuning

**What to build:** `apply` does not silently undo changes made with `/factory` commands. See the [spec](../spec.md) (user stories 28-30) and ADR 0021.

**Blocked by:** 08

**Status:** ready-for-review

- [x] When the current version was not published by `apply` and differs from the file, `apply` publishes nothing, shows the difference and exits non-zero.
- [x] A version made by `update` or `restore` counts as tuning, and so does the current version of a factory first published by hand.
- [x] `--force` publishes the file's definition as the next version.
- [x] When the file already matches the current version, `apply` does nothing, whoever published it.
