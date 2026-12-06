// The commands a bash command line runs, for the refusals before it runs (detach.ts, git.ts,
// commit.ts, gate.ts, wait.ts).
//
// The command is parsed with unbash (a Bash 5.3 parser; pi-lens installs it), so a command name in
// quoted text, a comment or a heredoc body does not count, while one behind wrappers (`nohup`,
// `env`, `sudo`), in an `&&` chain, a function, a `$(…)`, an `eval` or a literal `bash -c '…'`
// script does.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type Command, forEachChild, parse, type SyntaxNode, type TestExpression, type Word, type WordPart } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { clip } from "../background/jobs.ts";

/** One command a command line runs: its name without a directory, its arguments after quote removal. */
export interface RunCommand {
	name: string;
	args: string[];
	/** `args` as parsed, for {@link expandWord}. */
	words?: Word[];
	/** The variables it sets: for itself (`X=1 cmd`, `env X=1 cmd`) or in the shell (`X=1`, `export X=1`). */
	sets?: Assigned[];
	/** The simple command as written (wrappers included). */
	text: string;
	/** Variables set for it: `X=1 cmd`, `env X=1 cmd`. */
	env: Record<string, string>;
	/** The file its standard input is redirected from (`< file`, `0< file`), if any; heredocs and here-strings are not files. */
	stdin?: string;
	/** The files its output redirects write (`> f`, `>> f`, `2> f`, `&> f`, `<> f`), as written. */
	outputs?: Word[];
	/** The text its stdin heredoc or here-string passes (as written, before expansion), if any. */
	input?: string;
	/** It runs in a background job: under a list item ended by `&` (`cmd &`, `( … ) &`, `{ …; } &`) or a `coproc`. */
	background?: boolean;
	/** The innermost loop (`while`, `until`, `for`, `select`) it runs in, clause or body; one node per loop. */
	loop?: SyntaxNode;
	/** Every loop it runs in, outermost first (`loop` is the last). */
	loops?: SyntaxNode[];
}

/** A variable a command sets; its value is `word` expanded, without its first `skip` characters (`env X=1`: `X=`). */
export interface Assigned {
	name: string;
	word: Word | undefined;
	skip: number;
	/** `command`: only the command's environment (`X=1 cmd`); `shell`: the shell's, for the commands after it (`X=1`, `export X=1`). */
	scope: "command" | "shell";
}

/** What {@link commandsIn} lists besides commands: `assignments`, a statement that only sets variables (`X=1`), as a command named `""`. */
interface Expand {
	assignments?: boolean;
}

type ParsedBash = ReturnType<typeof parse>;
const PARSE_CACHE_MAX = 8;
const parseCache = new Map<string, ParsedBash>();
const commandsCache = new Map<string, RunCommand[]>();
let parseCount = 0;

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
	const value = cache.get(key);
	if (value === undefined) return undefined;
	cache.delete(key);
	cache.set(key, value);
	return value;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V): void {
	if (cache.has(key)) cache.delete(key);
	else if (cache.size >= PARSE_CACHE_MAX) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

/**
 * Parse a bash command line with unbash, sharing a tiny bounded LRU cache across all guards so
 * PreToolUse / tool_call hooks parse a large inline command once instead of once per guard.
 */
export function parseBash(source: string): ParsedBash {
	const cached = lruGet(parseCache, source);
	if (cached) return cached;
	parseCount += 1;
	const ast = parse(source);
	lruSet(parseCache, source, ast);
	return ast;
}

/** Parse statistics for tests and diagnostics. */
export const bashParseStats = () => ({ parses: parseCount });

/** Clear cached ASTs and command lists (tests). */
export function clearParseCache(): void {
	parseCache.clear();
	commandsCache.clear();
}

/** Builtins whose assignment arguments set shell variables. */
const DECLARES = new Set(["export", "declare", "typeset", "local", "readonly"]);

/** Where a command runs: in a background job, in a loop. */
type Context = Pick<RunCommand, "background" | "loop" | "loops">;
const LOOPS = new Set(["While", "For", "ArithmeticFor", "Select"]);

/** Commands that run their arguments as a command. */
const WRAPPERS = new Set(["builtin", "caffeinate", "command", "env", "exec", "gtimeout", "nice", "nohup", "stdbuf", "sudo", "time", "timeout"]);
/** Words a wrapper takes before the command: options, `env` assignments and durations or priorities. */
const WRAPPER_ARGUMENT = /^(?:-.*|[A-Za-z_][A-Za-z0-9_]*=.*|\d+(?:\.\d+)?[smhd]?)$/;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** Redirect operators that write their target file. */
const OUTPUTS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

/** The commands a simple command runs: its name, then the command each wrapper runs, with their arguments. */
export function unwrap(command: Command, text: string, { assignments = false }: Expand = {}): RunCommand[] {
	const nodes = [command.name, ...command.args].flatMap((word) => (word?.type === "Word" ? [word] : []));
	const words = nodes.map((word) => word.value);
	const env: Record<string, string> = {};
	const sets: Assigned[] = [];
	const scope = nodes.length === 0 ? "shell" : "command";
	for (const part of command.prefix) {
		if (part.type !== "Assignment") continue;
		env[part.name] = part.value?.type === "Word" ? part.value.value : "";
		sets.push({ name: part.name, word: part.value?.type === "Word" ? part.value : undefined, skip: 0, scope });
	}
	const stdin = command.redirects
		.flatMap((r) => (r.type === "Redirect" && r.operator === "<" && (r.descriptor === undefined || (r.descriptor.type === "FileDescriptor" && r.descriptor.value === 0)) && r.target ? [r.target.value] : []))
		.at(-1);
	// `>& f` writes f; `>&2`, `>&-` duplicate or close a descriptor.
	const outputs = command.redirects.flatMap((r) => (r.type === "Redirect" && r.target && (OUTPUTS.has(r.operator) || (r.operator === ">&" && !/^(?:\d+|-)$/.test(r.target.value))) ? [r.target] : []));
	const input = command.redirects.flatMap((r) => (r.type === "HereDoc" ? [r.body.text] : r.type === "HereString" && r.target ? [r.target.value] : [])).at(-1);
	const found: RunCommand[] = [];
	// No command: assignments (`X=1`) or a bare redirect (`> f` empties f), listed as a command named "".
	if (nodes.length === 0) return assignments && (sets.length > 0 || outputs.length > 0) ? [{ name: "", args: [], words: [], sets, text, env, ...(outputs.length ? { outputs } : {}) }] : [];
	let i = 0;
	while (i < words.length) {
		const slash = words[i]!.lastIndexOf("/");
		const name = slash >= 0 ? words[i]!.slice(slash + 1) : words[i]!;
		const declared: Assigned[] = DECLARES.has(name) && i === 0 ? command.args.flatMap((arg) => (arg.type === "Assignment" ? [{ name: arg.name, word: arg.value?.type === "Word" ? arg.value : undefined, skip: 0, scope: "shell" as const }] : [])) : [];
		found.push({
			name,
			args: words.slice(i + 1),
			words: nodes.slice(i + 1),
			sets: [...sets, ...declared],
			text,
			env: { ...env },
			...(stdin === undefined ? {} : { stdin }),
			...(outputs.length ? { outputs } : {}),
			...(input === undefined ? {} : { input }),
		});
		if (!WRAPPERS.has(name)) break;
		i += 1;
		while (i < words.length && WRAPPER_ARGUMENT.test(words[i]!)) {
			const assignment = ASSIGNMENT.exec(words[i]!);
			if (name === "env" && assignment) {
				env[assignment[1]!] = assignment[2]!;
				sets.push({ name: assignment[1]!, word: nodes[i], skip: assignment[1]!.length + 1, scope: "command" });
			}
			i += 1;
		}
	}
	return found;
}

/** The words of a `[[ … ]]` expression in source order, operators included: `[[ ! -s out && $a == b ]]` → `!`, `-s`, `out`, `&&`, `$a`, `==`, `b`. */
function testWords(expression: TestExpression): string[] {
	switch (expression.type) {
		case "TestUnary":
			return [expression.operator, expression.operand.value];
		case "TestBinary":
			return [expression.left.value, expression.operator, expression.right.value];
		case "TestLogical":
			return expression.operands.flatMap((operand, i) => (i === 0 ? testWords(operand) : [expression.operator, ...testWords(operand)]));
		case "TestNot":
			return ["!", ...testWords(expression.operand)];
		case "TestGroup":
			return ["(", ...testWords(expression.expression), ")"];
	}
}

/** The script a command runs as shell code, when it is literal text: `bash -c '…'` (also `-lc`, `-ec`), `eval …`. */
export function scriptOf({ name, args }: RunCommand): string | undefined {
	if (name === "eval") return args.join(" ");
	if (!SHELLS.has(name)) return undefined;
	const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
	return flag < 0 ? undefined : args[flag + 1];
}

/**
 * Every command `source` runs, wrappers and the commands they run included, in source order, each
 * with where it runs ({@link RunCommand.background}, {@link RunCommand.loop}); a script it runs
 * (`bash -c`, `eval`) runs where the command does. A `[[ … ]]` test counts as the command `[[`
 * with its expression's words as arguments, like `[ … ]` does as `[`.
 */
/**
 * Clone cached commands while assigning a fresh per-occurrence token object for each distinct loop
 * node, so repeated occurrences of the same `bash -c '...'` or cached script never collide by
 * `command.loop` object identity in callers like `wait.ts`.
 */
function cloneWithFreshLoops(commands: readonly RunCommand[]): RunCommand[] {
	const loopTokens = new Map<SyntaxNode, SyntaxNode>();
	const freshLoop = (node: SyntaxNode): SyntaxNode => {
		let token = loopTokens.get(node);
		if (!token) {
			token = { ...node };
			loopTokens.set(node, token);
		}
		return token;
	};
	return commands.map((command) => {
		if (!command.loop && !command.loops) return command;
		const loops = command.loops?.map(freshLoop);
		const loop = command.loop ? freshLoop(command.loop) : undefined;
		return { ...command, ...(loop ? { loop } : {}), ...(loops ? { loops } : {}) };
	});
}

export function commandsIn(source: string, context: Context = {}, expand: Expand = {}): RunCommand[] {
	const topLevel = !context.background && context.loop === undefined && !context.loops?.length;
	const cacheKey = topLevel ? `${expand.assignments ? "1" : "0"}\0${source}` : undefined;
	if (cacheKey !== undefined) {
		const cached = lruGet(commandsCache, cacheKey);
		if (cached) return cloneWithFreshLoops(cached);
	}
	const found: RunCommand[] = [];
	const visit = (node: SyntaxNode, context: Context) => {
		if ((node.type === "Statement" && node.background) || node.type === "Coproc") context = { ...context, background: true };
		if (LOOPS.has(node.type)) {
			// Fresh per-occurrence loop identity even when `parseBash(source)` hits the AST cache.
			const loopToken: SyntaxNode = { ...node };
			context = { ...context, loop: loopToken, loops: [...(context.loops ?? []), loopToken] };
		}
		const where = { ...(context.background ? { background: true } : {}), ...(context.loop ? { loop: context.loop, loops: context.loops } : {}) };
		if (node.type === "TestCommand") found.push({ name: "[[", args: testWords(node.expression), text: source.slice(node.pos, node.end), env: {}, ...where });
		if (node.type === "Command") {
			for (const command of unwrap(node, source.slice(node.pos, node.end), expand)) {
				found.push({ ...command, ...where });
				const script = scriptOf(command);
				if (script !== undefined) found.push(...commandsIn(script, context, expand));
			}
		}
		forEachChild(node, (child) => visit(child, context));
	};
	visit(parseBash(source), context);
	if (cacheKey !== undefined) lruSet(commandsCache, cacheKey, found);
	return cacheKey !== undefined ? cloneWithFreshLoops(found) : found;
}

/**
 * A word as the shell expands it, with `vars` for its variables; undefined when that cannot be told
 * statically (a `$(…)`, an unknown variable, `${X:-…}`, arithmetic, brace expansion, …). `glob`:
 * it has an unquoted glob character, so it names the paths that match it.
 */
export function expandWord(word: Word, vars: Readonly<Record<string, string | undefined>>): { text: string; glob: boolean } | undefined {
	let glob = false;
	const parts = (list: readonly WordPart[] | undefined, quoted: boolean): string | undefined => {
		let text = "";
		for (const part of list ?? []) {
			const value = partValue(part, quoted);
			if (value === undefined) return undefined;
			text += value;
		}
		return text;
	};
	const variable = (name: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? vars[name] : undefined);
	const partValue = (part: WordPart, quoted: boolean): string | undefined => {
		switch (part.type) {
			case "Literal":
			case "SingleQuoted":
			case "AnsiCQuoted":
				return part.value;
			case "DoubleQuoted":
				return parts(part.parts as readonly WordPart[], true);
			case "SimpleExpansion":
				return variable(part.text.slice(1));
			case "ParameterExpansion":
				return part.prefix === undefined && !("operation" in part && part.operation) && !("index" in part && part.index) ? variable(part.parameter) : undefined;
			case "Glob":
				if (quoted) return part.text;
				glob = true;
				return part.text;
			default:
				return undefined;
		}
	};
	const text = word.parts ? parts(word.parts, false) : word.value;
	if (text === undefined) return undefined;
	// A leading `~` (unquoted) is the home directory.
	const first = word.parts?.[0] ?? { type: "Literal", value: word.value };
	const tilde = first.type === "Literal" && (first.value === "~" || first.value.startsWith("~/"));
	return { text: tilde ? join(vars.HOME ?? homedir(), text.slice(1)) : text, glob };
}

/** The value an assignment gives its variable, expanded with `vars`; undefined when that cannot be told. */
export function assignedValue(set: Assigned, vars: Readonly<Record<string, string | undefined>>): string | undefined {
	if (set.word === undefined) return "";
	const expanded = expandWord(set.word, vars);
	return expanded && !expanded.glob ? expanded.text.slice(set.skip) : undefined;
}

/** A command `source` runs, the directory it runs in (undefined once a `cd` went where that cannot be told) and the shell's variables its words expand with. */
export interface DirCommand {
	command: RunCommand;
	dir: string | undefined;
	vars: Readonly<Record<string, string | undefined>>;
}

/**
 * Every command `source`, run in `cwd` with variables `vars`, runs, assignments without a command
 * (name `""`) included, each with the directory it runs in and the variables it sees: literal
 * `cd <dir>`s (`~` and known variables expanded) move it; a `cd` to an unknown place (`cd "$(…)"`,
 * `cd -`) makes it unknown until an absolute `cd`. `X=…` and `export X=…` set a shell variable for
 * the commands after them (unknown when their value cannot be told); `X=… cmd` only sets `cmd`'s
 * environment (its words still expand with the shell's `X`). A `cd` or an assignment in a subshell
 * counts as one in the shell.
 */
export function commandsWithDirs(source: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}): DirCommand[] {
	let dir: string | undefined = cwd;
	let shell: Readonly<Record<string, string | undefined>> = vars;
	return commandsIn(source, {}, { assignments: true }).map((command) => {
		for (const set of command.sets ?? []) if (set.scope === "shell") shell = { ...shell, [set.name]: assignedValue(set, shell) };
		if (command.name === "cd" || command.name === "pushd") {
			const args = (command.words ?? []).filter((word) => word.value !== "--");
			const target = args.length === 0 ? { text: shell.HOME ?? homedir(), glob: false } : args.length === 1 && args[0]!.value !== "-" ? expandWord(args[0]!, shell) : undefined;
			dir = target === undefined || target.glob ? undefined : dir !== undefined || isAbsolute(target.text) ? resolve(dir ?? "/", target.text) : undefined;
		}
		return { command, dir, vars: shell };
	});
}

/** Nodes whose commands run in a subshell of the shell that runs them. */
const SUBSHELLS = new Set(["Subshell", "CommandExpansion", "ProcessSubstitution"]);

/**
 * Whether `source` starts `&` jobs (or a coproc) in a subshell of its own shell: in `( … & )`, a
 * `$( … & )`, a `<( … & )` or an element of a pipeline. Such a job is the subshell's, so the shell's
 * job table (`jobs -l`) never lists it, although the command as written started it. A literal
 * `bash -c '… &'` is another shell, a program like a script, and does not count.
 */
export function startsSubshellJobs(source: string): boolean {
	let found = false;
	const visit = (node: SyntaxNode, nested: boolean) => {
		if (found) return;
		if (nested && ((node.type === "Statement" && node.background) || node.type === "Coproc")) {
			found = true;
			return;
		}
		const inner = nested || SUBSHELLS.has(node.type) || (node.type === "Pipeline" && node.commands.length > 1);
		forEachChild(node, (child) => visit(child, inner));
	};
	visit(parseBash(source), false);
	return found;
}

/** A `git` command: the directories its `-C` options name (each relative to the one before), its subcommand and that one's arguments. */
export interface GitCommand {
	dirs: string[];
	subcommand: string;
	args: string[];
	command: RunCommand;
}

/** Git's options before the subcommand that take the next word as their value. */
const GIT_VALUED = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);

export function gitCommand(command: RunCommand): GitCommand | undefined {
	if (command.name !== "git") return undefined;
	const { args } = command;
	const dirs: string[] = [];
	let i = 0;
	while (i < args.length && args[i]!.startsWith("-")) {
		if (args[i] === "-C") dirs.push(args[i + 1] ?? ".");
		i += args[i] === "-C" || GIT_VALUED.has(args[i]!) ? 2 : 1;
	}
	const subcommand = args[i];
	return subcommand === undefined ? undefined : { dirs, subcommand, args: args.slice(i + 1), command };
}

/** A git subcommand's options: flags (short ones by letter, long ones as written), the values of valued ones, and the pathspecs. */
export interface GitOptions {
	flags: Set<string>;
	/** Each valued option's values in order, keyed like `flags` (`-Fx`, `-F x`, `--file=x` and `--file x` all under their name). */
	values: Map<string, string[]>;
	pathspecs: string[];
}

/** Parses a git subcommand's arguments; `valuedLong` and `valuedShort` name its options that take a value. */
export function gitOptions(args: readonly string[], valuedLong: ReadonlySet<string>, valuedShort: ReadonlySet<string>): GitOptions {
	const flags = new Set<string>();
	const values = new Map<string, string[]>();
	const pathspecs: string[] = [];
	const value = (name: string, v: string | undefined) => {
		if (v !== undefined) values.set(name, [...(values.get(name) ?? []), v]);
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			pathspecs.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
			flags.add(name);
			if (!valuedLong.has(name)) continue;
			if (inline !== undefined) value(name, inline);
			else value(name, args[++i]);
		} else if (arg.startsWith("-") && arg.length > 1) {
			for (let j = 1; j < arg.length; j++) {
				const letter = arg[j]!;
				flags.add(letter);
				if (!valuedShort.has(letter)) continue;
				value(letter, j < arg.length - 1 ? arg.slice(j + 1) : args[++i]);
				break;
			}
		} else pathspecs.push(arg);
	}
	return { flags, values, pathspecs };
}

/**
 * The tool result of a refused command: what it does, the commands that do it (each once, clipped),
 * then why it is refused and what to do instead.
 */
export function refusalText(does: string, commands: readonly string[], ...lines: string[]): string {
	return [`Not run: this command ${does}:`, ...[...new Set(commands)].map((c) => `- \`${clip(c, 120)}\``), ...lines].join("\n");
}
