// A `tool` command whose input the shell expands is refused before it runs: an unquoted heredoc
// with expansions (below), or a double-quoted argument with a command substitution (at the end).
//
// 2026-11-19, twice in one thread: `tool edit - <<EOF` (unquoted, to expand a `$V` path) ran the
// backtick spans of Lean doc comments as command substitutions. Each became an empty string
// ("bash: zpo.p130e_1_fiktion: command not found") and the edit still reported "Successfully
// replaced": the file lost the text silently. A heredoc whose delimiter is unquoted (`<<EOF`,
// `<<-EOF`) expands `$x`, `${x}`, `$(…)`, backticks and `$((…))` in its body; a quoted one
// (`<<'EOF'`, `<<"EOF"`, `<<\EOF`, `<<E"O"F`) passes it verbatim. A tool reads stdin as content
// (SEARCH/REPLACE blocks, `--args -` JSON), so any expansion there changes what the tool gets.
//
// Refused: a heredoc with an unquoted delimiter and at least one expansion in its body, on the
// stdin of a `tool` command (behind wrappers too) or of a command piped into one
// (`cat <<EOF | tool edit -`). An unquoted heredoc without expansions reaches the tool unchanged
// and is allowed, as are heredocs of other commands (`cat <<EOF > file`, `git commit -F - <<EOF`).
//
// `tool edit -` reads a path line, then SEARCH/REPLACE blocks. An unquoted delimiter there is
// mostly meant for the path line (2026-12-06: 20 refusals, all of them `$F`-style paths; one also
// had backtick spans in a block). So for `tool edit -` only expansions in block lines count: one on
// a path line runs. Block lines with expansions are rewritten instead of refused (rewrite.ts): their
// `\`, `$` and backticks are escaped, so the tool reads them verbatim while the path lines still
// expand. Not when they also hold the shell's escapes (`\\`, `\$`, a backslash before a line break):
// whether those were written for the shell or for the file cannot be told, so that stays refused.

import { type Command, forEachChild, type HereDoc, type SyntaxNode, type WordPart } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { TOOL_COMMAND } from "./bridge.ts";
import { parseBash, refusalText, unwrap } from "./commands.ts";
import { REPLACE, SEARCH } from "./edit-blocks.ts";
import { applyEdits, type Edit, type Rewritten } from "./rewrite.ts";

const EXPANSIONS = new Set(["SimpleExpansion", "ParameterExpansion", "CommandExpansion", "ArithmeticExpansion"]);
/** What the shell changes in an unquoted heredoc besides expansions: `\\`, `\$`, `` \` `` and a backslash before a line break. */
const ESCAPE = /\\[\\$`\n]/;

/** The heredocs on `command`'s stdin. */
const stdinHeredocs = (command: Command): HereDoc[] =>
	command.redirects.flatMap((r) => (r.type === "HereDoc" && (r.descriptor === undefined || (r.descriptor.type === "FileDescriptor" && r.descriptor.value === 0)) ? [r] : []));

const unquoted = (heredoc: HereDoc) => heredoc.delimiter?.quoted === false;

/** The source ranges of the block lines (`<<<<<<< SEARCH` through `>>>>>>> REPLACE`) of a `tool edit -` heredoc's body. */
function blockRanges(source: string, heredoc: HereDoc): [number, number][] {
	const { pos, end } = heredoc.body;
	const ranges: [number, number][] = [];
	let start: number | undefined;
	let at = pos;
	for (const line of source.slice(pos, end).split("\n")) {
		const bare = heredoc.operator === "<<-" ? line.replace(/^\t+/, "") : line;
		if (start === undefined && SEARCH.test(bare)) start = at;
		if (start !== undefined && REPLACE.test(bare)) {
			ranges.push([start, Math.min(at + line.length + 1, end)]);
			start = undefined;
		}
		at += line.length + 1;
	}
	if (start !== undefined) ranges.push([start, end]);
	return ranges;
}

/** Whether `command` is `tool edit -`, which reads SEARCH/REPLACE blocks under path lines. */
const isEditBlocks = (command: Command, source: string) =>
	unwrap(command, source.slice(command.pos, command.end)).some((c) => c.name === TOOL_COMMAND && c.args[0] === "edit" && c.args[1] === "-");

/** The shell's changes (as written) to what `heredoc` passes to `tool`: every expansion, or for `tool edit -` those in block lines, and whether those hold escapes. */
function changesOf(heredoc: HereDoc, source: string, blocks: boolean): { expansions: string[]; escapes: boolean } {
	if (!unquoted(heredoc)) return { expansions: [], escapes: false };
	const parts = heredoc.body.parts ?? [];
	if (!blocks) return { expansions: parts.flatMap((part) => (EXPANSIONS.has(part.type) ? [part.text] : [])), escapes: false };
	const ranges = blockRanges(source, heredoc);
	const inBlock = (pos: number) => ranges.some(([from, to]) => pos >= from && pos < to);
	return {
		expansions: parts.flatMap((part) => (EXPANSIONS.has(part.type) && inBlock(part.pos) ? [part.text] : [])),
		escapes: ranges.some(([from, to]) => ESCAPE.test(source.slice(from, to))),
	};
}

interface Fed {
	tool: Command;
	heredoc: HereDoc;
	blocks: boolean;
	expansions: string[];
	escapes: boolean;
}

/** Each heredoc the shell changes on its way to a `tool` command in `source`. */
function fedHeredocs(source: string): Fed[] {
	const found: Fed[] = [];
	const isTool = (node: SyntaxNode): node is Command => node.type === "Command" && unwrap(node, source.slice(node.pos, node.end)).some((c) => c.name === TOOL_COMMAND);
	/** Records the stdin heredocs of `feeders` the shell changes for `tool`. */
	const feed = (tool: Command, feeders: readonly SyntaxNode[]) => {
		for (const node of feeders) {
			if (node.type !== "Command") continue;
			// Only the tool's own heredoc is read as blocks; `cat <<EOF | tool edit -` passes it as it is.
			const blocks = node === tool && isEditBlocks(tool, source);
			for (const heredoc of stdinHeredocs(node)) {
				const changes = changesOf(heredoc, source, blocks);
				if (changes.expansions.length > 0) found.push({ tool, heredoc, blocks, ...changes });
			}
		}
	};
	const visit = (node: SyntaxNode) => {
		if (node.type === "Pipeline") node.commands.forEach((command, i) => isTool(command) && feed(command, node.commands.slice(0, i + 1)));
		else if (isTool(node)) feed(node, [node]);
		forEachChild(node, visit);
	};
	visit(parseBash(source));
	return found;
}

/** For each tool command fed an expanding heredoc in `source`: the tool command and the expansions (of `tool edit -`, those in its block lines). */
export function expandedToolInputs(source: string): { command: string; expansions: string[] }[] {
	const found = new Map<Command, string[]>();
	for (const fed of fedHeredocs(source)) found.set(fed.tool, [...new Set([...(found.get(fed.tool) ?? []), ...fed.expansions])]);
	return [...found].map(([command, expansions]) => ({ command: source.slice(command.pos, command.end), expansions }));
}

/** `source` with the block lines of its `tool edit -` heredocs escaped, so the tool reads them verbatim and only the path lines expand; undefined when that is not clear. */
export function toolHeredocRewrite(source: string): Rewritten | undefined {
	const fed = fedHeredocs(source);
	if (fed.length === 0 || fed.some((f) => !f.blocks || f.escapes)) return undefined;
	const edits: Edit[] = fed.flatMap(({ heredoc }) => blockRanges(source, heredoc).map(([pos, end]) => ({ pos, end, text: source.slice(pos, end).replace(/[\\$`]/g, "\\$&") })));
	const command = applyEdits(source, edits);
	if (fedHeredocs(command).some((f) => f.expansions.length > 0)) return undefined;
	const expansions = [...new Set(fed.flatMap((f) => f.expansions))].map((e) => (e.includes("`") ? `\`\` ${e} \`\`` : `\`${e}\``));
	return {
		command,
		note: `Rewritten before it ran: in the unquoted heredoc of \`${source.slice(fed[0]!.tool.pos, fed[0]!.tool.end)}\`, \`\\\`, \`$\` and backticks of the SEARCH/REPLACE lines were escaped, so ${expansions.join(", ")} reached the tool as written; the path lines still expanded.`,
	};
}

/** Why `source` is refused, when a `tool` command reads an unquoted heredoc the shell expands; undefined otherwise. */
export function toolHeredocRefusal(source: string): string | undefined {
	const found = expandedToolInputs(source);
	if (found.length === 0) return undefined;
	return refusalText(
		`feeds \`${TOOL_COMMAND}\` a heredoc with an unquoted delimiter, so the shell expands its body first`,
		found.map((f) => f.command),
		`Expanded: ${[...new Set(found.flatMap((f) => f.expansions))].map((e) => `\`${e}\``).join(", ")}.`,
		"With `<<EOF` (or `<<-EOF`) the shell replaces `$x`, `${x}`, `$(…)`, backticks and `$((…))` in the body before the tool reads it (2026-11-19: backtick spans in Lean doc comments ran as commands and were replaced by empty text, and `tool edit` still reported success).",
		`Quote the delimiter so the body reaches the tool verbatim: \`${TOOL_COMMAND} edit - <<'EOF'\`, and write paths literally instead of through variables.`,
	);
}

// A double-quoted argument of a `tool` command still runs the command substitutions in it:
// `tool … --message "… `uebernehmen ns` …"` ran `uebernehmen ns` ("command not found") and sent the
// message without that text, and the tool reported success. Backticks are Markdown code spans in
// free text, so a backtick substitution in double quotes is almost always an accident and refused.
// A `$(…)` in double quotes is usually meant (`tool read "$(pwd)/a.ts"`), as is `$x`, so neither is
// refused. A single-quoted argument (or a `-` read from a quoted heredoc) passes text verbatim;
// an escaped `\`` is literal and not refused.

const SUBSTITUTION = "CommandExpansion";

/** The backtick substitutions (as written) directly inside the double quotes of `part`'s tree. */
const quotedSubstitutions = (part: WordPart, quoted: boolean): string[] => {
	if (part.type === SUBSTITUTION) return quoted && part.text.startsWith("`") ? [part.text] : [];
	if (part.type === "DoubleQuoted") return part.parts.flatMap((p) => quotedSubstitutions(p, true));
	return [];
};

/** For each `tool` command in `source` with a double-quoted argument that holds a backtick substitution: the command and the substitutions. */
export function quotedToolSubstitutions(source: string): { command: string; expansions: string[] }[] {
	const found: { command: string; expansions: string[] }[] = [];
	const visit = (node: SyntaxNode) => {
		if (node.type === "Command" && unwrap(node, source.slice(node.pos, node.end)).some((c) => c.name === TOOL_COMMAND)) {
			const expansions = [...(node.name ? [node.name] : []), ...node.suffix].flatMap((word) => (word.type === "Word" ? (word.parts ?? []).flatMap((part) => quotedSubstitutions(part, false)) : []));
			if (expansions.length > 0) found.push({ command: source.slice(node.pos, node.end), expansions: [...new Set(expansions)] });
		}
		forEachChild(node, visit);
	};
	visit(parseBash(source));
	return found;
}

/** Why `source` is refused, when a `tool` command has a double-quoted argument with a backtick substitution; undefined otherwise. */
export function toolQuotedArgumentRefusal(source: string): string | undefined {
	const found = quotedToolSubstitutions(source);
	if (found.length === 0) return undefined;
	return refusalText(
		`passes \`${TOOL_COMMAND}\` a double-quoted argument with a backtick substitution, which the shell runs first`,
		found.map((f) => f.command),
		`Substituted: ${[...new Set(found.flatMap((f) => f.expansions))].map((e) => `\`${e}\``).join(", ")}.`,
		"Inside double quotes the shell still runs backticks and puts their output (usually nothing, plus a \"command not found\" on stderr) into the argument, so the tool receives the text without them and still succeeds (a `tool … --message \"… `word` …\"` lost the span silently).",
		`Pass the text verbatim: single quotes (\`--message 'text with \\\`code\\\`'\`, no single quote inside), or for longer or mixed text read the value from stdin with \`-\` and a quoted heredoc: \`${TOOL_COMMAND} <name> --message - <<'EOF'\` … \`EOF\` (works for any string argument; one per command). Variables you want expanded stay outside the single quotes.`,
	);
}
