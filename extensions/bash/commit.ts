// A commit that would take changes this session's edit and write tools did not make is refused
// before it runs.
//
// In a shared checkout, `git commit --only a b` committed another agent's uncommitted edits to
// those files: the other agent changed them between this agent's `git diff` and its commit
// (2026-11-14). A rule to check the diff right before committing leaves that gap open; the tool can
// close most of it, because it sees every change the session makes with `edit` and `write` (also
// `tool edit` from bash: nested calls pass the same tool_call and tool_result events).
//
// For each file the session changes, it keeps the content (as a git blob id) its last edit or write
// left, and whether the file stayed the session's own: each change must start from the content the
// one before left, and the first from the committed content (HEAD). A change that starts from
// HEAD starts a new record, so files committed earlier, or discarded by their owner, start over.
// Before a bash command runs `git commit`, the content each committed path would get (the working
// tree for `-a`, `--only`/`-i` and pathspecs, the index for a plain commit; a `git add` earlier in
// the same command counts as the working tree) must be the content the session's last change left,
// and that record must be clean. Otherwise the commit is refused, with each path and why. Changes the
// session made with a command (a formatter, `sed`, a generator) or a child agent made for it look the
// same as another agent's, so after `git diff` shows they are its own, `PI_COMMIT_CHECKED=1 git
// commit …` runs it.
//
// Limits: a change in the milliseconds between this check and git's own read still goes in; content
// is compared as written, so a file under a git clean filter (LFS, `text=auto` on CRLF) is reported.
//
// 2026-12-06, 150 refusals in 48 hours, and 148 of them were run again at once with
// `PI_COMMIT_CHECKED=1`: the agent's own changes were reported as another agent's. Three causes,
// each fixed here:
// - the records lived in the process only, and t3 restarts a thread's Pi process (an app restart, an
//   idle thread reopened): every file edited before was "not changed by your edit or write tools".
//   Each change is now also written to the session ({@link FileRecordSink}, an entry the model never
//   sees, with the session's id) and read back when the session starts in a new process
//   ({@link restoreFiles}); a fork's copy of its parent's entries is not its own and is not read;
// - a change made by a bash command (`sed -i`, `cat > f`, a Python script writing a file, `git
//   checkout <ref> -- f`) is the session's when the command writes the file there
//   ({@link writtenFiles}: only a write position, never a file it only reads, which another agent
//   may edit while it runs; {@link commandChanged}), and only for a call that ended within seconds
//   in the foreground (bash/index.ts);
// - `export PI_COMMIT_CHECKED=1` (or a plain `PI_COMMIT_CHECKED=1;` before the commit) was not
//   seen: only the commit's own `PI_COMMIT_CHECKED=1 git commit` counted. Now any such assignment
//   before the commit in the command counts (also one in a subshell: the agent wrote it to vouch).
// A file changed by a program the command does not name (a generator, a formatter run over a
// directory) or by a delegated child in its own process still reads as someone else's.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assignedValue, commandsIn, commandsWithDirs, type GitCommand, gitCommand, gitOptions, type RunCommand, refusalText } from "./commands.ts";
import { withGitConfig } from "./git-env.ts";

/** The variable that runs a refused commit after its changes were checked. */
export const COMMIT_CHECKED = "PI_COMMIT_CHECKED";

/** What the session did to one file. */
interface FileRecord {
	/** The blob id of the content the session's last change left; null: the file did not exist. */
	last: string | null;
	/** Why the file is not only the session's own since its last commit, if so. */
	foreign?: string;
	/** Counts the session's completed changes, to tell its own parallel changes from another agent's. */
	changes: number;
}

/** A change in progress: what it started from. */
interface Pending {
	path: string;
	before: string | null;
	/** The file's content in HEAD equals `before`. */
	clean: boolean;
	/** `changes` of the record when it started. */
	changes: number | undefined;
}

/** Where a session's records are written as they change, so a new process can read them back. */
export type FileRecordSink = (path: string, record: FileRecord) => void;

interface SessionFiles {
	files: Map<string, FileRecord>;
	pending: Map<string, Pending>;
	sink?: FileRecordSink;
}

/** The custom session entry type a record is written as ({@link restoreFiles}). */
export const RECORD_ENTRY = "commit-record";

/** A file record as written to the session, by session `session`. */
export interface RecordEntry extends FileRecord {
	path: string;
	session: string;
}

/** Sets the record of `path` and writes it to the session's sink. */
function setRecord(files: SessionFiles, path: string, record: FileRecord): void {
	files.files.set(path, record);
	files.sink?.(path, record);
}

/**
 * Reads session `session`'s records back from its entries (its branch, oldest first), when this
 * process has none yet: a restart, not a reload. Entries another session wrote (a fork's copy of
 * its parent's branch) are not read: that session may still be changing those files.
 */
export function restoreFiles(files: SessionFiles, entries: readonly { type: string; customType?: string; data?: unknown }[], session: string): number {
	if (files.files.size > 0) return 0;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== RECORD_ENTRY) continue;
		const { path, last, foreign, changes, session: writer } = entry.data as RecordEntry;
		if (writer === session && typeof path === "string" && typeof changes === "number") files.files.set(path, { last: last ?? null, changes, ...(foreign ? { foreign } : {}) });
	}
	return files.files.size;
}

// Process state, so a reload of the extension keeps the records.
const state = globalThis as { __harnessFileRecords?: Map<string, SessionFiles> };
export function sessionFiles(sessionId: string): SessionFiles {
	state.__harnessFileRecords ??= new Map();
	let files = state.__harnessFileRecords.get(sessionId);
	if (!files) state.__harnessFileRecords.set(sessionId, (files = { files: new Map(), pending: new Map() }));
	return files;
}
export const dropSessionFiles = (sessionId: string) => state.__harnessFileRecords?.delete(sessionId);

/** Git's blob id of `content`. */
const blobId = (content: Buffer) => createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

/** The blob id of a file's content, null when it does not exist. */
export function fileBlob(path: string): string | null {
	try {
		return blobId(readFileSync(path));
	} catch {
		return null;
	}
}

/** The path with symlinks resolved (macOS: /tmp is /private/tmp), also for a file that does not exist yet. */
export function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(canonical(parent), basename(path));
	}
}

/** Runs git (without fsmonitor, as the tool's shells: git-env.ts); undefined when it fails. */
export function git(dir: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: withGitConfig(process.env), stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
	} catch {
		return undefined;
	}
}
const nulList = (output: string | undefined) => (output ?? "").split("\0").filter(Boolean);

/** The blob id of a file in HEAD; null when HEAD does not have it (or there is no repository). */
function headBlob(path: string): string | null {
	return git(dirname(path), ["rev-parse", "-q", "--verify", `HEAD:./${basename(path)}`])?.trim() || null;
}

/** The blob id of `path` in HEAD relative to repository root `top`; works even when `dirname(path)` does not exist. */
function headBlobAt(top: string, path: string): string | null {
	const rel = relative(top, path).split(sep).join("/");
	return git(top, ["rev-parse", "-q", "--verify", `HEAD:${rel}`])?.trim() || null;
}

/** Canonical paths listed by `git status` (modified, deleted, renamed, untracked) in `top`; undefined on git failure (fail closed). */
function dirtyPaths(top: string): Set<string> | undefined {
	const output = git(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"]);
	if (output === undefined) return undefined;
	const fields = output.split("\0");
	const paths = new Set<string>();
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i]!;
		if (field.length < 4) continue;
		const status = field.slice(0, 2);
		paths.add(canonical(join(top, field.slice(3))));
		if (status.includes("R") || status.includes("C")) {
			const source = fields[++i];
			if (source) paths.add(canonical(join(top, source)));
		}
	}
	return paths;
}

/** Index blob ids for `paths`; undefined when `git ls-files` fails (fail closed). */
function indexBlobsStrict(top: string, paths: readonly string[]): Map<string, string> | undefined {
	const blobs = new Map<string, string>();
	if (paths.length === 0) return blobs;
	const output = git(top, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths]);
	if (output === undefined) return undefined;
	for (const line of nulList(output)) {
		const match = /^\d+ ([0-9a-f]+) \d\t(.*)$/s.exec(line);
		if (match) blobs.set(match[2]!, match[1]!);
	}
	return blobs;
}

interface BaselineEntry {
	blob: string | null;
	clean: boolean;
	owned: boolean;
	hadRecord: boolean;
	priorForeign?: string;
}

/** Working-tree baseline captured before a saved workflow runs, to record only its clean own-writes afterwards. */
export interface WorktreeBaseline {
	top: string;
	before: Map<string, BaselineEntry>;
	/** `changes` count of every record in `files` when the baseline was captured. */
	beforeChanges: Map<string, number>;
}

/**
 * Snapshot dirty/untracked paths in `cwd`'s git repository before a saved workflow runs, recording
 * whether each already-dirty path was clean against HEAD (in BOTH worktree and index) or already
 * cleanly owned by this session. Fails closed (returns undefined) if git status/index cannot be read.
 */
export function captureWorktreeBaseline(files: SessionFiles, cwd: string): WorktreeBaseline | undefined {
	const rawTop = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
	if (!rawTop) return undefined;
	const top = canonical(rawTop);
	const dirty = dirtyPaths(top);
	if (!dirty) return undefined;
	const dirtyList = [...dirty];
	const rels = dirtyList.map((path) => relative(top, path).split(sep).join("/"));
	const index = indexBlobsStrict(top, rels);
	if (!index) return undefined;

	const before = new Map<string, BaselineEntry>();
	for (let i = 0; i < dirtyList.length; i++) {
		const path = dirtyList[i]!;
		const rel = rels[i]!;
		const blob = fileBlob(path);
		const head = headBlobAt(top, path);
		const indexBlob = index.get(rel) ?? null;
		// Clean against HEAD only when BOTH working tree and index match HEAD (never whitewash staged MM/AD).
		const clean = blob === head && indexBlob === head;
		const record = files.files.get(path);
		const owned =
			clean ||
			(record !== undefined && !record.foreign && record.last === blob && (indexBlob === head || indexBlob === blob));
		before.set(path, {
			blob,
			clean,
			owned,
			hadRecord: record !== undefined,
			...(record?.foreign ? { priorForeign: record.foreign } : {}),
		});
	}
	const beforeChanges = new Map<string, number>();
	for (const [path, record] of files.files) beforeChanges.set(path, record.changes);
	return { top, before, beforeChanges };
}

/**
 * Record explicitly declared `ownPaths` whose working-tree content changed since `baseline` in `files`:
 * - never claims arbitrary worktree diffs outside `ownPaths` (protects concurrent foreign edits);
 * - fails closed (returns `false`) if git status cannot be read;
 * - if a nested edit tool (`tools.edit_blocks` / `tools.edit`) updated a path during the run and its
 *   final blob diverged from that tool's `cur.last`, marks it `foreign` instead of whitewashing;
 * - files that started clean against HEAD (and were not marked foreign during this run) reset stale
 *   pre-run `foreign`, matching `changeEnds`;
 * - files with pre-existing foreign edits (including staged MM/AD or renamed foreign files) are NEVER
 *   whitewashed.
 *
 * Returns `true` iff `files` was mutated.
 */
export function recordWorktreeChanges(
	files: SessionFiles,
	baseline: WorktreeBaseline,
	ownPaths: readonly string[],
): boolean {
	if (ownPaths.length === 0) return false;
	if (dirtyPaths(baseline.top) === undefined) return false;

	const foreignBeforeBlobs = new Set<string>();
	for (const entry of baseline.before.values()) {
		if (!entry.clean && !entry.owned && entry.blob !== null) foreignBeforeBlobs.add(entry.blob);
	}

	let mutated = false;
	for (const rawPath of ownPaths) {
		const path = canonical(rawPath);
		const rel = relative(baseline.top, path);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;

		const prev = baseline.before.get(path);
		const afterBlob = fileBlob(path);
		const head = headBlobAt(baseline.top, path);
		const changed = prev ? afterBlob !== prev.blob : afterBlob !== head;
		if (!changed) continue;

		const cur = files.files.get(path);
		const beforeChanges = baseline.beforeChanges.get(path);
		const updatedDuringRun = cur !== undefined && cur.changes !== beforeChanges;

		if (updatedDuringRun) {
			if (cur.foreign) continue;
			if (cur.last !== afterBlob) {
				setRecord(files, path, {
					last: afterBlob,
					foreign: "changed since your last edit (by another agent or a command)",
					changes: cur.changes + 1,
				});
				mutated = true;
			}
			continue;
		}

		const startedClean = !prev || prev.clean;
		if (startedClean || prev.owned) {
			// Guard against a renamed pre-existing foreign dirty file being claimed as a new own file.
			if (!prev && head === null && afterBlob !== null && foreignBeforeBlobs.has(afterBlob)) {
				const vanishedForeign = [...baseline.before.entries()].some(
					([oldPath, entry]) => !entry.clean && !entry.owned && entry.blob === afterBlob && fileBlob(oldPath) === null,
				);
				if (vanishedForeign) {
					setRecord(files, path, {
						last: afterBlob,
						foreign: "had uncommitted changes before your first edit",
						changes: (cur?.changes ?? 0) + 1,
					});
					mutated = true;
					continue;
				}
			}
			// Matches `changeEnds`: starting clean against HEAD clears stale pre-run `foreign`.
			setRecord(files, path, { last: afterBlob, changes: (cur?.changes ?? 0) + 1 });
			mutated = true;
		} else {
			const why =
				prev.priorForeign ??
				(prev.hadRecord ? "changed by someone else between your edits" : "had uncommitted changes before your first edit");
			setRecord(files, path, { last: afterBlob, foreign: why, changes: (cur?.changes ?? 0) + 1 });
			mutated = true;
		}
	}
	return mutated;
}

/** An edit or write of `path` (absolute) starts: what it starts from. */
export function changeStarts(files: SessionFiles, callId: string, path: string): void {
	const key = canonical(path);
	const before = fileBlob(key);
	files.pending.set(callId, { path: key, before, clean: before === headBlob(key), changes: files.files.get(key)?.changes });
}

/** The edit or write `callId` ended: its result is the session's, and whether it started from the session's own content says whether the file still is. */
export function changeEnds(files: SessionFiles, callId: string, failed: boolean): void {
	const pending = files.pending.get(callId);
	if (!pending) return;
	files.pending.delete(callId);
	const record = files.files.get(pending.path);
	if (failed && !record) return;
	ended(files, pending, fileBlob(pending.path));
}

/** A change of the session's from `pending` ended with the content `last`. */
function ended(files: SessionFiles, pending: Pending, last: string | null): void {
	const record = files.files.get(pending.path);
	if (pending.clean) {
		setRecord(files, pending.path, { last, changes: (record?.changes ?? 0) + 1 });
		return;
	}
	let foreign = record?.foreign;
	if (!record) foreign = "had uncommitted changes before your first edit";
	// Another change of the session's own ended meanwhile (parallel calls): no comparison possible.
	else if (record.changes === pending.changes && pending.before !== record.last) foreign ??= "changed by someone else between your edits";
	setRecord(files, pending.path, { last, ...(foreign ? { foreign } : {}), changes: (record?.changes ?? 0) + 1 });
}

/** At most this many files a command writes are read before it runs. */
const WRITTEN_LIMIT = 64;
/** Files larger than this are not read before a command runs. */
const WRITTEN_MAX_BYTES = 16 * 1024 * 1024;
/** Commands that change the files they are given (options aside). */
const CHANGES_ARGS = new Set(["rm", "touch", "truncate", "unlink", "shred"]);
/** Commands whose last argument is where they write (a file, or a directory the sources go into). */
const COPIES = new Set(["cp", "mv", "install", "ln", "rsync", "ditto"]);
/** Interpreters whose inline code (`-c`/`-e`, or a heredoc on stdin) writes the files it names in string literals. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|bun|deno|tsx|ruby|perl|php)$/;
/** A path-like string literal in inline code: `'a.ts'`, `"src/x.rs"` (no spaces, a `/` or an extension). */
const PATH_LITERAL = /(["'])((?:[\w@%+~.-]+\/)*[\w@%+~-]+\.[A-Za-z0-9]+|(?:[\w@%+~.-]+\/)+[\w@%+~.-]+)\1/g;

/** Options of those commands that take the next word as their value. */
const VALUED: Record<string, ReadonlySet<string>> = {
	truncate: new Set(["-s", "-r"]),
	touch: new Set(["-t", "-d", "-r", "-A"]),
	install: new Set(["-m", "-o", "-g", "-t", "-B", "-f"]),
	cp: new Set(["-t"]),
	mv: new Set(["-t"]),
	ln: new Set(["-t"]),
	tee: new Set(["--output-error"]),
};

/** `args` without options and their values (`--` ends the options). */
const options = (args: readonly string[], valued: ReadonlySet<string> = new Set()) => {
	const end = args.indexOf("--");
	return args.filter((arg, i) => (end >= 0 && i > end) || (!arg.startsWith("-") && i !== end && !(i > 0 && valued.has(args[i - 1]!) && (end < 0 || i < end))));
};

/** The paths (as written, relative to where the command runs) `command` writes. */
function writes(command: RunCommand): string[] {
	const { name, args } = command;
	const out: string[] = [];
	const plain = options(args, VALUED[name]);
	if (name === "tee") out.push(...plain);
	else if (CHANGES_ARGS.has(name)) out.push(...plain);
	else if (COPIES.has(name) && plain.length >= 2) {
		const dest = plain.at(-1)!;
		out.push(dest, ...plain.slice(0, -1).map((source) => `${dest}/${basename(source)}`));
		if (name === "mv") out.push(...plain.slice(0, -1));
	} else if (name === "dd") out.push(...args.flatMap((arg) => (arg.startsWith("of=") ? [arg.slice(3)] : [])));
	else if ((name === "sed" || name === "gsed") && args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg))) {
		// The script is the first plain word unless one comes with -e/-f.
		const scripted = args.some((arg) => /^-[a-zA-Z]*[ef]$|^--(?:expression|file)/.test(arg));
		const values = new Set(args.flatMap((arg, i) => (/^-[a-zA-Z]*[ef]$/.test(arg) ? [i + 1] : [])));
		const files = args.filter((arg, i) => !arg.startsWith("-") && !values.has(i));
		out.push(...(scripted ? files : files.slice(1)));
	} else if (name === "perl" && args.some((arg) => /^-[a-zA-Z]*i/.test(arg))) {
		const values = new Set(args.flatMap((arg, i) => (/^-[a-zA-Z]*[eE]$/.test(arg) ? [i + 1] : [])));
		out.push(...args.filter((arg, i) => !arg.startsWith("-") && !values.has(i)));
	} else if (INTERPRETERS.test(name)) {
		const flag = args.findIndex((arg) => /^-[a-zA-Z]*[ceE]$/.test(arg));
		const code = flag >= 0 ? args[flag + 1] : args.includes("-") || !plain.length ? command.input : undefined;
		for (const match of (code ?? "").matchAll(PATH_LITERAL)) out.push(match[2]!);
	} else {
		const git = gitCommand(command);
		if (git && ["checkout", "restore", "rm", "mv"].includes(git.subcommand)) {
			const end = git.args.indexOf("--");
			const paths = end >= 0 ? git.args.slice(end + 1) : options(git.args).slice(git.subcommand === "checkout" ? 1 : 0);
			out.push(...paths);
		}
	}
	for (const word of command.outputs ?? []) out.push(word.value);
	return out;
}

/** A file a command writes, before it runs: its content (null: it does not exist yet), and how many changes the session's record of it counted. */
export interface WrittenFile {
	blob: string | null;
	changes: number | undefined;
}

/**
 * The files `command`, run in `cwd` with `vars`, writes, each as it is before the command runs
 * (`files`: the session's records). Only where a command writes counts: a redirect's target, `tee`,
 * `sed -i`/`perl -i`, `cp`/`mv`/`install`/`ln` destinations, `rm`/`touch`, `git checkout|restore|rm|mv`
 * paths, `dd of=`, and path literals in an interpreter's inline code. A file a command only reads
 * (`cat a.ts`, `git diff a.ts`, a test run) is not its change: another agent may edit it meanwhile.
 */
export function writtenFiles(command: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}, files?: SessionFiles): Map<string, WrittenFile> {
	const found = new Map<string, WrittenFile>();
	for (const { command: run, dir, vars: shell } of commandsWithDirs(command, cwd, vars)) {
		for (const written of writes(run)) {
			if (found.size >= WRITTEN_LIMIT) return found;
			const text = expandHome(written.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (all, a, b) => shell[a ?? b] ?? all));
			if (!text || text.includes("$") || /[*?[]/.test(text) || text.includes("://") || (!isAbsolute(text) && dir === undefined)) continue;
			const path = canonical(resolve(dir ?? "/", text));
			if (found.has(path) || path.startsWith("/dev/")) continue;
			try {
				const stat = statSync(path);
				if (stat.isFile() && stat.size <= WRITTEN_MAX_BYTES) found.set(path, { blob: fileBlob(path), changes: files?.files.get(path)?.changes });
			} catch {
				// A file the command may create: its directory exists.
				try {
					if (statSync(dirname(path)).isDirectory()) found.set(path, { blob: null, changes: files?.files.get(path)?.changes });
				} catch {
					// Neither: no path.
				}
			}
		}
	}
	return found;
}

/**
 * Records, as the session's own changes, the files of `before` ({@link writtenFiles}) whose content a
 * command changed. One the session's own tools changed during the command (`tool edit` in it) and
 * left as it is now needs nothing more; after one, the command's change continues the session's.
 */
export function commandChanged(files: SessionFiles, before: ReadonlyMap<string, WrittenFile>): string[] {
	const changed: string[] = [];
	for (const [path, { blob, changes }] of before) {
		const after = fileBlob(path);
		if (after === blob) continue;
		const record = files.files.get(path);
		if (record && record.changes !== changes && record.last === after) continue;
		const head = headBlob(path);
		// Committed by the command itself (`sed -i … f && git commit f`): the file is HEAD's now.
		const clean = blob === head || after === head;
		ended(files, { path, before: blob, clean, changes }, after);
		changed.push(path);
	}
	return changed;
}

/** Options of `git commit` that take a value (the next word, `-Fvalue`, or `--opt=value`). */
export const COMMIT_VALUED_LONG = new Set(["--message", "--file", "--reuse-message", "--reedit-message", "--author", "--date", "--fixup", "--squash", "--template", "--cleanup", "--trailer", "--pathspec-from-file"]);
export const COMMIT_VALUED_SHORT = new Set(["m", "F", "C", "c", "t"]);

/** A `git add` before the commit in the same command: its pathspecs, and whether it adds untracked files (not `-u`). */
interface Added {
	pathspecs: string[];
	untracked: boolean;
}

/** A path a commit takes, and where its content comes from. */
type Source = "worktree" | "index";

/** One refused path: relative to the repository, and why. */
export interface Problem {
	path: string;
	why: string;
}

/** The paths (relative to the top) with working-tree changes against HEAD under `pathspecs`, untracked ones too when `untracked`. */
function changedPaths(dir: string, pathspecs: readonly string[], untracked: boolean): string[] {
	const head = git(dir, ["rev-parse", "-q", "--verify", "HEAD"]) ? "HEAD" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
	const tracked = nulList(git(dir, ["diff", "--name-only", "--no-relative", "-z", "--no-renames", head, "--", ...pathspecs]));
	if (!untracked) return tracked;
	return [...tracked, ...nulList(git(dir, ["ls-files", "-z", "--full-name", "--others", "--exclude-standard", "--", ...pathspecs]))];
}

/** What one `git commit` would take: each path, relative to the repository's top, and its content's source. */
function committed(dir: string, commit: GitCommand, added: readonly Added[]): Map<string, Source> {
	const { flags, pathspecs } = gitOptions(commit.args, COMMIT_VALUED_LONG, COMMIT_VALUED_SHORT);
	const paths = new Map<string, Source>();
	const staged = () => {
		for (const path of nulList(git(dir, ["diff", "--cached", "--name-only", "--no-relative", "-z", "--no-renames"]))) paths.set(path, "index");
		// A `git add` earlier in the same command has not run yet: its paths go in from the working tree.
		for (const add of added) for (const path of changedPaths(dir, add.pathspecs, add.untracked)) paths.set(path, "worktree");
	};
	if (pathspecs.length > 0) {
		if (flags.has("i") || flags.has("--include")) staged();
		for (const path of changedPaths(dir, pathspecs, false)) paths.set(path, "worktree");
	} else {
		staged();
		if (flags.has("a") || flags.has("--all")) for (const path of changedPaths(dir, [], false)) paths.set(path, "worktree");
	}
	return paths;
}

/** The blob ids the index holds for `paths` (absent: deleted from the index). */
function indexBlobs(top: string, paths: readonly string[]): Map<string, string> {
	const blobs = new Map<string, string>();
	if (paths.length === 0) return blobs;
	for (const line of nulList(git(top, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths]))) {
		const match = /^\d+ ([0-9a-f]+) \d\t(.*)$/s.exec(line);
		if (match) blobs.set(match[2]!, match[1]!);
	}
	return blobs;
}

/** Why the paths one commit in `dir` would take are not only the session's own; empty when they are. */
export function commitProblems(files: SessionFiles, dir: string, commit: GitCommand, added: readonly Added[] = []): Problem[] {
	const top = git(dir, ["rev-parse", "--show-toplevel"])?.trim();
	if (!top || gitOptions(commit.args, COMMIT_VALUED_LONG, COMMIT_VALUED_SHORT).flags.has("--dry-run")) return [];
	const paths = committed(dir, commit, added);
	const index = indexBlobs(top, [...paths].flatMap(([path, source]) => (source === "index" ? [path] : [])));
	const problems: Problem[] = [];
	for (const [path, source] of paths) {
		const absolute = canonical(join(top, path));
		const record = files.files.get(absolute);
		const content = source === "index" ? (index.get(path) ?? null) : fileBlob(absolute);
		const why = !record
			? "not changed by your edit or write tools in this session"
			: record.foreign
				? record.foreign
				: record.last !== content
					? "changed since your last edit (by another agent or a command)"
					: undefined;
		if (why) problems.push({ path, why });
	}
	return problems;
}

export const expandHome = (path: string) => (path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
/** The file an edit or write call's `path` names, as Pi's tools resolve it (a leading `@` dropped, `~` expanded). */
export const toolPath = (path: string, cwd: string) => resolve(cwd, expandHome(path.replace(/^@/, "")));

/**
 * Why `source`, run in `cwd`, is refused because a commit in it takes changes the session's edit
 * and write tools did not make; undefined otherwise. A literal `cd` before a commit moves where it
 * runs; a `git add` before it adds its pathspecs.
 */
export function commitRefusal(files: SessionFiles, source: string, cwd: string): string | undefined {
	let dir = cwd;
	const added: Added[] = [];
	const refused: { text: string; problems: Problem[] }[] = [];
	// `export PI_COMMIT_CHECKED=1` or `PI_COMMIT_CHECKED=1;` before the commit counts as on the commit.
	let checked = false;
	for (const command of commandsIn(source, {}, { assignments: true })) {
		if (command.sets?.some((set) => set.name === COMMIT_CHECKED && set.scope === "shell" && assignedValue(set, {}))) checked = true;
		if (command.name === "cd" && command.args.length === 1 && !command.args[0]!.includes("$")) dir = resolve(dir, expandHome(command.args[0]!));
		const git = gitCommand(command);
		if (!git || checked) continue;
		const at = resolve(dir, ...git.dirs.map(expandHome));
		if (git.subcommand === "add") {
			const { flags, pathspecs } = gitOptions(git.args, new Set(["--pathspec-from-file", "--chmod"]), new Set());
			const update = flags.has("u") || flags.has("--update");
			// Relative to where the commit runs: absolute, except pathspecs with magic (`:/src`).
			if (pathspecs.length || update || flags.has("A") || flags.has("--all"))
				added.push({ pathspecs: pathspecs.length ? pathspecs.map((p) => (p.startsWith(":") ? p : resolve(at, p))) : [":/"], untracked: !update });
		}
		if (git.subcommand !== "commit" || command.env[COMMIT_CHECKED]) continue;
		const problems = commitProblems(files, at, git, added);
		if (problems.length) refused.push({ text: command.text, problems });
	}
	if (refused.length === 0) return undefined;
	const problems = refused.flatMap((r) => r.problems);
	const LIMIT = 20;
	const shown = problems.slice(0, LIMIT).map(({ path, why }) => `- \`${path}\`: ${why}`);
	if (problems.length > LIMIT) shown.push(`- … and ${problems.length - LIMIT} more`);
	return refusalText(
		"commits changes your edit and write tools did not make",
		refused.map((r) => r.text),
		"Paths:",
		...shown,
		"Other agents may be working in this checkout, so these changes may be theirs: committing them takes their unfinished work into your commit. Check each with `git diff HEAD -- <path>` and leave out what is not yours.",
		`If every change in them is yours (made with a command such as a formatter, or by a child agent you delegated to), run the commit again as \`${COMMIT_CHECKED}=1 git commit …\`.`,
	);
}
