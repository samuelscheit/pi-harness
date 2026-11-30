// Removing a git lock file that a live git may hold is refused before a bash command runs.
//
// Git holds `<git dir>/*.lock` (`index.lock`, `HEAD.lock`, `refs/…/<branch>.lock`, `config.lock`)
// while it writes the file next to it, and renames the lock over it when done. Removing a held lock
// breaks that git: it fails ("unable to write new index file") or a second git writes alongside it.
// 2026-11-29: an agent removed `.git/worktrees/repo1/index.lock` with `lsof L; ls L && rm L`; lsof
// showed a live holder (git pid 24738), but nothing in the chain gated on it, and another agent's
// landing failed with "unable to write new index file".
//
// Refused: `rm` and `unlink` of an existing `*.lock` file inside a git dir (a directory named
// `.git`, `.git/worktrees/<name>`, a bare repository or another common dir) that a process has open
// (`lsof`) or that was modified less than {@link FRESH_MS} ago (a git may be between opening and
// renaming it, or have just closed it to run hooks). In chains, behind wrappers, in `bash -c`;
// relative paths follow literal `cd`s; globs (`rm .git/*.lock`) and known variables (`$HOME`,
// `$PI_SCRATCH`) are expanded. Not refused: an old lock no process holds (a crashed git's: removing
// it is the fix), `.lock` files outside git dirs (`Cargo.lock`, `package-lock.json` is no lock).
// A lock a killed bash call's own git left behind is removed by the tool itself (locks.ts).

import { spawnSync } from "node:child_process";
import { existsSync, globSync, lstatSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Word } from "../../vendor/pi-lens/node_modules/unbash/dist/parser.js";
import { commandsWithDirs, expandWord, refusalText } from "./commands.ts";

/** A lock younger than this may belong to a git that is still working. */
export const FRESH_MS = 60_000;

const REMOVERS = new Set(["rm", "unlink"]);

/** A lock file and why it may not be removed. */
export interface HeldLock {
	path: string;
	/** The processes that have it open, with their command lines. */
	holders: { pid: number; command: string }[];
	/** Milliseconds since it was modified. */
	age: number;
	/** `lsof` could not tell whether a process holds it. */
	unknown: boolean;
}

export interface LockChecks {
	/** The pids that have `file` open; undefined when that cannot be told. */
	holders?: (file: string) => number[] | undefined;
	now?: number;
}

/** Whether `dir` is a git dir: named `.git`, or holding `HEAD` beside `objects` or `commondir` (a bare repository, a worktree's git dir). */
function isGitDir(dir: string): boolean {
	if (basename(dir) === ".git") return true;
	return existsSync(join(dir, "HEAD")) && (existsSync(join(dir, "objects")) || existsSync(join(dir, "commondir")));
}

/** Whether `path` lies inside a git dir. */
export function inGitDir(path: string): boolean {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		if (isGitDir(dir)) return true;
		if (dirname(dir) === dir) return false;
	}
}

/** The pids that have `file` open (`lsof -t`); undefined when lsof fails. */
function lsofHolders(file: string): number[] | undefined {
	const lsof = spawnSync("lsof", ["-t", "--", file], { encoding: "utf8", timeout: 10_000 });
	// lsof exits 1 when no process has the file open.
	if (lsof.error || (lsof.status !== 0 && lsof.status !== 1)) return undefined;
	return lsof.stdout.split("\n").flatMap((line) => (/^\d+$/.test(line.trim()) ? [Number(line.trim())] : []));
}

function commandOf(pid: number): string {
	const ps = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
	return ps.status === 0 ? ps.stdout.trim() : "";
}

/** The paths a `rm`/`unlink` command names, resolved in `dir` (globs expanded); paths that cannot be told are left out. */
function removedPaths(words: readonly Word[], name: string, dir: string | undefined, vars: Readonly<Record<string, string | undefined>>): string[] {
	const paths: string[] = [];
	let options = name === "rm";
	for (const word of words) {
		if (options && word.value === "--") {
			options = false;
			continue;
		}
		if (options && word.value.startsWith("-") && word.value.length > 1) continue;
		const expanded = expandWord(word, vars);
		if (expanded === undefined || (dir === undefined && !isAbsolute(expanded.text))) continue;
		const at = dir ?? "/";
		if (!expanded.glob) paths.push(resolve(at, expanded.text));
		else paths.push(...globSync(expanded.text, { cwd: at }).map((match) => resolve(at, match)));
	}
	return paths;
}

/** The git lock files `source`, run in `cwd`, removes that a git may still hold. */
export function heldLocks(source: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}, { holders = lsofHolders, now = Date.now() }: LockChecks = {}): { commands: string[]; locks: HeldLock[] } {
	const commands: string[] = [];
	const locks = new Map<string, HeldLock>();
	for (const { command, dir, vars: seen } of commandsWithDirs(source, cwd, vars)) {
		if (!REMOVERS.has(command.name)) continue;
		let found = false;
		for (const path of removedPaths(command.words ?? [], command.name, dir, seen)) {
			if (!path.endsWith(".lock") || !inGitDir(path)) continue;
			let mtime: number;
			try {
				if (!lstatSync(path).isFile()) continue;
				mtime = statSync(path).mtimeMs;
			} catch {
				continue;
			}
			const pids = holders(path);
			const age = Math.max(0, now - mtime);
			if (pids !== undefined && pids.length === 0 && age >= FRESH_MS) continue;
			found = true;
			locks.set(path, { path, holders: (pids ?? []).map((pid) => ({ pid, command: commandOf(pid) })), age, unknown: pids === undefined });
		}
		if (found) commands.push(command.text);
	}
	return { commands, locks: [...locks.values()] };
}

const why = (lock: HeldLock) =>
	lock.holders.length > 0
		? `held by ${lock.holders.map((h) => `pid ${h.pid}${h.command ? ` (\`${h.command.slice(0, 100)}\`)` : ""}`).join(", ")}`
		: lock.unknown
			? "`lsof` could not tell whether a process holds it"
			: `modified ${Math.round(lock.age / 1000)} s ago, so a git may still be working with it`;

/** Why `source`, run in `cwd`, is refused for removing a git lock a git may hold; undefined otherwise. */
export function lockRemovalRefusal(source: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}, checks: LockChecks = {}): string | undefined {
	const { commands, locks } = heldLocks(source, cwd, vars, checks);
	if (locks.length === 0) return undefined;
	return refusalText(
		"removes a git lock file that a running git may hold",
		commands,
		...locks.map((lock) => `- \`${lock.path}\`: ${why(lock)}`),
		"Git holds a `*.lock` while it writes the file beside it and removes the lock itself when done; removing it under a live git breaks that git and lets a second one write alongside (2026-11-29: `lsof L; ls L && rm L` removed a held `index.lock`, and another agent's landing failed with \"unable to write new index file\").",
		`Wait for the holder to end (\`ps -o pid,etime,command -p <pid>\`), or stop it with \`kill <pid>\` if it is your own. A lock no process holds and unmodified for ${FRESH_MS / 1000} s is stale: its \`rm\` runs. A lock a killed bash call's git left behind is removed by the tool.`,
	);
}
