// The harness's bash: nothing a command leaves running goes unreported, and `tool` runs any tool.
//
// The most repeated correction in the user's sessions (docs/research/context-engineering/07, §10:
// 22 sessions over 10 days) was an agent ending its turn "waiting" on a background job: nothing
// woke it when the job finished, so the result reached no one. Instructions alone did not stop it.
// So the tool itself reports every end:
// - a command still running after two minutes, or when the user sends a message, moves to the
//   background, and its end wakes the session with its result: ../background does that for every
//   tool; here a command's process group is added to how to stop it;
// - every process a command leaves running (`cmd &`, a script's server) is tracked, and each one's
//   end wakes the session (leftovers.ts); a `tool` command left running (`tool workflow … &`)
//   keeps its call, and its end brings its exit code and result (bridge.ts);
// - `setsid`, which would move a job out of reach, is refused (detach.ts), and so is a trailing `&`
//   that backgrounds a whole `&&` chain, setup steps included (chain.ts);
// - so is a command that waits idly in the foreground, on CI (`gh run watch`) or with a `sleep` of
//   10 seconds or more, where a background job would wake the session at the same end (wait.ts).
//
// Agents share checkouts, so commands that throw away other agents' uncommitted work are refused
// too (git.ts: `git stash`, `git reset --hard`, `git clean`, whole-tree discards), and so is a
// commit that takes changes the session's edit and write tools did not make (commit.ts), and a
// commit or push gated on a pipeline whose status is a filter's (`tests | grep … && git commit`,
// gate.ts) or run even when a test, lint, build or `tool edit`/`tool write` before it failed
// (`tests; git commit`, checks.ts), and a commit whose message is read from a file another agent may overwrite
// (message.ts), and killing by name (`pkill`, `killall`: kill.ts). A `tool` command fed a heredoc the shell expands (`tool edit - <<EOF` with a
// backtick in the body) is refused too, as is a double-quoted `tool` argument with a backtick substitution (heredoc.ts).
//
// Both rely on the process group: Pi runs every bash command as the leader of its own group
// (detached spawn), and what the command starts stays in it. The tool runs each command after lines
// that write the shell's `$$` (its pid, the group id) to a file named after the call, and the
// shell's jobs (`jobs -l`: every `&` job, each process of a pipeline) to `<file>.jobs` when the
// shell exits and before a `disown`. A command's own EXIT trap runs as well (`trap` is wrapped to
// chain it, with the exit status in `$?`). Only the tool's `execute` adds these lines: the
// transcript and every tool_call handler see the command as written. (2026-11-24: they were added
// to the call's input in a tool_call handler, so the handlers of extensions loaded after this one
// saw them; the `*)` of the `trap` wrapper made a delegated child's own-writes tracker take every
// file another agent changed during any of its bash calls, and fix_loop told the child to undo the
// parent's new files, which it moved out of the checkout.)
//
// Git in the tool's shells runs without fsmonitor (git-env.ts), and the `index.lock` a killed
// call's git left is removed (locks.ts); removing a git lock a live git may hold is refused
// (lock-removal.ts). Shared disks and build dirs: a result names low free disk space and heavy
// builds are refused while it lasts (disk.ts), and so is a cargo target dir in another git worktree,
// whose artifacts collide with this one's (target-dir.ts).

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, type ExtensionAPI, type ExtensionToolContext, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_GUIDELINE, DETACH_AFTER_MS } from "../background/index.ts";
import { sessionJobs, setProcessGroupOf } from "../background/jobs.ts";
import { shellQuote as quote } from "../lib/process.ts";
import { clientCommand, openBridge, TOOL_GUIDELINE, toolBinDir, withImages } from "./bridge.ts";
import { chainRefusal } from "./chain.ts";
import { ungatedRefusal } from "./checks.ts";
import { startsSubshellJobs } from "./commands.ts";
import { changeEnds, changeStarts, commitRefusal, dropSessionFiles, sessionFiles, toolPath } from "./commit.ts";
import { refusal, setsidCommands, systemGuideline } from "./detach.ts";
import { gateRefusal } from "./gate.ts";
import { withGitConfig } from "./git-env.ts";
import { withScratch } from "./scratch.ts";
import { gitRefusal } from "./git.ts";
import { groupRunsGit, locksText, removeStaleLocks, wasKilled, workDirs } from "./locks.ts";
import { headRefusal } from "./head.ts";
import { killRefusal } from "./kill.ts";
import { type DiskOptions, diskWarning, heavyBuildRefusal } from "./disk.ts";
import { lockRemovalRefusal } from "./lock-removal.ts";
import { scratchDir } from "./scratch.ts";
import { targetDirRefusal } from "./target-dir.ts";
import { toolHeredocRefusal, toolQuotedArgumentRefusal } from "./heredoc.ts";
import { messageFileRefusal } from "./message.ts";
import { waitRefusal } from "./wait.ts";
import { defaultPs, type Ps } from "../lib/ps.ts";
import { adoptLeftovers, leftText, type Untracked, untrackedText } from "./leftovers.ts";

/** The file the shell's jobs are written to, next to the group file. */
export const jobsFile = (file: string) => `${file}.jobs`;

/**
 * The lines put before a bash command: the shell's pid (its process group) into `file`, and its jobs
 * into {@link jobsFile} on exit and before `disown` (which drops jobs from the table). `trap … EXIT`
 * in the command sets the handler run after the jobs are written, with the exit status as `$?`
 * (`&& :` keeps `set -e` from ending the handler there).
 */
export const recordLine = (file: string) =>
	[
		`printf '%s' "$$" > ${quote(file)} 2>/dev/null`,
		`__pi_jobs() { jobs -l >> ${quote(jobsFile(file))} 2>/dev/null; }`,
		'__pi_status() { return "$1"; }',
		"__pi_exit_trap=",
		'__pi_exit() { local status=$?; __pi_jobs; __pi_status "$status" && :; eval "$__pi_exit_trap"; }',
		"builtin trap __pi_exit EXIT",
		"trap() {",
		"\tcase \"${1-}\" in -l | -p | '') builtin trap \"$@\"; return ;; --) shift ;; esac",
		'\tif [ "$#" -lt 2 ]; then case "${1-}" in EXIT | exit | 0 | SIGEXIT) __pi_exit_trap= ;; *) builtin trap "$@" ;; esac; return; fi',
		"\tlocal action=$1 signal status=0",
		"\tshift",
		'\tfor signal; do case "$signal" in EXIT | exit | 0 | SIGEXIT) if [ "$action" = - ]; then __pi_exit_trap=; else __pi_exit_trap=$action; fi ;; *) builtin trap -- "$action" "$signal" || status=$? ;; esac; done',
		'\treturn "$status"',
		"}",
		'disown() { __pi_jobs; builtin disown "$@"; }',
		"",
	].join("\n");

/** The pids of the jobs a jobs file lists (`jobs -l`), or undefined without one (the shell never wrote it: `exec`). */
export function readJobs(file: string): Set<number> | undefined {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const pids = new Set<number>();
	for (const line of text.split("\n")) {
		const match = /^(?:\[\d+\][+-]?)?\s*(\d+)\s/.exec(line);
		if (match) pids.add(Number(match[1]));
	}
	return pids;
}

/** The process group a group file holds, if any. */
export function readGroup(file: string): number | undefined {
	try {
		const pgid = Number(readFileSync(file, "utf8"));
		return Number.isInteger(pgid) && pgid > 0 ? pgid : undefined;
	} catch {
		return undefined;
	}
}

/** How often processes calls left running are checked. */
const POLL_MS = 1000;

/** What the tool refuses to run, for its description. */
const REFUSED = "Refused before they run: `setsid`, a trailing `&` after an `&&`/`||` chain (it backgrounds the whole chain: write `setup && { long > log 2>&1 & }`, or `( a && b ) > log 2>&1 &` for all of it), a foreground wait (`gh run watch`, `gh pr checks --watch`, `sleep` of 10 s or more outside a background job; per iteration in a loop; a loop calling `gh` with a sleep under 60 s per iteration, also in a background job: it exhausts the shared GitHub API rate limit, use one `gh run watch <id> --exit-status > log 2>&1 &`), watching a running process in the foreground (a `kill -0`/`ps`/`pgrep`/`pidof` loop with `sleep`, `tail -f`, `watch`: start it as a background job with its output in a file), waiting for a file another process writes in a loop that sleeps (`until grep -q DONE log`, `until [ -s out ]`, `until test -f done.flag`: wait on the producer; service probes such as `until curl …` run), `git stash` (except `list`/`show`), `git reset --hard`, `git clean` (except `-n`), whole-tree discards (`git checkout -- .`, `git restore .`), a `git push <remote> <branch>` while HEAD is detached or on another branch (it pushes the old branch, not your commit; push `HEAD:<branch>`), a `git commit` on a detached HEAD (unless `PI_DETACHED_COMMIT=1`), kill by name (`pkill`, `killall`: they hit other agents' processes; use `kill <pid>`), a `git commit` of changes your edit and write tools did not make, a commit or tag message read from a file (`-F <file>`; use `-F -` with a heredoc), a commit or push gated (`&&`, `||`, `if`, `set -e`) on a pipeline ending in a filter (`tests | grep … && git commit`) without `set -o pipefail`, a commit, push, PR or publish that runs even when a test, lint, build or `tool edit`/`tool write` before it fails (`tests; git commit`, `tool edit - <<'EOF' … EOF` then `git commit` on the next line: gate it with `<<'EOF' && git commit`), and a `tool` command fed a heredoc with an unquoted delimiter whose body the shell expands (use `<<'EOF'`), or a `tool` command with a double-quoted argument holding a backtick (the shell runs it and drops text: use single quotes, or `--<arg> -` with a quoted heredoc), `rm` of a git `*.lock` a process holds or that changed in the last 60 s (it breaks the git writing it), a cargo target dir (`CARGO_TARGET_DIR`, `--target-dir`) inside another git worktree (artifacts of both collide; use one per worktree, seeded with `cp -c -R`), and heavy builds (`cargo build`/`test`/`check`/`clippy`, `xcodebuild`, `cmake --build`) while the disk has less than `PI_MIN_FREE_GB` (20) GB free.";
/** How to work beside other agents, for the tool's guidelines. */
const SHARED_CHECKOUT_GUIDELINE =
	"Other agents may work in the same checkout or worktrees of the same repository, so `git stash` (except `list`/`show`), `git reset --hard`, `git clean` (except `-n`) and whole-tree discards (`git checkout -- .`, `git restore .`) are refused: for a clean state use `git worktree add /tmp/<name> HEAD`, and restore or commit only your own paths. A `git commit` that would take changes your edit and write tools did not make is refused with the paths; after `git diff` shows they are yours, run it as `PI_COMMIT_CHECKED=1 git commit …`. Pass a commit message on stdin from a quoted heredoc in the same command (`git commit --only <paths> -F - <<'EOF'`), never through a message file: parallel agents overwrite each other's files in /tmp. For the same reason scratch work goes in a directory of your own, never a fixed name in /tmp: such a name is often taken (2026-11-16: `mkdir -p /tmp/mm` met another agent's binary, the commands after `;` ran in /tmp itself, and `wc -c *` hung on its FIFOs until the timeout). `$PI_SCRATCH` is this session's: the same path in every command, so logs and builds of long runs go there (`cmd > \"$PI_SCRATCH/gate.log\" 2>&1`); `D=$(mktemp -d) && cd \"$D\" && …` suits a probe within one command, since `$D` is gone in the next. Never find a directory again by listing the temp dir, and never delete one you did not create (2026-11-27: `ls -td $TMPDIR/tmp.* | head -1` returned another agent's directory, which was then deleted under its 8-minute gate run). Join a `cd` to the commands that depend on it with `&&`.";

export interface BashOptions {
	/** Directory for the group files; default a per-process directory in the system temp dir. */
	dir?: string;
	/** The background limit the guideline names (../background applies it). */
	detachAfterMs?: number;
	/** How often processes calls left running are checked. */
	pollMs?: number;
	/** `ps` (leftovers.ts). */
	ps?: Ps;
	/** The low disk space check (disk.ts). */
	disk?: DiskOptions;
}

export default function bash(pi: ExtensionAPI, options: BashOptions = {}) {
	if (process.platform === "win32") return;
	const root = options.dir ?? join(tmpdir(), "pi-harness-background", String(process.pid));
	const sessionDir = (id: string) => join(root, encodeURIComponent(id));
	const groupFile = (id: string, callId: string) => join(sessionDir(id), encodeURIComponent(callId));
	const ps = options.ps ?? defaultPs;
	const pollMs = options.pollMs ?? POLL_MS;
	const builtin = createBashToolDefinition(process.cwd(), { spawnHook: (spawn) => ({ ...spawn, env: withScratch(withGitConfig(spawn.env)) }) });
	const binDir = toolBinDir();

	setProcessGroupOf("bash", (sessionId, callId) => readGroup(groupFile(sessionId, callId)));

	// The session's edits and writes, for the commit check (commit.ts).
	const FILE_TOOLS = new Set(["edit", "write"]);
	pi.on("tool_call", (event, ctx) => {
		const path = FILE_TOOLS.has(event.toolName) ? (event.input as { path?: unknown }).path : undefined;
		if (typeof path === "string") changeStarts(sessionFiles(ctx.sessionManager.getSessionId()), event.toolCallId, toolPath(path, ctx.cwd));
	});
	pi.on("tool_result", (event, ctx) => {
		if (FILE_TOOLS.has(event.toolName)) changeEnds(sessionFiles(ctx.sessionManager.getSessionId()), event.toolCallId, event.isError);
	});

	// A command using `setsid`, waiting idly in the foreground (wait.ts), discarding uncommitted work (git.ts), committing changes that are
	// not the session's (commit.ts), reading its message from a file (message.ts) or publishing on a
	// filter's status (gate.ts) or despite a failed check (checks.ts), or feeding a tool an expanded heredoc (heredoc.ts) is refused here;
	// Pi then runs no later handler.
	pi.on("tool_call", (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		const { command } = event.input;
		const setsid = setsidCommands(command);
		const id = ctx.sessionManager.getSessionId();
		// The variables a command's paths may use, as its shell has them.
		const vars = { ...process.env, PI_SCRATCH: scratchDir(id) };
		const reasons = [
			setsid.length > 0 ? refusal(setsid) : undefined,
			chainRefusal(command),
			waitRefusal(command),
			gitRefusal(command),
			headRefusal(command, ctx.cwd),
			killRefusal(command),
			messageFileRefusal(command),
			gateRefusal(command) ?? ungatedRefusal(command),
			toolHeredocRefusal(command),
			toolQuotedArgumentRefusal(command),
			commitRefusal(sessionFiles(id), command, ctx.cwd),
			lockRemovalRefusal(command, ctx.cwd, vars),
			targetDirRefusal(command, ctx.cwd, vars),
			heavyBuildRefusal(command, ctx.cwd, vars, options.disk),
		].filter((r) => r !== undefined);
		if (reasons.length > 0) return { block: true, reason: reasons.join("\n\n") };
	});

	// A reload keeps the session and its processes. Otherwise the session ends here (its jobs and
	// leftovers stop in ../background).
	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "reload") return;
		rmSync(sessionDir(ctx.sessionManager.getSessionId()), { recursive: true, force: true });
		dropSessionFiles(ctx.sessionManager.getSessionId());
	});

	/**
	 * The call has ended: adopt the jobs it left running in its process group, its shell's and
	 * `tool` commands (and forget the group's files). The other processes left are `untracked`. A
	 * command that starts jobs in its subshells (`( cmd & )`) leaves no complete record of its jobs,
	 * so, as after an `exec`, every process it left counts as a job.
	 */
	const leave = async (sessionId: string, callId: string, command: string) => {
		const file = groupFile(sessionId, callId);
		const pgid = readGroup(file);
		const shellJobs = readJobs(jobsFile(file));
		rmSync(file, { force: true });
		rmSync(jobsFile(file), { force: true });
		const recorded = shellJobs !== undefined && !startsSubshellJobs(command);
		const isJob = (pid: number, line: string) => !recorded || shellJobs.has(pid) || clientCommand(line) !== undefined;
		const none = { left: [], untracked: [] as Untracked[] };
		const adopted = pgid === undefined ? none : await adoptLeftovers(sessionJobs(sessionId), pgid, { startedBy: command, callId }, ps, pollMs, isJob).catch(() => none);
		return { pgid, ...adopted };
	};

	pi.registerTool({
		...builtin,
		// `tool <name>` is the model calling a tool: it reaches every tool the model can call, `model-only` ones (workflow, note_improvement) included.
		actsForModel: true,
		description: `${builtin.description} ${REFUSED}`,
		promptGuidelines: [
			...(builtin.promptGuidelines ?? []),
			systemGuideline(),
			TOOL_GUIDELINE,
			BACKGROUND_GUIDELINE(options.detachAfterMs ?? DETACH_AFTER_MS),
			"Jobs a command starts with `&` (a server for a test, parallel jobs) may keep running after it: the tool tracks each one and its end reaches you as a new message. Redirect their output to a file (`./server > server.log 2>&1 &`): output to the tool's pipe is lost once the command returns. Jobs started in a subshell (`( cmd & )`) are tracked too. Processes that programs start on their own (a daemon such as git's fsmonitor, the `&` jobs of a script or `bash -c`) are named in the result but not tracked: nothing tells you when they end, so never end your turn waiting for one; to be told when a script's job ends, run the script itself with `&`. `&` backgrounds the whole `&&`/`||` chain before it, so background only the last command with `setup && { long > log 2>&1 & }`. `setsid` is refused.",
			SHARED_CHECKOUT_GUIDELINE,
		],
		// Run the built-in call after the record line, with `tool` on its PATH, and adopt what it left; the result (or error) names the leftovers.
		async execute(callId, params, signal, onUpdate, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			const { command } = params;
			mkdirSync(sessionDir(sessionId), { recursive: true });
			const startedAt = Date.now();
			const bridge = await openBridge(ctx as ExtensionToolContext, signal, binDir, sessionJobs(sessionId), pollMs);
			// Whether git ran in the call's group when it was killed (locks.ts): this timer and abort
			// listener, made before the built-in tool's, run right before its kill.
			let killedGit: number | undefined;
			const beforeKill = () => {
				const pgid = readGroup(groupFile(sessionId, callId));
				if (pgid !== undefined && groupRunsGit(pgid)) killedGit = pgid;
			};
			signal?.addEventListener("abort", beforeKill, { once: true });
			const deadline = typeof params.timeout === "number" && params.timeout > 0 && Number.isFinite(params.timeout) ? setTimeout(beforeKill, params.timeout * 1000) : undefined;
			let outcome: { result: Awaited<ReturnType<typeof builtin.execute>> } | { error: unknown };
			try {
				outcome = { result: await builtin.execute(callId, { ...params, command: bridge.line + recordLine(groupFile(sessionId, callId)) + command }, signal, onUpdate, ctx) };
			} catch (error) {
				outcome = { error };
			} finally {
				clearTimeout(deadline);
				signal?.removeEventListener("abort", beforeKill);
			}
			let untracked: Untracked[] = [];
			const { images, left } = await bridge.ended(async () => {
				const adopted = await leave(sessionId, callId, command);
				untracked = adopted.untracked;
				return adopted;
			});
			const locks = killedGit !== undefined && "error" in outcome && wasKilled(outcome.error, signal) ? await removeStaleLocks(workDirs(command, ctx.cwd), startedAt, { ignoreGroup: killedGit }).catch(() => []) : [];
			const disk = diskWarning(workDirs(command, ctx.cwd), options.disk);
			const notes = [...(left.length ? [leftText(left)] : []), ...(untracked.length ? [untrackedText(untracked)] : []), ...(locks.length ? [locksText(locks)] : []), ...(disk ? [disk] : [])];
			const note = notes.length ? notes.join("\n\n") : undefined;
			if ("error" in outcome) {
				if (!note) throw outcome.error;
				throw new Error(`${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}\n\n${note}`);
			}
			const result = withImages(outcome.result, images);
			return note ? { ...result, content: [...result.content, { type: "text", text: `\n\n${note}` }] } : result;
		},
	});
}
