// Land a worktree's committed branch on the repository's target branch, in seconds and without any
// test (the user's design, 06.12.2026: the verifier tests the target after the landing and routes a
// red back to the thread that landed it; red is always fixed forward, never reverted).
//
// 1. The checkout must be clean (untracked files are fine) and not inside a rebase or merge. The
//    configuration is the target's (`.pi/land.json` at the target), not the branch's own.
// 2. Bring the branch onto the target: a fast-forward when it already contains it; a rebase; or, for
//    a branch with merge commits, a merge commit whose first parent is the target (a rebase would
//    drop what a merge commit itself changes: an evil merge, a conflict's resolution). A conflict
//    aborts and returns the conflicting files: the agent resolves them itself.
// 3. Advance the target atomically (`moveBranch`). Local: under the land lock and the main
//    checkout's own `index.lock` (held like git holds it, so no `git status`, `add` or commit there
//    can interleave), the checkout's files and a copy of its index move from old to new
//    (`read-tree -m -u`, keeping its own uncommitted changes), then the ref is compared and swapped,
//    then the copy becomes the index. A lost swap puts the files back. Push: `git push` (the server
//    compares and swaps), then the local target follows the same way when it can fast-forward.
// 4. Where the target moved meanwhile (a race lost), integrate again and retry, up to `maxAttempts`.
// 5. `landings.jsonl` gets the landing (commits, paths, thread, session) before the move and its
//    outcome after: a land killed between the two is still found by its commits.
//
// This module is the harness's, loaded from its pinned release (extensions/lib/release.ts): a
// landing never runs, or restarts for, landing code of the repository it lands.

import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_PATH, configAt, type LandConfig, loadConfig } from "./config.ts";
import { changedPaths, checkedOutAt, checkout, git, holdGitLock, isAncestor, lines, operationInProgress, out, revParse, withLock } from "./git.ts";
import { appendLanding, appendOutcome, type Landing, readReds } from "./ledger.ts";

export interface Identity {
	thread?: string;
	session?: string;
	sessionFile?: string;
}

export interface LandOptions {
	cwd: string;
	identity?: Identity;
	maxAttempts?: number;
	/** Tests: runs after each integration, before the move (where another landing can win the race). */
	beforeMove?: (attempt: number) => Promise<void>;
}

export type LandResult =
	| { status: "landed"; landing: Landing; notes: string[]; openReds: number }
	| { status: "conflict"; files: string[]; base: string; target: string; output: string; how: "rebase" | "merge" }
	| { status: "nothing"; reason: string }
	| { status: "refused"; reason: string };

type Move = { status: "moved"; note?: string } | { status: "raced" } | { status: "refused"; reason: string };

const firstLines = (text: string, count = 20) => text.trim().split("\n").slice(0, count).join("\n");

/**
 * The files of the checkout at `at` that are ignored (so `read-tree -u` would overwrite them without
 * asking) where the move adds a tracked file: moved aside to `<path>.land-backup-<time>`.
 */
async function backUpIgnored(at: string, from: string, to: string): Promise<{ moved: [string, string][]; restore(): void }> {
	const added = lines(await out(at, ["diff", "--name-only", "--no-renames", "--diff-filter=A", from, to]));
	const moved: [string, string][] = [];
	if (added.length) {
		const ignored = lines((await git(at, ["ls-files", "--others", "--ignored", "--exclude-standard", "--", ...added], { check: false })).stdout);
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		for (const path of ignored) {
			const backup = `${path}.land-backup-${stamp}`;
			renameSync(join(at, path), join(at, backup));
			moved.push([path, backup]);
		}
	}
	return {
		moved,
		restore: () => {
			for (const [path, backup] of moved) renameSync(join(at, backup), join(at, path));
		},
	};
}

/**
 * Move `refs/heads/<branch>` from `from` to `to` (a descendant), the checkout that has it checked out
 * along, under the repository's land lock. That checkout's `index.lock` is held throughout, as git
 * holds it: its files and a copy of its index follow first, then the ref is swapped, then the copy
 * becomes its index. A checkout that cannot follow (an uncommitted change the move would overwrite)
 * refuses the move before anything changed; a lost swap puts its files back.
 */
export async function moveBranch(cwd: string, commonDir: string, branch: string, from: string, to: string, message: string): Promise<Move> {
	return withLock(join(commonDir, "land.lock"), async () => {
		if ((await revParse(cwd, `refs/heads/${branch}`)) !== from) return { status: "raced" } as const;
		const at = await checkedOutAt(cwd, commonDir, branch);
		if (at?.rebasing) return { status: "refused", reason: `${at.path} is in the middle of rebasing ${branch}: whoever runs it finishes or aborts it; then land again` } as const;
		const swap = async () => (await git(cwd, ["update-ref", "-m", message, `refs/heads/${branch}`, to, from], { check: false })).code === 0;
		if (!at) return (await swap()) ? ({ status: "moved" } as const) : ({ status: "raced" } as const);
		const releaseIndex = await holdGitLock(join(at.gitDir, "index.lock"));
		if (!releaseIndex) return { status: "refused", reason: `another git process holds the index of ${at.path} (${branch}'s checkout) for more than 10 s; land again` } as const;
		const scratch = join(at.gitDir, `index.land-${process.pid}-${randomUUID()}`);
		try {
			if (existsSync(join(at.gitDir, "index"))) copyFileSync(join(at.gitDir, "index"), scratch);
			const env = { GIT_INDEX_FILE: scratch };
			const backups = await backUpIgnored(at.path, from, to);
			const follow = await git(at.path, ["read-tree", "-m", "-u", from, to], { env, check: false });
			if (follow.code !== 0) {
				backups.restore();
				return {
					status: "refused",
					reason: `${at.path} has ${branch} checked out with uncommitted changes to files this landing changes, so it cannot follow: ${firstLines(follow.stderr || follow.stdout, 8)}. Whoever owns those changes commits or moves them; then land again.`,
				} as const;
			}
			if (!(await swap())) {
				await git(at.path, ["read-tree", "-m", "-u", to, from], { env, check: false });
				backups.restore();
				return { status: "raced" } as const;
			}
			renameSync(scratch, join(at.gitDir, "index"));
			const note = backups.moved.length ? `ignored files in ${at.path} where the landing adds tracked ones were moved aside: ${backups.moved.map(([path, backup]) => `${path} → ${backup}`).join(", ")}` : undefined;
			return { status: "moved", ...(note ? { note } : {}) } as const;
		} finally {
			rmSync(scratch, { force: true });
			releaseIndex();
		}
	});
}

/**
 * The target's configuration, committed at the target. The target is the one the worktree's
 * configuration names, or the one it named before the branch last changed it (a branch cannot
 * redirect its own landing); a repository adopting land has only the worktree's.
 */
async function targetConfig(top: string): Promise<LandConfig> {
	let invalid: Error | undefined;
	let own: LandConfig | undefined;
	try {
		own = loadConfig(top);
	} catch (error) {
		invalid = error as Error; // the branch broke its own: the target's still governs
	}
	const changed = (await git(top, ["log", "-1", "--format=%H", "HEAD", "--", CONFIG_PATH], { check: false })).stdout.trim();
	const before = changed ? await configAt(top, `${changed}^`).catch(() => undefined) : undefined;
	for (const config of [own, before]) {
		if (!config) continue;
		const ref = config.mode === "local" ? `refs/heads/${config.target}` : `refs/remotes/${config.remote}/${config.target}`;
		if (!(await revParse(top, ref))) continue;
		// An invalid configuration on the target (the verifier opens a red for it) does not stop landings.
		const atTarget = await configAt(top, ref).catch(() => config);
		if (atTarget) return atTarget;
		// None at the target: a branch adopting land brings its own; a target without one does not land.
		if (config === own) return own;
		throw new Error(`${ref} has no ${CONFIG_PATH}: this repository does not land with the harness's land tool`);
	}
	if (own) return own;
	throw invalid;
}

type Integrated = { status: "ok"; tip: string } | Extract<LandResult, { status: "conflict" | "refused" }>;

/** HEAD brought onto `base`: unchanged (it contains base), rebased, or merged (it has merge commits). */
async function integrate(top: string, gitDir: string, base: string, target: string, branch: string | null): Promise<Integrated> {
	const head = (await revParse(top, "HEAD"))!;
	if (await isAncestor(top, base, head)) return { status: "ok", tip: head };
	const merges = lines(await out(top, ["rev-list", "--merges", `${base}..${head}`]));
	if (merges.length) {
		const merged = await git(top, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, head], { check: false });
		const [tree, ...rest] = lines(merged.stdout);
		if (merged.code === 1) return { status: "conflict", files: rest, base, target, output: firstLines(merged.stdout), how: "merge" };
		if (merged.code !== 0) return { status: "refused", reason: `git merge-tree failed: ${firstLines(merged.stderr || merged.stdout)}` };
		const commit = await out(top, ["commit-tree", tree!, "-p", base, "-p", head, "-m", `Merge ${branch ?? head.slice(0, 10)} into ${target}`]);
		await git(top, ["merge", "--ff-only", "--quiet", commit]);
		return { status: "ok", tip: commit };
	}
	const rebase = await git(top, ["-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false", "rebase", "--no-verify", base], { check: false });
	if (rebase.code === 0) return { status: "ok", tip: (await revParse(top, "HEAD"))! };
	const files = operationInProgress(gitDir) ? lines(await out(top, ["diff", "--name-only", "--diff-filter=U"])) : [];
	await git(top, ["rebase", "--abort"], { check: false });
	if (files.length) return { status: "conflict", files, base, target, output: firstLines(rebase.stdout + rebase.stderr), how: "rebase" };
	return { status: "refused", reason: `git rebase ${base.slice(0, 10)} failed: ${firstLines(rebase.stderr || rebase.stdout)}` };
}

/** Lock contention on a ref (a concurrent fetch, another landing): worth another attempt. */
const CONTENDED = /cannot lock ref|unable to (create|update) .*\.lock|File exists|\[rejected\]|non-fast-forward|fetch first|stale info/;

export async function land(options: LandOptions): Promise<LandResult> {
	const started = Date.now();
	const { top, gitDir, commonDir } = await checkout(options.cwd);
	const config = await targetConfig(top);
	const { target, mode, remote } = config;
	const busy = operationInProgress(gitDir);
	if (busy) return { status: "refused", reason: `${top} is in the middle of ${busy}: finish or abort it first` };
	const dirty = lines((await git(top, ["status", "--porcelain=v1", "--untracked-files=no"])).stdout);
	if (dirty.length)
		return { status: "refused", reason: `${top} has uncommitted changes to tracked files; commit them (or move them aside) first:\n${dirty.slice(0, 15).join("\n")}${dirty.length > 15 ? `\n… ${dirty.length - 15} more` : ""}` };
	const branch = (await git(top, ["symbolic-ref", "--quiet", "--short", "HEAD"], { check: false })).stdout.trim() || null;
	if (mode === "local" && branch === target) return { status: "refused", reason: `${top} is on ${target} itself: commit on a branch of your own worktree and land that` };
	const trackingRef = `refs/remotes/${remote}/${target}`;
	const maxAttempts = options.maxAttempts ?? 8;
	const notes: string[] = [];
	const identity = options.identity ?? {};

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		let base: string | undefined;
		if (mode === "push") {
			// Into a ref of this landing's own: the verifier and other landings fetch the shared
			// remote-tracking ref all the time, and its lock refused landings (review 06.12.2026, P2).
			const own = `refs/land/fetch-${process.pid}-${randomUUID()}`;
			const fetched = await git(top, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, `+refs/heads/${target}:${own}`], { check: false });
			base = await revParse(top, own);
			await git(top, ["update-ref", "-d", own], { check: false });
			if (fetched.code !== 0 || !base) {
				if (CONTENDED.test(fetched.stderr) && attempt < maxAttempts) continue;
				return { status: "refused", reason: `git fetch ${remote} ${target} failed: ${firstLines(fetched.stderr || fetched.stdout)}` };
			}
			await git(top, ["update-ref", trackingRef, base], { check: false });
		} else base = await revParse(top, `refs/heads/${target}`);
		if (!base) return { status: "refused", reason: `${target} does not exist` };
		const head = (await revParse(top, "HEAD"))!;
		if (await isAncestor(top, head, base)) return { status: "nothing", reason: `HEAD ${head.slice(0, 10)} is already on ${target}` };
		const integrated = await integrate(top, gitDir, base, target, branch);
		if (integrated.status !== "ok") return integrated;
		const { tip } = integrated;
		if (tip === base) return { status: "nothing", reason: `every commit of the branch is already on ${target} (the rebase left none)` };
		await options.beforeMove?.(attempt);
		const commits = lines(await out(top, ["log", "--reverse", "--format=%H%x09%s", `${base}..${tip}`])).map((line) => {
			const [sha, ...subject] = line.split("\t");
			return { sha: sha!, subject: subject.join("\t") };
		});
		const landing: Landing = {
			id: randomUUID(),
			time: new Date().toISOString(),
			target,
			mode,
			before: base,
			after: tip,
			commits,
			paths: await changedPaths(top, base, tip),
			worktree: top,
			branch,
			thread: identity.thread ?? null,
			session: identity.session ?? null,
			sessionFile: identity.sessionFile ?? null,
			attempt,
		};
		appendLanding(commonDir, landing);
		const message = `land: ${branch ?? "detached HEAD"} from ${top}`;
		let moved: Move;
		if (mode === "local") moved = await moveBranch(top, commonDir, target, base, tip, message);
		else {
			const push = await git(top, ["push", "--porcelain", "--no-verify", remote, `${tip}:refs/heads/${target}`], { check: false });
			const said = push.stdout + push.stderr;
			if (push.code === 0) {
				moved = { status: "moved" };
				await git(top, ["update-ref", trackingRef, tip], { check: false });
			} else if (CONTENDED.test(said)) moved = { status: "raced" };
			else moved = { status: "refused", reason: `git push ${remote} ${target} failed: ${firstLines(said)}` };
		}
		appendOutcome(commonDir, landing.id, moved.status === "moved" ? "landed" : moved.status, Date.now() - started);
		if (moved.status === "raced") continue;
		if (moved.status === "refused") return moved;
		if (moved.note) notes.push(moved.note);
		if (mode === "push") {
			// The local target follows where it can fast-forward (others branch from it).
			const local = await revParse(top, `refs/heads/${target}`);
			if (local && local !== tip) {
				if (await isAncestor(top, local, tip)) {
					const follow = await moveBranch(top, commonDir, target, local, tip, `${message} (following ${remote}/${target})`);
					if (follow.status === "moved" && follow.note) notes.push(follow.note);
					if (follow.status === "refused") notes.push(`local ${target} stays at ${local.slice(0, 10)}: ${follow.reason}`);
				} else notes.push(`local ${target} (${local.slice(0, 10)}) has commits ${remote}/${target} lacks, so it stays; ${remote}/${target} is at ${tip.slice(0, 10)}`);
			}
		}
		return { status: "landed", landing: { ...landing, outcome: "landed", ms: Date.now() - started }, notes, openReds: readReds(commonDir).open.length };
	}
	return { status: "refused", reason: `${target} moved during each of ${maxAttempts} attempts (other landings won every race); land again` };
}

/** The tool's answer to the agent. */
export function describeLanding(result: LandResult): string {
	switch (result.status) {
		case "landed": {
			const { landing, notes, openReds } = result;
			const n = landing.commits.length;
			return [
				`Landed ${n} commit${n === 1 ? "" : "s"} on ${landing.target} (${landing.before.slice(0, 10)}..${landing.after.slice(0, 10)}, ${landing.paths.length + (landing.pathsTruncated ?? 0)} paths) in ${((landing.ms ?? 0) / 1000).toFixed(1)} s${landing.attempt > 1 ? ` after ${landing.attempt - 1} lost race(s)` : ""}.`,
				...notes.map((note) => `Note: ${note}`),
				"You are done with this landing: do not wait for verification and do not run the whole suite. The verifier tests main after the landing; if your commits turn it red, a fix request arrives in this thread as a new message (fix forward, never revert).",
				...(openReds ? [`${landing.target} has ${openReds} open red(s) right now (\`test_changed\` names them); they are not yours unless a fix request says so.`] : []),
			].join("\n");
		}
		case "conflict":
			return result.how === "rebase"
				? `Not landed: rebasing onto ${result.target} (${result.base.slice(0, 10)}) conflicts in:\n${result.files.map((file) => `- ${file}`).join("\n")}\nThe rebase was aborted; your branch is unchanged. Run \`git rebase ${result.target}\`, resolve these files (keep both sides' intent), \`git rebase --continue\`, then land again.`
				: `Not landed: merging your branch (it has merge commits) with ${result.target} (${result.base.slice(0, 10)}) conflicts in:\n${result.files.map((file) => `- ${file}`).join("\n")}\nYour branch is unchanged. Run \`git merge ${result.target}\`, resolve these files (keep both sides' intent), commit, then land again.`;
		case "nothing":
			return `Nothing to land: ${result.reason}.`;
		case "refused":
			return `Not landed: ${result.reason}`;
	}
}
