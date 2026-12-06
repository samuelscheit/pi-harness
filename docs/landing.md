# Landing

Built once in the harness ([extensions/land/](../extensions/land)); a repository only declares
`.pi/land.json`. The design (user, 06.12.2026):

- No pre-merge check: `land` takes seconds.
- Agents test only what they changed (`test_changed`), never the whole suite.
- The whole suite runs on the target only, owned by the verifier, nightly or when the machine is idle.
- Red is fixed forward, never reverted. The verifier sends the failure to the thread that landed it.

## Tools

| Tool | What |
| --- | --- |
| `land` | Bring the worktree's committed branch onto the target (rebase; a branch with merge commits gets a merge commit instead, so what a merge commit itself changes survives) and advance it atomically. Local mode: under a short land lock and the main checkout's own `index.lock` (held as git holds it), the checkout's files and a copy of its index follow first, then `update-ref new old` swaps, then the copy becomes the index; a lost swap puts the files back, an uncommitted change the move would overwrite refuses it before anything changes, ignored files where tracked ones arrive are moved aside. Push mode: fetch into a private ref, `git push`, then the local target follows the same way. Lost races retry, conflicts return the files. The configuration is the target's, not the branch's. Each landing goes to `<git-common-dir>/landings.jsonl` before the move (commits, paths, worktree, branch, T3 thread, session) and its outcome after. |
| `test_changed` | The affected commands for what the worktree changed since its merge base with the target (committed, staged, unstaged, untracked). Advisory. A failure is a known red of the target only when every failure line of it is an open red's of the same command or item. |

Agents without the harness's tools (Codex, Claude Code) use the CLI of the pinned release:

```sh
node ~/.pi/agent/harness/current/extensions/land/cli.ts land [--cwd <worktree>]
node ~/.pi/agent/harness/current/extensions/land/cli.ts test-changed [--dry-run]
```

## `.pi/land.json`

The schema is documented at the top of [config.ts](../extensions/land/config.ts). Globs are anchored at
the repository root: `*` one segment, `**` any depth, `{a,b}` alternatives, `{name}` a captured segment
used in the command (`cargo test -p {crate}`). Items: `{files}` the matched files that exist, `{dirs}`
the existing folders of the matched paths, `{crates}` (with `"cargo": "<workspace folder>"`) `-p` for
every crate owning a matched path and every crate depending on one (`cargo metadata`). The verifier
keeps reds and passes per item, and runs a failing multi-item command per item. A path matching
`everything` (Cargo.lock, toolchain files) adds `everything.run` to the rules' commands. `full` is the
whole suite. Commands run with `LAND_RUNNER=test_changed` or `LAND_RUNNER=verifier`.

`verifier.setup` runs once in the verifier's checkout when it is made, `verifier.prepare` at every
commit it checks out (generated files); a failing prepare fails that commit's commands.
`verifier.fix` (`provider`, `model`, `maxAttempts`; default `pi`, `anthropic/claude-opus-5-5`, 12) is
the model of new fix threads and how often a refused request is retried, backing off from 30 s to 1 h.

## Verifier

One launchd agent per repository: it survives T3 server restarts, Pi deaths and reboots, and exits
between steps when a new harness release is current (launchd starts it on the new code). Its state
is in `<git-common-dir>/land-verifier.json`, written after every step, so a restart resumes.

```sh
CLI=~/.pi/agent/harness/current/extensions/land/cli.ts
node $CLI verifier install --repo <main checkout>   # writes ~/Library/LaunchAgents/dev.pi-harness.land-verifier.<repo>.plist
node $CLI verifier status --repo <main checkout>    # running?, verified commit, open reds, outbox
node $CLI verifier close --repo <main checkout> '<command>'   # close a red by hand
node $CLI verifier uninstall --repo <main checkout>
```

Log: `~/.pi/agent/land/<repo>/verifier.log`. Its checkout: `~/.pi/agent/land/<repo>/worktree`
(sparse like the main checkout).

Each step: when the target moved, the newest commit (intermediate ones are skipped) runs the
affected commands since the last verified commit, and every open red once. A failure is compared
with the open reds of its command or item by signature (the output lines that name the failure,
normalised: [signature.ts](../extensions/land/signature.ts)): reds whose lines are gone close, a
line no open red has is a new breakage, even of a command that is already red. A new breakage runs
again (passing: a flake, recorded); failing twice, the first-parent range is bisected with that
unit alone, the culprit confirmed (it fails again, its parent passes again; otherwise nobody is
blamed), and mapped to its landing, or to how it reached the target without one (the target's
reflog: a direct commit, a push elsewhere). The red and the state of its fix request are written in
one atomic write to `land-red.json`.

At the end of a round the requests go out: one per culprit, listing its reds with the culprit's
diff, to the landing's thread (`t3 thread send`; a subagent's orchestrator sees it there). Where
that thread cannot take it, or there is none (no culprit, an unlanded culprit), one new thread per
red in the project (`t3 thread start` on `verifier.fix`), never one per landing. Never reverted; a
red closes when its command passes. An invalid `.pi/land.json` on the target is a red of its own
while the verifier keeps the last valid one.

When nothing moved and it is night (`nightlyHour`, local time) or the load stayed below `idleLoad`
for `idleMinutes`, the whole suite runs at background priority once it is older than
`fullEveryHours`, yielding to a round between its commands whenever the target moved. New and
closed reds go to the log and a macOS notification.
