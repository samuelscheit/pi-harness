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

import { type AndOr, forEachChild, type SyntaxNode } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { clip } from "../background/jobs.ts";
import { parseBash, refusalText, scriptOf, unwrap } from "./commands.ts";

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
