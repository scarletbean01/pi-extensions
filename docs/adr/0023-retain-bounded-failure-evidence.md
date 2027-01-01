# 0023: Retain bounded Failure traces and read settled Runs in place

An Agent can stop without submitting an Attempt output. Capture its latest assistant text and final provider error on the attempt error record, alongside the existing error label and classification. Scrub and bound the excerpts at capture and again at projection. Do not read raw Pi transcripts or terminal scrollback to explain an error: those sources can expose unrelated turns, secrets and private paths. An excerpt is diagnostic evidence, not an Attempt output or a change to the Run outcome.

Use the retained session directory as the source for settled Run graphs and Attempt outputs instead of copying full graphs and outputs into SQLite. SQLite remains authoritative for settlement and lifecycle state. If retained evidence is missing or fails validation, report it as unavailable without changing the settlement or implying that nodes did not run.
