// Moving a local branch and the checkout that has it checked out (the main checkout), so that the
// checkout never shows a landing as a staged revert (review 06.12.2026, P0) and a landing killed in
// the middle (T3 restarts kill land runs; re-review P1) is finished or undone by the next move or
// the verifier's next tick.
//
// Under the repository's land lock, held only for the move:
// 1. A journal (`<common dir>/land-move.json`: holder, checkout, from, to, scratch index) is written.
// 2. The checkout's `index.lock` is taken as git takes it (exclusively; a holder line inside, which
//    git never reads), so no `git status`, `add` or commit there can interleave.
// 3. A copy of its index is refreshed (stat info a formatter left stale is no change) and moved with
//    the files from old to new (`GIT_INDEX_FILE=<copy> read-tree -m -u`), keeping the checkout's own
//    uncommitted changes; one the move would overwrite refuses it before anything changed. Untracked
//    and ignored entries where the landing adds a path (a file, or a folder in the way) are moved
//    aside to `<path>.land-backup-<time>` first.
// 4. The ref is compared and swapped; lost, the files are put back.
// 5. The copy becomes the index; the lock and the journal go.
//
// Recovery (`recoverMoves`): a journal whose holder is gone. The index is still the old one unless
// the kill came after step 5. Files the move wrote (their content is the new commit's) go back to
// the index's; then, where the ref did move, the move's steps 3 and 5 run again.

import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { checkedOutAt, git, holderAlive, holderLine, holdGitLock, lines, revParse, removeIfHeld, withLock } from "./git.ts";
import { readJson, writeJsonAtomic } from "./ledger.ts";

export type Move = { status: "moved"; note?: string } | { status: "raced" } | { status: "refused"; reason: string };

interface Journal {
	holder: string;
	branch: string;
	path: string;
	gitDir: string;
	from: string;
	to: string;
	scratch: string;
}

const journalPath = (commonDir: string) => join(commonDir, "land-move.json");
const landLock = (commonDir: string) => join(commonDir, "land.lock");
const firstLines = (text: string, count = 8) => text.trim().split("\n").slice(0, count).join("\n");

/** Untracked or ignored entries in the way of the paths the move adds: moved aside, restorable. */
async function clearWay(at: string, from: string, to: string): Promise<{ moved: [string, string][]; restore(): void }> {
	const added = lines((await git(at, ["diff", "--name-only", "--no-renames", "--diff-filter=A", from, to])).stdout);
	const tracked = new Set(lines((await git(at, ["ls-tree", "-r", "--name-only", from])).stdout));
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const moved: [string, string][] = [];
	const aside = (path: string) => {
		const backup = `${path}.land-backup-${stamp}`;
		renameSync(join(at, path), join(at, backup));
		moved.push([path, backup]);
	};
	const kind = (path: string) => {
		try {
			return lstatSync(join(at, path)).isDirectory() ? "dir" : "file";
		} catch {
			return undefined;
		}
	};
	for (const path of added) {
		const parts = path.split("/");
		// A file where the landing needs a folder.
		for (let i = 1; i < parts.length; i++) {
			const parent = parts.slice(0, i).join("/");
			if (kind(parent) === "file" && !tracked.has(parent)) aside(parent);
		}
		// The path itself: a file or a whole folder of untracked or ignored files.
		const own = kind(path);
		if (own === "dir" || (own === "file" && !tracked.has(path))) aside(path);
	}
	return {
		moved,
		restore: () => {
			for (const [path, backup] of moved.reverse()) renameSync(join(at, backup), join(at, path));
		},
	};
}

/** Move the checkout's files and the index copy `scratch` from `from` to `to`, its stat info refreshed first. */
const follow = async (j: Pick<Journal, "path" | "scratch" | "from" | "to">) => {
	const env = { GIT_INDEX_FILE: j.scratch };
	await git(j.path, ["update-index", "-q", "--refresh"], { env, check: false });
	return git(j.path, ["read-tree", "-m", "-u", j.from, j.to], { env, check: false });
};

/**
 * Move `refs/heads/<branch>` from `from` to `to` (a descendant), the checkout that has it checked
 * out along, under the repository's land lock (see the top of this file).
 */
export async function moveBranch(cwd: string, commonDir: string, branch: string, from: string, to: string, message: string): Promise<Move> {
	return withLock(landLock(commonDir), async () => {
		const recovered = await recover(cwd, commonDir);
		if ((await revParse(cwd, `refs/heads/${branch}`)) !== from) return { status: "raced" } as const;
		const at = await checkedOutAt(cwd, commonDir, branch);
		if (at?.rebasing) return { status: "refused", reason: `${at.path} is in the middle of rebasing ${branch}: whoever runs it finishes or aborts it; then land again` } as const;
		// LAND_MOVE: the reference-transaction guard (guard.ts) lets only landings move the target.
		const swap = async () => (await git(cwd, ["update-ref", "-m", message, `refs/heads/${branch}`, to, from], { check: false, env: { LAND_MOVE: "1" } })).code === 0;
		if (!at) return (await swap()) ? ({ status: "moved", ...(recovered.length ? { note: recovered.join("; ") } : {}) } as const) : ({ status: "raced" } as const);
		const holder = holderLine(randomUUID());
		const journal: Journal = { holder, branch, path: at.path, gitDir: at.gitDir, from, to, scratch: join(at.gitDir, `index.land-${randomUUID()}`) };
		writeJsonAtomic(journalPath(commonDir), journal);
		const releaseIndex = await holdGitLock(join(at.gitDir, "index.lock"), holder);
		if (!releaseIndex) {
			unlinkSync(journalPath(commonDir));
			return { status: "refused", reason: `another git process holds the index of ${at.path} (${branch}'s checkout) for more than 10 s; land again` } as const;
		}
		let settled = true;
		try {
			if (existsSync(join(at.gitDir, "index"))) copyFileSync(join(at.gitDir, "index"), journal.scratch);
			const way = await clearWay(at.path, from, to);
			const followed = await follow(journal);
			if (followed.code !== 0) {
				way.restore();
				return {
					status: "refused",
					reason: `${at.path} has ${branch} checked out with uncommitted changes to files this landing changes, so it cannot follow: ${firstLines(followed.stderr || followed.stdout)}. Whoever owns those changes commits or moves them; then land again.`,
				} as const;
			}
			if (!(await swap())) {
				const back = await git(at.path, ["read-tree", "-m", "-u", to, from], { env: { GIT_INDEX_FILE: journal.scratch }, check: false });
				if (back.code !== 0) {
					// Left for recovery, which puts the files back from the untouched index.
					settled = false;
					return { status: "refused", reason: `lost the race for ${branch} and could not put ${at.path}'s files back (${firstLines(back.stderr)}); the next landing or verifier tick restores them` } as const;
				}
				way.restore();
				return { status: "raced" } as const;
			}
			renameSync(journal.scratch, join(at.gitDir, "index"));
			const notes = [...recovered, ...(way.moved.length ? [`untracked or ignored entries in ${at.path} where the landing adds paths were moved aside: ${way.moved.map(([path, backup]) => `${path} → ${backup}`).join(", ")}`] : [])];
			return { status: "moved", ...(notes.length ? { note: notes.join("; ") } : {}) } as const;
		} finally {
			if (settled) {
				rmSync(journal.scratch, { force: true });
				releaseIndex();
				rmSync(journalPath(commonDir), { force: true });
			}
		}
	});
}

/** The blobs of the paths a move changes: path → [old, new] (undefined: absent). */
async function changedBlobs(cwd: string, from: string, to: string): Promise<Map<string, [string | undefined, string | undefined]>> {
	const zero = /^0+$/;
	const blobs = new Map<string, [string | undefined, string | undefined]>();
	for (const line of lines((await git(cwd, ["diff", "--raw", "--no-renames", "--no-abbrev", from, to])).stdout)) {
		const [meta, path] = line.split("\t");
		const [, , before, after] = meta!.split(" ");
		blobs.set(path!, [zero.test(before!) ? undefined : before, zero.test(after!) ? undefined : after]);
	}
	return blobs;
}

/** Undo the file writes of an interrupted move: what has the new content gets the index's again. */
async function putBack(j: Journal): Promise<void> {
	const blobs = await changedBlobs(j.path, j.from, j.to);
	const skipped = new Set(lines((await git(j.path, ["ls-files", "-t", "--", ...blobs.keys()], { check: false })).stdout).flatMap((line) => (line.startsWith("S ") ? [line.slice(2)] : [])));
	const present = [...blobs.keys()].filter((path) => !skipped.has(path) && existsSync(join(j.path, path)) && !lstatSync(join(j.path, path)).isDirectory());
	const hashes = present.length ? lines((await git(j.path, ["hash-object", "--stdin-paths"], { input: `${present.join("\n")}\n` })).stdout) : [];
	const restore: string[] = [];
	for (const [i, path] of present.entries()) {
		const [before, after] = blobs.get(path)!;
		if (hashes[i] !== after) continue; // not the move's write: someone's own
		if (before) restore.push(path);
		else unlinkSync(join(j.path, path)); // the move added it
	}
	// Paths the move deleted (absent now, in the old commit).
	for (const [path, [before]] of blobs) if (before && !skipped.has(path) && !existsSync(join(j.path, path))) restore.push(path);
	if (restore.length) await git(j.path, ["checkout-index", "-f", "--stdin"], { input: `${restore.join("\n")}\n` });
}

/** Under the land lock: finish or undo the move a dead process left; notes on what was done. */
async function recover(cwd: string, commonDir: string): Promise<string[]> {
	const j = readJson<Journal | undefined>(journalPath(commonDir), undefined);
	if (!j || holderAlive(j.holder)) return [];
	const lock = join(j.gitDir, "index.lock");
	const ours = (() => {
		try {
			return readFileSync(lock, "utf8") === j.holder;
		} catch {
			return false;
		}
	})();
	// A git process may hold the lock now (the dead move had not taken it yet): wait for it, then hold it.
	const release = ours ? () => removeIfHeld(lock, j.holder) : await holdGitLock(lock, j.holder);
	if (!release) return [`an interrupted move of ${j.branch} in ${j.path} waits: another git holds its index`];
	try {
		const ref = await revParse(cwd, `refs/heads/${j.branch}`);
		const indexAt = await indexSide(j);
		let note: string;
		if (indexAt === "to") note = `an interrupted move of ${j.branch} to ${j.to.slice(0, 10)} had finished in ${j.path}`;
		else {
			await putBack(j);
			if (ref === j.to) {
				const scratch = `${j.scratch}-recovery`;
				copyFileSync(join(j.gitDir, "index"), scratch);
				const followed = await follow({ ...j, scratch });
				if (followed.code !== 0) {
					rmSync(scratch, { force: true });
					return [`an interrupted move of ${j.branch} in ${j.path} could not be finished: ${firstLines(followed.stderr)}`];
				}
				renameSync(scratch, join(j.gitDir, "index"));
				note = `finished the interrupted move of ${j.branch} to ${j.to.slice(0, 10)} in ${j.path}`;
			} else note = `undid the interrupted move of ${j.branch} in ${j.path} (${j.branch} stayed at ${j.from.slice(0, 10)})`;
		}
		rmSync(j.scratch, { force: true });
		rmSync(journalPath(commonDir), { force: true });
		return [note];
	} finally {
		release();
	}
}

/** Whether the checkout's index has the move's old or new entries for the paths it changes. */
async function indexSide(j: Journal): Promise<"from" | "to"> {
	const blobs = await changedBlobs(j.path, j.from, j.to);
	const staged = new Map(
		lines((await git(j.path, ["ls-files", "-s", "--", ...blobs.keys()], { check: false })).stdout).map((line) => {
			const [meta, path] = line.split("\t");
			return [path!, meta!.split(" ")[1]!];
		}),
	);
	for (const [path, [, after]] of blobs) if (staged.get(path) !== after) return "from";
	return "to";
}

/** Finish or undo a move a killed landing left (the verifier's tick; a landing does it under its lock). */
export async function recoverMoves(cwd: string, commonDir: string): Promise<string[]> {
	if (!existsSync(journalPath(commonDir))) return [];
	return withLock(landLock(commonDir), () => recover(cwd, commonDir));
}
