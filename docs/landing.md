# Landing

Built once in the harness ([extensions/land/](../extensions/land)); a repository only declares
`.pi/land.json`. The design (user, 06.12.2026):

- No pre-merge check: `land` takes seconds.
- Agents test only what they changed (`test_changed`), never the whole suite.
- The whole suite runs on the target only, owned by the verifier, nightly or when the machine is idle.
- Red is fixed forward, never reverted. The verifier sends every red to one fix thread.

## Tools

| Tool | What |
| --- | --- |
| `land` | Bring the worktree's committed branch onto the target (rebase; a branch with merge commits, or one that merged the target, gets a merge commit with the target as first parent, so merge commits' own changes survive and the target's first-parent line stays) and advance it atomically ([move.ts](../extensions/land/move.ts)). Local mode: under a short land lock, a journal, and the main checkout's own `index.lock` (held as git holds it, with a holder line), the checkout's files and a refreshed copy of its index follow first, then `update-ref new old` swaps, then the copy becomes the index. A lost swap puts the files back; an uncommitted change the move would overwrite refuses it before anything changes; untracked or ignored entries where the landing adds paths are moved aside. A landing killed midway is finished or undone by the next move or the verifier's next tick. Push mode: fetch into a private ref, `git push`, then the local target follows the same way. Lost races retry, conflicts return the files. The configuration is the target's, not the branch's. Each landing goes to `<git-common-dir>/landings.jsonl` before the move (commits, paths, worktree, branch, T3 thread, session) and its outcome after. |
| `test_changed` | The affected commands for what the worktree changed since its merge base with the target (committed, staged, unstaged, untracked). Advisory. A failure is a known red of the target only when every failure line of it is an open red's of the same command template. |

Agents without the harness's tools (Codex, Claude Code) use the CLI of the pinned release:

```sh
node ~/.pi/agent/harness/current/extensions/land/cli.ts land [--cwd <worktree>]
node ~/.pi/agent/harness/current/extensions/land/cli.ts test-changed [--dry-run]
```

## `.pi/land.json`

The schema is documented at the top of [config.ts](../extensions/land/config.ts). Globs are anchored at
the repository root: `*` one segment, `**` any depth, `{a,b}` alternatives, `{name}` a captured segment
used in the command (`cargo test -p {crate}`); a capture's folder that no longer exists skips its
commands. Items: `{files}` the matched files that exist, `{dirs}` the existing folders of the matched
paths, `{crates}` (with `"cargo": "<workspace folder>"`) `-p` for every crate owning a matched path and
every crate depending on one (`cargo metadata`). A rule's command is one unit for the verifier (its
reds keyed by the template), unless the rule says `"items": true`: then each item is a unit, with its
own reds and passes, and a failing command runs again per item. Use items for per-file linters and
per-crate tests, never for a package-level script given files. A path matching `everything`
(Cargo.lock, toolchain files) adds `everything.run` to the rules' commands. `full` is the whole suite.
Commands run with `LAND_RUNNER=test_changed` or `LAND_RUNNER=verifier`.

`verifier.setup` runs once in the verifier's checkout when it is made, `verifier.prepare` at every
commit it checks out (generated files). `verifier.fix` (`provider`, `model`; default `pi`,
`anthropic/claude-opus-5-5`) is the model of the fix thread.

## Verifier

One launchd agent per repository: it survives T3 server restarts, Pi deaths and reboots, and exits
between steps when a new harness release is current (launchd starts it on the new code). Its state
is in `<git-common-dir>/land-verifier.json`, written after every step, so a restart resumes.

```sh
CLI=~/.pi/agent/harness/current/extensions/land/cli.ts
node $CLI verifier install --repo <main checkout>   # writes ~/Library/LaunchAgents/dev.pi-harness.land-verifier.<repo>.plist (local mode: and the guard)
node $CLI verifier status --repo <main checkout>    # running?, verified commit, open reds and their requests
node $CLI verifier close --repo <main checkout> '<command>'   # close a red by hand
node $CLI verifier uninstall --repo <main checkout>
```

Log: `~/.pi/agent/land/<repo>/verifier.log`. Its checkout: `~/.pi/agent/land/<repo>/worktree`
(sparse like the main checkout).

Each step: when the target moved, the newest commit (intermediate ones are skipped) first runs the
blockers: the configuration parses, `verifier.prepare` passes, the affected commands can be selected
(`{crates}` reads `cargo metadata`). A failing blocker is one red of its own, bisected like any; the
round waits (the last verified commit stays) until the target moves again. Then the affected
commands since the last verified commit, and every open red's own command once. A failure is
compared with the open reds of its command template by signature (the output lines that name the
failure; absolute paths, line numbers, ports, ids, durations normalised:
[signature.ts](../extensions/land/signature.ts)): known lines are someone's red already, a line no
open red has is a new breakage, even of a command that is already red; a red closes when its own
command passes or its lines are gone in two runs. A new breakage runs again (passing: a flake,
recorded); failing twice, the first-parent range is bisected with that command alone, the culprit
confirmed (it fails again, its parent passes again; otherwise nobody is blamed), and mapped to its
landing, or to how it reached the target without one. The red and the state of its fix request are
written in one atomic write to `land-red.json`.

At the end of a round the new reds go out in one request to the one fix thread, whatever their
culprits: the thread the open reds went to (`t3 thread send`). While no red is open there is none,
and the next red starts it (`t3 thread start` on `verifier.fix`); a fix thread that was deleted
(T3 refuses the message) is replaced by a new one that gets every open red. Never one thread per
red, culprit or landing: a lint rule that fails every file is one request (30 commands listed, 4
outputs, 3 culprit diffs; the rest in `land-red.json`). Each cause is named with the landing that
brought it (time, branch, thread). While T3 is unreachable nothing is started; the request is
retried, backing off from 30 s to an hour, for as long as its reds are open. Never reverted.

**The guard** (local mode, installed with the verifier): a `reference-transaction` hook that refuses
every move of the target that is not a landing's ([guard.ts](../extensions/land/guard.ts)): a
commit, merge or `branch -f` onto main fails, naming `land`. `LAND_DIRECT=1` moves it on purpose;
such a move is logged with its T3 thread (`land-direct.jsonl`), and the fix request of a red it
causes names that thread. Push mode has no guard (the target is the remote's; people pull into the local branch); a
culprit pushed without `land` is named as such.

When nothing moved and it is night (`nightlyHour`, local time) or the load stayed below `idleLoad`
for `idleMinutes`, the whole suite runs at background priority once it is older than
`fullEveryHours`, yielding to a round between its commands whenever the target moved. New and
closed reds go to the log and a macOS notification.
