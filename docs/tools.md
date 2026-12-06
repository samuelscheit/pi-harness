# Tools

The harness adds or replaces these tools on top of Pi's built-ins (`read`, `edit`, `write`, `grep`, `find`, `ls`). Optional tools are registered inactive and switched on by a [rule or an experiment](prompt.md).

## No tool call blocks for more than two minutes (except a waiting ask_user)

[`extensions/background`](../extensions/background/index.ts) wraps the execution of every tool call the model makes, whatever the tool: built-in, harness (`bash`, `workflow`, `fix_loop`) or MCP (`mcp__t3-code__delegate_task`, `t3_thread_wait`). A call moves to the background, without being stopped, after two minutes, or as soon as a user message arrives while it runs. The tool returns at once with the output so far and the path of a log of the latest output. When the call ends, its normal result (images included) arrives as a message that names the tool and its arguments and wakes the session, even after the turn has ended. So waiting loops (`until grep …; do sleep 5; done`) are never needed: the tool guideline says so.

- Calls a tool makes itself (`ctx.executeTool` in a workflow script, `tool` inside bash) stay in the foreground of their caller, which needs the result. Only the model's call moves.
- A few tools always run in the background, from the start of the model's call: `BACKGROUND_TOOLS` in [`index.ts`](../extensions/background/index.ts), today `workflow`. The call returns at its first progress update (at most `START_GRACE_MS`, 5 s), with that update, so the result names what it started (a workflow's run id and live view); a call that ends sooner, such as a refused resume, returns its result directly. The final result arrives as a message. Called nested, they stay in the foreground, and so do `workflow { show }` and `workflow { stop }` (`foregroundCall`).
- To start anything else in the background at once: `cmd > log 2>&1 &` in bash, `tool <name> … > out 2>&1 &` in bash for any tool (below), or `delegate_task` in async mode. The guideline says so.
- The turn's abort stops a call in the foreground, not one in the background. A background call stops when the session ends (through its AbortSignal; bash's then kills its process group), not on a harness reload.
- While calls run in the background, the session reports background work (`pi.setBackgroundWork`), so T3 keeps it loaded and keeps a delegated child's run open. The jobs live in process state (`sessionJobs(sessionId).jobs`), so a reload mid-call still delivers the result.
- Calls that end within the limit are untouched, and so are calls of `ask_user`, which wait for an answer (`WAITING_TOOLS`, see [ask_user](#ask_user)).

The seam is Pi's `pi.wrapToolExecution` (added in `vendor/pi`): a wrapper around the execution of model-issued calls only, which may run the tool with its own signal and return before it ends.

Why: agents sat 37 and 40 minutes in a single build command; on one day child agents sat in `workflow` calls of 233, 76 and 62 minutes, a 19-minute `fix_loop` and several 5-minute `delegate_task` waits, about 7 hours in which they could do nothing else and the user's messages could not reach them.

### Background work, item by item, and /jobs

[`work.ts`](../extensions/background/work.ts) reports every job as an item (`pi.setBackgroundWork(key, items)`), the same list T3 shows as pending background tasks (the "Details" dialog of "Waiting · …") and `/jobs` prints. Each item has a stable id, a kind, a short label, its start, and when known its command, pid, process group, log, live view URL and the tool call that started it:

| Kind | What | Label | Details |
|---|---|---|---|
| `call` | a tool call of the model in the background, any tool | `bash: pytest -x tests/`, `fix_loop: {"goal":…}`, `workflow: <name or inline> run <id>` | its call id and log; bash: its command and process group; workflow: its live view |
| `tool` | a `tool … &` command a bash call left running | `tool workflow --code …` | the command, pid and group, the bash call |
| `process` | an `&` job a bash call left running | `process: npm run dev` | the command, pid and group, the bash call |
| `workflow` | a workflow run no background call of the model runs (a call in its first seconds) | `workflow: inline run <id>` | its live view, its call |

Items appear and disappear as jobs start and end. Processes programs left running (named, not tracked, see below) are no items, since nothing waits for them.

`/jobs` lists the items, oldest first and numbered, with how long each has run, its pid or process group, its log and its live view, and after them the processes programs left that still run. `/jobs stop <number>` (or an item's id) stops one and says what it did: a bash call's process group is killed and its call aborted; a `tool … &` command's or an `&` job's process is killed with every process it started (not its whole group: the command that left it may have left other jobs in the same group); another tool's call is aborted ("stopped by the user with /jobs stop"); a workflow is stopped through `workflow { stop }`. Each end reaches the agent as its usual message.

Why: T3 showed one opaque "Pi background work" entry, since Pi reported only a count. That hid a git fsmonitor daemon and a wait loop on a dead run that kept a coordinator "Waiting" for hours (2026-11-14).

A Pi build from before items (a running process into which a harness release reloads the extensions) takes a count only and refuses items with its count message; the report then sends the count.

## bash

[`extensions/bash`](../extensions/bash) owns the `bash` tool. Each feature was added after a measured failure in real sessions. A long command moves to the background as every tool call does (above); its message adds the command's process group (`kill -- -<pgid>`).

### Processes a command leaves running are tracked

[`index.ts`](../extensions/bash/index.ts) records each command's process group, and the shell's jobs (`jobs -l` when it exits and before a `disown`; a command's own `trap … EXIT` is chained, with the exit status in `$?`). The lines that record them go before the command only in the tool's `execute`, so the transcript and every other extension's `tool_call` handler see the command as written: added to the call's input in a `tool_call` handler, as they were until 2026-11-24, they reached the handlers loaded after it, and the `*)` of their `trap` wrapper made a delegated child's own-writes tracker take every file another agent changed during the child's bash calls; fix_loop then told the child to undo the parent's two new files, and it moved them out of the checkout. When a call ends, [`leftovers.ts`](../extensions/bash/leftovers.ts) lists the live processes of that group whose parent is gone. Those that are the shell's jobs (`./server > server.log 2>&1 &`, parallel jobs, every process of a backgrounded pipeline) or `tool` commands are adopted, named in the call's result with their pid, and counted as background work. A check every second notices when each one ends and sends its own message that wakes the session, also after the turn. If it left children running in turn, they are adopted then. Leftovers stop when the session ends, not on a harness reload.

The other processes left in the group were started by programs on their own: a helper daemon (git's fsmonitor with `core.fsmonitor`, gpg-agent, an ssh ControlMaster), or the `&` jobs of a nested shell (`bash -c 'x &'`, a script that starts a server). After the shell exits they look like its jobs (parent 1, same group), but a daemon never ends. Adopted, one kept a session reporting background work for over two hours. So they are named once in the result as not tracked: their end is not reported, they are no background work, and they outlive the session. `/jobs` lists them apart while they run. A command that replaced its shell (`exec`) leaves no record of its jobs, so everything it left counts as a job. So does everything a command left that starts jobs in its subshells (`( cmd & )`, a `$( … & )`, a pipeline element), found by parsing the command: a subshell's jobs are not in the shell's job table. Named as untracked, a delegated child's `(ci.sh > log 2>&1 &)` woke no one: the child ended its turn "Waiting on the probe run (pid 75477)", its run was delivered to the parent with that as its result, and the work stood still until the parent nudged it (2026-11-24).

A plain `&` job is not the tool's child, so its exit code is unknown: the message says that it ended, and its output is wherever the command redirected it. Output a job writes to the tool's own pipe after the command returned is lost, so the tool guideline says to redirect it to a file.

[`detach.ts`](../extensions/bash/detach.ts) refuses `setsid`: it moves a job into its own process group, out of tracking, and on macOS it does not exist, so the job never starts. The command is parsed with a Bash parser ([`commands.ts`](../extensions/bash/commands.ts), shared by every refusal), so a refused command counts behind `nohup`, `env`, `sudo` or `X=1`, in `&&` chains, functions, `$(…)`, `eval` and `bash -c '…'`, but not in quoted text, comments or heredoc bodies. [`chain.ts`](../extensions/bash/chain.ts) handles a trailing `&` after an `&&`/`||` chain: Bash backgrounds the whole chain, so its setup steps (`cd`, `git worktree add`) run in the job too and fail unseen. The command is rewritten to ` ( setup && { long & }; { __pi_jobs; } 2>/dev/null || : ) || :;` and runs: the setup in the foreground (its errors show), in a subshell, so a `cd` there moves only the chain, as before; the subshell writes its own job table for the tool (a GNU `timeout` job leaves the call's process group and is found only there), and `|| :` keeps a failed setup from ending the command under `set -e`. Refused when the command uses the job table (`$!`, `${!}`, `wait`, `jobs`, `kill %1`: a subshell's job is not in it), when a setup waits or runs a check (`sleep`, a loop, a build or test would delay what follows), in a loop when the setup is more than `cd`/`mkdir`/`export` (the iterations' setups ran in parallel), or in a `bash -c` script. (81fe1b6ef5 wrote `setup && { long & }`, which moved the commands after it into the `cd`'s directory.)

Rewritten instead of refused ([`rewrite.ts`](../extensions/bash/rewrite.ts)): where a refused form's correction follows from the command, the tool makes it, runs the result (handlers loaded after bash see it) and names it in one line of the result. On 2026-12-06, 712 sessions over 48 hours had about 450 refusals, each a turn spent writing the same command again, although the description named every form. Rewritten: a backgrounded chain (above), a publish gated on a pipeline ending in a filter (` ( set -o pipefail; check | tail ) && git commit`, with spaces so a `$(`/`(` before it never reads `$((`/`((` as arithmetic, and checked to still parse as a subshell, [`gate.ts`](../extensions/bash/gate.ts)), a check before a publish on a later line (`check || exit $?`, not when the command starts jobs anywhere (also in `{ … & }`, a loop or a function) or traps and statements follow the publish, whose cleanup an exit would skip, [`checks.ts`](../extensions/bash/checks.ts)), `pkill` by name (`pkill -g "$$,<the session's job groups>"`, [`kill.ts`](../extensions/bash/kill.ts)), and the SEARCH/REPLACE lines of an unquoted `tool edit -` heredoc (escaped, the path lines still expand, [`heredoc.ts`](../extensions/bash/heredoc.ts)). A rewrite whose result its guard still refuses, or that `bash -n` does not parse, is dropped and the refusal stands. No longer refused at all: a pipeline that only inspects (`git status --short | wc -l && git commit`; not `find -exec`/`-delete` or `git diff --check`/`--quiet`/`--exit-code`, which report by status), `pkill -P <pid>` and `pkill -g <pgid>` (not `-P 1`), an expansion on a `tool edit -` path line, and a commit message file in `$PI_SCRATCH`.

A model's `timeout` moves its bash call to the background (with its end reported as for any background call) and kills it only at 10 times the timeout (at least 10 minutes, at most 2^31-1 ms, Node's longest timer), so a hang still ends and the killed git's lock is still removed: 105 calls in the same 48 hours were killed at 30–120 s, mostly `git grep` and builds in a checkout of a million files, and run again. A call a tool makes (`tool bash` from a workflow) does not move, so it is still killed at its timeout. A `&` job that moved to a process group of its own (GNU `timeout` does) is tracked by its pid from the shell's job table; before, it was missed and `goal wait` said nothing ran.

Why: the most repeated correction in the author's sessions was an agent ending its turn "waiting" on a background job that nothing would ever report (22 sessions over 10 days). Instructions alone did not stop it, and refusing `&` (briefly, on 2026-11-14) made ordinary shell scripting impossible.

### Other agents' uncommitted work is not thrown away or committed

Agents share checkouts (a delegated child with shared isolation, parallel threads), and every worktree of a repository shares its stash. [`git.ts`](../extensions/bash/git.ts) refuses `git stash` (all but `list` and `show`), `git reset --hard`, `git clean` unless it is a dry run (`-n`; under `-c clean.requireForce=false` it deletes without `-f`), and whole-tree discards (`git checkout -- .`, `git checkout -f`, `git restore .` unless `--staged` only, `git switch --discard-changes`), also behind `git -C <dir>`. Each refusal names the safe way: `git worktree add /tmp/<name> HEAD` for a clean state, and restoring or committing only one's own paths. Why: on 2026-11-14 a child's `git stash` took the coordinator's and another child's edits out of the checkout, and in two sessions `git stash; <measure>; git stash pop` in a worktree popped another package's stash entry; a written rule did not stop the second one.

[`commit.ts`](../extensions/bash/commit.ts) refuses a `git commit` that would take changes the session's `edit` and `write` tools (also `tool edit` in bash) did not make. For each file it changes, the session keeps the git blob id its last change left, and whether each change started from the content the one before left (the first from HEAD; a change that starts from HEAD starts over). Before the commit runs, each path it takes (working tree for `-a`, `--only`, pathspecs and a `git add` earlier in the same command; index for a plain commit) must hold that content, and its record must be clean. The refusal lists each path and why (changed since your last edit, changed between your edits, dirty before your first edit, not changed by your tools); after `git diff` shows the changes are the agent's own (a formatter, a delegated child), `PI_COMMIT_CHECKED=1 git commit …` runs it. Why: on 2026-11-14 `git commit --only a b` took another agent's edits to those files, made between the agent's diff check and its commit. A bash command's change to a file it writes counts as the session's ([`writes.ts`](../extensions/bash/writes.ts)): a redirect target (also bare `> f` and `>& f`), `tee`, `sed -i`/`perl -i`, a formatter or fixer told to write (`prettier --write`, `biome … --write`, `eslint --fix`, `ruff format`, `gofmt -w`, `rustfmt`, `black`, behind `npx`/`uv run` too), a `cp`/`mv`/`install`/`ln` destination (`-t dir` too), `rm`/`touch`/`truncate`, `sort -o`, `curl -o`, `wget -O`, `git checkout|restore|rm|mv` paths, `dd of=`, or the path of a write call in an interpreter's inline code (`open(p, 'w')`, `writeFileSync('f'`, not a path it only reads), after the command's `cd`s and with its variables; the tool reads those files before the call and compares after it, and only for a call that ended within 10 s in the foreground. A file it only reads (`cat`, `git diff`, a test run) is not its change: 81fe1b6ef5 counted every named file, so a `cat a.ts` while another agent edited a.ts took their edit into the next commit. `export PI_COMMIT_CHECKED=1` before the commit counts as on it. The records are also written to the session as `commit-record` entries (with the session's id) and read back when a new process opens it (t3 restarts a thread's process); a fork does not read its parent's. Why: on 2026-12-06, 148 of 150 refusals in 48 hours were run again at once with `PI_COMMIT_CHECKED=1`; their paths had been edited before a process restart, written by a command that named them (`sed -i`, `cat > f`, a Python script), or the override was exported. Limits: a change in the milliseconds between the check and git's read still goes in; a file a program changes without the command naming it (a generator, a formatter over a directory) or a delegated child in its own process changes still reads as someone else's; files under a git clean filter (LFS, CRLF conversion) are reported.

[`message.ts`](../extensions/bash/message.ts) refuses a `git commit` (also `--amend`), `git commit-tree` or `git tag` that reads its message from a file: `-F <file>` in any spelling (`-Ff`, `-aF f`, `--file=f`, `--file f`, behind `git -C <dir>`, in any part of a chain), and `-F -` or `-F /dev/stdin` with stdin redirected from a file (`< f`). The refusal shows the form to use instead, the message on stdin from a quoted heredoc in the same command: `git commit --only <paths> -F - <<'EOF' … EOF`. Why: on 2026-11-15, in four sessions, agents wrote messages to fixed names in the shared /tmp (`/tmp/msg.txt`, `/tmp/c5.txt`) and committed with `-F` a few calls later. Parallel agents on the machine overwrote each other's files in between, so commits went out with another agent's message, and the prompt's "commit via -F" invited the file. Without `-e`, git's cleanup for a message from `-F` is `whitespace`, so `## Why` headings are kept. Not refused: a file in the session's own `$PI_SCRATCH`, which no other agent writes (all 19 refusals on 2026-12-06 were such a file); a file piped in (`cat f | git commit -F -`), and a message edited in an editor (`-e`, a `git rebase -i` reword), whose `strip` cleanup drops `#` lines. The command line cannot tell a scripted editor from a person's, or a message with headings from one without, so a `--cleanup=verbatim` hint there would also fire on harmless commands. To reword HEAD, `git commit --amend -F - <<'EOF'` keeps the headings.

The harness's [`biome.json`](../biome.json) turns biome's formatter and linter off: the harness has no biome convention, and `node_modules/.bin/biome` is vendor/pi's, so `biome format --write <file>` reformatted a whole harness file with biome's defaults, another agent's uncommitted edits included. vendor/pi keeps its own config when biome runs from vendor/pi; run from the harness root on vendor/pi files, biome stops with "nested root configuration" and changes nothing.

### `tool` inside bash

[`bridge.ts`](../extensions/bash/bridge.ts) gives every bash call a `tool` command that runs any tool the agent can call, through the session's normal tool pipeline (validation, hooks, permissions), recorded as a nested call:

```sh
npm run build && ./app --screenshot shot.png && tool read shot.png
tool web_fetch --url https://example.com
tool lens_diagnostics --args '{"source":"lsp","scope":"paths","paths":["src/a.ts"]}'
```

- Required parameters are positional. Others are passed as `--name value`, with repeated options for arrays, JSON for objects, or as one object with `--args <json|->`.
- Text goes to stdout. Failures go to stderr with exit code 1, and usage errors exit with 2, so `&&` and `set -e` work. Images are attached to the bash result.
- Transport: one Unix socket per bash call. A client that dies (`timeout 5 tool …`, `kill`) aborts its call.

`tool <name> … > out 2>&1 &` runs any tool in the background, e.g. `tool workflow --code '…' > wf.out 2>&1 &` followed by more work in the same command. A client the command leaves running keeps its call: the socket stays open while the call's process group lives, so a client still starting when the command returns connects too. The client is a leftover process like any other (listed in the result as `tool …`, counted as background work, stopped at the session's end, kept on a reload), but its end is reported by the bridge: one message with its exit code and the tool's result, images included. Its stdout and stderr still go where the command sent them. Whoever takes a process out of the leftovers reports its end (the bridge when the call answers or its client dies, the leftover check otherwise), so nothing is reported twice. A client that ends before the command returns (`tool x & wait`, a fast call) leaves nothing to track. Only a client the command's shell started directly counts: in `a && tool x &` the job is the subshell running both, reported as a plain leftover.

Why: tool calls in one response run in parallel, so dependent steps cost one model request each. A script expresses the order. Pi's JavaScript code-mode tool saw 4 calls against 4,841 bash calls, so bash became the one way to script.

### `tool edit -`

[`edit-blocks.ts`](../extensions/bash/edit-blocks.ts) accepts SEARCH/REPLACE blocks (aider's format) for several files on stdin, validates each file atomically with tolerant matching (`edit-match.ts`), applies every valid file as one `edit` call, and leaves only failing files unchanged with nearest-match diagnostics. That way pi-lens checks it and the metrics count it.

```sh
tool edit - <<'EOF' && npm test
src/a.ts
<<<<<<< SEARCH
old
=======
new
>>>>>>> REPLACE
EOF
```

Why: agents edited files with inline Python scripts almost twice as often as with `edit` (813 against 451), mostly to edit several files and then run a check in the same step.

## workflow and fix_loop

[`extensions/workflow`](../extensions/workflow) lets the agent write a TypeScript script that does a procedure in code and calls a model only where a judgment is needed. Only the script's return value reaches the conversation. The full API, as the model sees it, is in [`api.d.ts`](../extensions/workflow/api.d.ts):

| Global | Purpose |
| --- | --- |
| `tools.<name>(args)` | call any session tool, awaited until its answer exists; typed from the session's tool schemas |
| `shell(cmd)`, `` sh`…` `` | run shell commands, with values quoted safely |
| `llm(prompt, { schema })` | one model request; JSON answers validated against a schema; cached per session |
| `delegate(params)` | t3's `delegate_task`, awaited: a child agent (in T3 Code a delegated task with its own thread) with `run`, `compact`, `steer`, `stop`, `fork`; with `schema` it returns a validated `result` |
| `phase(name, fn, { budget })`, `plan.expect(names)` | named, nestable, repeatable steps with their own budget; the page and `workflow { status }` show them as a tree |
| `map(items, fn)` | bounded concurrency |
| `changes()` | the files and diff changed during the run |
| `budget` | the run's USD limit and what it has spent |

### Every tool as a typed, awaitable function

The workflow tool's description declares `tools` with a TypeScript signature for every tool a script can call ([`signatures.ts`](../extensions/workflow/signatures.ts)), generated from the session's tool schemas whenever its tools change (the tool's `prepareLoadout`, Pi's hook for describing a loadout). It is kept compact, since the description goes with every request: parameter names and types, objects three levels deep, then `object`, and a tool's first sentence only when it is short and says more than its name. api.d.ts keeps a generic declaration for saved workflows' type checks.

Each call resolves once its answer exists. `tools.ask_user` resolves to the answers: it waits until they exist or the run stops (whatever `wait_minutes` says), and a resume may ask again. `tools["mcp__t3-code__delegate_task"]` is `delegate` itself. There is no separate `ask()`.

### delegate_task, extended by the harness

t3's `mcp__t3-code__delegate_task` gets four parameters from the harness ([`delegate-tool.ts`](../extensions/workflow/delegate-tool.ts)), for the model directly as for workflows:

| Parameter | |
| --- | --- |
| `schema` | JSON Schema of an object: the child must return its result with `submit_result`; it comes back in the task's result |
| `system` | replaces the child's system prompt |
| `tools` | the child's tool names, instead of its default set |
| `template` | a [session template](templates.md) the child starts from: the template's session (built or rebuilt when stale) is forked on the template's model, passed to t3 as `forkSessionFile`; its description lists the templates usable from the session's directory |

The tool is t3's: its MCP bridge loads before the harness, and Pi keeps the first registration of a name, so a harness tool of the same name would never run. The seam is Pi's tool pipeline instead. The harness adds the four properties to the registered tool's parameter schema in place, at session, run and turn start (the bridge registers its tools anew on some events), before any call is validated, so the model sees them. A `tool_call` handler, which runs for the model's calls and for those a workflow makes, turns them into a delegation spec and the task into its first message, and passes t3 the rest. Invalid arguments block the call with the reason. `fork` and `forkThreadId` go to t3 untouched (a t3 that does not know them refuses them), checked first: a fork takes its source thread's provider, model, options, system prompt and tools, so it goes with none of `target`, `system` and `tools`. A fork always gets a spec: its own marker must follow the one it copied from its source. A `template` is resolved in the handler (built or rebuilt under its lock), checked against `target.model`, and becomes `forkSessionFile` and the template's model for t3; it does not go with `fork`.

The protocol ([`delegation.ts`](../extensions/workflow/delegation.ts)): the spec, `~/.pi/agent/delegations/<id>.json`, holds the system prompt and tool names (each optional), the result schema and the caller's session. The child's first message holds a marker line `harness-delegation: <id>`, a readable summary of the spec, the brief ("when the plan no longer fits, ask with options: continue / replan / stop, rather than guess"), then the task; later messages start with `harness-delegation: <id> run <n>`. In the child, the workflow extension ([`child.ts`](../extensions/workflow/child.ts)) takes the latest first-run marker whose spec exists from the session's user messages, so the spec survives a resume and a restart of the child's Pi, and a fork's marker wins over its source's. It replaces the base prompt with the spec's system prompt and makes its tools the active set, each only when the spec has it; an unknown tool name fails the run before any request.

With a `schema`, the child gets a `submit_result` tool whose parameters are the schema, so Pi validates the result and a wrong shape goes back to the child as an error. A run cannot end without a result: `agent_before_settle` reminds the child, at most twice, then the run fails. The run's final message ends with the result as JSON (a `message_end` replacement), so it is part of the task's result wherever t3 reports it (`task_status`, the parent's wake message). The child writes its state (session, cost after every response, each run's text without that block, result or error) to `<id>.result.json`.

### delegate() in workflows

`delegate(params)` ([`delegate.ts`](../extensions/workflow/delegate.ts)) is that tool, awaited: the same parameters without the task and the waiting. It returns a handle:

| | |
| --- | --- |
| `h.run(message)` | the first run delegates (`delegate_task`), later runs resume the same thread (`t3_thread_send`) |
| `h.compact(instructions?)` | sends `/compact <instructions>`, Pi's own command (t3 maps it to Pi's compaction); the child reports every compaction in its state, so one that did not happen or failed ("Nothing to compact") throws |
| `h.warm(duration)` | sends `/warm <duration>` (`2h`, `until 18:00`, `off`), the harness's [`/warm`](#warm-and-keep_warm): holds the child's prompt cache warm, e.g. while the workflow does other work before its next run |
| `h.steer(text)` | steers the running turn (`t3_thread_send` in steer mode) |
| `h.stop()` | stops the child's work (`task_cancel`); its running `run` fails |
| `h.fork(message)` | a new child forked from this one's thread (`fork: true`, `forkThreadId`), running `message`; resolves to the run and its `handle` |
| `h.cost`, `h.threadId` | |

Runs, compactions and warm holds of one child go one after the other; steer and stop act at once. Each is a journaled call, so a resume does not repeat it. The first run is `delegate_task` in wait mode for at most 5 s, so the task, thread and run ids reach the workflow's journal at once, and the wait continues in code with `t3_thread_wait`. Without `target` the child has the caller's provider and model; without `system` and `tools` it keeps the default prompt and tools. Parallel delegates are parallel tasks. With `template` it starts from that [template](templates.md) on its model: in t3 a fork of its session file, in-process Pi's session fork of it; the template is resolved (and rebuilt when stale) at the first run.

Outside T3 (terminal, tests) each child is an in-process Pi session with the same semantics: the same spec, messages and child extension (plus `ask_user` and `/warm`), `/compact` is Pi's compaction (`session.compact`), `/warm` the same command, steer and stop reach the session, and a fork is Pi's session fork (`SessionManager.forkFrom`). The model is `target.model`, else the caller's.

### Questions go to the parent

A delegated child that does not know how to go on asks with `ask_user` (blocking; its brief says to ask with options rather than guess). The question goes up the chain, as in a condition system, not as an exception ([`ask.ts`](../extensions/workflow/ask.ts)):

- `delegate({ …, onAsk: async (questions) => answers | undefined })`. The handler gets `[{ id, title, options? }]` and may answer from data, with `llm()`, by asking its own parent (`await tools.ask_user(...)`), or throw to stop the run (the child is cancelled).
- In t3 the child's question is a pending request in its thread. A `t3_thread_wait` does not end on it (only on the run's end; t3 reports the question to the calling thread), so with a handler the workflow waits in 2-second slices and looks for pending requests in between (`t3_pending_request` list and read), calls the handler and responds with its answers. t3 still notifies the session running the workflow of the question; by the time it reads it, the question is usually answered. The child's blocking `ask_user` returns them as its tool result, and the child continues in the same turn. Each request is handled once.
- Returning `undefined` passes the question up unchanged: in t3 it stays pending and t3 reports it to the parent thread, so the session running the workflow (the orchestrator, or at top level the user) answers it as before. In-process it goes to that session's own `ask_user`.
- In-process children load `ask_user` with a headless UI whose questions dialog is the same handler.
- Every question and its answer (or that it passed up) is a journaled call (kind `ask`), so a resume replays the answer instead of calling the handler again.

The parent counts the child's cost against the workflow's budget while it runs, cancels the T3 task when the run is aborted or over budget, and returns the run's text, result, cost, thread, the files the working tree changed meanwhile (`changed`, other agents' changes too) and the files the child's own tool calls changed (`wrote`: `edit`/`write` paths, and files a `bash` call changed during its run and names; [own-writes.ts](../extensions/workflow/own-writes.ts)). Spec and state are deleted when the workflow ends; files older than a day are swept at startup. Why: on 2026-11-14 a workflow with six in-process children ran 233 minutes for $107, and the user could not see, steer or stop any of them.

### Phases

Phases make a run's process visible without fixing its shape ([`phases.ts`](../extensions/workflow/phases.ts)). `phase(name, fn, { budget? })` runs `fn` as a named phase. Phases nest and repeat; iterations are numbered ("review · round 2"). `plan.expect([...])` names the phases expected next in the current scope; it can change at any time and is only for display. The current phase follows the script's async context, so parallel phases count their own calls and cost.

- The journal records each phase's enter and exit and each plan, and every call's start names its phase, so the tree is the same on every replay.
- The page and the dashboard's live view show the phase tree above the calls: done, running, expected (planned, not started since), failed, over budget, interrupted, with time and cost (its calls' and its sub-phases') against its budget. `workflow { status: "<id>" }` returns the same tree as YAML data.
- A phase over its budget throws `PhaseBudgetExceeded`, which the code can catch. Its calls in flight are aborted (a shell command's process group is killed, a delegate's task cancelled) and record that failure, so a resume replays it.
- Inside a phase, `h.run(message)` prepends a short header: the phase path and the plan of its scope (`[workflow phase: review › fix | plan: build ✓ · review (running) · deploy (expected)]`), unless `{ header: false }`. The header is not part of the call's key.

### Durable runs

Every run is durable ([`durable.ts`](../extensions/workflow/durable.ts), [`journal.ts`](../extensions/workflow/journal.ts)). It gets an id and an append-only journal, `~/.pi/agent/workflows/<id>/journal.jsonl`, next to a snapshot of the working tree at its start (for `changes()`) and its page. Every call to the outside (`shell`, `tools.*`, `llm`, `delegate` runs and operations, a child's questions, `workflows.*`, `changes`) has a key: its kind, a hash of its canonical arguments, and its occurrence among calls with the same kind and hash (`shell:3fa2c9d1e0b4#2`). It is not a global sequence, because parallel calls (`map`, `Promise.all`) finish in varying order. The journal records `start` before a call and `done` or `failed` after it, fsynced. Delegate runs add `meta` entries as soon as they know their spec, t3 task, thread and run, or their child session file. A nested workflow's calls have keys inside its own (`workflow:…#1/shell:…#1`), so a replayed one skips them and they do not shift the numbering outside.

**Resume** runs the same script from its start. A call with an outcome runs nothing and returns or throws it. The first call without an entry runs live. Calls started without an outcome were in flight when the process died:

- A delegate run reattaches. In t3 it waits for the recorded run. When the run id is unknown (the start was in flight), it waits for the child's report in its state file if the child started the run. Otherwise it repeats `delegate_task` (or `t3_thread_send`) with the same `clientRequestId`. t3 dedupes that only within one MCP session, that is one Pi process: on 2026-11-14 a real crash and resume got a new task for the same id, and the agent's work ran twice. That is why the ids are journaled within seconds and the state file is checked first. An in-process child reopens its session file. A child whose own run was cut off gets a message, numbered as the same run, to continue.
- `llm`, `changes()` and `workflows.*` run again. A nested workflow has no effects of its own: its calls are journaled one by one.
- `shell` and `tools.*` do not rerun blindly. The resume does not start and names them; the agent checks and resumes with `inFlight: "rerun"` or `inFlight: "fail"` (they throw `InterruptedCallError`, which the script can catch). A call made with `{ idempotent: true }` reruns without asking.

`Date.now()`, `new Date()` and `Math.random()` in the script return recorded values on replay, by occurrence (a prelude in the script's vm realm, [`compile.ts`](../extensions/workflow/compile.ts)). While recorded calls remain that the script has not asked for again, a new call waits, since in parallel code a recorded one may still come. When nothing can bring one any more (no call or script timer runs), the script took another path. The resume then stops as `diverged`, with an error naming the recorded call and the new one, and nothing of the new path runs. Costs replay with the calls, so the budget covers the whole run. `resume` with `budget` sets a new limit, kept for later resumes.

**Stop.** `workflow { stop: "<id>" }` stops a running run from any session: it writes `stop.json` into the run's directory, which the process holding the run polls ([`stop.ts`](../extensions/workflow/stop.ts)). The script's pending calls reject, and the run ends as `stopped`, which can be resumed. Shell calls in flight are killed with their process group, and tool calls are aborted. They record no outcome, so a resume asks for `inFlight` as after a crash. A killed command has certainly stopped, but it may have done part of its work (a commit without its push), so running it again is still the agent's decision. Calls made with `idempotent: true` run again without asking.

By default delegates keep running. Their work runs under a signal of its own, which a plain stop does not abort. The process keeps the run's lock and journal until they end, records their outcomes, and the end entry lists them (`lingering`). A resume in the same process adopts them: it waits for their outcome instead of reattaching. A resume elsewhere is refused while they run. `stopChildren: true` cancels them (`task_cancel`, or an abort in-process), also later for a stopped run whose children still run. A resume then asks a cancelled child to continue. Stopping a run that ended, or an unknown id, is an error. The stopped run's result message says how to resume or edit it.

**Edited code.** `workflow { resume: "<id>", code: "<new code>" }` continues a run with changed code, also one that failed or completed. It costs nothing again for the calls the new code repeats. An `edit` entry records the code (its hash, and the source), which is the run's code from then on. A recorded call answers when the new code asks for it with the same key, and only after every recorded call that had finished before it started. So an equal call added or removed before it does not take its result through the occurrence number. Where strict replay would stop as `diverged`, the new code takes over. A `takeover` entry records the position (the call, how many calls were replayed) and the recorded calls left unused, and from then on every call runs live. The result names the unused calls ("3 recorded calls not used by the new code"). A delegate run in flight at the stop is adopted only when the new code asks for the same call. An unused one is cancelled, unless it already finished, in which case its result stays recorded but unused. Effects of the old code before the edit (commits, files) stay. Without `code`, a resume stays strict, because the same code taking another path means non-determinism.

**Interruptions.** A run stops as `interrupted` (resumable) when its session ends (background calls stop with `SessionEnded`) or when its tool context goes stale: a harness release reloads the extensions, and the old context can no longer call tools (`ContextStale`). Calls stopped by the run's own abort record no outcome; they stay in flight. A t3 child keeps working through an interruption, so the resume reattaches to it. The session records each run's start and end (`workflow-run` entries). When a session starts, every run it started that died with its process, or ended interrupted, and that no process runs (a lock in the run's directory) is offered once in a message that wakes the agent. The agent resumes it with `workflow { resume: "<id>" }`. A resume needs the session's tools (t3's for agents), which only a tool call has, so it goes through the agent. The final result arrives, as always, as the message ending the resuming call.

**What the journal cannot protect.** Effects outside these calls are not journaled: a script that writes through a side channel, a shell command whose effect depends on time, or a command a crash cut off mid-way. A shell command keeps running after its Pi process died (its own process group), so check before choosing `rerun`. A saved workflow whose file changes between the start and a resume diverges or replays what the old one recorded. The journal holds the code (the start's and every edit), so runs resume as they were.

**Cleanup.** Journals of ended runs are deleted a day after they end. Interrupted and stopped ones are kept for a week, for a resume (`sweepRuns` at startup).

### Seeing a run

[`render.ts`](../extensions/workflow/render.ts) turns a journal into a self-contained page: `renderWorkflow(entries)` is pure, so the same journal gives byte-identical HTML (snapshot test). Calls that overlap in time form a parallel group drawn as lanes side by side, and groups follow each other. Above them the phase tree (see [Phases](#phases)). Each node shows the kind, a short label, the status (running, done, failed, replayed, interrupted, stopped, unused), duration and cost. A delegate node also shows its model and t3 thread link. The header has the total time, cost against budget, and open against done calls. A run resumed with edited code shows a "new code from here" marker where each version took over, and lists every version with its hash and source. It uses only t3's theme variables and html_render's layout rules.

- **In the thread** ([`runs.ts`](../extensions/workflow/runs.ts)): the harness calls t3's `html_render` itself, as a nested call of the workflow's own tool call, at the start (in the calling run) and at the end, in the run the result message wakes (at its first finished assistant message). t3 accepts a page only while a run of the thread is active. A real-thread experiment on 2026-11-14 got it rendered from an earlier run's call while a later run was active, and refused with `parent_not_active` while the thread was idle. At the woken run's `turn_start`, t3 had not adopted the run yet, so a refused end page is tried again at the next messages (3 times). When the call's context went stale, the result asks the agent to show the page at its path. `workflow { show: "<id>" }` shows it on request. Outside t3, nothing is rendered.
- **Live in the dashboard** ([`dashboard/server/workflows.ts`](../dashboard/server/workflows.ts)): `/workflows/<id>` serves the same page, updated through server-sent events on every journal append, and `/workflows` lists recent runs. The workflow's immediate result names the URL, and in t3 the harness opens it in the preview panel (`preview_open`).

Why: on 2026-11-14 a workflow had run 130 minutes ($15.87, one Opus agent) when a t3 restart would have lost it, and no one could see its progress.

Saved workflows become tools of their own: `<repo>/.pi/workflows/<name>.ts` for a project (`<repo>`: the session's repository or worktree), [`workflows/`](../workflows) for every session ([`library.ts`](../extensions/workflow/library.ts)). `<name>` is a letter, then letters, digits, `_` or `-`. The folders are read before and after every turn, so a workflow the agent saves is a tool from its next turn, and on every `workflows.*` call, so a run finds one saved a moment ago. A deleted file's tool is withdrawn. A file that cannot be used (its name, a syntax error, invalid `meta`, a name another tool has) does not keep the others from loading: its problem goes to the model once as a message (again if it breaks again after a fix), and `workflows.<name>` fails with it. Why: on 2026-11-23 `.pi/workflows/design-rollout.ts` was skipped for the `-` in its name; the problem went only to a UI notification, which t3 does not show, and the agent saw just "no saved workflow design-rollout".

A saved workflow's `meta.workspace` names the input properties that say where a run works: a directory, or paths whose git checkout (e.g. another worktree) the run then works in ([`workspaceOf`](../extensions/workflow/library.ts)). Its shell commands, `changes()`, in-process delegates and its `cwd` are then that checkout's. A nested `workflows.*` call shares its caller's directory, so one that would work elsewhere is refused.

A bash call's own writes ([`own-writes.ts`](../extensions/workflow/own-writes.ts)) follow its `cd`s: a relative path in it starts where the command is at that word, and the checkouts it goes into are compared before and after it too.

[`fix_loop`](../workflows/fix_loop.ts) is the shipped workflow. It hands a failing check with a clear error and a known set of files to a cheaper child agent (Sonnet) with a short context. The workflow runs the check itself before the first round and after every round, so "green" means the check's exit code, not the child's claim, and no change of the child's outside `files`. Only the child's own changes (`wrote`) count: a change of its outside `files` is sent back to it to undo and reported as `outside` while it remains; files others (the caller, other agents) change in the same tree meanwhile never reach the child, never block green, and are reported as `changedByOthers`. The returned diff covers `files` and `outside` only. Why: attributing the whole tree's diff to the child sent it 4 rounds to "undo" files the parent was editing in parallel (2026-11-16).

fix_loop works where its `files` are: in `cwd` when given, else in the git worktree holding all `files` when that is not the session's (`meta.workspace`). The child gets absolute paths and is told to run its commands there, since a t3 child works in its thread's checkout. Why: on 2026-11-23, with `files` in another worktree, the child looked at the main checkout and changed nothing; with absolute paths the second run did the work but kept sending the child rounds to undo files other agents changed in the main checkout. Its bash command `cd <worktree> && … src …` was read as naming the main checkout's `src`, so those files counted as the child's own.

Why: in one large project, repair chains (failed check → … → green) cost 17% of all spend, 59% of it cache reads of a median 379k-token context per turn.

## ask_user

[`extensions/ask-user`](../extensions/ask-user/index.ts) asks whoever directs the agent: at top level the user, as a delegated child its parent (T3 reports a child's card to the parent thread as a pending request). One call is one dialog: in T3 a single card with every question, each also accepting typed text; in the terminal, one question after another.

The call blocks until it is answered, up to `wait_minutes` (default 15), and the answers are its result. The wait ends early when:

- the dialog is answered or dismissed;
- a user message arrives: a reply in the chat instead of on the card. Its text answers every question (the result notes that it was a chat reply), the dialog closes (Pi's `dismiss`, so the T3 card disappears), and the message is consumed, so the conversation does not get it a second time. Any user message during the wait counts: while the agent is blocked on its questions a message is almost always the reply, and an unrelated instruction still reaches the agent in full;
- the turn is aborted: the dialog closes and the call fails.

When the time runs out, or at once with `wait_minutes: 0`, the call returns that no answer is there yet. The dialog stays open and its answers arrive later as a message that steers the running turn or starts a new one. Calls do not queue behind each other. It is a direct tool, so tools can call it too: a workflow's `tools.ask_user` (which waits until answered) and `tool ask_user` in bash. A waiting `ask_user` is the one tool call that never moves to the background (`WAITING_TOOLS` in [`extensions/background`](../extensions/background/index.ts)): after two minutes it would cut every wait short, and on the user's message it would detach before the message could answer it.

Why it blocks: until 2026-11 it followed Codex's asynchronous `request_user_input` contract and returned `{"accepted":true}` at once. Agents then went on guessing or ended their turn instead of waiting, and a reply typed in the chat left the card open. Parts of the tool description are taken from Codex CLI (Apache-2.0, see [NOTICE](../NOTICE)). In T3 it needs the [patches](install.md#t3-code-integration).

## web_search and web_fetch

[`extensions/web`](../extensions/web/index.ts). Pi keeps no server-tool blocks in its messages, so, as in Claude Code's WebSearch, each call is its own small Messages request to Haiku with Anthropic's `web_search_20250305` or `web_fetch_20260309` server tool. It returns the findings as text and reports its usage, so the cost counts toward the session and shows in the metrics. This works whatever model the session runs on.

`web_fetch` always fetches fresh: `use_cache: false` bypasses Anthropic's fetch cache, which served a Commission PDF last retrieved three months earlier ("Last updated: 20 August 2026" while the live file said 6 November). `allowed_callers: ["direct"]` keeps the fetch a plain tool call: that version otherwise lets the model call it from code execution (dynamic filtering), which returns no document to read. Without a prompt the tool returns the document's text: for a page the fetcher's text, for a PDF the text [`pdf.ts`](../extensions/web/pdf.ts) extracts with poppler's `pdftotext -layout` (on `PATH`, in `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin`, or `PDFTOTEXT_BIN`), both truncated at 2000 lines or 50 KB. Without poppler, or for a corrupt PDF, the call fails and says so; with a prompt the model answers from the fetched PDF itself and needs no poppler.

**Local documents.** Some documents are read on this machine instead of through Anthropic's fetcher, and all of them take one path in [`index.ts`](../extensions/web/index.ts): without a prompt the result is the document's text, truncated like a fetched page; with a prompt, a plain request to Haiku (no server tool) answers from the first 400k characters, and the result ends with `Source: <url> (<how>)`. `details.source` says where a document came from: `anthropic`, `github-api`, `http` or `browser`.

- **GitHub through the API** ([`github.ts`](../extensions/web/github.ts)). Anthropic's fetcher runs on shared IPs that github.com often answers with 429 (`Could not fetch https://github.com/0xtlt/forge: too_many_requests`), and its text of a repository page is mostly navigation. So github.com and raw.githubusercontent.com URLs of any repository go through the GitHub API with the user's token: `GH_TOKEN`, else `GITHUB_TOKEN`, else `gh auth token --hostname github.com`, looked up once per process. Without a token, and for URLs it does not cover (profiles, gists, wikis, Actions, GitHub Enterprise hosts), the normal path runs. A failed API call (a private repository without access, an exhausted rate limit) also falls back to the normal path; the error stays in `details.githubError` and in the message if that path fails too. A 429 or 5xx is retried once after 1.5 s: GitHub answers deep history pages that way under load.

  | URL | Document |
  | --- | --- |
  | `/<o>/<r>` (also `.git`, trailing `/`, `#readme`, a query) | description, homepage, topics, license, stars, forks, watchers, open issues and open PRs, created and last push, archived and fork flags, default branch, primary language and language shares, commit count of the default branch, contributors (anonymous included), first commit, latest release, then the README. One GraphQL query and, in parallel, the contributors count (the `last` page of `per_page=1`), the README and the oldest commit (the default branch's last history page) |
  | `/blob/<ref>/<path>`, `/raw/…`, `/tree/<ref>/<path>`, raw.githubusercontent.com (also `refs/heads/<branch>`) | a file's exact text in a code fence, or a directory listing (folders first, sizes); binaries, symlinks and submodules say what they are. A ref may hold slashes (`release/1.0`): the longest branch or tag the path starts with is the ref (`git/matching-refs`), else the first segment (a SHA) |
  | `/issues/<n>`, `/pull/<n>[/files…]` | title, state, author, dates, labels, assignees, milestone, body, all comments (up to 300); a PR adds branches, merge state, change counts, requested reviewers, reviews, review comments and changed files. A part that fails reads `Could not be read: …` instead of failing the document |
  | `/issues`, `/pulls` (with the page's `q`) | the search API's matches, newest first, 50 |
  | `/releases`, `/releases/latest`, `/releases/tag/<tag>` | release notes, assets, dates, 20 releases in the list |
  | `/commits[/<ref>[/<path>]]`, `/commit/<sha>` | the last 50 commits; one commit's metadata, message, changed files, then its diff |

- **Pages the fetcher could not get, or only a browser can read** ([`challenge.ts`](../extensions/web/challenge.ts)). When the fetcher returns `url_not_accessible`, `too_many_requests` or `unavailable` (its IPs were refused or it failed), or a thin document, the page is fetched once over plain HTTP from this machine. A bot challenge or JavaScript shell there, or a thin document with challenge or JavaScript signs, means the page is rendered in a background tab of the fabric browser ([`browser.ts`](../extensions/web/browser.ts), started with `fabric up` when none answers) once the challenge clears and the text settles; a challenge still there after 30 s keeps its tab open for the user to solve, and the error names the session's preview tools when it has them. Otherwise, for a fetcher error: a readable non-HTML text body (plain text, JSON, Markdown, XML) is the document itself; an HTML page is rendered in the browser, whose text keeps the layout that stripping tags loses. When this machine gets an HTTP error, nothing, or a binary document, the fetcher's error stands. Errors another IP would not fix (`url_not_allowed`, `invalid_input`, …) are returned as they are.

## explore

[`extensions/explore`](../extensions/explore/index.ts), inactive unless the [`explore` experiment](../prompt/experiments/explore.md) switches it on. The caller asks a cheap explorer model (Haiku 5.5) one question about the code. The explorer works in an in-process Pi session of its own ([`explorer.ts`](../extensions/explore/explorer.ts)) with `read`, `grep`, `find`, `ls` and a read-only `bash`: a command that would change files ([`metrics/shell.ts`](../extensions/metrics/shell.ts)) is refused. It ends with `report`, whose result terminates its loop: an answer plus ranked line ranges, one `path:start-end why` per line. The ranges are plain text because through the gateway Haiku's array-of-objects arguments lost the field, or leaked into the answer as `<parameter name="ranges">…`. A leak like that is recovered, and an explorer that writes its report as text is asked once to call `report`. After 24 turns it is told to report; 6 turns later it is stopped. Its bash commands get a 60 s timeout.

Antigravity (`agy`) sessions get the same in-process explorer through the pi-harness MCP server ([`agy/mcp/server.ts`](../agy/mcp/server.ts)), in every session: agy cannot switch an MCP tool per session, so the experiment does not run there. Its `cwd` argument points the explorer at another checkout, and earlier ranges are always returned again, since the server cannot see Antigravity compact the conversation.

The harness reads those ranges itself ([`ranges.ts`](../extensions/explore/ranges.ts)) and returns them verbatim, so the caller can edit from them. They come in rank order under `budget_tokens` (default 12k), and the range that crosses the budget is cut. A range an earlier explore call returned that is still in context after the last compaction, with unchanged text (content hash), is listed instead of repeated.

Each calling session and working directory keeps a pool of explorers in process state, so a reload keeps it. An idle explorer is reused, so follow-up questions find its earlier reads and its warm cache. Parallel calls get one explorer each, at most 4, and a fifth call waits for one to become idle. The explorer's session file names the caller as parent. Only the call that created an explorer links its session (`details.childSessions`), so its cost counts once under the caller. Calls stay in the foreground ([background](#no-tool-call-blocks-for-more-than-two-minutes-except-a-waiting-ask_user) `WAITING_TOOLS`), because only a result recorded as the call's own keeps the dedupe and the link. Files over 4 MB and binary files are not read. While the tool is active, a call reading code (`read`, `grep`, `find`, `ls`, or read-only bash without URLs, `gh` or `curl`) in a turn right after a turn that only read code gets a one-line hint to ask `explore` instead, once per stretch of such turns.

Why: 54% of Pi turns only read, and each re-reads the whole context. Simulated, handing every run of 2+ read-only turns to Haiku saves up to 27% of spend for about 1% of that in Haiku cost ([research 10 §7](research/context-engineering/10-turns-in-our-sessions.md)).

## goal

[`extensions/goal`](../extensions/goal/index.ts): set, show or finish the session's goal (`set`, `achieved`, `blocked`, `wait`, `show`). While a goal is active, the run cannot end until the goal is achieved (its check must exit 0) or blocked, or until every remaining step depends on a running background job. `wait` also works without a goal: it ends the turn while every remaining step depends on a running job. See [goal.md](goal.md).

[`extensions/thread-wait`](../extensions/thread-wait/index.ts) sends a model's `t3_thread_send` with `mode: "steer"` to the session's own delegated child whose task still runs as `mode: "auto"` ([`send.ts`](../extensions/thread-wait/send.ts); another thread, or a child whose result came, gets the steer as written, and a failed send gets no note): t3 refuses a steer when the thread has no running turn (`thread_not_sendable`, 31 times in 48 hours, coordinators steering a child that had just finished), and `auto` steers a running turn the same way and starts one on an idle thread. A script's own steer is left alone.

## /warm and keep_warm

[`extensions/warm`](../extensions/warm/index.ts) holds the session's prompt cache warm until a time, so the next request reads the cache instead of writing the whole context again.

Pi's warmer stops early on its own: an idle refresh must save at least $0.05 assuming a 15% chance that the user returns, and warming ends 60 minutes after the last request while the agent runs, or after `cacheWarmingIdleMinutes` when idle. When the user says they will be back, or a coordinator waits for its children, those guesses are wrong. A hold (`pi.setCacheWarmingHold`, added in `vendor/pi`) tells Pi that the user returns. Until it ends, every refresh is sent, also past those limits and with the `cacheWarming` setting `"off"`. Pi's own checks stay: a request that cannot be replayed safely, a model without a known cache lifetime, a changed conversation, and a failed refresh end warming.

| Command | |
| --- | --- |
| `/warm 3h`, `/warm 90m`, `/warm 2h30m` | hold for that long (at most 24 hours) |
| `/warm until 18:00` | until a local time, the next day if already past (an ISO date-time works too) |
| `/warm on` | until the next real request, at most 4 hours |
| `--max $2` | with any of them: a budget for the refreshes |
| `/warm off` | end the hold |
| `/warm` | show the hold, its spend and its estimate |

The agent's `keep_warm` tool takes `{ for?, until?, off?, max_usd? }`. Without `for` or `until`, it holds until the next request. Its guideline: use it when the user says they will be back later, or when results arrive later.

- **Storage:** each change appends a custom entry `harness-warm` holding the whole hold (or `null` with the reason it ended). So it survives reloads and restarts: `session_start` sets a hold that is still in the future again. After a restart Pi no longer has the last request to replay, so warming resumes with the next request.
- **End:** at its time; with `off`; with the next real request for the default hold (an explicit hold outlives requests); when the next refresh would take the spend over the budget; or with the session. Spend is the cost of the session's `cache_warm` usage entries since the hold started. A refresh is priced at what the last one cost, or at Pi's estimate from the model's prices if that is more.
- **Cost:** setting a hold reports the price of a refresh (Pi's `warmCost`), the refresh interval (90% of the cache lifetime), and the total until the end. The status line shows the end, the next refresh and the spend.
- **Five-minute cache:** with it, a long hold refreshes every 4.5 minutes, which adds up to about what the misses would cost. The message then says how to switch to the one-hour cache. Retention comes from the request (none sets it today), else the `cacheRetention` setting (the project's `.pi/settings.json` over `~/.pi/agent/settings.json`, read at start and on `/reload`), else `PI_CACHE_RETENTION=long`, else short. The installer sets `"long"`, so this applies to models with only a five-minute tier, or where a setting chose `"short"`.

## /context-limit

[`extensions/context-limit`](../extensions/context-limit/index.ts) caps one session's context: automatic compaction starts once the context passes the limit, instead of at the context window minus `reserveTokens` (16k by default, so 98.4% of a 1M window). It sets `maxContextTokens` with `pi.setCompactionOverrides` (added in `vendor/pi`); for every session, set `compaction.maxContextTokens` (or per model under `compaction.modelOverrides`) in Pi's settings instead.

| Command | Effect |
|---|---|
| `/context-limit 200k`, `1.5m`, `150000` | compact this session above that many tokens; the lower of it and the window's threshold applies |
| `/context-limit off` | back to the configured settings |
| `/context-limit` | show where compaction starts and why |

- **Storage:** a custom entry `harness-context-limit` (`null` removes it), so it survives reloads and restarts and follows the branch: `session_start` and `session_tree` apply the branch's latest one. Forks inherit it; a new session starts without.
- **Effect:** a limit below the current context makes the next prompt compact first. A limit at or below `keepRecentTokens` is refused: after a compaction the context would still be above it, so every turn would compact again. The status line shows `compact above 200k` while a limit is set.

### The compaction decider

A fixed limit compacts tasks that still need their context: the session reads again what it lost, and often compacts again soon after. With the session setting `decideCompactionAbove` (an experiment's or rule's, see [prompt.md](prompt.md#session-settings)), the session decides itself ([`decider.ts`](../extensions/context-limit/decider.ts)):

- **When.** An automatic compaction at the setting's size first asks the session's own model. "Keep" cancels it, and the next question comes 300k tokens later (with 400k: at 700k). When that would be at or past the model's limit (window minus reserve, about 984k on a 1M window), the question says that keeping means keeping up to that limit, where Pi compacts as always, without asking. Neither is an overflow asked about, a manual `/compact`, or a session with its own `/context-limit` or a fixed `maxContextTokens`. The status line shows `compaction check at 400k`.
- **How.** The question is an aside ([`pi.askAside`](../vendor/pi/packages/coding-agent/src/core/agent-session.ts), added in `vendor/pi`): it goes out on the session's exact context, so it reads the prompt cache, and neither question nor answer enters the conversation. Its cost is recorded as usage `aside: compaction-decision`. The question states the context size, what each option means, and the files read or changed in the part a compaction would summarize. The answer is JSON: `compact` or `keep`, what a summary must keep in detail, and a reason. On "compact", that list goes to the summary as instructions (`customInstructions` of the `session_before_compact` result, added in `vendor/pi`).
- **Framing, measured live.** Each decision asks two of four framings, in random order: costs spelled out or not × which option comes first. One of the two, at random, acts; if it fails to answer, the other acts; with neither, the context is kept. Every answer is recorded in a `harness-compaction-decision` entry. The metrics ([`queries/decisions.ts`](../extensions/metrics/queries/decisions.ts), in the dream report's spend facts) show per framing how often it says compact, how often two framings asked at the same moment disagree (split by whether they differ in order, in costs, or both), how often the session touched a summarized file again within 50 turns after a compaction, and what keeping cost compared with a compacted context.
- **Tested** by the experiment `compaction-decider` (400k, then 700k), judged like dream experiments on cost and quality.

## note_improvement

[`extensions/improvements`](../extensions/improvements/index.ts). The agent records friction (a correction, a missing or wrong instruction, a misleading tool) with an observation and a proposal. It only appends to a backlog, so it costs almost nothing during the task. See [self-improvement.md](self-improvement.md).

## pi-lens

[pi-lens](https://github.com/apmantza/pi-lens) adds LSP diagnostics, linters, formatters, autofix, a read guard, structural rules, and code-navigation tools (`lens_diagnostics`, `symbol_search`, `module_report`, `read_symbol`, ast-grep tools behind `pi_lens_activate_tools`).

[`extensions/lens`](../extensions/lens/index.ts) makes every pi-lens setting configurable at two levels:

- **Global:** [`config/pi-lens.json`](../config/pi-lens.json), versioned in this repository.
- **Project:** `<repo>/.pi/pi-lens.json`, any key.

Objects merge key by key, other values replace, and `null` removes a global key. The merged file is written to `~/.pi/agent/pi-lens/<hash>.json` and passed to pi-lens through `PI_LENS_CONFIG_PATH` before pi-lens loads. pi-lens's own `.pi-lens.json` still applies on top.

The one global deviation from pi-lens's defaults is `contextInjection.retain: true`. Without it, an injected finding rides on one request only, so the next request's prefix differs from the cached one and the cache is rebuilt.
