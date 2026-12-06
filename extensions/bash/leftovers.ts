// Leftovers: processes a bash command leaves running are tracked, and each one's end wakes the agent.
//
// An agent "waiting" on a background job with nothing to wake it was the user's most repeated
// correction (docs/research/context-engineering/07, §10: 22 sessions in 10 days). Refusing `&`
// (2026-11-14, for a few hours) made scripting stiff: a server started for a test, or two jobs
// started and left to run, are ordinary shell. So `&`, `nohup` and `disown` run, and the tool
// adopts what they leave behind.
//
// Pi runs each bash command as the leader of its own process group, and index.ts records the
// group of every call and the jobs its shell started (`&`, also when disowned). When a call ends,
// `ps` lists the live processes of its group whose parent is no longer in the group (their own
// children are part of them). Those that are the shell's jobs, or `tool` commands, are adopted with
// the command that started them and listed in the call's result. A poll per session checks them
// each second; when one has ended, a message names it and wakes the session (as a background call's
// end does, ../background). Children it left in turn are adopted then.
//
// The others were started by programs on their own: helper daemons such as git's fsmonitor
// (`core.fsmonitor`), gpg-agent or an ssh ControlMaster, or the jobs of a nested shell
// (`bash -c 'x &'`, a script that starts a server). After the shell exits they look the same as its
// jobs (parent 1, same group), but a daemon never ends: adopted, it kept the session reporting
// background work forever (a thread "waiting" 2 h 20 min on git's fsmonitor). They are named once
// in the call's result, not tracked, and not stopped with the session. Without a record of the
// shell's jobs (the command replaced the shell with `exec`), every process left counts as a job.
// So does every process a command left that starts jobs in its subshells (`( cmd & )`,
// commands.ts `startsSubshellJobs`): a subshell's jobs are not in the shell's job table, and
// once the subshell exited they look the same as a program's. Named as untracked, such a job
// (`(ci.sh > log 2>&1 &)`, 2026-11-24) woke no one: a delegated child ended its turn "Waiting on
// the probe run (pid 75477)", its run was delivered to the parent with that as its result, and
// the work stood still until the parent sent it a message.
// A process outside the group (`setsid`, a daemon that forks into its own session) is not seen:
// `setsid` is refused (detach.ts).
//
// A known helper daemon (HELPER_DAEMON) is never adopted, also not as the orphan of a job that
// ended: a script the agent ran with `&` ran git, whose fsmonitor outlived it in the group, and the
// sweep adopted it, so idle threads listed git's fsmonitor as awaited work for hours (2026-11-16).
// The sweep names such orphans instead (/jobs lists them).
//
// A subshell (`( … ) &`) keeps its parent's command line, which is the bash tool's own wrapper
// (`bash -c export PI_TOOL_SOCKET=…`, bridge.ts); such a leftover is recorded as the subshell of
// the command the agent wrote, which is what every list and message shows.
//
// `ps` lists every process with numbers only, and command lines only for the processes adopted
// (../lib/ps.ts).
//
// A non-child's exit code is unknown: the message says when it ended, and its output is wherever
// the command redirected it. Leftovers stop with the session (not on a harness reload;
// ../background/index.ts).
//
// A `tool` command left running is a leftover too (counted, stopped with the session), but the
// bridge serving its call reports its end, with its exit code and result (bridge.ts). One rule
// keeps every end reported once: whoever removes a leftover from the map reports it, the sweep
// here when the process is gone, the bridge (`release`) when the call answers or its client dies.

import { clip, minutes, type SessionJobs } from "../background/jobs.ts";
import { leftoverId, reportWork, wake } from "../background/work.ts";
import { commandsOf, type Ps, type PsRow, parseTable, TABLE_ARGS } from "../lib/ps.ts";
import { SOCKET_ENV } from "./socket.ts";

/** Helper daemons programs start on their own and that never end: named, never tracked. */
export const HELPER_DAEMON = /\bgit(?:-core\/git)?\s+fsmonitor--daemon\b|(?:^|\/)git-fsmonitor--daemon\b|(?:^|\/)(?:gpg-agent|dirmngr|keyboxd|ssh-agent)(?:\s|$)|^ssh:\s.*\[mux\]|(?:^|\/)ssh\s(?:.*\s)?-o\s*ControlMaster=|(?:^|\/)ssh\s(?:.*\s)?-M(?:\s|$)/;
export const isHelperDaemon = (command: string) => HELPER_DAEMON.test(command);

/** The bash tool's own command line (a subshell of the agent's command keeps it). */
const WRAPPER = new RegExp(`^\\S*bash -c export ${SOCKET_ENV}=`);

/** A process's command line as lists and messages show it: a subshell of the bash tool's wrapper as the agent's command's. */
export const shownCommand = (command: string, startedBy: string) => (WRAPPER.test(command) ? `( … ) & in: ${clip(startedBy, 200)}` : command);

/** The processes of group `pgid` whose parent is not a live process of the group: the jobs left in it. */
export function rootsOf(rows: readonly PsRow[], pgid: number): PsRow[] {
	const group = rows.filter((r) => r.pgid === pgid);
	const pids = new Set(group.map((r) => r.pid));
	return group.filter((r) => !pids.has(r.ppid));
}

/** What left a process running: the bash command as the agent wrote it, and its call. */
export interface Origin {
	startedBy: string;
	/** The bash call (from an older release's state: unknown). */
	callId?: string;
}

export interface Leftover extends Origin {
	pid: number;
	pgid: number;
	command: string;
	adoptedAt: number;
	/** A `tool` command: the bridge reports its end with its exit code and result. */
	tool?: boolean;
}

const list = (processes: readonly Pick<Leftover, "pid" | "command">[]) => processes.map((p) => `- pid ${p.pid}: \`${clip(p.command, 160)}\``);

/** The note a call's result gets when the call left processes running. */
export function leftText(processes: readonly Leftover[]): string {
	const tools = processes.some((p) => p.tool) ? " (a `tool` command's with its exit code and result)" : "";
	return [
		`Still running in the background, left by this command (${processes.length === 1 ? "1 process" : `${processes.length} processes`}):`,
		...list(processes),
		`Each one's end reaches you as a new message${tools}, also after your turn: do not wait or poll for them. Stop one with \`kill <pid>\`. They stop when the session ends.`,
	].join("\n");
}

/** The message when a leftover ended; `orphans` are the processes it left running in turn, now tracked too. */
export function endedText(ended: Leftover, orphans: readonly Leftover[], now: number): string {
	return [
		`Background process pid ${ended.pid} \`${clip(ended.command, 160)}\` ended (running at least ${minutes(now - ended.adoptedAt)} since your command \`${clip(ended.startedBy, 160)}\` returned). Its exit code is not known; its output is wherever that command sent it.`,
		...(orphans.length ? ["It left running, now tracked as well:", ...list(orphans)] : []),
	].join("\n");
}

/** A session's leftovers, by pid. */
export type Leftovers = Map<number, Leftover>;

/** A process left in a call's group that was not one of its jobs. */
export interface Untracked {
	pid: number;
	command: string;
}

/** An untracked process as the session keeps it (named once, listed by /jobs while it runs), by `pid:pgid`. */
export interface Named extends Untracked, Origin {
	pgid: number;
	namedAt: number;
}

/** Keys of processes not to adopt, by `pid:pgid`. */
type Skipped = Pick<ReadonlySet<string>, "has">;

/** The note a call's result gets when programs it ran left processes running. */
export function untrackedText(processes: readonly Untracked[]): string {
	return [
		`Left running by programs this command ran, not by its own \`&\` jobs, so not tracked: nothing tells you when they end, so never end your turn waiting for one, and they outlive the session:`,
		...list(processes),
		"To be told when a program's work ends, run that program itself with `&` (`program > log 2>&1 &`). Stop one with `kill <pid>` if it is not wanted.",
	].join("\n");
}

/** How a process is told apart from a reused pid: its pid and group. */
const key = (p: { pid: number; pgid: number }) => `${p.pid}:${p.pgid}`;

/** The roots of groups `pgids` not tracked yet: the processes {@link adopt} needs the command lines of. */
export const untrackedRoots = (leftovers: Leftovers, rows: readonly PsRow[], pgids: readonly number[]): number[] =>
	[...new Set(pgids)].flatMap((pgid) => rootsOf(rows, pgid).filter((row) => !leftovers.has(row.pid)).map((row) => row.pid));

/**
 * Adopt the jobs left in group `pgid` (those not tracked yet, nor `skipped`, by `pid:pgid`) by the
 * command `by`; returns the new ones. `commands` has the command lines of {@link untrackedRoots}; a
 * root without one has exited since.
 */
export function adopt(leftovers: Leftovers, rows: readonly PsRow[], pgid: number, by: Origin, now: number, commands: ReadonlyMap<number, string>, skipped: Skipped = new Set()): Leftover[] {
	const adopted: Leftover[] = [];
	for (const row of rootsOf(rows, pgid)) {
		const command = commands.get(row.pid);
		if (leftovers.has(row.pid) || command === undefined || skipped.has(key(row)) || isHelperDaemon(command)) continue;
		const leftover: Leftover = { pid: row.pid, pgid, command: shownCommand(command, by.startedBy), startedBy: by.startedBy, ...(by.callId === undefined ? {} : { callId: by.callId }), adoptedAt: now };
		leftovers.set(row.pid, leftover);
		adopted.push(leftover);
	}
	return adopted;
}

/** The leftovers that ended: no live process has their pid in their group (a reused pid elsewhere does not count). */
export function endedOf(leftovers: Leftovers, rows: readonly PsRow[]): Leftover[] {
	const live = new Set(rows.map(key));
	return [...leftovers.values()].filter((l) => !live.has(key(l)));
}

/**
 * The leftovers that ended, each with the processes it left (adopted here, with their command lines
 * in `commands`: those of {@link untrackedRoots} of the ended ones' groups; `skipped` processes,
 * by `pid:pgid`, are not adopted).
 */
export function sweep(leftovers: Leftovers, rows: readonly PsRow[], now: number, commands: ReadonlyMap<number, string>, skipped: Skipped = new Set()): { ended: Leftover; orphans: Leftover[] }[] {
	const ended = endedOf(leftovers, rows);
	for (const l of ended) leftovers.delete(l.pid);
	return ended.map((l) => ({ ended: l, orphans: adopt(leftovers, rows, l.pgid, l, now, commands, skipped) }));
}

/** Forget the untracked processes that exited, so their pids may be adopted when reused. */
function forgetExited(named: Map<string, Named>, rows: readonly PsRow[]): void {
	const live = new Set(rows.map(key));
	for (const k of named.keys()) if (!live.has(k)) named.delete(k);
}

/** The live processes, and the command lines of the untracked roots of `pgids` (of those `pgids` returns given the rows). */
async function snapshot(ps: Ps, leftovers: Leftovers, pgids: (rows: readonly PsRow[]) => number[]) {
	const rows = parseTable(await ps(TABLE_ARGS));
	return { rows, commands: await commandsOf(ps, untrackedRoots(leftovers, rows, pgids(rows))) };
}

const stopPollWhenEmpty = (jobs: SessionJobs) => {
	if (jobs.leftovers.size > 0) return;
	clearInterval(jobs.poll);
	jobs.poll = undefined;
};

/**
 * Take leftover `pid` of group `pgid` out of tracking, so the caller reports its end (work.ts
 * `wake`) or its absence (`reportWork`); whether it was tracked (else its end is reported already,
 * or it is no leftover).
 */
export function release(jobs: SessionJobs, pid: number, pgid: number): boolean {
	if (jobs.leftovers.get(pid)?.pgid !== pgid) return false;
	jobs.leftovers.delete(pid);
	stopPollWhenEmpty(jobs);
	return true;
}

/** One check of the session's leftovers: each one that ended wakes the session with its own message. */
async function checkLeftovers(jobs: SessionJobs, ps: Ps): Promise<void> {
	const endedNow = (rows: readonly PsRow[]) => endedOf(jobs.leftovers, rows);
	const { rows, commands } = await snapshot(ps, jobs.leftovers, (rows) => endedNow(rows).map((l) => l.pgid));
	forgetExited(jobs.named, rows);
	// The helper daemons the ended ones left: named, as a call's are.
	for (const ended of endedNow(rows)) {
		for (const row of rootsOf(rows, ended.pgid)) {
			const command = commands.get(row.pid);
			if (command !== undefined && isHelperDaemon(command) && !jobs.named.has(key(row)))
				jobs.named.set(key(row), { pid: row.pid, pgid: ended.pgid, command, startedBy: ended.startedBy, ...(ended.callId === undefined ? {} : { callId: ended.callId }), namedAt: Date.now() });
		}
	}
	const ended = sweep(jobs.leftovers, rows, Date.now(), commands, jobs.named);
	if (ended.length === 0) return;
	stopPollWhenEmpty(jobs);
	wake(
		jobs,
		ended.map(({ ended: leftover, orphans }) => ({ id: leftoverId(leftover), content: endedText(leftover, orphans, Date.now()), what: `the end of pid ${leftover.pid}` })),
	);
}

/**
 * Adopt the jobs a call (`by`) left running in group `pgid` (`isJob`: by default every process
 * left), and check the session's leftovers while there are any. The other processes left are
 * returned as `untracked`, kept as `named` while they run, and never adopted.
 *
 * `shellJobs` are the pids of the shell's own jobs: one that moved to a group of its own is adopted
 * too, with that group. GNU `timeout` does that (it runs in a new process group to kill all of it),
 * so `{ timeout 600 pytest > log & }` left nothing in the call's group: 2026-12-06, 16 `goal wait`s
 * on such jobs were told nothing was running while `ps` showed them.
 */
export async function adoptLeftovers(
	jobs: SessionJobs,
	pgid: number,
	by: Origin,
	ps: Ps,
	pollMs: number,
	isJob: (pid: number, command: string) => boolean = () => true,
	shellJobs: ReadonlySet<number> = new Set(),
): Promise<{ left: Leftover[]; untracked: Untracked[] }> {
	const moved = (rows: readonly PsRow[]) => rows.filter((row) => shellJobs.has(row.pid) && row.pgid !== pgid && row.pgid === row.pid);
	const { rows, commands } = await snapshot(ps, jobs.leftovers, (rows) => [pgid, ...moved(rows).map((row) => row.pgid)]);
	forgetExited(jobs.named, rows);
	const now = Date.now();
	const untracked = rootsOf(rows, pgid).flatMap((row) => {
		const command = commands.get(row.pid);
		return command === undefined || jobs.leftovers.has(row.pid) || jobs.named.has(key(row)) || (isJob(row.pid, command) && !isHelperDaemon(command)) ? [] : [{ pid: row.pid, command }];
	});
	for (const left of untracked) jobs.named.set(key({ pid: left.pid, pgid }), { ...left, pgid, startedBy: by.startedBy, ...(by.callId === undefined ? {} : { callId: by.callId }), namedAt: now });
	const adopted = adopt(jobs.leftovers, rows, pgid, by, now, commands, jobs.named);
	for (const row of moved(rows)) {
		const command = commands.get(row.pid);
		if (command === undefined || jobs.leftovers.has(row.pid)) continue;
		const leftover: Leftover = { pid: row.pid, pgid: row.pgid, command: shownCommand(command, by.startedBy), startedBy: by.startedBy, ...(by.callId === undefined ? {} : { callId: by.callId }), adoptedAt: now };
		jobs.leftovers.set(row.pid, leftover);
		adopted.push(leftover);
	}
	if (adopted.length === 0) return { left: adopted, untracked };
	if (jobs.poll === undefined) {
		let busy = false;
		jobs.poll = setInterval(() => {
			if (busy) return;
			busy = true;
			checkLeftovers(jobs, ps)
				.catch((error: unknown) => console.error("[background] cannot check leftover processes:", error))
				.finally(() => (busy = false));
		}, pollMs);
		jobs.poll.unref?.();
	}
	reportWork(jobs);
	return { left: adopted, untracked };
}
