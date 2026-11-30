// Pointing cargo's target dir into another git worktree is refused before a bash command runs.
//
// Cargo gives a path dependency (every workspace member) a `-Cmetadata` hash from its path relative
// to the workspace, so the same crate in two worktrees of one repository gets the same artifact
// names. Two worktrees building into one target dir overwrite each other's `lib<crate>-<hash>.rlib`,
// and a later build in the first worktree links the other's crate without rebuilding it: three
// times on 2026-11-29 (native-view-engine) a build linked stale crates of another worktree
// (`missing field header in FlatOpStreamDesc`, a field neither worktree's source had; an unresolved
// `TopLayerIndex`), each costing a long hunt and a rebuild after touching every source.
//
// Refused: a command that sets cargo's target dir (`CARGO_TARGET_DIR=… cargo`, `env CARGO_TARGET_DIR=…`,
// `export CARGO_TARGET_DIR=…` before a `cargo` or on its own, `cargo … --target-dir[=]…`) to a path
// inside a git worktree other than the one cargo builds in: its working directory (after literal
// `cd`s) or `--manifest-path`'s directory. A shell setting is checked against each `cargo` after it,
// or, when none follows, against the directory it was set in. Paths are compared after `~`, known
// variables (`$HOME`, `$PI_SCRATCH`) and symlinks are resolved; a submodule counts as part of the
// worktree that holds it. Not refused: a target dir outside every worktree (`$PI_SCRATCH/target`),
// one in the same worktree, a value that cannot be told statically (`$(pwd)/target`).

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assignedValue, commandsWithDirs, expandWord, type RunCommand, refusalText } from "./commands.ts";
import { cargoSubcommand } from "./disk.ts";

const VARIABLE = "CARGO_TARGET_DIR";

/** `path` with symlinks of its nearest existing ancestor resolved. */
function real(path: string): string {
	const rest: string[] = [];
	for (let at = path; ; at = dirname(at)) {
		try {
			return join(realpathSync(at), ...rest.reverse());
		} catch {
			if (dirname(at) === at) return path;
			rest.push(basename(at));
		}
	}
}

/** The root of the git worktree `path` lies in (a submodule counts as part of its superproject's); undefined outside every one. */
export function worktreeOf(path: string): string | undefined {
	for (let at = real(path); ; at = dirname(at)) {
		const git = join(at, ".git");
		try {
			const stats = lstatSync(git);
			if (stats.isDirectory()) return at;
			// A worktree's `.git` file points into `<common dir>/worktrees/`, a submodule's into `<git dir>/modules/`.
			if (stats.isFile() && !/^gitdir:.*\/modules\//m.test(readFileSync(git, "utf8"))) return at;
		} catch {
			// No `.git` here.
		}
		if (dirname(at) === at) return undefined;
	}
}

/** Where a `cargo` command builds: its `-C` directory or `--manifest-path`'s, relative to `dir`, and the `--target-dir` it names. */
function cargoPlace(command: RunCommand, dir: string, vars: Readonly<Record<string, string | undefined>>): { workspace: string | undefined; targetDir: string | undefined | null } {
	const words = command.words ?? [];
	const value = (i: number) => {
		const word = words[i];
		const expanded = word && expandWord(word, vars);
		return expanded && !expanded.glob ? expanded.text : undefined;
	};
	let workspace: string | undefined = dir;
	// null: no `--target-dir`; undefined: one whose value cannot be told.
	let targetDir: string | undefined | null = null;
	const subcommand = cargoSubcommand(command.args);
	for (let i = 0; i < words.length; i++) {
		const arg = command.args[i]!;
		if (arg === "--") break;
		const inline = (name: string) => arg.startsWith(`${name}=`);
		if (arg === "-C" && command.args.indexOf(subcommand ?? "") > i) {
			const to = value(++i);
			workspace = to === undefined || workspace === undefined ? undefined : resolve(workspace, to);
		} else if (arg === "--manifest-path" || inline("--manifest-path")) {
			const to = arg === "--manifest-path" ? value(++i) : expandedInline(words[i]!, vars);
			workspace = to === undefined || workspace === undefined ? undefined : dirname(resolve(workspace, to));
		} else if (arg === "--target-dir" || inline("--target-dir")) {
			targetDir = arg === "--target-dir" ? value(++i) : expandedInline(words[i]!, vars);
		}
	}
	return { workspace, targetDir };
}

/** The value of an `--option=value` word, expanded. */
function expandedInline(word: NonNullable<RunCommand["words"]>[number], vars: Readonly<Record<string, string | undefined>>): string | undefined {
	const expanded = expandWord(word, vars);
	return expanded && !expanded.glob ? expanded.text.slice(expanded.text.indexOf("=") + 1) : undefined;
}

/** A target dir in another worktree than the build's. */
export interface ForeignTarget {
	command: string;
	targetDir: string;
	targetTree: string;
	/** The worktree the build runs in; undefined outside every worktree. */
	buildTree: string | undefined;
}

/** The target dirs `source`, run in `cwd`, points into another worktree than the one it builds in. */
export function foreignTargets(source: string, cwd: string, initial: Readonly<Record<string, string | undefined>> = {}): ForeignTarget[] {
	const found: ForeignTarget[] = [];
	/** Records a conflict when `value` (resolved in `base`) lies in another worktree than `buildDir`; `strict`: also when `buildDir` is in none. */
	const check = (command: string, value: string | undefined, base: string | undefined, buildDir: string | undefined, strict: boolean) => {
		if (value === undefined || base === undefined || buildDir === undefined) return;
		const targetDir = resolve(base, value);
		const targetTree = worktreeOf(targetDir);
		if (targetTree === undefined) return;
		const buildTree = worktreeOf(buildDir);
		if (buildTree === targetTree || (buildTree === undefined && !strict) || found.some((f) => f.command === command && f.targetDir === targetDir)) return;
		found.push({ command, targetDir, targetTree, buildTree });
	};
	// The shell's `CARGO_TARGET_DIR` setting not yet checked against a `cargo`.
	let pending: { command: string; value: string | undefined; dir: string | undefined; used: boolean } | undefined;
	const settle = () => {
		if (pending && !pending.used) check(pending.command, pending.value, pending.dir, pending.dir, false);
	};
	for (const { command, dir, vars } of commandsWithDirs(source, cwd, initial)) {
		if (command.name === "unset" && command.args.includes(VARIABLE)) pending = undefined;
		let own: { value: string | undefined } | undefined;
		for (const set of command.sets ?? []) {
			if (set.name !== VARIABLE) continue;
			if (set.scope === "command") own = { value: assignedValue(set, vars) };
			else {
				settle();
				pending = { command: command.text, value: vars[VARIABLE], dir, used: false };
			}
		}
		if (command.name === "cargo" && dir !== undefined) {
			const { workspace, targetDir } = cargoPlace(command, dir, vars);
			if (targetDir !== null) check(command.text, targetDir, dir, workspace, true);
			else if (own) check(command.text, own.value, dir, workspace, true);
			else if (pending) {
				pending.used = true;
				check(`${pending.command}\` … \`${command.text}`, pending.value, dir, workspace, true);
			}
		} else if (own) check(command.text, own.value, dir, dir, false);
	}
	settle();
	return found;
}

/** Why `source`, run in `cwd`, is refused for pointing cargo's target dir into another worktree; undefined otherwise. */
export function targetDirRefusal(source: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}): string | undefined {
	const found = foreignTargets(source, cwd, vars);
	if (found.length === 0) return undefined;
	const here = found[0]!.buildTree;
	return refusalText(
		"points cargo's target dir into another git worktree",
		found.map((f) => f.command),
		...found.map((f) => `- \`${f.targetDir}\` is in worktree \`${f.targetTree}\`; the build runs ${f.buildTree === undefined ? "outside every git worktree" : `in worktree \`${f.buildTree}\``}.`),
		"Cargo names a workspace member's artifacts by its path inside the workspace, so the same crate in two worktrees gets the same `-Cmetadata` hash: builds of two worktrees into one target dir overwrite each other's artifacts, and a later build silently links the other worktree's stale crates (2026-11-29, three times: `missing field header in FlatOpStreamDesc`, a field neither worktree's source had).",
		`Give each worktree its own target dir: ${here === undefined ? "one inside the build's worktree" : `\`${here}/target\` (cargo's default)`} or \`$PI_SCRATCH/target-<worktree>\`. To skip a cold build, seed it once with an APFS clone, which takes no extra space: \`cp -c -R <other worktree>/target <new target dir>\`.`,
	);
}
