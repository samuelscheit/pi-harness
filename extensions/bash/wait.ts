// A command that waits idly in the foreground is refused before a bash command runs.
//
// The rule "do not wait on long running processes, use the time" did not hold: on 2026-11-17 the
// user corrected agents in two sessions ("you should not endlessly wait for CI and just continue
// with all stuff and only at the end fix everything"). Their transcripts show the turn blocked on
// `timeout 3000 gh run watch <id> …; gh run view …`, `gh pr merge 521 --merge; sleep 20; …` and
// `(bun mockup … &) ; sleep 100; tail log`. A wait started as a background job costs nothing: its
// end wakes the session with a message, and the agent works on meanwhile. So the tool refuses:
// - `gh run watch` and `gh pr checks --watch` in the foreground: they block until CI ends;
// - `sleep` in the foreground totalling at least 10 seconds (all arguments summed, with GNU
//   suffixes `s`, `m`, `h`, `d`, and `infinity`): outside loops all such sleeps of the command add
//   up; inside a `while`/`until`/`for`/`select` loop those of one iteration do, so a loop that
//   polls every 10 seconds or more is refused, while a readiness loop with a short sleep
//   (`until curl -s localhost:3000; do sleep 1; done`) runs: it ends as soon as the thing is ready.
// Wrappers (`timeout 3000 gh run watch`), `&&`/`;` lists, `$(…)`, `eval` and `bash -c '…'` count;
// a background job (`cmd &`, `( … ) &`, `{ …; } &`, `nohup … &`, `coproc`) does not, nor does text
// in quotes or a heredoc. A sleep whose duration is not literal (`sleep $n`) is not counted.
// No escape hatch: the background form does everything the foreground one does, and when every
// remaining step depends on the wait, the agent ends its turn and the job's end wakes it.
// Polling a rate-limited API is refused too, in the foreground and in a background job alike:
// a loop (`while`, `until`, `for`, `select`) that runs `gh` and sleeps less than 60 seconds per
// iteration (`while [ "$(gh run view <id> --json status -q .status)" != completed ]; do sleep 9; done`
// exhausted the GitHub API rate limit for every agent on the machine). One `gh run watch <id>
// --exit-status > log 2>&1 &` does the same with one request per its own interval; a loop that
// sleeps 60 seconds or more is allowed. A sleep that is not literal is not counted, a loop
// without `sleep` (it ends on its own condition) is left alone.
// Watching a running process instead of waiting on it is refused in the foreground too (by
// 2026-11-25 an Antigravity agent had polled a `land.py` job with `ps`/`tail` and idled): a loop that checks
// whether a process lives (`kill -0`, `ps`, `pgrep`, `pidof`) and sleeps, whatever the duration
// (`while kill -0 $pid; do sleep 1; done`, `until ! ps -p $pid; do sleep 5; done`), `tail -f`
// (`-F`, `--follow`) and `watch`. They idle the turn until the process ends, or forever when it
// hangs; a background job with its output in a file reports its end by itself. In a background job
// they are allowed (`(while kill -0 $pid; do sleep 5; done; notify) &`).
// Waiting for a file another process writes is refused alike (rule wait-on-process-not-log): a
// foreground loop that sleeps and checks a file, with `grep`/`rg` on a file operand or `< file`
// (`until grep -q DONE build.log; do sleep 3; done`) or a file test of `test`, `[` or `[[`
// (`until [ -s out ]`, `until test -f done.flag`). When the producer dies or never writes the
// line, the loop never ends. Readiness probes of a service stay allowed: they check the service,
// not a file (`until curl -s …`, `until nc -z …`, `until pg_isready`, `curl … | grep -q ok`), and so
// does `-S`, the test for a socket a service opens.
// A sleep counts in whatever program it runs: an interpreter one-liner that sleeps is a `sleep` (on
// 2026-11-12 an agent polled CI with `until [ "$(gh run view <id> …)" = completed ]; do python3 -c
// 'import time; time.sleep(50)'; done`, which no `sleep` rule saw, and the user broke in: "this is
// taking way too long"). Counted: `python… -c`, `perl -e`/`-E` and `ruby -e` code calling `sleep`
// (`time.sleep(50)`, `sleep 50`), and `node`/`bun` `-e`/`--eval`/`-p`/`--print` code calling
// `setTimeout(…, ms)` or `Bun.sleep(ms)`. Scripts in files or heredocs are not read.
// Not refused: `wait` for a job the command started (`job & wait`), which the 2-minute move to the
// background (../background) bounds.
//
// Pi (extensions/bash) and Antigravity (agy/hooks/dispatch.ts) both refuse with this module; they
// differ only in what a background job does when it ends, the {@link WaitHint}.

import { commandsIn, type RunCommand, refusalText } from "./commands.ts";

/** Foreground sleep, in seconds, from which a command counts as waiting idly. */
export const SLEEP_LIMIT_S = 10;

const UNIT_S: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };

/** The seconds `sleep` waits for its arguments (summed, like GNU's), or undefined when one is not a literal duration. */
export function sleepSeconds(args: readonly string[]): number | undefined {
	let total = 0;
	for (const arg of args) {
		if (arg === "infinity") return Number.POSITIVE_INFINITY;
		const match = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(arg);
		if (!match) return undefined;
		total += Number(match[1]) * UNIT_S[match[2]!]!;
	}
	return total;
}

/** An interpreter whose one-liner can sleep: the options that take its code, and its sleep calls with their duration argument, in `unit` seconds. */
interface OneLiner {
	readonly code: RegExp;
	readonly calls: RegExp;
	readonly unit: number;
}

/** A `sleep` statement of Perl or Ruby: at the start of a statement or block, not inside a pattern (`/sleep 50/`). */
const SCRIPT_SLEEP = /(?:^|[;{}]|\b(?:do|then|else)\b)\s*sleep\b\s*\(?\s*([\w.$]*)/gm;
const ONE_LINERS: readonly { name: RegExp; liner: OneLiner }[] = [
	{ name: /^python[\d.]*$/, liner: { code: /^-[A-Za-z]*c$/, calls: /\bsleep\s*\(\s*([\w.$]*)/g, unit: 1 } },
	{ name: /^perl[\d.]*$/, liner: { code: /^-[A-Za-z]*[eE]$/, calls: SCRIPT_SLEEP, unit: 1 } },
	{ name: /^ruby[\d.]*$/, liner: { code: /^-[A-Za-z]*e$/, calls: SCRIPT_SLEEP, unit: 1 } },
	{
		name: /^(?:node|bun)$/,
		liner: { code: /^(?:-e|--eval|-p|--print)$/, calls: /\b(?:setTimeout\s*\((?:[^(),]|\([^()]*\))*,\s*|Bun\.sleep(?:Sync)?\s*\(\s*)([\w.$]*)/g, unit: 0.001 },
	},
];

/** The durations, in seconds, of the sleeps in an interpreter one-liner (NaN for one that is not literal); undefined when `command` is none or does not sleep. */
function oneLinerSleeps({ name, args }: RunCommand): number[] | undefined {
	const base = name.slice(name.lastIndexOf("/") + 1);
	const liner = ONE_LINERS.find((entry) => entry.name.test(base))?.liner;
	if (!liner) return undefined;
	const code = args.filter((_, i) => i > 0 && liner.code.test(args[i - 1]!));
	const seconds = code.flatMap((text) => [...text.matchAll(liner.calls)].map(([, value]) => (/^(\d+(?:\.\d*)?|\.\d+)$/.test(value!) ? Number(value) * liner.unit : Number.NaN)));
	return seconds.length > 0 ? seconds : undefined;
}

/** Whether `command` sleeps, for however long: `sleep`, or an interpreter one-liner that sleeps. */
function sleeps(command: RunCommand): boolean {
	return command.name === "sleep" || oneLinerSleeps(command) !== undefined;
}

/** The seconds `command` sleeps: `sleep`'s, or an interpreter one-liner's (`python3 -c 'time.sleep(50)'`); undefined when it does not sleep or not for a literal duration. */
export function sleptSeconds(command: RunCommand): number | undefined {
	if (command.name === "sleep") return sleepSeconds(command.args);
	const seconds = oneLinerSleeps(command);
	return seconds?.every(Number.isFinite) ? seconds.reduce((sum, s) => sum + s, 0) : undefined;
}

/** Whether `command` watches CI until it ends: `gh run watch`, `gh pr checks --watch`. */
function watchesCi({ name, args }: RunCommand): boolean {
	if (name !== "gh") return false;
	const [group, sub] = args;
	return (group === "run" && sub === "watch") || (group === "pr" && sub === "checks" && args.includes("--watch"));
}

/** The commands in `source` that wait idly in the foreground: CI watches and the sleeps of a scope (the command, or one loop iteration) totalling {@link SLEEP_LIMIT_S} or more. */
export function foregroundWaits(source: string): string[] {
	const commands = commandsIn(source).filter((command) => !command.background);
	const sleeps = new Map<RunCommand["loop"], { seconds: number; commands: RunCommand[] }>();
	for (const command of commands) {
		const seconds = sleptSeconds(command);
		if (seconds === undefined) continue;
		const scope = sleeps.get(command.loop) ?? { seconds: 0, commands: [] };
		scope.seconds += seconds;
		scope.commands.push(command);
		sleeps.set(command.loop, scope);
	}
	const long = new Set([...sleeps.values()].flatMap((scope) => (scope.seconds >= SLEEP_LIMIT_S ? scope.commands : [])));
	return commands.flatMap((command) => (watchesCi(command) || long.has(command) ? [command.text] : []));
}

/** Per-iteration sleep, in seconds, under which a loop that calls `gh` polls too fast for GitHub's rate limit. */
export const POLL_LIMIT_S = 60;

/** The loops in `source` (foreground or background) that run `gh` and sleep under {@link POLL_LIMIT_S} per iteration: each loop's `gh` commands and its sleep. */
export function fastGhPolls(source: string): { gh: string[]; sleep: string; seconds: number }[] {
	const commands = commandsIn(source);
	const polls = new Map<NonNullable<RunCommand["loop"]>, { seconds: number; sleeps: RunCommand[] }>();
	for (const command of commands) {
		if (!command.loop) continue;
		const seconds = sleptSeconds(command);
		if (seconds === undefined) continue;
		const poll = polls.get(command.loop) ?? { seconds: 0, sleeps: [] };
		poll.seconds += seconds;
		poll.sleeps.push(command);
		polls.set(command.loop, poll);
	}
	return [...polls].flatMap(([loop, { seconds, sleeps }]) => {
		const gh = commands.filter((command) => command.name === "gh" && command.loops?.includes(loop)).map((command) => command.text);
		return seconds < POLL_LIMIT_S && gh.length > 0 ? [{ gh: [...new Set(gh)], sleep: sleeps.map((s) => s.text).join("; "), seconds }] : [];
	});
}

/** Commands that tell whether a process still runs, by pid or name. */
function checksProcess({ name, args }: RunCommand): boolean {
	if (name === "kill") return args.includes("-0") || args.some((arg, i) => (arg === "-s" || arg === "-n") && args[i + 1] === "0");
	return name === "ps" || name === "pgrep" || name === "pidof";
}

/** Whether `command` follows a growing file or reruns a command until interrupted: `tail -f`/`-F`/`--follow`, `watch`. */
function follows({ name, args }: RunCommand): boolean {
	if (name === "watch") return true;
	const end = args.indexOf("--");
	return name === "tail" && (end < 0 ? args : args.slice(0, end)).some((arg) => /^-[a-zA-Z]*[fF]/.test(arg) || arg.startsWith("--follow"));
}

/** File tests of `test`, `[` and `[[` whose answer another process changes by writing the file; not `-S`, a service's socket. */
const FILE_TESTS = new Set(["-b", "-c", "-d", "-e", "-f", "-g", "-G", "-h", "-k", "-L", "-N", "-O", "-p", "-r", "-s", "-u", "-w", "-x", "-nt", "-ot", "-ef"]);
/** Per search command, its short options that take a value, the pattern ones (`e`, `f`) first. */
const SEARCH_VALUE_OPTIONS: Record<string, string> = { grep: "efmABCdD", egrep: "efmABCdD", fgrep: "efmABCdD", rg: "efgtTmABCjMr" };
/** Long options of the search commands that take the next word as value unless written `--x=value`. */
const SEARCH_LONG_VALUES = new Set(["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--glob", "--type", "--type-not", "--replace", "--devices", "--directories"]);

/** Whether `command` checks a file another process may write: a file test, or `grep`/`rg` on a file operand or `< file`. */
function checksFile({ name, args, stdin }: RunCommand): boolean {
	if (name === "test" || name === "[" || name === "[[") return args.some((arg) => FILE_TESTS.has(arg));
	const values = SEARCH_VALUE_OPTIONS[name];
	if (values === undefined) return false;
	if (stdin !== undefined) return true;
	let patternOption = false;
	const operands: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === "--") {
			operands.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const option = arg.split("=")[0]!;
			if (option === "--regexp" || option === "--file") patternOption = true;
			if (!arg.includes("=") && SEARCH_LONG_VALUES.has(option)) i += 1;
		} else if (arg.startsWith("-") && arg.length > 1) {
			const at = [...arg.slice(1)].findIndex((flag) => values.includes(flag));
			if (at < 0) continue;
			if (arg[at + 1] === "e" || arg[at + 1] === "f") patternOption = true;
			if (at === arg.length - 2) i += 1;
		} else operands.push(arg);
	}
	return operands.length > (patternOption ? 0 : 1);
}

/** The commands of `source` outside background jobs. */
function foreground(source: string): RunCommand[] {
	return commandsIn(source).filter((command) => !command.background);
}

/** Of `commands`, those that poll: in a loop that sleeps and runs a command `checks` accepts, those commands and the loop's sleeps. */
function sleepingPolls(commands: readonly RunCommand[], checks: (command: RunCommand) => boolean): Set<RunCommand> {
	const sleepingLoops = new Set(commands.flatMap((command) => (sleeps(command) && command.loop ? [command.loop] : [])));
	const polling = new Set([...sleepingLoops].filter((loop) => commands.some((command) => checks(command) && command.loops?.includes(loop))));
	return new Set(commands.filter((command) => command.loops?.some((loop) => polling.has(loop)) && (checks(command) || (sleeps(command) && polling.has(command.loop!)))));
}

/** The commands in `source` that watch a running process in the foreground: process checks in a loop that sleeps, with its sleeps; `tail -f`; `watch`. */
export function processPolls(source: string): string[] {
	const commands = foreground(source);
	const polls = sleepingPolls(commands, checksProcess);
	return commands.flatMap((command) => (polls.has(command) || follows(command) ? [command.text] : []));
}

/** The commands in `source` that wait in the foreground for a file another process writes: file checks in a loop that sleeps, with its sleeps. */
export function filePolls(source: string): string[] {
	const commands = foreground(source);
	const polls = sleepingPolls(commands, checksFile);
	return commands.flatMap((command) => (polls.has(command) ? [command.text] : []));
}

/** What a background job does when it ends, in the agent that runs the command: the sentence after "start it as a background job". */
export interface WaitHint {
	/** E.g. "Its end wakes you with a message, also after your turn." */
	readonly background: string;
}

/** Pi's: a background job's end reaches the session as a message (extensions/background). */
export const PI_WAIT_HINT: WaitHint = { background: "Its end wakes you with a message, also after your turn." };

/** Why `source` is refused, when it waits idly in the foreground, polls `gh` in a fast loop or watches a running process; undefined otherwise. */
export function waitRefusal(source: string, hint: WaitHint = PI_WAIT_HINT): string | undefined {
	const waits = foregroundWaits(source);
	const polls = fastGhPolls(source);
	const watches = processPolls(source);
	const files = filePolls(source);
	const parts: string[] = [];
	if (waits.length > 0)
		parts.push(
			refusalText(
				`waits idly in the foreground (CI watch, or ${SLEEP_LIMIT_S}s or more of sleep: \`sleep\`, or a \`python -c\`/\`perl -e\`/\`node -e\` one-liner that sleeps)`,
				waits,
				"The turn would idle until it ends; on 2026-11-17 the user corrected agents that waited on CI instead of continuing with the rest of the work.",
				`Start the wait as a background job, its output in a file: \`gh run watch <id> --exit-status > ci.log 2>&1 &\`. ${hint.background} Continue with the next task right away; collect all CI failures and fix them in one pass at the end.`,
				"For a run that does not exist yet, put the delay in the job too: `(sleep 20; gh run watch \"$(gh run list --branch main --limit 1 --json databaseId -q '.[0].databaseId')\" --exit-status) > ci.log 2>&1 &`. For a server, poll its readiness with a short sleep (`until curl -s localhost:3000; do sleep 1; done`) or just run the step that needs it.",
			),
		);
	if (polls.length > 0)
		parts.push(
			refusalText(
				`polls GitHub in a loop that sleeps under ${POLL_LIMIT_S}s per iteration`,
				polls.flatMap((p) => p.gh),
				`Sleeping: ${polls.map((p) => `\`${p.sleep}\``).join(", ")}.`,
				"Every iteration is an API request, and all agents on this machine share one GitHub rate limit: a background loop of `gh run view … ; sleep 9` exhausted it for everyone, background or not.",
				`Use one request stream that GitHub paces itself: \`gh run watch <id> --exit-status > ci.log 2>&1 &\` (also \`gh pr checks <n> --watch > ci.log 2>&1 &\`). ${hint.background} If you must loop, sleep 60 s or more per iteration.`,
			),
		);
	if (watches.length > 0)
		parts.push(
			refusalText(
				"watches a running process instead of waiting on it (a `kill -0`/`ps`/`pgrep`/`pidof` loop with `sleep`, `tail -f`, `watch`)",
				watches,
				"The turn would idle without progress until the process ends, and forever when it hangs or the log line never comes.",
				`Wait on the process itself: run the step in the foreground, or start it as a background job with its output in a file (\`./land.py > land.log 2>&1 &\`). ${hint.background} Meanwhile do every step that does not depend on it, such as merging work that is already finished; read the log once afterwards instead of following it.`,
			),
		);
	if (files.length > 0)
		parts.push(
			refusalText(
				"waits for a file another process writes, in a loop that sleeps (`until grep -q DONE log`, `until [ -s out ]`, `until test -f done.flag`)",
				files,
				"When the producer dies or never writes the line or file, the loop never ends, and the turn idles until then.",
				`Wait on the producer itself: run it in the foreground, or start it as a background job with its output in a file (\`./build.sh > build.log 2>&1 &\`). ${hint.background} Then read the file once. For a service, probe the service instead (\`until curl -s localhost:3000; do sleep 1; done\`, \`until nc -z localhost 5432; do sleep 1; done\`).`,
			),
		);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}
