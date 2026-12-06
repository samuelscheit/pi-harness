// A trailing `&` on an `&&`/`||` chain is refused before a bash command runs.
//
// Bash applies `&` to the whole AND/OR list before it, not to its last command: `cd x && setup &&
// long > log &` runs `cd x` and `setup` in the background job too. The commands after it do not
// wait for them, a `cd` there does not move the rest, and a failing setup step ends the job within
// a second with its error in the log, or nowhere (2026-11-26: `cd X && D=$(mktemp -d) && git
// worktree add -q … && cd wt && ( long job ) > log &` failed that way twice in one session).
//
// Refused: a statement ended by `&` whose command is a chain of two or more pipelines joined by
// `&&` or `||`, anywhere a statement runs (top level, a subshell or brace group body, a function, a
// `$(…)`, a literal `bash -c '…'` or `eval` script). Explicit grouping runs: `setup && { long & }`
// backgrounds only `long`, `( a && b ) &` the whole chain on purpose. Text in quotes, comments and
// heredoc bodies is not parsed as commands; `&>`, `>&`, `2>&1` and `|&` are not a `&` terminator.
//
// Rewritten instead of refused (rewrite.ts): each such chain in the command's own text becomes
// ` ( setup && { long & } );` (2026-12-06: 137 of 143 retries after a refusal kept the setup in the
// foreground). The subshell keeps what the command did otherwise: a `cd` in the setup moves only
// the chain, as when the whole chain ran in the background (81fe1b6ef5 wrote `setup && { long & }`,
// and `cd web && dev & npm test` then ran the tests in web). See {@link chainRewrite} for the
// commands left refused; inside a `bash -c '…'` or `eval` script nothing is rewritten.

import { type AndOr, forEachChild, type Statement, type SyntaxNode } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { clip } from "../background/jobs.ts";
import { isCheck } from "./checks.ts";
import { commandsIn, parseBash, refusalText, scriptOf, unwrap } from "./commands.ts";
import { applyEdits, RECORD_JOBS, type Rewritten, rewriteNote } from "./rewrite.ts";

/** A backgrounded chain: the statement as written, and the same with only its last command in the background. */
export interface BackgroundedChain {
	text: string;
	fix: string;
}

/** The statements in `source` that background a whole `&&`/`||` chain with a trailing `&`, in source order. */
export function backgroundedChains(source: string): BackgroundedChain[] {
	const found: BackgroundedChain[] = [];
	const visit = (node: SyntaxNode) => {
		if (node.type === "Statement" && node.background && node.command.type === "AndOr") found.push(chainOf(source, node.pos, node.command));
		if (node.type === "Command") {
			for (const command of unwrap(node, source.slice(node.pos, node.end))) {
				const script = scriptOf(command);
				if (script !== undefined) found.push(...backgroundedChains(script));
			}
		}
		forEachChild(node, visit);
	};
	visit(parseBash(source));
	return found;
}

function chainOf(source: string, pos: number, chain: AndOr): BackgroundedChain {
	const last = chain.commands.at(-1)!;
	const head = source.slice(pos, last.pos).trimEnd();
	const tail = source.slice(last.pos, last.end).trim();
	return { text: source.slice(pos, chain.end).trim(), fix: `${head} { ${tail} & }` };
}

/** The statements of `source`'s own text (not of a script it runs) that background a whole chain. */
function ownChains(source: string): { statement: Statement & { command: AndOr }; looped: boolean }[] {
	const found: { statement: Statement & { command: AndOr }; looped: boolean }[] = [];
	const visit = (node: SyntaxNode, looped: boolean) => {
		if (node.type === "Statement" && node.background && node.command.type === "AndOr") found.push({ statement: node as Statement & { command: AndOr }, looped });
		forEachChild(node, (child) => visit(child, looped || LOOPS.has(node.type)));
	};
	visit(parseBash(source), false);
	return found;
}

/** Commands that use the shell's job table, which a job started in a subshell is not in. */
const JOB_CONTROL = new Set(["wait", "jobs", "fg", "bg", "disown"]);
/** Commands that make a chain's setup take long or wait: run in the foreground, they would delay what follows. */
const WAITS = new Set(["sleep", "wait", "read", "timeout", "gtimeout", "until", "while"]);
/** In a loop, a setup of these only (quick, nothing to run in parallel) keeps the iterations parallel enough to rewrite. */
const QUICK_SETUP = new Set(["cd", "pushd", "mkdir", "export", "", "true", ":"]);
/** `$!` or `${!}`: the last background job's pid, which a job in a subshell does not set. */
const LAST_JOB = /\$(?:!|\{!\})/;
const LOOPS = new Set(["While", "For", "ArithmeticFor", "Select"]);

/**
 * `source` with each backgrounded chain `setup && long &` as ` ( setup && { long & } );`: the setup runs
 * in the foreground, in a subshell, so a `cd` or a variable it sets moves nothing after it, as
 * before. Undefined when that would still change what the command does: it uses the job table
 * (`$!`, `wait`, `jobs`, `kill %1`: a subshell's job is not in it), or a setup waits or runs a check
 * (`sleep`, a loop, a build or test, which would then delay the commands after it).
 */
export function chainRewrite(source: string): Rewritten | undefined {
	const chains = ownChains(source);
	if (chains.length === 0) return undefined;
	if (LAST_JOB.test(source) || commandsIn(source).some((c) => JOB_CONTROL.has(c.name) || (c.name === "kill" && c.args.some((a) => a.startsWith("%"))))) return undefined;
	for (const { statement: s, looped } of chains) {
		const head = s.command.commands.slice(0, -1);
		if (head.some((node) => LOOPS.has(node.type) || hasLoop(node))) return undefined;
		const runs = commandsIn(source.slice(s.pos, s.command.commands.at(-1)!.pos), {}, { assignments: true });
		if (runs.some((c) => WAITS.has(c.name) || isCheck(c))) return undefined;
		// In a loop a setup that takes time ran in parallel per iteration; in the foreground it would not.
		if (looped && runs.some((c) => !QUICK_SETUP.has(c.name))) return undefined;
	}
	const edits = chains.map(({ statement: s }) => {
		const last = s.command.commands.at(-1)!;
		// Spaces keep `$(`/`(` before it from reading `((` as arithmetic. The subshell writes its own job
		// table (`${RECORD_JOBS}`, the bash tool's record line), where the tool finds a job that left its
		// process group (GNU `timeout`); `|| :` keeps a failed setup from ending the command under
		// `set -e`, and `;` ends it as the `&` ended the chain.
		return {
			pos: s.pos,
			end: s.end,
			text: ` ( ${source.slice(s.pos, last.pos).trimEnd()} { ${source.slice(last.pos, last.end)} & }; { ${RECORD_JOBS}; } 2>/dev/null || : ) || :;`,
		};
	});
	const command = applyEdits(source, edits);
	if (chainRefusal(command) !== undefined) return undefined;
	const first = chains[0]!.statement;
	return {
		command,
		note: rewriteNote(
			source.slice(first.pos, first.end),
			` ( ${source.slice(first.pos, first.command.commands.at(-1)!.pos).trimEnd()} { ${source.slice(first.command.commands.at(-1)!.pos, first.command.commands.at(-1)!.end)} & } ) || :`.trim(),
			"a trailing `&` puts the whole `&&` chain in the background, so only its last command went there; the commands before it ran in the foreground (their errors show here), in a subshell, so a `cd` there did not move the rest of the command.",
		),
	};
}

/** Whether `node` holds a loop. */
function hasLoop(node: SyntaxNode): boolean {
	let found = false;
	forEachChild(node, (child) => {
		if (!found) found = LOOPS.has(child.type) || hasLoop(child);
	});
	return found;
}

/** Why `source` is refused, when a trailing `&` backgrounds a whole `&&`/`||` chain; undefined otherwise. */
export function chainRefusal(source: string): string | undefined {
	const chains = backgroundedChains(source);
	if (chains.length === 0) return undefined;
	return refusalText(
		"ends an `&&`/`||` chain with `&`, which puts the whole chain in the background, not only its last command",
		chains.map((c) => `${c.text} &`),
		"Its first commands (a `cd`, a setup step) then run in the background job too: what follows does not wait for them, a `cd` there does not move it, and a failing step ends the job at once with its error only in the job's log.",
		`To background only the last command, group it: \`setup && { long > log 2>&1 & }\` (here \`${clip(chains[0]!.fix, 160)}\`). To run the whole chain in the background on purpose, make it explicit: \`( a && b ) > log 2>&1 &\`.`,
	);
}
