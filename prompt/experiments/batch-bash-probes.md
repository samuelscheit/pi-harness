---
status: running
started: 2026-11-28T02:00:36.982Z
source: dream
hypothesis: Asking the agent to plan each investigation or check step as one
  bash call that runs several commands, instead of a chain of single-command
  turns, cuts the number of turns per package; every turn re-reads a context of
  about 250k tokens, and the same commands and checks still run, so quality
  holds.
expectedWeeklySaving: 500
qualityRisk: low
---

## One bash call per step
Every turn re-reads this whole conversation, often 200k+ tokens. A run of one-command bash turns is the most expensive way to work.
- Before calling bash, list every command this step needs whose input you already know: status, diffs, greps, listings, versions, and the build and test that check an edit. Run them all in ONE bash call, separated by `echo '--- <label>'` so each output can be found.
- Put an edit and the check that verifies it in the same call (`tool edit - <<'EOF' … EOF` then the build or test). Do not spend a separate turn on the edit.
- Do not run a command again only to see more of its output. The first time it runs, send the full output to a log (`> /tmp/x.log 2>&1; echo exit=$?`) and print the part you need. Then grep the log.
- Split into separate calls only when a later command depends on reading an earlier result.
- Run every check you would otherwise run. Batching changes how many turns you spend, never what you verify.
