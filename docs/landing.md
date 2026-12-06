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
| `land` | Rebase the worktree's committed branch onto the target and advance it atomically: local `update-ref new old` (compare-and-swap; the checkout that has the target checked out follows by `read-tree -m -u`, keeping its own edits), or `git push` in push mode. Lost races retry, conflicts return the files. Each landing goes to `<git-common-dir>/landings.jsonl` with its commits, paths, worktree, branch, T3 thread and session. |
| `test_changed` | The affected commands for what the worktree changed since its merge base with the target (committed, staged, unstaged, untracked). Advisory. Failures open on the target (`land-red.json`) are marked as known. |

Agents without the harness's tools (Codex, Claude Code) use the CLI of the pinned release:

```sh
node ~/.pi/agent/harness/current/extensions/land/cli.ts land [--cwd <worktree>]
node ~/.pi/agent/harness/current/extensions/land/cli.ts test-changed [--dry-run]
```

## `.pi/land.json`

The schema is documented at the top of [config.ts](../extensions/land/config.ts). Globs are anchored at
the repository root: `*` one segment, `**` any depth, `{a,b}` alternatives, `{name}` a captured segment
used in the command (`cargo test -p {crate}`), `{files}` the matched files, `{dirs}` their folders. A
path matching `everything` (Cargo.lock, toolchain files) adds `everything.run` to the rules' commands.
`full` is the whole suite. `verifier.setup` runs once in the verifier's checkout when it is made,
`verifier.prepare` at every commit it checks out (generated files); a failing prepare fails that
commit's commands.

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
affected commands since the last verified commit plus the open reds. A failure runs again (passing:
a flake, recorded); failing twice, the first-parent range is bisected with that command alone, the
culprit is mapped to its landing, the red is written to `land-red.json`, and the failure with the
culprit's diff goes to the landing's thread (`t3 thread send`) or, when that thread cannot take it,
to a new thread in the project (`t3 thread start`). What T3 cannot take now waits in the outbox. A
red closes when its command passes. When nothing moved and it is night (`nightlyHour`) or the load
stayed below `idleLoad` for `idleMinutes`, the whole suite runs at background priority once it is
older than `fullEveryHours`. New and closed reds go to `verifier.notifyThread` and a macOS
notification.
