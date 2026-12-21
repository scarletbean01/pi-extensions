# 04: Attention items on the Overview

**What to build:** The Overview gains an attention list built from **Attention items**. Sources are a blocked queue head, a pending **Direction request** or exhaustion request, a **Constraint proposal** awaiting review, a failed or partial **Attempt**, and evidence the viewer cannot confirm. Each item is a card with a plain headline, the reason, who must act, a link to its entry in the existing Queue, Requests or Proposals view, and a copyable text hint for the Pi command to use (or a plain pointer to the managing Pi session where no single command exists). Order is "needs a person" first, then failures, then notices. An empty list says plainly that nothing needs the operator. There are no buttons that act on anything. The exact Pi command text is verified against the factory command docs and controls in this ticket; no command text is invented.

Spec: `../spec.md` (user stories 11–22, 50–52, 54, 55; Implementation Decisions: Attention items; Testing Decisions: Seams 1 and 2, leak tests). Glossary: **Attention item**, **Outstanding attention**.

**Blocked by:** 03.

**Status:** ready-for-agent

**Delegation tier:** complex (aggregates several read-only sources, ordering rules, copy control with CSP and accessibility constraints) → agy `gemini-4-hydrogen` at high; Opus review at medium effort.

- [ ] Each of the five sources produces an Attention item with headline, reason, who must act and a link to its detail, in a seeded fixture for each; a fixture with none shows the empty message.
- [ ] Ordering is "needs a person" first, then failures, then notices, and is stable across polls; a test covers a mixed list.
- [ ] Command hints use text verified against the factory command docs; where no single command exists the hint points to the managing Pi session. No hint invents a command, and the verification is noted in the ticket's verification note.
- [ ] The copy control is keyboard operable, works under the strict CSP with no external requests and no inline script, and degrades to selectable text.
- [ ] No Attention item offers a control that responds to, confirms, retries or edits anything; read-only and loopback-only behaviour is unchanged.
- [ ] Attention data comes from sources the viewer already reads (the Inspect attention summary, queue, requests, proposals); any additive field is inside the privacy projection and whole-body leak scans on every endpoint still pass.
- [ ] A Deleted factory shows no live Attention items and says so; uncertain evidence appears as an Attention item and its Details disclosure opens by itself.
- [ ] The viewer guide and `GLOSSARY.md` wording are checked against the shipped labels; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
