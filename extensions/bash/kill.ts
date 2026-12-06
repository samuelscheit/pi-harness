// Killing processes by name is refused before a bash command runs.
//
// Agents share a machine with other agents, and `pkill -f <pattern>`, `pkill <name>` and
// `killall <name>` match every process of every user session by name or command line, not only the
// ones the command started. An agent ran `pkill -f "kernel serve" -P 1` to stop its own orphaned
// kernel: it also matches (and kills) the kernels of every other agent on the machine.
// Refused: `pkill`, `killall`, `skill` and `killall5`, behind wrappers (`sudo pkill`),
// in chains, `$(…)`, `bash -c '…'` and loops; text in quotes (`grep pkill`, `echo "pkill -f x"`,
// a commit message) is not a command and runs. `pgrep` (it only lists) and `kill <pid>` run.
//
// Not refused: a `pkill` limited to the children of a pid (`-P <pid>`) or to process groups
// (`-g <pgid>`), which matches no one else's processes unless the agent names their pid (as `kill
// <pid>` could). 2026-12-06: 55 of 72 refusals were `pkill -P <pid>` after `kill <pid>`, the
// agent stopping the children of its own job. `-P 1` (and `-P 0`, `-g 1`) is no limit: every
// orphaned process on the machine is a child of launchd, every agent's included.
//
// Rewritten instead of refused (rewrite.ts): a `pkill` in the command's own text gets `-g` with the
// process groups of this command and of the jobs this session's calls left running, so it matches
// only the session's own processes.

import { forEachChild, type SyntaxNode } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { commandsIn, parseBash, type RunCommand, refusalText, unwrap } from "./commands.ts";
import { applyEdits, type Edit, type Rewritten } from "./rewrite.ts";

const BY_NAME = new Set(["pkill", "killall", "killall5", "skill"]);
/** A signal as `pkill`'s first argument (`-9`, `-TERM`, `-SIGKILL`): BSD `pkill` takes it only there. */
const SIGNAL = /^-(?:\d+|[A-Z]{2,}[A-Z0-9]*)$/;
/** `pkill`'s short options that take a value. */
const VALUED = new Set(["F", "G", "P", "U", "g", "t", "u", "s"]);
/** Values of `-P` and `-g` that limit nothing: launchd (whose children are all orphans) and the kernel. */
const UNLIMITED: Record<string, ReadonlySet<string>> = { P: new Set(["0", "1"]), g: new Set(["1"]) };

/** Whether `command` is a `pkill` limited to the children of given pids or to given process groups. */
function scoped(command: RunCommand): boolean {
	if (command.name !== "pkill") return false;
	const { args } = command;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--" || !arg.startsWith("-") || (i === 0 && SIGNAL.test(arg))) {
			if (arg === "--") return false;
			continue;
		}
		const long = /^--(parent|pgroup)(?:=(.*))?$/.exec(arg);
		if (long) {
			const value = long[2] ?? args[++i];
			if (value !== undefined && limits(long[1] === "parent" ? "P" : "g", value)) return true;
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const option = arg[j]!;
			if (!VALUED.has(option)) continue;
			const value = arg.slice(j + 1) || args[++i];
			if ((option === "P" || option === "g") && value !== undefined && limits(option, value)) return true;
			break;
		}
	}
	return false;
}

/** Whether a `-P`/`-g` value (a comma-separated list) names only pids or groups that limit the match. */
const limits = (option: "P" | "g", value: string) => value.split(",").every((item) => item !== "" && !UNLIMITED[option]!.has(item.trim()));

/** The commands in `source` that kill processes by name. */
export const killsByName = (source: string): string[] => commandsIn(source).flatMap((command) => (BY_NAME.has(command.name) && !scoped(command) ? [command.text] : []));

/** Why `source` is refused, when it kills processes by name; undefined otherwise. */
export function killRefusal(source: string): string | undefined {
	const kills = killsByName(source);
	if (kills.length === 0) return undefined;
	return refusalText(
		"kills processes by name or command line",
		kills,
		"`pkill`/`killall` match every process on this machine, other agents' included (an agent ran `pkill -f \"kernel serve\" -P 1` to stop its own orphaned kernel and would have taken every other agent's kernels with it).",
		"Kill only your own processes by pid: `kill <pid>`, or their children with `pkill -P <pid>`. The bash tool reports the processes a command left running with their pids (`Left running …: pid N`); for others, list candidates with `pgrep -fl <pattern>` (or `ps -o pid,ppid,command -p <pid>`), check each is yours (your command, your cwd, started by you), then `kill <pid> [<pid>…]`.",
	);
}

/** `source` with each unlimited `pkill` of its own text limited to process groups `$$` (this command's) and `pgids`; undefined when that does not clear the refusal. */
export function killRewrite(source: string, pgids: readonly number[]): Rewritten | undefined {
	if (killsByName(source).length === 0) return undefined;
	const groups = ["$$", ...new Set(pgids)].join(",");
	const edits: Edit[] = [];
	const visit = (node: SyntaxNode) => {
		if (node.type === "Command") {
			const runs = unwrap(node, source.slice(node.pos, node.end));
			const pkill = runs.find((run) => run.name === "pkill");
			const words = [node.name, ...node.suffix];
			const at = words.findIndex((w) => w?.type === "Word" && w.value.replace(/^.*\//, "") === "pkill");
			const next = words[at + 1];
			const after = next?.type === "Word" && SIGNAL.test(next.value) ? next : words[at];
			// A `-P 1` or `-g 1` stays refused: pkill merges the lists, so `-g` would not limit it.
			const limited = pkill?.args.some((arg, i) => !(i === 0 && SIGNAL.test(arg)) && /^-(?:[a-zA-Z]*[Pg]|-parent|-pgroup)/.test(arg));
			if (pkill && !scoped(pkill) && !limited && at >= 0 && after) edits.push({ pos: after.end, end: after.end, text: ` -g "${groups}"` });
		}
		forEachChild(node, visit);
	};
	visit(parseBash(source));
	if (edits.length === 0) return undefined;
	const command = applyEdits(source, edits);
	if (killRefusal(command) !== undefined) return undefined;
	return {
		command,
		note: `Rewritten before it ran: \`pkill\` got \`-g "${groups}"\`, so it matched only processes of this command's process group and of the jobs your earlier commands left running, not other agents' (they share this machine). To stop one process, use \`kill <pid>\`.`,
	};
}
