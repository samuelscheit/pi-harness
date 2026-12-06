// The files a delegated child's own tool calls changed in a run, so its parent can tell them from
// changes other agents made in the same working tree meanwhile.
//
// fix_loop attributed every file the tree changed during its run to its child and kept sending the
// child rounds to undo files the parent agent edited in parallel; the child spent 4 rounds refusing
// to revert the parent's work (2026-11-16). A tree diff cannot say who wrote a file; the child's own
// tool calls can:
// - `edit` and `write` (also `tool edit` from bash: nested calls pass the same events) changed the
//   path they name, when they succeeded;
// - a `bash` call changed the files that changed between its start and end (a snapshot on each side
//   of every checkout it works in: its cwd's and those of the directories it goes to with `cd`) and
//   that the command names: a path, a directory or a glob in it, or the file's name
//   (`find . -name parse.ts | xargs sed …`). A relative path starts where the command is at that
//   word: after `cd /other/worktree`, `src` is that worktree's src, never the cwd's (2026-11-23:
//   a fix_loop child ran `cd <worktree> && … src …` from the main checkout and took the files other
//   agents changed in the main checkout's src meanwhile; fix_loop sent it rounds to undo them). Where
//   a command goes (`cd`, `pushd`) names nothing, and neither does the directory it is in or a parent
//   of it (`git -C /repo …`), so a check run as `cd /repo && npm test` takes no file. A long check
//   run in bash while another agent edits files would otherwise take their files too. A file a
//   command changes without naming it (a code generator) is not counted: it reads as someone else's
//   change, which fix_loop reports to its caller instead of sending it to the child.
// The directory is followed word by word, without the shell's grammar: a `cd` inside a subshell or
// a branch counts for the rest of the command, and a `cd` to `-`, `~` or a variable leaves no known
// directory, so relative words after it name nothing (absolute ones still do).
// Words are read as the shell reads them: quotes and backslashes keep a word whole and literal
// ('mine [1].txt', "src/app/[id]/x.tsx"); only unquoted `*?[]{}` make a glob, and a word that is
// a path as written names it before it is tried as a glob. A word of wildcards alone (`*`, `**/*`,
// `for f in *`, `case … *)`) names nothing: it would name every file that changed meanwhile
// (2026-11-24: setup lines with `case … *)` in front of every bash command blamed fix_loop
// children for all files other agents edited during their calls; 615487adf4 removed the lines).
// Paths are absolute and canonical (symlinks resolved), as workspace.ts reports them.

import { matchesGlob, relative, resolve } from "node:path";
import { canonical, changedPaths, existingDir, gitRoot, type Snapshot, snapshot } from "../lib/workspace.ts";

const FILE_TOOLS = new Set(["edit", "write"]);
const GLOB = /[*?[\]{}]/;
/** What ends a word outside quotes; `;|&()` and newlines also end a command. */
const SEPARATOR = /[\s;|&<>(),=`]/;
const COMMAND_END = /[\n;|&()]/;
const CHANGE_DIRECTORY = new Set(["cd", "pushd"]);

/** A word as the shell reads it (quotes removed, escapes applied); `glob`: it has an unquoted wildcard. Or the end of a command. */
type Lexeme = { text: string; glob: boolean } | { end: true };

/** The command's words and command ends, read with the shell's quoting (not its grammar). */
export function lex(command: string): Lexeme[] {
	const out: Lexeme[] = [];
	let text = "";
	let glob = false;
	let started = false;
	const finish = () => {
		if (started) out.push({ text, glob });
		text = "";
		glob = false;
		started = false;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		if (c === "'") {
			const close = command.indexOf("'", i + 1);
			const stop = close < 0 ? command.length : close;
			text += command.slice(i + 1, stop);
			started = true;
			i = stop;
		} else if (c === '"') {
			let j = i + 1;
			for (; j < command.length && command[j] !== '"'; j++) {
				if (command[j] === "\\" && /["\\$`]/.test(command[j + 1] ?? "")) j++;
				text += command[j];
			}
			started = true;
			i = j;
		} else if (c === "\\") {
			const next = command[++i];
			// A backslash before a newline joins the lines.
			if (next !== undefined && next !== "\n") {
				text += next;
				started = true;
			}
		} else if (SEPARATOR.test(c)) {
			finish();
			if (COMMAND_END.test(c)) out.push({ end: true });
		} else {
			if (GLOB.test(c)) glob = true;
			text += c;
			started = true;
		}
	}
	finish();
	return out;
}

/** A word of a command and the directory it is relative to (undefined: unknown, after `cd ~`). */
export interface Word {
	word: string;
	glob: boolean;
	dir: string | undefined;
}

/** The directory `cd <target>` goes to from `dir`; undefined when it cannot be known. */
const goTo = (dir: string | undefined, target: { text: string; glob: boolean } | undefined): string | undefined => {
	if (!target || target.glob || !target.text || target.text === "-" || target.text.startsWith("~") || /[$`]/.test(target.text)) return undefined;
	if (target.text.startsWith("/")) return canonical(target.text);
	return dir === undefined ? undefined : canonical(resolve(dir, target.text));
};

/** The command's words with the directory each is in, following its `cd`s; the `cd` targets are no words. */
export function wordsOf(command: string, cwd: string): { words: Word[]; dirs: string[] } {
	const words: Word[] = [];
	const dirs = [canonical(cwd)];
	let dir: string | undefined = dirs[0];
	const lexemes = lex(command);
	for (let i = 0; i < lexemes.length; i++) {
		const lexeme = lexemes[i]!;
		if ("end" in lexeme) continue;
		if (!lexeme.glob && CHANGE_DIRECTORY.has(lexeme.text)) {
			const next = lexemes[i + 1];
			// A bare `cd` goes home: no known directory.
			const target = next && !("end" in next) ? next : undefined;
			if (target) i++;
			dir = goTo(dir, target);
			if (dir !== undefined && !dirs.includes(dir)) dirs.push(dir);
			continue;
		}
		const word = lexeme.text.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
		if (word) words.push({ word, glob: lexeme.glob, dir });
	}
	return { words, dirs };
}

/** `a` is `b` or a directory above it. */
const atOrAbove = (a: string, b: string) => b === a || b.startsWith(`${a === "/" ? "" : a}/`);

/** Whether `word`, in `dir`, names `path` as written: the path, a directory above it, or its file name. */
function namesLiterally(word: string, dir: string | undefined, path: string): boolean {
	const absolute = word.startsWith("/") ? canonical(word) : dir === undefined ? undefined : canonical(resolve(dir, word));
	// The directory the word is in, or one above it: where the command is, not what it changes.
	if (absolute === undefined || (dir !== undefined && atOrAbove(absolute, dir))) return false;
	if (atOrAbove(absolute, path)) return true;
	// The file's name alone (`-name parse.ts`), below the directory the word is in.
	return !word.startsWith("/") && !word.split("/").includes("..") && dir !== undefined && atOrAbove(dir, path) && path.endsWith(`/${word}`);
}

/** Whether a word names `path`: as written, or as a glob when it has unquoted wildcards besides `/` and `.`. */
function names({ word, glob, dir }: Word, path: string): boolean {
	if (glob && !/[^*?./]/.test(word)) return false;
	if (namesLiterally(word, dir, path)) return true;
	if (!glob) return false;
	if (matchesGlob(path, word)) return true;
	if (dir === undefined || !atOrAbove(dir, path)) return false;
	const rel = relative(dir, path);
	return matchesGlob(rel, word) || matchesGlob(rel, `**/${word}`);
}

/** Whether `command` names `path` (absolute), with `cwd` the directory it starts in. */
export function namesPath(command: string, path: string, cwd: string): boolean {
	return wordsOf(command, cwd).words.some((word) => names(word, path));
}

type Pending = { paths: string[] } | { command: string; cwd: string; before: Snapshot[] };

/** Tracks one session's calls in flight; `ended` returns the paths a call changed. */
export function ownWrites() {
	const pending = new Map<string, Pending>();
	return {
		async started(callId: string, toolName: string, input: Record<string, unknown>, cwd: string): Promise<void> {
			if (FILE_TOOLS.has(toolName) && typeof input.path === "string") pending.set(callId, { paths: [canonical(resolve(cwd, input.path))] });
			else if (toolName === "bash" && typeof input.command === "string") {
				// Every checkout the command works in: its cwd's and those it goes to.
				const roots = new Set<string>();
				for (const dir of wordsOf(input.command, cwd).dirs) {
					// A directory the command makes first (`mkdir -p x && cd x`) is in the checkout of the closest one that exists.
					const root = await gitRoot(existingDir(dir));
					if (root) roots.add(root);
				}
				if (roots.size) pending.set(callId, { command: input.command, cwd, before: await Promise.all([...roots].map((root) => snapshot(root))) });
			}
		},
		async ended(callId: string, failed: boolean): Promise<string[]> {
			const call = pending.get(callId);
			if (!call) return [];
			pending.delete(callId);
			if ("paths" in call) return failed ? [] : call.paths;
			// A failing command may have written files before it failed.
			const changed = (await Promise.all(call.before.map(async (before) => changedPaths(before, await snapshot(before.root))))).flat();
			const { words } = wordsOf(call.command, call.cwd);
			return [...new Set(changed.filter((path) => words.some((word) => names(word, path))))].sort();
		},
	};
}
