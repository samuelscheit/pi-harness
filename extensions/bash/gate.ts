// A commit or push gated on a pipeline that ends in a filter is refused before a bash command runs.
//
// 2026-11-15, phishing_reporter: an agent ran
// `bun test … | grep -E " pass$| fail$" && git commit … && git push`. A pipeline's exit status is
// its last command's, so grep matching "1 fail" made it succeed: a syntax error was committed and
// pushed, and the auto-deploy failed. Writing the rule down does not stop this, so the tool checks
// how the command line is built:
// - a pipeline masks when it has a command before a filter at its end (`grep`, `tail`, `tee`, …)
//   whose status is lost: no `set -o pipefail` is in effect, or the pipeline is negated (`! …`).
//   A pipeline that only prints into a filter (`cat log | grep -q ok`) checks nothing it could hide;
// - a commit, push, `gh pr create|merge` or package publish is gated on one when it runs after it
//   in an `&&`/`||` list, in the branches of an `if` or the body of a `while` it decides, or after
//   it in a list under `set -e`. Subshells, `{ …; }`, `x=$(…)`, `$(…)`, `eval` and `bash -c '…'`
//   pass the status and the gate through.
// A `;` sequence without `set -e` runs the commit regardless and is not refused here (checks.ts
// refuses one after a test, lint, build or `tool edit`); nor is a pipeline elsewhere in the command. With
// pipefail any failing command fails the pipeline, so a filter at its end (even `grep`) can only
// add a condition, never hide a failure.
//
// A pipeline from commands that only inspect (`git status --short | wc -l`, `git diff --cached
// --stat | tail -1`, `ls | head`) masks no check either: 2026-12-06, most of 107 refusals were
// such a line printed before a commit. A masking pipeline in the command's own text is rewritten
// instead of refused (rewrite.ts): `( set -o pipefail; check | tail -3 ) && git commit`, which fails
// when the check fails, as the agent meant (a `head` that stops reading early can then fail the
// check with SIGPIPE: the commit does not run, the safe side).

import { forEachChild, type Pipeline, type Statement, type SyntaxNode } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { clip } from "../background/jobs.ts";
import { gitCommand, parseBash, type RunCommand, refusalText, scriptOf, unwrap } from "./commands.ts";
import { applyEdits, type Rewritten, rewriteNote } from "./rewrite.ts";

/** Commands whose exit status is their own, not that of what they read. */
const FILTERS = new Set([
	"ack", "ag", "awk", "bat", "cat", "column", "cut", "egrep", "fgrep", "fold", "gawk", "grep", "head", "iconv", "jq", "less", "more", "nl", "perl", "rev", "rg",
	"sed", "sort", "sponge", "tac", "tail", "tee", "tr", "true", "uniq", "wc", "yq",
]);
/** Commands that only print, so a pipeline from them into a filter hides no failure. */
const PRINTERS = new Set([...FILTERS, "basename", "date", "df", "dirname", "du", "echo", "env", "fd", "file", "find", "ls", "printenv", "printf", "pwd", "readlink", "realpath", "stat", "tree", "which", "whoami", "yes"]);
/** Git subcommands that only inspect: their status says nothing a commit after them depends on. */
const GIT_INSPECTORS = new Set(["blame", "branch", "cat-file", "count-objects", "describe", "diff", "for-each-ref", "grep", "log", "ls-files", "ls-remote", "ls-tree", "merge-base", "name-rev", "reflog", "remote", "rev-list", "rev-parse", "shortlog", "show", "show-ref", "status"]);

/** Whether `command` only prints what it reads or inspects, so its status hides no failed check. */
const onlyPrints = (command: RunCommand | undefined) => {
	if (!command) return false;
	// `find -exec`/`-delete` runs or changes things; `git diff --check`/`--quiet` reports by status.
	if (command.name === "find" || command.name === "fd") return !command.args.some((arg) => /^-(?:exec|execdir|ok|okdir|delete|x|X|-exec|-exec-batch)$/.test(arg));
	if (PRINTERS.has(command.name)) return true;
	const git = gitCommand(command);
	return git !== undefined && GIT_INSPECTORS.has(git.subcommand) && !git.args.some((arg) => arg === "--exit-code" || arg === "--quiet" || arg === "--check");
};

/** `text` in a subshell under pipefail; the spaces keep a `$(`/`(` before it from reading `((` as arithmetic. */
export const underPipefail = (text: string) => ` ( set -o pipefail; ${text} ) `;

/** How many subshells `source` runs that start with `set -o pipefail;` (that a rewrite still parses as subshells, not as `$((`). */
export function pipefailSubshells(source: string): number {
	let count = 0;
	const visit = (node: SyntaxNode) => {
		if (node.type === "Subshell" && /^\(\s*set -o pipefail;/.test(source.slice(node.pos, node.end))) count++;
		forEachChild(node, visit);
	};
	visit(parseBash(source));
	return count;
}

/** The shell options a pipeline's status depends on. */
export interface Options {
	pipefail: boolean;
	errexit: boolean;
}

/** Applies `set`-style options (`-e`, `+e`, `-o pipefail`, `-euo pipefail`) to `options`. */
export function applyOptions(args: readonly string[], options: Options): void {
	for (let i = 0; i < args.length; i++) {
		const cluster = /^([-+])([A-Za-z]+)$/.exec(args[i]!);
		if (!cluster) break;
		const on = cluster[1] === "-";
		for (const letter of cluster[2]!) {
			if (letter === "e") options.errexit = on;
			if (letter !== "o") continue;
			const name = args[++i];
			if (name === "pipefail") options.pipefail = on;
			if (name === "errexit") options.errexit = on;
		}
	}
}

/** What `command` publishes when it runs (a commit, a push, a PR, a package), or undefined. */
export function publishes(command: RunCommand): string | undefined {
	const git = gitCommand(command);
	if (git) return git.subcommand === "commit" || git.subcommand === "push" ? `git ${git.subcommand}` : undefined;
	const [first, second] = command.args;
	if (command.name === "gh" && first === "pr" && (second === "create" || second === "merge")) return `gh pr ${second}`;
	if (["npm", "pnpm", "yarn", "bun"].includes(command.name) && first === "publish") return `${command.name} publish`;
	return undefined;
}

/** The pipelines that mask a failure and the publishing commands gated on them, in `source`; `own`: the gating pipelines of `source`'s own text (not of a `bash -c` script). */
export function gatedPublishes(source: string): { pipelines: string[]; commands: string[]; publish: string[]; own: Pipeline[] } {
	const masked = new Map<Pipeline, string>();
	const pipelines = new Set<Pipeline>();
	const commands = new Set<string>();
	const publish = new Set<string>();
	const root = source;
	const own = new Set<Pipeline>();

	/** The masking pipelines whose status is `node`'s status. */
	const deciders = (node: SyntaxNode): Pipeline[] => {
		switch (node.type) {
			case "Statement":
				return node.background ? [] : deciders(node.command);
			case "Pipeline":
				return masked.has(node) ? [node] : deciders(node.commands.at(-1)!);
			case "AndOr":
				return node.commands.flatMap(deciders);
			case "Subshell":
			case "BraceGroup":
				return deciders(node.body);
			case "Redirected":
				return deciders(node.command);
			case "Script":
			case "CompoundList":
				return node.commands.length > 0 ? deciders(node.commands.at(-1)!) : [];
			case "Command": {
				// `x=$(…)` alone has the status of its last command substitution.
				if (node.name) return [];
				const scripts = node.prefix.flatMap((part) =>
					part.type === "Assignment" && part.value.type === "Word" ? (part.value.parts ?? []).flatMap((p) => (p.type === "CommandExpansion" && p.script ? [p.script] : [])) : [],
				);
				return scripts.length > 0 ? deciders(scripts.at(-1)!) : [];
			}
			default:
				return [];
		}
	};

	/** What `set -e` stops on after a statement: an `&&`/`||` list stops it only by its last command. */
	const exitDeciders = (statement: Statement): Pipeline[] =>
		statement.background ? [] : statement.command.type === "AndOr" ? deciders(statement.command.commands.at(-1)!) : deciders(statement.command);

	const masks = (pipeline: Pipeline, options: Options, source: string): boolean => {
		if (pipeline.commands.length < 2) return false;
		const runs = pipeline.commands.map((command) => (command.type === "Command" ? unwrap(command, source.slice(command.pos, command.end)).at(-1) : undefined));
		if (runs.slice(0, -1).every(onlyPrints)) return false;
		if (pipeline.prefixes.some((prefix) => prefix.type === "Negation")) return true;
		const last = runs.at(-1)?.name;
		return !options.pipefail && last !== undefined && FILTERS.has(last);
	};

	const walk = (node: SyntaxNode, gates: readonly Pipeline[], options: Options, source: string): void => {
		const list = (statements: readonly Statement[]) => {
			let current = gates;
			for (const statement of statements) {
				walk(statement, current, options, source);
				if (options.errexit) current = [...current, ...exitDeciders(statement)];
			}
		};
		switch (node.type) {
			case "Script":
				if (node.source !== undefined) source = node.source;
				return list(node.commands);
			case "CompoundList":
				return list(node.commands);
			case "AndOr": {
				let current = gates;
				for (const command of node.commands) {
					walk(command, current, options, source);
					current = [...current, ...deciders(command)];
				}
				return;
			}
			case "Pipeline": {
				// Every command of a pipeline runs in a subshell: options it sets stay there.
				for (const prefix of node.prefixes) walk(prefix, gates, options, source);
				for (const command of node.commands) walk(command, gates, node.commands.length > 1 ? { ...options } : options, source);
				if (masks(node, options, source)) {
					masked.set(node, source.slice(node.pos, node.end));
					if (source === root) own.add(node);
				}
				return;
			}
			case "If": {
				let current = gates;
				for (const branch of [{ clause: node.clause, then: node.then }, ...node.elif]) {
					walk(branch.clause, current, options, source);
					current = [...current, ...deciders(branch.clause)];
					walk(branch.then, current, options, source);
				}
				if (node.else) walk(node.else, current, options, source);
				return;
			}
			case "While":
				walk(node.clause, gates, options, source);
				return walk(node.body, [...gates, ...deciders(node.clause)], options, source);
			case "Subshell":
				return walk(node.body, gates, { ...options }, source);
			case "CommandExpansion":
			case "ProcessSubstitution":
				if (node.script) walk(node.script, gates, { ...options }, source);
				return;
			case "Command": {
				// Words first: their substitutions run before the command.
				forEachChild(node, (child) => walk(child, gates, options, source));
				for (const command of unwrap(node, source.slice(node.pos, node.end))) {
					if (command.name === "set") applyOptions(command.args, options);
					const what = publishes(command);
					if (what && gates.length > 0) {
						for (const gate of gates) pipelines.add(gate);
						commands.add(command.text);
						publish.add(what);
					}
					const script = scriptOf(command);
					if (script === undefined) continue;
					// `eval` runs in this shell; `bash -c` starts a new one with only the options it is given.
					const inner = command.name === "eval" ? options : { pipefail: false, errexit: false };
					if (command.name !== "eval") applyOptions(command.args, inner);
					walk(parseBash(script), gates, inner, script);
				}
				return;
			}
			default:
				forEachChild(node, (child) => walk(child, gates, options, source));
		}
	};

	walk(parseBash(source), [], { pipefail: false, errexit: false }, source);
	return { pipelines: [...new Set([...pipelines].map((p) => masked.get(p)!))], commands: [...commands], publish: [...publish], own: [...pipelines].filter((p) => own.has(p)) };
}

/** `source` with each pipeline that gates a publish wrapped in `( set -o pipefail; … )`; undefined when that does not clear the gate. */
export function gateRewrite(source: string): Rewritten | undefined {
	const { own, commands } = gatedPublishes(source);
	if (own.length === 0) return undefined;
	const edits = own.map((p) => ({ pos: p.pos, end: p.end, text: underPipefail(source.slice(p.pos, p.end)) }));
	const command = applyEdits(source, edits);
	if (gateRefusal(command) !== undefined || pipefailSubshells(command) !== pipefailSubshells(source) + edits.length) return undefined;
	return {
		command,
		note: rewriteNote(source.slice(own[0]!.pos, own[0]!.end), edits[0]!.text.trim(), `${commands.map((c) => `\`${clip(c, 80)}\``).join(", ")} was gated on it, and a filter at its end succeeds even when the command before it fails, so it ran with \`pipefail\`: the publish ran only if every command of the pipeline succeeded.`),
	};
}

/** Why `source` is refused, when it publishes only if a pipeline ending in a filter succeeds; undefined otherwise. */
export function gateRefusal(source: string): string | undefined {
	const { pipelines, commands, publish } = gatedPublishes(source);
	if (commands.length === 0) return undefined;
	return refusalText(
		`runs ${publish.map((p) => `\`${p}\``).join(", ")} only if a pipeline ending in a filter succeeds`,
		pipelines,
		`Gated: ${commands.map((c) => `\`${clip(c, 120)}\``).join(", ")}.`,
		"A pipeline's exit status is its last command's: `grep`, `tail` or `tee` succeeds on the output even when the command before it fails, so this would run even when the tests or the build fail (2026-11-15: `bun test | grep -E \" pass$| fail$\" && git commit` matched \"1 fail\", committed and pushed a syntax error).",
		"Run the check unfiltered and gate on its own exit status: `cmd > check.log 2>&1 && git commit …`, then read the log; or put `set -o pipefail;` first, so the pipeline fails when any of its commands fails: `set -o pipefail; cmd 2>&1 | tail -20 && git commit …`.",
	);
}
